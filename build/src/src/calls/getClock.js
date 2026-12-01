const hostClock = require("modules/hostClock");
const logs = require("logs.js")(module);

/**
 * The box's clock, for the Admin's "The box's clock is off" finding: how far
 * it was off when this boot started, the hardware clock's mode, whether
 * network time has synced and which program keeps the time. Read-only: one
 * short privileged container that reads the journal, /etc/adjtime and which
 * time program runs.
 *
 * Callers share one read; its answer is reused for CACHE_MS (network time
 * may still be setting the clock in the first minutes after a start, so it
 * is not kept for the whole boot). fixClock clears it.
 *
 * @returns {object} result: {
 *   offsetAtBootSeconds: 3120, {number|null} + = the clock was fast
 *   rtcLocal: true, {bool|null} the hardware clock is kept in local time
 *   synced: true, {true|null} network time has set the clock
 *   timeDaemon: "systemd-timesyncd", {string|null} chronyd, systemd-timesyncd, ntpd
 *   readAt: "2026-12-01T10:00:00.000Z"
 * } or null when it could not be read
 */

let CACHE_MS = 5 * 60 * 1000;
let last = null; // { clock, readAt (ms) }
let inFlight = null;

function read() {
  if (!inFlight) {
    inFlight = hostClock
      .readClock()
      .then(clock => (last = { clock, readAt: Date.now() }))
      .finally(() => (inFlight = null));
  }
  return inFlight;
}

const getClock = async () => {
  let reading = last;
  if (!reading || Date.now() - reading.readAt >= CACHE_MS) {
    try {
      reading = await read();
    } catch (e) {
      logs.warn(`Error reading the clock: ${e.message}`);
      return { message: "Could not read the clock", result: null };
    }
  }
  return {
    message: "Read the clock",
    result: reading.clock ? Object.assign({}, reading.clock, { readAt: new Date(reading.readAt).toISOString() }) : null
  };
};

getClock._clear = () => {
  last = null;
};

// Tests only
getClock._reset = ({ cacheMs = 5 * 60 * 1000 } = {}) => {
  last = null;
  inFlight = null;
  CACHE_MS = cacheMs;
};

module.exports = getClock;
