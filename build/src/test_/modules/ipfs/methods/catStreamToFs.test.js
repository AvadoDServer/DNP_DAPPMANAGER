const proxyquire = require("proxyquire");
const expect = require("chai").expect;
const sinon = require("sinon");
const fs = require("fs");
const http = require("http");
const { testDir, createTestDir, cleanTestDir } = require("../../../testUtils");

// A stand-in for the IPFS HTTP API: each test says how it answers /api/v0/cat
describe("ipfs > methods > catStreamToFs", () => {
  const hash = "QmeV1kwh3333bsnT6YRfdCRrSgUPngKmAhhTa4RrqYAAAA";
  const path = testDir + "image.tar.xz";
  const noLogs = () => ({ info() {}, warn() {}, error() {} });
  noLogs["@noCallThru"] = true;

  let server, answer, requests, pinned, connectStorePeers, bytesReceived, waitForApi, catStreamToFs;
  const params = { IPFS: "127.0.0.1", IPFS_TIMEOUT: 5000, IPFS_STALL_TIMEOUT: 150 };

  before("Create test directory", createTestDir);
  after("Clean test directory", cleanTestDir);

  before(async () => {
    server = http.createServer((req, res) => {
      const request = { method: req.method, url: req.url, closed: false };
      requests.push(request);
      res.on("close", () => (request.closed = true));
      answer(res, requests.length);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    params.IPFS_API_PORT = server.address().port;
    catStreamToFs = proxyquire("modules/ipfs/methods/catStreamToFs", {
      "../ipfsSetup": { pin: { add: (h, cb) => cb(null, pinned.push(h)) } },
      "modules/ipfsNode": {
        "@noCallThru": true,
        ensureStorePeers: () => connectStorePeers(),
        bytesReceived: async () => bytesReceived(),
        waitForApi: limit => waitForApi(limit)
      },
      "logs.js": noLogs,
      params
    });
  });
  after(() => server.close());

  beforeEach(() => {
    requests = [];
    pinned = [];
    connectStorePeers = sinon.stub();
    bytesReceived = () => 1000;
    waitForApi = sinon.stub().resolves(true);
    if (fs.existsSync(path)) fs.unlinkSync(path);
  });

  const error = promise => promise.then(() => null, e => e);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function waitFor(check) {
    for (let i = 0; i < 200 && !check(); i++) await wait(10);
    expect(check()).to.equal(true);
  }

  it("downloads a file, reports its chunks and pins it", async () => {
    answer = res => {
      res.writeHead(200, { "X-Content-Length": "12" });
      res.write("hello ");
      setTimeout(() => res.end("world!"), 20);
    };
    const onChunk = sinon.stub();
    await catStreamToFs(hash, path, { onChunk });
    expect(fs.readFileSync(path, "utf8")).to.equal("hello world!");
    expect(onChunk.getCalls().map(c => c.args[1])).to.deep.equal([6, 12]);
    expect(Buffer.concat(onChunk.getCalls().map(c => c.args[0])).toString()).to.equal("hello world!");
    expect(requests.map(r => `${r.method} ${r.url}`)).to.deep.equal([`POST /api/v0/cat?arg=${hash}`]);
    expect(pinned).to.deep.equal([hash]);
  });

  it("a download that stalls after its first data ends, closes the request and leaves no file", async () => {
    answer = res => {
      res.writeHead(200);
      res.write("first data");
    };
    const e = await error(catStreamToFs(hash, path));
    expect(e.message).to.equal("Timeout expired");
    expect(fs.existsSync(path)).to.equal(false);
    expect(pinned).to.deep.equal([]);
    await waitFor(() => requests[0].closed);
  });

  it("no answer at all ends too, and closes the request", async () => {
    answer = () => {};
    const e = await error(catStreamToFs(hash, path));
    expect(e.message).to.equal("Timeout expired");
    await waitFor(() => requests[0].closed);
  });

  it("a slow download that keeps moving is never cut off", async () => {
    // Every pause is shorter than the limit, all of them together 4 times longer
    answer = res => {
      res.writeHead(200);
      let n = 0;
      const timer = setInterval(() => {
        res.write("x");
        if (++n === 10) {
          clearInterval(timer);
          res.end();
        }
      }, 60);
    };
    await catStreamToFs(hash, path);
    expect(fs.readFileSync(path, "utf8")).to.equal("x".repeat(10));
  });

  it("nothing for longer than the limit, but IPFS still receives blocks: not cut off", async () => {
    let received = 1000;
    bytesReceived = () => (received += 262144);
    answer = res => {
      res.writeHead(200);
      res.write("first ");
      setTimeout(() => res.end("last"), 600);
    };
    await catStreamToFs(hash, path);
    expect(fs.readFileSync(path, "utf8")).to.equal("first last");
  });

  it("IPFS only receives other things: a stalled download still ends, after ten times the limit", async () => {
    let received = 1000;
    bytesReceived = () => (received += 262144);
    answer = res => {
      res.writeHead(200);
      res.write("first data");
    };
    const start = Date.now();
    expect((await error(catStreamToFs(hash, path))).message).to.equal("Timeout expired");
    expect(Date.now() - start).to.be.at.least(10 * params.IPFS_STALL_TIMEOUT);
    expect(fs.existsSync(path)).to.equal(false);
  }).timeout(5000);

  it("IPFS does not say how much it received: the limit still holds", async () => {
    bytesReceived = () => null;
    answer = res => {
      res.writeHead(200);
      res.write("first data");
    };
    expect((await error(catStreamToFs(hash, path))).message).to.equal("Timeout expired");
  });

  it("looks for the store nodes at the start and again while nothing arrives", async () => {
    answer = res => {
      res.writeHead(200);
      res.write("first data");
    };
    await error(catStreamToFs(hash, path));
    expect(connectStorePeers.callCount).to.be.at.least(2);
  });

  it("waits for an IPFS that restarts, and tries anyway when it stays away", async () => {
    answer = res => res.end("hello");
    let up;
    waitForApi = sinon.stub().returns(new Promise(resolve => (up = resolve)));
    const download = catStreamToFs(hash, path);
    await wait(30);
    expect(requests).to.have.length(0);
    up(false);
    await download;
    sinon.assert.calledWithExactly(waitForApi, params.IPFS_TIMEOUT);
  });

  it("IPFS stops in the middle: an error, not a short file", async () => {
    answer = res => {
      res.writeHead(200);
      res.write("first data");
      setTimeout(() => res.destroy(), 20);
    };
    const e = await error(catStreamToFs(hash, path));
    expect(e).to.be.an("error");
    expect(fs.existsSync(path)).to.equal(false);
    expect(pinned).to.deep.equal([]);
  });

  it("IPFS reports an error after the first data (trailer): an error, not a short file", async () => {
    answer = res => {
      res.writeHead(200, { Trailer: "X-Stream-Error" });
      res.write("first data");
      res.addTrailers({ "X-Stream-Error": "context canceled" });
      res.end();
    };
    const e = await error(catStreamToFs(hash, path));
    expect(e.message).to.include("context canceled");
    expect(fs.existsSync(path)).to.equal(false);
  });

  it("fewer bytes than IPFS announced: an error", async () => {
    answer = res => {
      res.writeHead(200, { "X-Content-Length": "100" });
      res.end("first data");
    };
    const e = await error(catStreamToFs(hash, path));
    expect(e.message).to.include("10 of 100 bytes");
    expect(fs.existsSync(path)).to.equal(false);
  });

  it("an error answer of IPFS is passed on in its own words", async () => {
    answer = res => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ Message: "merkledag: not found", Code: 0, Type: "error" }));
    };
    expect((await error(catStreamToFs(hash, path))).message).to.equal("merkledag: not found");
  });

  it("a file that cannot be written ends the download and closes the request", async () => {
    answer = res => {
      res.writeHead(200);
      res.write("first data");
    };
    const e = await error(catStreamToFs(hash, testDir + "missing-dir/image.tar.xz"));
    expect(e.message).to.include("ENOENT");
    await waitFor(() => requests[0].closed);
  });

  it("refuses a path that is an IPFS path, before any request", async () => {
    const e = await error(catStreamToFs(hash, "/ipfs/Qm"));
    expect(e.message).to.include("Invalid path");
    expect(requests).to.have.length(0);
  });
});
