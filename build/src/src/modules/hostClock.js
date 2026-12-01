const { run } = require("modules/diagnostics/exec");
const { CLOCK_LINES, parseClockOutput } = require("modules/diagnostics/host");
const logs = require("logs.js")(module);

/**
 * The box's clock, and one click to fix it.
 *
 * AVADO OS 1 installs with the hardware clock in local time (installer
 * preseed `clock-setup/utc false`). In that mode nothing writes the right
 * time back to it, so it drifts: the test box's was 52 minutes fast. After
 * every restart the box then runs with the wrong time until network time
 * corrects it, and a clock that starts fast makes Prometheus drop every
 * sample until real time catches up.
 *
 * The fix: the hardware clock in UTC, set from the system clock (only once
 * network time has set it), and chrony, which DAppNode installs on its
 * Ubuntu ISO and staking guides recommend: several time servers, it corrects
 * the clock within seconds after a start (makestep) and Debian's config has
 * rtcsync, so the kernel writes the right time to the hardware clock every
 * 11 minutes (in UTC only). When chrony can't be installed (apt fails), the
 * hardware clock stays fixed and systemd-timesyncd keeps the time as before.
 */

const READ_CONTAINER = "dappmanager-clock-host";
const FIX_CONTAINER = "dappmanager-clock-fix";
let READ_TIMEOUT = 15 * 1000;
// apt-get update and install each get 5 minutes (a slow line)
let FIX_TIMEOUT = 12 * 60 * 1000;

const READ_SCRIPT = [
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  'T=""; command -v timeout >/dev/null 2>&1 && T="timeout -k 1 3"',
  'r() { $T cat "$1" 2>/dev/null; }',
  ...CLOCK_LINES,
  "echo; echo '### end'"
].join("\n");

// Runs in all of PID 1's namespaces (nsenter), i.e. as a program on the
// host itself, so apt, its maintainer scripts and systemctl work as usual.
// Prints NOTSYNCED, or "RTC UTC|FAIL" then "CHRONY ALREADY|INSTALLED
// [SYNCED]|FAIL <why>".
const FIX_SCRIPT = `
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export DEBIAN_FRONTEND=noninteractive
synced=no
[ -e /run/systemd/timesync/synchronized ] && synced=yes
if command -v chronyc >/dev/null 2>&1 && chronyc -n tracking 2>/dev/null | grep -q '^Leap status *: Normal'; then synced=yes; fi
if [ "$synced" != yes ]; then echo NOTSYNCED; exit 0; fi
if timeout 30 hwclock --systohc --utc >/dev/null 2>&1; then echo "RTC UTC"; else echo "RTC FAIL"; fi
if pidof chronyd >/dev/null 2>&1; then echo "CHRONY ALREADY"; exit 0; fi
APT="timeout 300 apt-get -q -y -o DPkg::Lock::Timeout=60 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"
out=$($APT install chrony 2>&1); rc=$?
if [ $rc -ne 0 ]; then
  timeout 300 apt-get -q -o DPkg::Lock::Timeout=60 update >/dev/null 2>&1
  out=$($APT install chrony 2>&1); rc=$?
fi
if [ $rc -ne 0 ]; then
  why=$(printf '%s\\n' "$out" | grep -E '^(E|Err):' | tail -n 1 | cut -c1-200)
  [ -n "$why" ] || why="apt-get exit code $rc"
  echo "CHRONY FAIL $why"
  exit 0
fi
i=0; while [ $i -lt 15 ] && ! pidof chronyd >/dev/null 2>&1; do sleep 1; i=$((i+1)); done
pidof chronyd >/dev/null 2>&1 || { systemctl restart chrony >/dev/null 2>&1; sleep 3; }
pidof chronyd >/dev/null 2>&1 || { echo "CHRONY FAIL installed but not running"; exit 0; }
i=0; while [ $i -lt 30 ]; do
  chronyc -n tracking 2>/dev/null | grep -q '^Leap status *: Normal' && { echo "CHRONY INSTALLED SYNCED"; exit 0; }
  sleep 1; i=$((i+1))
done
echo "CHRONY INSTALLED"
`;

const readArgs = () => [
  "run",
  "--rm",
  "--name",
  READ_CONTAINER,
  "--privileged",
  "--network",
  "none",
  "--pid=host",
  "-v",
  "/:/host",
  "busybox",
  "chroot",
  "/host",
  "sh",
  "-c",
  READ_SCRIPT
];

const fixArgs = () => [
  "run",
  "--rm",
  "--name",
  FIX_CONTAINER,
  "--privileged",
  "--net=host",
  "--pid=host",
  "busybox",
  "nsenter",
  "-t",
  "1",
  "-m",
  "-u",
  "-i",
  "-n",
  "-p",
  "--",
  "/bin/sh",
  "-c",
  FIX_SCRIPT
];

const firstLine = s => (s || "").trim().split("\n")[0];

/**
 * A container left by a DAPPMANAGER that died mid-run is removed and the run
 * tried again, but only for the read: a fix that is still running (apt in
 * the middle of an install) is never killed.
 */
async function runContainer(name, args, timeout, { removeLeftover }) {
  const once = () => run("docker", args, { timeout });
  let res = await once();
  if (res.code !== 0 && /already in use/i.test(res.stderr)) {
    if (!removeLeftover) throw Error("The clock is being fixed already. Wait a few minutes and look again.");
    await run("docker", ["rm", "-f", name], { timeout: 30 * 1000 }).catch(() => null);
    res = await once();
  }
  if (res.code !== 0) throw Error(firstLine(res.stderr) || `exit code ${res.code}`);
  return res.stdout;
}

/**
 * How far the clock was off when this boot started, the hardware clock's
 * mode, whether network time has synced and which program keeps the time
 * (see parseClock in modules/diagnostics/host)
 * @returns {Promise<object|null>}
 */
async function readClock() {
  return parseClockOutput(await runContainer(READ_CONTAINER, readArgs(), READ_TIMEOUT, { removeLeftover: true }));
}

/** The fix script's lines -> what was done */
function parseFixOutput(out) {
  const lines = String(out || "")
    .split("\n")
    .map(l => l.trim());
  if (lines.includes("NOTSYNCED")) return { notSynced: true, rtc: null, chrony: null, chronySynced: false, chronyError: null };
  const rtc = lines.includes("RTC UTC") ? "utc" : lines.includes("RTC FAIL") ? "failed" : null;
  const c = lines.find(l => l.startsWith("CHRONY ")) || "";
  const chrony = /^CHRONY ALREADY/.test(c) ? "already" : /^CHRONY INSTALLED/.test(c) ? "installed" : /^CHRONY FAIL/.test(c) ? "failed" : null;
  return {
    notSynced: false,
    rtc,
    chrony,
    chronySynced: /^CHRONY INSTALLED SYNCED/.test(c),
    chronyError: chrony === "failed" ? c.replace(/^CHRONY FAIL\s*/, "") || "unknown error" : null
  };
}

/**
 * The hardware clock in UTC, set from the system clock, and chrony. Changes
 * nothing unless network time has set the clock.
 * @returns {Promise<{ notSynced, rtc: "utc"|"failed"|null,
 *   chrony: "already"|"installed"|"failed"|null, chronySynced, chronyError }>}
 */
async function fixClock() {
  const result = parseFixOutput(await runContainer(FIX_CONTAINER, fixArgs(), FIX_TIMEOUT, { removeLeftover: false }));
  logs.info(`fixClock: ${JSON.stringify(result)}`);
  return result;
}

module.exports = {
  readClock,
  fixClock,
  READ_SCRIPT,
  FIX_SCRIPT,
  readArgs,
  fixArgs,
  parseFixOutput,
  // Tests only
  _setTimeouts: ({ read, fix } = {}) => {
    if (read) READ_TIMEOUT = read;
    if (fix) FIX_TIMEOUT = fix;
  }
};
