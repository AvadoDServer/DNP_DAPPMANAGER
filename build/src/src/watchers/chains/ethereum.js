const Web3 = require("web3");

const MIN_BLOCK_DIFF_SYNC = 60;
// A client answers "not syncing" before it has caught up too (right after its
// start, or while it waits for the consensus client). It is synced only when
// its last block is recent; DAppNode uses the same 3 minutes.
const MAX_BLOCK_AGE = 3 * 60; // seconds

/**
 * Returns a chain data object for an [ethereum] API
 * @param {string} name = "Mainnet"
 * @param {string} api = "http://my.ethchain.dnp.dappnode.eth:8545"
 * @returns {object}
 * - On success: {
 *   syncing: true, {bool}
 *   message: "Blocks synced: 543000 / 654000", {string}
 *   progress: 0.83027522935,
 * }
 * - On error: {
 *   message: "Could not connect to RPC", {string}
 *   error: true {bool},
 * }
 */
async function ethereum({ name, api }) {
  const res = { name };
  try {
    const web3 = new Web3(api);
    const [syncing, block] = await Promise.all([
      web3.eth.isSyncing(),
      web3.eth.getBlock("latest")
    ]);
    const { number, timestamp } = block || { number: 0, timestamp: 0 };
    if (
      syncing &&
      syncing.highestBlock - syncing.currentBlock > MIN_BLOCK_DIFF_SYNC
    ) {
      res.syncing = true;
      if (syncing.warpChunksAmount > 0 && syncing.warpChunksProcessed > 0) {
        res.message = `Syncing snapshot: ${parseSyncing(
          syncing.warpChunksProcessed,
          syncing.warpChunksAmount
        )}`;
        res.progress = syncing.warpChunksProcessed / syncing.warpChunksAmount;
      } else {
        res.message = `Blocks synced: ${parseSyncing(
          syncing.currentBlock,
          syncing.highestBlock
        )}`;
        res.progress = syncing.currentBlock / syncing.highestBlock;
      }
    } else if (Date.now() / 1000 - timestamp > MAX_BLOCK_AGE) {
      res.syncing = true;
      res.message = number
        ? `Waiting for new blocks, the last one is #${number}`
        : "Waiting to start syncing";
    } else {
      res.syncing = false;
      res.message = "Synced #" + number;
    }
  } catch (e) {
    res.message = e.message;
    res.error = true;
  }
  return res;
}

function parseSyncing(current, total) {
  return `${parseHexOrDecimal(current)} / ${parseHexOrDecimal(total)}`;
}

// Current versions of parseInt are able to recognize hex numbers
// and automatically use a radix parameter of 16.
function parseHexOrDecimal(hexOrDecimal) {
  return parseInt(hexOrDecimal);
}

module.exports = ethereum;
