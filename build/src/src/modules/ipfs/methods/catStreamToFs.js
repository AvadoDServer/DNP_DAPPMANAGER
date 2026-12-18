const fs = require("fs");
const http = require("http");
const { isAbsolute } = require("path");
const { pipeline } = require("stream");
const ipfs = require("../ipfsSetup");
const ipfsNode = require("modules/ipfsNode");
const params = require("params");
const logs = require("logs.js")(module);
const { timeoutError } = require("../data");

/**
 * Streams an IPFS object to the local fs.
 *
 * The attempt ends with an error when no data arrives for
 * params.IPFS_STALL_TIMEOUT, at the start or in the middle, and IPFS itself
 * receives nothing either. A download that keeps moving has no time limit: on
 * a 0.5 Mbit/s line IPFS passes nothing on for a minute at a time, because it
 * fetches many blocks at once. What IPFS receives can also be for something
 * else, so ten times the limit without data ends the attempt in any case.
 * While nothing arrives the AVADO store nodes are connected again, in case the
 * connection was lost.
 *
 * On an error the request and the file are closed and the partial file is
 * deleted. IPFS keeps the blocks it has, so another try continues there.
 *
 * The HTTP API is called directly: the client library drops the error IPFS
 * sends after the first data (trailer X-Stream-Error, e.g. while it restarts),
 * and a short file then looks like a complete one.
 *
 * @param {string} hash "QmaCpDMGvV2BGHeYERUEnRQAwe3N8SzbUtfsmvsqQLuvuJ"
 * @param {string} path "/usr/src/path-to-file/file.ext"
 * @param {object} options Available options:
 * - onChunk: {function} Gets called on every received chuck
 *   function(chunk, received) {}, received: bytes of this attempt so far
 */
function catStreamToFs(hash, path, options = {}) {
  if (!path || path.startsWith("/ipfs/") || !isAbsolute("/"))
    return Promise.reject(Error(`Invalid path: "${path}"`));
  if (options && typeof options !== "object")
    return Promise.reject(Error("options must be an object"));

  // IPFS may be restarting (its own update, a crash)
  return ipfsNode.waitForApi(params.IPFS_TIMEOUT).then(() => {
    ipfsNode.ensureStorePeers();
    return stream(hash, path, options);
  });
}

function stream(hash, path, options) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      method: "POST",
      host: params.IPFS,
      port: params.IPFS_API_PORT,
      path: `/api/v0/cat?arg=${encodeURIComponent(hash)}`,
      // A connection kept from before an IPFS restart would fail
      agent: false
    });

    // process.uptime: a clock that is set during the download does not count
    const msSince = seconds => (process.uptime() - seconds) * 1000;
    let lastData = process.uptime(); // of this download
    let lastSign = lastData; // of this download, or of IPFS itself
    let ipfsReceived = null;
    const watch = setInterval(async () => {
      if (msSince(lastSign) < params.IPFS_STALL_TIMEOUT / 5) return;
      ipfsNode.ensureStorePeers();
      const now = await ipfsNode.bytesReceived();
      if (now !== null && ipfsReceived !== null && now !== ipfsReceived)
        lastSign = process.uptime();
      if (now !== null) ipfsReceived = now;
      if (
        msSince(lastSign) >= params.IPFS_STALL_TIMEOUT ||
        msSince(lastData) >= params.IPFS_STALL_TIMEOUT * 10
      )
        end(Error(timeoutError));
    }, params.IPFS_STALL_TIMEOUT / 10);

    let ended = false;
    const end = err => {
      if (ended) return;
      ended = true;
      clearInterval(watch);
      if (!err) {
        // Pin files after a successful download
        ipfs.pin.add(hash, (err) => {
          if (err) logs.error(`Error pinning hash ${hash}: ${err.stack}`);
        });
        return resolve();
      }
      req.destroy();
      fs.unlink(path, () => reject(err));
    };

    req.on("error", end);
    req.on("response", res => {
      if (res.statusCode !== 200) return readError(res).then(end);
      let received = 0;
      res.on("data", chunk => {
        lastData = lastSign = process.uptime();
        received += chunk.length;
        if (options.onChunk) options.onChunk(chunk, received);
      });
      pipeline(res, fs.createWriteStream(path), err => {
        const ipfsError = (res.trailers || {})["x-stream-error"];
        const size = Number(res.headers["x-content-length"]);
        if (err) end(err);
        else if (ipfsError) end(Error(ipfsError));
        else if (size && received !== size)
          end(Error(`Download incomplete: ${received} of ${size} bytes`));
        else end();
      });
    });
    req.end();
  });
}

/**
 * The error in an answer of the IPFS API: { Message, Code, Type }
 */
async function readError(res) {
  let body = "";
  try {
    for await (const chunk of res) body += chunk;
    return Error(JSON.parse(body).Message);
  } catch (e) {
    return Error(body.slice(0, 200) || `IPFS answered with status ${res.statusCode}`);
  }
}

module.exports = catStreamToFs;
