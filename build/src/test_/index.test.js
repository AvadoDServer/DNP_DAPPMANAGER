const proxyquire = require("proxyquire");
const expect = require("chai").expect;
const sinon = require("sinon");

// index.js with a stand-in for the WAMP connection. The router can restart
// (its own update): the client library then opens a new session and calls
// onopen again
describe("index: the WAMP session", () => {
  const stub = value => {
    value["@noCallThru"] = true;
    return value;
  };
  const tick = () => new Promise(resolve => setTimeout(resolve, 5));

  let connection, options, eventBus, eventBusTag, calls, db, logs, logUserAction, sessions, oldListeners;

  class Session {
    constructor() {
      this.isOpen = true;
      this.published = [];
      this.handlers = {};
      this.subscribed = [];
      sessions.push(this);
    }
    publish(event, args) {
      if (!this.isOpen) throw "session not open";
      this.published.push([event, ...args]);
    }
    async call(event, args, kwargs) {
      if (!this.isOpen) throw "session not open";
      return await this.handlers[event](args, kwargs);
    }
    subscribe(event) {
      this.subscribed.push(event);
    }
  }

  const connect = () => {
    const session = new Session();
    connection.onopen(session, {});
    return session;
  };
  const disconnect = (details = { will_retry: true }) => {
    sessions[sessions.length - 1].isOpen = false;
    connection.onclose("closed", details);
  };
  const reconnect = times => {
    for (let i = 0; i < times; i++) {
      disconnect();
      connect();
    }
    return sessions[sessions.length - 1];
  };
  const listeners = () =>
    Object.keys(eventBusTag).map(tag => `${tag}: ${eventBus.listenerCount(eventBusTag[tag])}`);
  const errors = () => [...logs.error.args, ...logs.warn.args].map(String).filter(l => !/connection closed/.test(l));

  beforeEach(async () => {
    oldListeners = process.listeners("unhandledRejection");
    sessions = [];
    logs = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub() };
    const noLogs = stub(() => logs);
    ({ eventBus, eventBusTag } = proxyquire("../src/eventBus", { "./logs": noLogs }));
    calls = {
      createJWT: sinon.stub(),
      resetIpfsData: { recoverInterruptedReset: async () => {} },
      listPackages: sinon.stub().resolves({ result: ["an app"] }),
      managePorts: sinon.stub().resolves({ message: "Opened", result: "ports" })
    };
    db = stub({ set: sinon.stub().resolves(), get: async () => undefined });
    logUserAction = stub({ log: sinon.stub() });
    const wrapErrors = handler => async (_, kwargs) => JSON.stringify({ success: true, ...(await handler(kwargs)) });
    const watchers = {};
    for (const name of ["chains", "diskUsage", "autoupdate", "certificates", "pushAlerts", "dns", "backup"])
      watchers[`./watchers/${name}`] = stub({});
    const app = { use() {}, listen() {} };
    proxyquire("../src/index", {
      ...watchers,
      autobahn: stub({
        Connection: function(_options) {
          connection = this;
          options = _options;
          this.open = sinon.stub();
        }
      }),
      express: stub(Object.assign(() => app, { static: () => {} })),
      "./eventBus": stub({ eventBus, eventBusTag }),
      "./logs": noLogs,
      "./logUserAction": logUserAction,
      "./registerHandler": stub({
        wrapErrors,
        registerHandler: (session, event, handler) => (session.handlers[event] = wrapErrors(handler))
      }),
      "./db": db,
      "./modules/upnpc": stub({ list: async () => [] }),
      "./modules/ipfsNode": stub({ connectStorePeersAtStart: async () => {} }),
      "./calls": stub(calls),
      "./utils/generateKeys": stub(() => {}),
      "./utils/getInternalIp": stub(async () => "192.168.0.2"),
      "./utils/getExternalIp": stub(async () => "1.2.3.4"),
      "./utils/getVersionData": stub({})
    });
    await tick(); // what index.js does by itself at the start
    db.set.resetHistory();
  });

  afterEach(() => {
    for (const l of process.listeners("unhandledRejection"))
      if (!oldListeners.includes(l)) process.removeListener("unhandledRejection", l);
  });

  const events = [
    ["emitChainData", { chainData: ["chain"] }, ["chainData.dappmanager.dnp.dappnode.eth", ["chain"]]],
    ["emitPackages", undefined, ["packages.dappmanager.dnp.dappnode.eth", ["an app"]]],
    ["emitDirectory", ["pkg"], ["directory.dappmanager.dnp.dappnode.eth", ["pkg"]]],
    ["logUi", { message: "Loading" }, ["log.dappmanager.dnp.dappnode.eth", { message: "Loading" }]],
    ["logUserAction", { event: "x" }, ["logUserAction.dappmanager.dnp.dappnode.eth", { event: "x" }]],
    ["pushNotification", { id: "disk" }, ["pushNotification.dappmanager.dnp.dappnode.eth", { id: "disk" }]]
  ];

  for (const [tag, data, message] of events)
    it(`${tag}: one event is one message, also after 5 reconnects`, async () => {
      connect();
      const session = reconnect(5);
      eventBus.emit(eventBusTag[tag], data);
      await tick();
      expect(session.published).to.deep.equal([message]);
      expect(errors()).to.deep.equal([]);
    });

  it("a reconnect adds no listeners", () => {
    connect();
    const first = listeners();
    reconnect(5);
    expect(listeners()).to.deep.equal(first);
  });

  it("every new session gets all calls and the VPN's user actions", () => {
    const first = connect();
    const last = reconnect(5);
    expect(Object.keys(last.handlers)).to.include("managePorts.dappmanager.dnp.dappnode.eth");
    expect(Object.keys(last.handlers)).to.deep.equal(Object.keys(first.handlers));
    expect(last.subscribed).to.deep.equal(["logUserActionToDappmanager"]);
  });

  it("what a listener does besides publishing happens once after 5 reconnects", async () => {
    connect();
    reconnect(5);
    const callback = sinon.stub();
    eventBus.emit(eventBusTag.call, { callId: "managePorts", kwargs: { action: "open" }, callback });
    eventBus.emit(eventBusTag.pushNotification, { id: "disk" });
    logs.info.resetHistory();
    eventBus.emit(eventBusTag.logUi, { message: "Loading" });
    expect(logs.info.args).to.deep.equal([['{"message":"Loading"}']]);
    await tick();
    sinon.assert.calledOnce(calls.managePorts);
    sinon.assert.calledWith(calls.managePorts, { action: "open" });
    sinon.assert.calledOnce(callback);
    expect(callback.args[0][0]).to.deep.equal({ success: true, message: "Opened", result: "ports" });
    expect(db.set.args).to.deep.equal([["notification.disk", { id: "disk" }]]);
  });

  for (const [when, prepare] of [
    ["before the first session", () => {}],
    ["while the router restarts", () => (connect(), disconnect())],
    ["when the session closed and onclose has not run yet", () => (connect().isOpen = false)]
  ])
    it(`${when}: events are dropped without an error, and the rest of their work is done`, async () => {
      prepare();
      const callback = sinon.stub();
      for (const [tag, data] of events) eventBus.emit(eventBusTag[tag], data);
      eventBus.emit(eventBusTag.call, { callId: "managePorts", kwargs: {}, callback });
      await tick();
      expect(errors()).to.deep.equal([]);
      expect(sessions.flatMap(s => s.published)).to.deep.equal([]);
      sinon.assert.calledOnce(calls.managePorts);
      sinon.assert.calledOnce(callback);
      sinon.assert.calledOnce(db.set);
    });

  it("a call that fails is logged, once", async () => {
    connect();
    calls.managePorts.rejects(Error("no router in the network"));
    eventBus.emit(eventBusTag.call, { callId: "managePorts" });
    eventBus.emit(eventBusTag.call, { callId: "unknown" });
    await tick();
    expect(errors()).to.have.length(2);
  });

  // An install asks for its ports this way and does not wait for them
  it("a port that can't be opened is logged once and leaves no rejected promise behind", async () => {
    connect();
    const rejected = [];
    const onRejected = e => rejected.push(e);
    process.on("unhandledRejection", onRejected);
    const noRouter = async () => {
      throw Error("NOUPNP: No UPnP device available");
    };
    calls.managePorts.callsFake(proxyquire("../src/calls/managePorts", { "modules/upnpc": { open: noRouter, close: noRouter } }));
    const kwargs = { action: "open", ports: [{ number: 30303, type: "TCP" }, { number: 30303, type: "UDP" }] };
    eventBus.emit(eventBusTag.call, { callId: "managePorts", kwargs });
    await tick();
    process.removeListener("unhandledRejection", onRejected);
    expect(rejected).to.deep.equal([]);
    expect(errors()).to.have.length(1);
    expect(errors()[0]).to.include("Could not open ports 30303 TCP, 30303 UDP");
  });

  // The ADMIN tries again after 1.5 s, 2.3 s, 3.4 s... When it is back first,
  // its question for the list of apps fails, and an open page shows no apps
  it("tries again quickly and never gives up", () => {
    const { Connection } = require("autobahn");
    const library = new Connection({ ...options, url: "ws://localhost:1/ws" });
    library._retry = true; // open() sets it
    let time = 0, longest = 0;
    for (let i = 0; i < 2000; i++) {
      const { delay, will_retry } = library._autoreconnect_advance();
      expect(will_retry).to.equal(true);
      if (time < 5) expect(delay).to.be.below(1.2);
      longest = Math.max(longest, delay);
      time += delay;
    }
    expect(longest).to.be.at.most(30);
    expect(time).to.be.above(2000 * 5); // and it does not end up in a busy loop
  });

  it("the log has one line for a closed connection, not one per try", () => {
    connect();
    for (let i = 0; i < 50; i++) connection.onclose("lost", { will_retry: true });
    sinon.assert.calledOnce(logs.warn);
  });

  describe("the client library stops trying", () => {
    let clock;
    beforeEach(() => (clock = sinon.useFakeTimers()));
    afterEach(() => clock.restore());

    // It does after a goodbye of the router
    it("the connection is opened again", () => {
      connect();
      connection.open.resetHistory();
      disconnect({ will_retry: false });
      sinon.assert.notCalled(connection.open);
      clock.tick(60 * 1000);
      sinon.assert.calledOnce(connection.open);
    });

    it("not when the library tries again by itself", () => {
      connect();
      connection.open.resetHistory();
      disconnect({ will_retry: true });
      clock.tick(60 * 1000);
      sinon.assert.notCalled(connection.open);
    });
  });
});
