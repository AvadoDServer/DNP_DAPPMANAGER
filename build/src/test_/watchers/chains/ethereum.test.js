const proxyquire = require("proxyquire");
const expect = require("chai").expect;

describe("Watcher: chains/ethereum", () => {
  const now = () => Math.floor(Date.now() / 1000);

  async function run({ syncing = false, number = 24000000, timestamp = now() - 5, block }) {
    const ethereum = proxyquire("watchers/chains/ethereum", {
      web3: class {
        constructor() {
          this.eth = {
            isSyncing: async () => syncing,
            getBlock: async () => (block === undefined ? { number, timestamp } : block)
          };
        }
      }
    });
    return ethereum({ name: "Geth", api: "http://geth:8545" });
  }

  it("not syncing and a block of a moment ago: synced", async () => {
    expect(await run({})).to.deep.equal({ name: "Geth", syncing: false, message: "Synced #24000000" });
  });

  it("not syncing but the last block is old: not synced", async () => {
    const res = await run({ timestamp: now() - 600 });
    expect(res).to.deep.equal({ name: "Geth", syncing: true, message: "Waiting for new blocks, the last one is #24000000" });
  });

  it("not syncing at block 0 (nothing downloaded yet): not synced", async () => {
    const res = await run({ number: 0, timestamp: 0 });
    expect(res).to.deep.equal({ name: "Geth", syncing: true, message: "Waiting to start syncing" });
  });

  it("no latest block at all: not synced", async () => {
    expect((await run({ block: null })).syncing).to.equal(true);
  });

  it("syncing: the blocks it has of all blocks", async () => {
    const res = await run({ syncing: { currentBlock: 500, highestBlock: 1000 }, timestamp: 0 });
    expect(res).to.deep.equal({ name: "Geth", syncing: true, message: "Blocks synced: 500 / 1000", progress: 0.5 });
  });

  it("a syncing answer close to the head with a fresh block: synced", async () => {
    expect((await run({ syncing: { currentBlock: 990, highestBlock: 1000 } })).syncing).to.equal(false);
  });
});
