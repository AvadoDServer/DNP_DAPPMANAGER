const ipfs = require("../ipfsSetup");
const ipfsNode = require("modules/ipfsNode");
const params = require("params");
const { timeoutError } = require("../data");

/**
 * Returns the size of an IPFS object. Only its first block is fetched, so
 * this also tells whether the object can be found.
 *
 * `files/stat`, not `object/stat`: Kubo 0.28 removed that one.
 *
 * @param {string} hash "QmPTkMuuL6PD8L2SwTwbcs1NPg14U8mRzerB1ZrrBrkSDD"
 * @returns {number} CumulativeSize of the ipfs object in bytes
 */
function objectSize(hash) {
  // IPFS may be restarting (its own update, a crash)
  return ipfsNode.waitForApi(params.IPFS_TIMEOUT).then(() => {
    // Not waited for: a lookup that runs gets the object from a node that
    // connects meanwhile
    ipfsNode.ensureStorePeers();
    return lookup(hash);
  });
}

function lookup(hash) {
  return new Promise((resolve, reject) => {
    // Timeout cancel mechanism
    const timeoutToCancel = setTimeout(() => {
      reject(Error(timeoutError));
    }, params.IPFS_TIMEOUT);

    /**
     * stats = {
     *   type: 'file',
     *   blocks: 19,
     *   size: 4872000,
     *   hash: 'QmaokAG8ECxpbLp4bqE6A3tBXsATZS7aN8RPd3DsE1haKz',
     *   cumulativeSize: 4873175
     * }
     */
    ipfs.files.stat(`/ipfs/${hash}`, (err, stats) => {
      clearTimeout(timeoutToCancel);
      if (err) reject(err);
      else resolve(stats.cumulativeSize);
    });
  });
}

module.exports = objectSize;
