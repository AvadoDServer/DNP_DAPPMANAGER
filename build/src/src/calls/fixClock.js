const hostClock = require("modules/hostClock");
const getClock = require("./getClock");

/**
 * Fixes the box's clock: the hardware clock in UTC, set from the system
 * clock, and chrony to keep the time (see modules/hostClock). The Admin's
 * "Fix the clock" button; nothing changes on a box until its owner clicks
 * it. One fix at a time. Takes seconds, or a few minutes when apt has to
 * download.
 *
 * Throws when network time has not set the clock yet (writing the hardware
 * clock then would keep a wrong time). When chrony can't be installed the
 * hardware clock is still fixed: the result says why (chronyError). An
 * install that was cut off earlier on the box (apt then refuses everything)
 * is finished first (dpkgFinished).
 *
 * @returns {object} result: { rtc: "utc"|"failed", dpkgFinished, chrony:
 *   "already"|"installed"|"failed", chronySynced, chronyError }
 */

let running = null;

const MESSAGES = {
  notSynced:
    "The clock can't be fixed yet: your AVADO has not got the right time from the internet. Check its internet connection and try again in a few minutes.",
  rtcFailed: "Could not set the built-in clock. Nothing else was changed."
};

function messageOf(r) {
  const parts = [r.rtc === "utc" ? "the built-in clock is set correctly" : "the built-in clock could not be set"];
  if (r.dpkgFinished) parts.push("a software install that was cut off earlier was finished");
  if (r.chrony === "installed") parts.push(`chrony keeps the time now${r.chronySynced ? "" : " (it is still getting the time)"}`);
  if (r.chrony === "already") parts.push("chrony already keeps the time");
  if (r.chrony === "failed") parts.push(`chrony could not be installed (${r.chronyError}), so the standard time service keeps the time as before`);
  return `Clock: ${parts.join("; ")}`;
}

const fixClock = async () => {
  if (running) throw Error("The clock is being fixed already. Wait a few minutes and look again.");
  running = hostClock.fixClock();
  try {
    const r = await running;
    if (r.notSynced) throw Error(MESSAGES.notSynced);
    if (r.rtc !== "utc" && r.chrony !== "installed" && r.chrony !== "already") throw Error(MESSAGES.rtcFailed);
    return {
      message: messageOf(r),
      logMessage: true,
      userAction: true,
      result: { rtc: r.rtc, dpkgFinished: Boolean(r.dpkgFinished), chrony: r.chrony, chronySynced: r.chronySynced, chronyError: r.chronyError }
    };
  } finally {
    running = null;
    getClock._clear();
  }
};

fixClock.MESSAGES = MESSAGES;

module.exports = fixClock;
