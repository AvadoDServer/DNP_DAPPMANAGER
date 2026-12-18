const axios = require("axios");
const params = require("params");
const db = require("db");
const shell = require("utils/shell");
const logs = require("logs.js")(module);

/**
 * The IPFS core package as a container: its state for the Admin's health
 * check (getIpfsHealth) and the HTTP API helpers resetIpfsData uses once IPFS
 * is started again.
 *
 * The package (AVADO-DNP-ipfs, build/start_ipfs) initialises a new repo by
 * itself when /data/ipfs holds no `migrate3` marker, and applies its config
 * (API and gateway addresses, routing, connection manager, StorageMax,
 * profile) on every start. A new repo has a new peer id, no pins and the
 * default bootstrap list; the DAPPMANAGER pins again what it downloads.
 */

const IPFS_ID = "ipfs.dnp.dappnode.eth";
const CONTAINER = `${params.CONTAINER_CORE_NAME_PREFIX}${IPFS_ID}`;
const DATA_MOUNT = "/data/ipfs";
// The data volume as compose names it: dncore_ipfsdnpdappnodeeth_data. The
// export volume (…_export) never matches.
const DATA_VOLUME_REGEX = /^[a-z0-9]+_ipfsdnpdappnodeeth_data$/;

const HOUR = 60 * 60 * 1000;
const LOG_LINES = 10;
const LOG_LINE_MAX = 300;

const apiUrl = path => `http://${params.IPFS}:${params.IPFS_API_PORT}/api/v0/${path}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * POST to the IPFS HTTP API (kubo only answers POST)
 * @returns {Promise<object>} the parsed answer
 */
async function api(path, timeout = 10 * 1000) {
  const res = await axios.post(apiUrl(path), null, { timeout });
  return res.data;
}

/**
 * Waits until the IPFS API answers `id`, for at most `limitMs`
 * @returns {Promise<boolean>} true once it answered
 */
async function waitForApi(limitMs = 120 * 1000, everyMs = 3000) {
  const until = Date.now() + limitMs;
  for (;;) {
    try {
      const id = await api("id", 5000);
      if (id && id.ID) return true;
    } catch (e) {
      // not up yet
    }
    if (Date.now() + everyMs > until) return false;
    await sleep(everyMs);
  }
}

// db key: the store nodes rpc.ava.do named last
const STORE_PEERS_KEY = "ipfsStorePeers";
const MAX_STORE_PEERS = 10;
// "/ip4/193.77.62.65/tcp/4001/p2p/12D3KooW..."
const PEER_ADDRESS = /^\/(ip4|ip6|dns|dns4|dns6|dnsaddr)\/[\w.:-]+(\/[\w.-]+)*\/p2p\/[1-9A-HJ-NP-Za-km-z]{40,70}$/;

const validPeers = list =>
  (Array.isArray(list) ? list : [])
    .filter(addr => typeof addr === "string" && PEER_ADDRESS.test(addr))
    .slice(0, MAX_STORE_PEERS);

async function rememberedPeers() {
  try {
    return validPeers(await db.get(STORE_PEERS_KEY));
  } catch (e) {
    logs.warn(`ipfsNode: cannot read the store nodes: ${e.message}`);
    return [];
  }
}

/**
 * The AVADO nodes that hold the store's packages: the ones rpc.ava.do named
 * last, or the built-in list while it has not named any.
 * @returns {Promise<string[]>} multiaddresses
 */
async function storePeers() {
  const remembered = await rememberedPeers();
  return remembered.length ? remembered : params.IPFS_STORE_PEERS || [];
}

/**
 * Keeps the store nodes of a store.getUpdates answer (`ipfsHostNodes`) and
 * connects to them when they are new. An empty or unusable list changes
 * nothing. Never throws.
 * @param {string[]} list multiaddresses
 */
async function rememberStorePeers(list) {
  const peers = validPeers(list);
  if (!peers.length) return;
  if (JSON.stringify(peers) === JSON.stringify(await rememberedPeers())) return;
  try {
    await db.set(STORE_PEERS_KEY, peers);
  } catch (e) {
    logs.warn(`ipfsNode: cannot keep the store nodes: ${e.message}`);
    return;
  }
  logs.info(`ipfsNode: store nodes are now ${peers.join(", ")}`);
  nextConnect = 0;
  ensureStorePeers();
}

/**
 * Connects to these nodes, all at once. For one that is connected already
 * IPFS answers right away.
 * @returns {Promise<number>} how many answered
 */
async function connectTo(addrs) {
  const results = await Promise.all(
    addrs.map(async addr => {
      try {
        await api(`swarm/connect?arg=${encodeURIComponent(addr)}`, 20 * 1000);
        return true;
      } catch (e) {
        logs.warn(`ipfsNode: cannot connect to ${addr}: ${errorMessage(e)}`);
        return false;
      }
    })
  );
  return results.filter(Boolean).length;
}

const errorMessage = e => ((e.response || {}).data || {}).Message || e.message;

/**
 * Connects to the AVADO nodes that hold the store's packages (storePeers),
 * and to the built-in ones when none of them answers. Without this IPFS finds
 * them through the DHT only, which can take hours for a fresh hash. Best
 * effort, at most 40 seconds.
 * @returns {Promise<number>} how many answered
 */
async function connectStorePeers() {
  const peers = await storePeers();
  const connected = await connectTo(peers);
  if (connected) return connected;
  return connectTo((params.IPFS_STORE_PEERS || []).filter(addr => !peers.includes(addr)));
}

// No new connectStorePeers from ensureStorePeers before this time (seconds of
// process.uptime, which a clock that is set does not move)
const CONNECT_EVERY = 10;
let nextConnect = 0;
let connecting = false;

/**
 * Makes sure IPFS is connected to the store nodes, in the background: before
 * a download, which does not wait for it. IPFS forgets the connection when it
 * restarts or the line drops, so this is asked often; it does something once
 * in 10 seconds at most.
 */
function ensureStorePeers() {
  if (connecting || process.uptime() < nextConnect) return;
  connecting = true;
  connectStorePeers()
    .catch(e => logs.warn(`ipfsNode: cannot connect to the store nodes: ${e.message}`))
    .then(() => {
      connecting = false;
      nextConnect = process.uptime() + CONNECT_EVERY;
    });
}

/**
 * At DAPPMANAGER start: connects to the store nodes once IPFS answers. After
 * a power cut IPFS can need a few minutes.
 */
async function connectStorePeersAtStart() {
  if (await waitForApi(10 * 60 * 1000)) ensureStorePeers();
}

/**
 * @returns {Promise<number|null>} bytes IPFS has received from other nodes
 * since it started, null when unknown
 */
async function bytesReceived() {
  try {
    const { DataReceived } = await api("bitswap/stat", 5 * 1000);
    return Number.isFinite(DataReceived) ? DataReceived : null;
  } catch (e) {
    return null;
  }
}

/**
 * @returns {Promise<number|null>} peers IPFS is connected to, null when unknown
 */
async function countPeers() {
  try {
    const res = await api("swarm/peers", 10 * 1000);
    return Array.isArray(res && res.Peers) ? res.Peers.length : 0;
  } catch (e) {
    logs.warn(`ipfsNode: cannot list peers: ${e.message}`);
    return null;
  }
}

// Docker's RestartCount, sampled on every readHealth: { at, containerId, restartCount }
let samples = [];
// When readHealth first found no IPFS container (ms), null while there is one.
// An update or a restart of IPFS leaves it absent for a few seconds; the
// Admin only reports it missing once this is old enough.
let missingSince = null;

/**
 * Restarts in the last hour, from the samples of the same container (a new
 * container starts counting at 0 again). 0 until a second sample exists.
 */
function restartsLastHour(containerId, restartCount, now) {
  samples = samples.filter(s => now - s.at <= HOUR);
  samples.push({ at: now, containerId, restartCount });
  const same = samples.filter(s => s.containerId === containerId);
  const oldest = Math.min(...same.map(s => s.restartCount));
  return Math.max(restartCount - oldest, 0);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const logLines = out =>
  String(out || "")
    .split("\n")
    .map(l => l.replace(ANSI, "").trim())
    .filter(Boolean)
    .slice(-LOG_LINES)
    .map(l => (l.length > LOG_LINE_MAX ? `${l.slice(0, LOG_LINE_MAX)}…` : l));

/**
 * The IPFS container's state. Cheap: one `docker inspect`, plus the last log
 * lines only when it is not healthy.
 * @returns {Promise<object>} { exists, running, restarting, restartCount,
 *   restartsLastHour, startedAt, lastLogLines, missingSince }
 *   missingSince: ISO date this process first found no container, null
 *   while there is one
 */
async function readHealth({ now = Date.now() } = {}) {
  let info;
  try {
    const out = await shell(`docker inspect ${CONTAINER}`, { timeout: 30 * 1000 });
    info = (JSON.parse(out) || [])[0];
  } catch (e) {
    if (/no such (object|container)/i.test(`${e.message} ${e.stderr || ""}`)) {
      if (missingSince === null) missingSince = now;
      return {
        exists: false,
        missingSince: new Date(missingSince).toISOString(),
        running: false,
        restarting: false,
        restartCount: 0,
        restartsLastHour: 0,
        startedAt: null,
        lastLogLines: []
      };
    }
    throw e;
  }
  if (!info || !info.State) throw Error("Unexpected docker inspect output");
  missingSince = null;
  const state = info.State;
  const restartCount = Number(info.RestartCount) || 0;
  const restarting = state.Restarting === true || state.Status === "restarting";
  const running = state.Running === true && !restarting;
  const lastHour = restartsLastHour(info.Id, restartCount, now);
  let lastLogLines = [];
  if (restarting || !running || lastHour > 0) {
    try {
      lastLogLines = logLines(
        await shell(`docker logs --tail ${LOG_LINES} ${CONTAINER} 2>&1`, {
          timeout: 30 * 1000
        })
      );
    } catch (e) {
      logs.warn(`ipfsNode: cannot read logs: ${e.message}`);
    }
  }
  return {
    exists: true,
    running,
    restarting,
    restartCount,
    restartsLastHour: lastHour,
    startedAt: state.StartedAt || null,
    lastLogLines,
    missingSince: null
  };
}

// Tests only
function _resetSamples() {
  samples = [];
  missingSince = null;
  nextConnect = 0;
  connecting = false;
}

module.exports = {
  IPFS_ID,
  CONTAINER,
  DATA_MOUNT,
  DATA_VOLUME_REGEX,
  api,
  waitForApi,
  storePeers,
  rememberStorePeers,
  connectStorePeers,
  ensureStorePeers,
  connectStorePeersAtStart,
  countPeers,
  bytesReceived,
  readHealth,
  logLines,
  _resetSamples
};
