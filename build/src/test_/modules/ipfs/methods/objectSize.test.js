const proxyquire = require("proxyquire");
const expect = require("chai").expect;
const sinon = require("sinon");

describe("ipfs > methods > objectSize", () => {
  const hash = "QmeV1kwh3333bsnT6YRfdCRrSgUPngKmAhhTa4RrqYOKOK";
  const params = { IPFS_TIMEOUT: 50 };

  function setup(stat) {
    const ensureStorePeers = sinon.stub();
    const waitForApi = sinon.stub().resolves(true);
    const objectSize = proxyquire("modules/ipfs/methods/objectSize", {
      // Only files.stat: Kubo 0.28 removed `object stat`
      "../ipfsSetup": { "@noCallThru": true, files: { stat } },
      "modules/ipfsNode": { "@noCallThru": true, ensureStorePeers, waitForApi },
      params
    });
    return { objectSize, ensureStorePeers, waitForApi };
  }

  it("returns the cumulative size of an object", async () => {
    const stat = sinon.stub().yields(null, { type: "file", size: 12, cumulativeSize: 20 });
    expect(await setup(stat).objectSize(hash)).to.equal(20);
    expect(stat.firstCall.args[0]).to.equal(`/ipfs/${hash}`);
  });

  it("looks for the store nodes without waiting for them", async () => {
    const t = setup(sinon.stub().yields(null, { cumulativeSize: 1 }));
    t.ensureStorePeers.returns(new Promise(() => {}));
    await t.objectSize(hash);
    sinon.assert.calledOnce(t.ensureStorePeers);
  });

  it("IPFS restarts: waits for it, then asks", async () => {
    const stat = sinon.stub().yields(null, { cumulativeSize: 20 });
    const t = setup(stat);
    let up;
    t.waitForApi.returns(new Promise(resolve => (up = resolve)));
    const size = t.objectSize(hash);
    await new Promise(resolve => setTimeout(resolve, 80)); // longer than the limit of one lookup
    sinon.assert.notCalled(stat);
    sinon.assert.notCalled(t.ensureStorePeers);
    up(true);
    expect(await size).to.equal(20);
    sinon.assert.calledWithExactly(t.waitForApi, params.IPFS_TIMEOUT);
  });

  it("an object IPFS does not find ends after the limit", async () => {
    const e = await setup(() => {}).objectSize(hash).then(() => null, e => e);
    expect(e.message).to.equal("Timeout expired");
  });

  it("passes the error of IPFS on", async () => {
    const e = await setup(sinon.stub().yields(Error("no link"))).objectSize(hash).then(() => null, e => e);
    expect(e.message).to.equal("no link");
  });
});
