const expect = require("chai").expect;
const proxyquire = require("proxyquire");

describe("Module: diagnostics/clients", () => {
  const container = (o = {}) => {
    const c = {};
    Object.defineProperty(c, "ip", { value: o.ip === undefined ? "172.33.0.20" : o.ip });
    Object.defineProperty(c, "running", { value: o.running === undefined ? true : o.running });
    if (o.startedAt) c.startedAt = o.startedAt;
    return c;
  };

  function load(routes) {
    const calls = [];
    const answer = (key, timeout) => {
      calls.push({ key, timeout });
      const r = routes[key];
      if (r === undefined) return Promise.reject(Error(`fetch failed: ECONNREFUSED`));
      if (r instanceof Error) return Promise.reject(r);
      if (typeof r === "function") return r();
      return Promise.resolve(r);
    };
    const http = {
      getJson: (url, timeout) => answer(`GET ${url}`, timeout),
      jsonRpc: (url, method, params, timeout) => answer(`RPC ${url} ${method}`, timeout)
    };
    const clients = proxyquire("modules/diagnostics/clients", { "./http": http });
    return { clients, calls };
  }

  it("has one entry per package with the ports read from the package repos", () => {
    const { CLIENTS, getClient } = require("modules/diagnostics/clients");
    const names = CLIENTS.map(c => c.name);
    expect(new Set(names).size).to.equal(names.length);
    expect(getClient("teku.avado.dnp.dappnode.eth")).to.include({ role: "beacon", port: 5051, keymanager: true });
    expect(getClient("nimbus.avado.dnp.dappnode.eth")).to.include({ port: 5052 });
    expect(getClient("lighthouse-holesky.avado.dnp.dappnode.eth")).to.include({ port: 5052, network: "holesky" });
    expect(getClient("prysm-beacon-chain-mainnet.avado.dnp.dappnode.eth")).to.include({ port: 3500, keymanager: false });
    expect(getClient("eth2validator.avado.dnp.dappnode.eth")).to.include({ role: "validator", settingsPath: "/root/settings.json" });
    expect(getClient("avado-dnp-nethermind.public.dappnode.eth")).to.include({ role: "execution", port: 8545 });
    expect(getClient("ethchain-geth.public.dappnode.eth")).to.include({ role: "execution", client: "geth", network: "mainnet", port: 8545, settingsPath: null });
    expect(getClient("holesky-geth.avado.dnp.dappnode.eth")).to.include({ client: "geth", network: "holesky" });
    expect(getClient("goerli-geth.avado.dnp.dappnode.eth")).to.include({ client: "geth", network: "goerli" });
    expect(getClient("ipfs.dnp.dappnode.eth")).to.equal(null);
  });

  it("a beacon node: syncing, version, peers and validators through the monitor", async () => {
    const base = "http://172.33.0.20:5051/eth/v1/node";
    const { clients, calls } = load({
      [`GET ${base}/syncing`]: { data: { head_slot: "12000000", sync_distance: "250", is_syncing: true, is_optimistic: false, el_offline: true } },
      [`GET ${base}/version`]: { data: { version: "teku/v26.9.1/linux-x86_64/-eclipseadoptium-openjdk64bitservervm-java-21" } },
      [`GET ${base}/peer_count`]: { data: { disconnected: "12", connecting: "0", connected: "7", disconnecting: "0" } },
      "GET http://172.33.0.20:9999/keymanager/eth/v1/keystores": { data: [{ validating_pubkey: "0xa" }, { validating_pubkey: "0xb" }] }
    });
    const r = await clients.probeClient(clients.getClient("teku.avado.dnp.dappnode.eth"), container());
    expect(r).to.deep.equal({
      id: "teku.avado.dnp.dappnode.eth",
      role: "beacon",
      client: "teku",
      network: "mainnet",
      api: {
        reachable: true,
        version: "teku/v26.9.1/linux-x86_64/-eclipseadoptium-openjdk64bitservervm-java-21",
        syncing: { isSyncing: true, headSlot: 12000000, syncDistance: 250, isOptimistic: false, elOffline: true },
        peers: 7
      },
      validators: { count: 2 },
      forks: null
    });
    expect(calls.every(c => c.timeout === 4000)).to.equal(true);
  });

  it("a beacon process that died: api unreachable, the keymanager error reported", async () => {
    const errors = [];
    const { clients } = load({});
    const r = await clients.probeClient(clients.getClient("teku.avado.dnp.dappnode.eth"), container(), {
      onError: e => errors.push(e)
    });
    expect(r.api).to.deep.equal({ reachable: false, error: "fetch failed: ECONNREFUSED" });
    expect(r.validators).to.equal(null);
    expect(errors).to.deep.equal(["validators teku.avado.dnp.dappnode.eth: fetch failed: ECONNREFUSED"]);
  });

  it("an execution client: eth_syncing, eth_blockNumber, net_peerCount", async () => {
    const url = "http://172.33.0.30:8545";
    const block = age => ({ number: "0x1000", timestamp: `0x${(Math.floor(Date.now() / 1000) - age).toString(16)}` });
    const routes = {
      [`RPC ${url} eth_syncing`]: { currentBlock: "0x1000", highestBlock: "0x2000", startingBlock: "0x0" },
      [`RPC ${url} eth_getBlockByNumber`]: block(5),
      [`RPC ${url} net_peerCount`]: "0x19",
      [`RPC ${url} web3_clientVersion`]: "Nethermind/v1.30.0"
    };
    let { clients } = load(routes);
    const client = clients.getClient("avado-dnp-nethermind.public.dappnode.eth");
    let r = await clients.probeClient(client, container({ ip: "172.33.0.30" }));
    expect(r.api).to.deep.equal({
      reachable: true,
      version: "Nethermind/v1.30.0",
      syncing: { currentBlock: 4096, highestBlock: 8192, startingBlock: 0, synced: false },
      peers: 25
    });
    expect(r.validators).to.equal(null);

    routes[`RPC ${url} eth_syncing`] = false;
    ({ clients } = load(routes));
    r = await clients.probeClient(client, container({ ip: "172.33.0.30" }));
    expect(r.api.syncing).to.deep.equal({ currentBlock: 4096, highestBlock: 4096, startingBlock: null, synced: true });

    // "not syncing" before it has caught up: the last block is old
    routes[`RPC ${url} eth_getBlockByNumber`] = block(600);
    ({ clients } = load(routes));
    r = await clients.probeClient(client, container({ ip: "172.33.0.30" }));
    expect(r.api.syncing).to.deep.equal({ currentBlock: 4096, highestBlock: null, startingBlock: null, synced: false });
  });

  it("a validator app: reachable when its keymanager answers", async () => {
    const { clients } = load({ "GET http://172.33.0.40:9999/keymanager/eth/v1/keystores": { data: [] } });
    const r = await clients.probeClient(clients.getClient("eth2validator.avado.dnp.dappnode.eth"), container({ ip: "172.33.0.40" }));
    expect(r).to.include({ role: "validator", client: "prysm" });
    expect(r.api).to.deep.equal({ reachable: true });
    expect(r.validators).to.deep.equal({ count: 0 });
  });

  // What a client knows about the next network upgrade (Glamsterdam: "Gloas"
  // in the consensus clients, "Amsterdam" in the execution clients). The
  // answers are the ones of Teku 26.11.1, Nimbus v26.12.0, Prysm v7.4.0,
  // Geth v1.17.11 and Nethermind 2.3.0, recorded on 2026-12-18.
  describe("the forks a client knows", () => {
    const NOT_SCHEDULED = "18446744073709551615";
    const teku = "teku.avado.dnp.dappnode.eth";
    const geth = "ethchain-geth.public.dappnode.eth";
    const beacon = "http://172.33.0.20:5051";
    const rpc = "http://172.33.0.20:8545";
    const spec = (o = {}) => ({
      data: { CONFIG_NAME: "mainnet", DEPOSIT_CHAIN_ID: "1", FULU_FORK_EPOCH: "411392", GLOAS_FORK_EPOCH: NOT_SCHEDULED, ...o }
    });
    const entry = (activationTime, chainId = "0x1") => ({ activationTime, chainId, forkId: "0xc9a5f0de" });
    const beaconRoutes = answer => ({
      [`GET ${beacon}/eth/v1/node/version`]: { data: { version: "teku/v26.11.1" } },
      [`GET ${beacon}/eth/v1/config/spec`]: answer
    });
    const rpcRoutes = answer => ({ [`RPC ${rpc} eth_syncing`]: false, [`RPC ${rpc} eth_config`]: answer });
    const ask = async (name, routes, c = container()) => {
      const { clients, calls } = load(routes);
      const r = await clients.probeClient(clients.getClient(name), c);
      return { forks: r.forks, r, calls, clients };
    };
    const questions = calls => calls.filter(c => /config\/spec|eth_config/.test(c.key)).length;

    it("a consensus client without the fork's date, with it, and one that never heard of the fork", async () => {
      expect((await ask(teku, beaconRoutes(spec()))).forks).to.deep.equal({ chainId: 1, gloasEpoch: null });
      expect((await ask(teku, beaconRoutes(spec({ GLOAS_FORK_EPOCH: "505600" })))).forks).to.deep.equal({ chainId: 1, gloasEpoch: 505600 });
      expect((await ask(teku, beaconRoutes(spec({ GLOAS_FORK_EPOCH: undefined })))).forks).to.deep.equal({ chainId: 1, gloasEpoch: null });
    });

    it("an execution client: the newest fork it knows, wherever its chain is", async () => {
      const newest = async answer => (await ask(geth, rpcRoutes(answer))).forks;
      // Geth v1.17.11 in sync: nothing is planned, only the current fork is there
      expect(await newest({ current: entry(1767747671), next: null, last: null })).to.deep.equal({ chainId: 1, lastForkTime: 1767747671 });
      // ... and at the start of its sync
      expect(await newest({ current: { ...entry(null), chainId: null }, next: entry(1681338455), last: entry(1767747671) })).to.deep.equal({
        chainId: 1,
        lastForkTime: 1767747671
      });
      // Nethermind 2.3.0 at the start of its sync
      expect(await newest({ current: entry(0), next: entry(null), last: entry(1767747671) })).to.deep.equal({ chainId: 1, lastForkTime: 1767747671 });
      // With the fork: before it, and after it
      expect(await newest({ current: entry(1767747671), next: entry(1800974423), last: entry(1800974423) })).to.deep.equal({
        chainId: 1,
        lastForkTime: 1800974423
      });
      expect(await newest({ current: entry(1800974423), next: null, last: null })).to.deep.equal({ chainId: 1, lastForkTime: 1800974423 });
      // Nethermind's source has "no date yet" as the largest number there is
      const noDate = JSON.parse("18446744073709551614");
      expect(await newest({ current: entry(1767747671), next: entry(noDate), last: entry(noDate) })).to.deep.equal({
        chainId: 1,
        lastForkTime: 1767747671
      });
    });

    it("no answer, or one that makes no sense, is null and leaves the rest as it is", async () => {
      for (const answer of [undefined, Error("HTTP 404"), null, {}, { data: {} }, { data: "spec" }, spec({ DEPOSIT_CHAIN_ID: undefined })]) {
        const { forks, r } = await ask(teku, beaconRoutes(answer));
        expect(forks).to.equal(null);
        expect(r.api).to.include({ reachable: true, version: "teku/v26.11.1" });
        expect(r.api.error).to.not.match(/404/);
      }
      for (const answer of [undefined, Error("the method eth_config does not exist/is not available"), null, {}, "0x1", { current: null }, { current: entry(null) }]) {
        expect((await ask(geth, rpcRoutes(answer))).forks).to.equal(null);
      }
    });

    it("is asked once per start of the container", async () => {
      const routes = beaconRoutes(spec());
      const { clients, calls } = load(routes);
      const probe = startedAt => clients.probeClient(clients.getClient(teku), container({ startedAt }));
      await probe("2026-12-18T10:00:00Z");
      const again = await probe("2026-12-18T10:00:00Z");
      expect(again.forks).to.deep.equal({ chainId: 1, gloasEpoch: null });
      expect(questions(calls)).to.equal(1);
      // Its update starts a new container
      routes[`GET ${beacon}/eth/v1/config/spec`] = spec({ GLOAS_FORK_EPOCH: "505600" });
      expect((await probe("2026-12-18T11:00:00Z")).forks).to.deep.equal({ chainId: 1, gloasEpoch: 505600 });
      expect(questions(calls)).to.equal(2);
    });

    it("no answer is asked again the next time", async () => {
      const routes = beaconRoutes(Error("HTTP 503"));
      const { clients } = load(routes);
      const probe = () => clients.probeClient(clients.getClient(teku), container({ startedAt: "2026-12-18T10:00:00Z" }));
      expect((await probe()).forks).to.equal(null);
      routes[`GET ${beacon}/eth/v1/config/spec`] = spec();
      expect((await probe()).forks).to.deep.equal({ chainId: 1, gloasEpoch: null });
    });

    it("a client that can't be reached any more says nothing, an answer of before included", async () => {
      const routes = beaconRoutes(spec());
      const { clients } = load(routes);
      const probe = () => clients.probeClient(clients.getClient(teku), container({ startedAt: "2026-12-18T10:00:00Z" }));
      await probe();
      delete routes[`GET ${beacon}/eth/v1/node/version`];
      const r = await probe();
      expect(r.api.reachable).to.equal(false);
      expect(r.forks).to.equal(null);
    });

    it("a slow answer does not hold up the rest, and counts the next time", async () => {
      let answer;
      const routes = beaconRoutes(() => new Promise(resolve => (answer = resolve)));
      const { clients, calls } = load(routes);
      const probe = () => clients.probeClient(clients.getClient(teku), container({ startedAt: "2026-12-18T10:00:00Z" }));
      const t0 = Date.now();
      const r = await probe();
      expect(Date.now() - t0).to.be.below(1500);
      expect(r.api).to.include({ reachable: true, version: "teku/v26.11.1" });
      expect(r.forks).to.equal(null);
      answer(spec());
      await new Promise(resolve => setTimeout(resolve, 5));
      expect((await probe()).forks).to.deep.equal({ chainId: 1, gloasEpoch: null });
      expect(questions(calls)).to.equal(1);
    });

    it("a stopped client and Prysm's validator app are not asked", async () => {
      const stopped = await ask(geth, rpcRoutes({ current: entry(1767747671) }), container({ running: false }));
      expect(stopped.forks).to.equal(null);
      const validator = await ask("eth2validator.avado.dnp.dappnode.eth", {});
      expect(validator.forks).to.equal(null);
      expect(questions(stopped.calls) + questions(validator.calls)).to.equal(0);
    });
  });

  it("a stopped container is not probed", async () => {
    const { clients, calls } = load({});
    const r = await clients.probeClient(clients.getClient("nimbus.avado.dnp.dappnode.eth"), container({ running: false }));
    expect(r.api).to.deep.equal({ reachable: false, error: "the container is not running" });
    expect(calls).to.have.length(0);
  });
});
