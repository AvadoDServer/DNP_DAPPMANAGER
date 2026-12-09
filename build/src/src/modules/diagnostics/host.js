const { run } = require("./exec");
const { scrub } = require("./scrub");

/**
 * The box itself (uptime, memory, disk, temperatures, kernel log) and its
 * network interfaces, read in ONE privileged busybox run that chroots into
 * the host, the pattern rebootHost and getInternalIp use. Read-only: the
 * script only reads /proc, /sys, /etc and the saved crash dumps and runs
 * date, df, ip, dmesg, journalctl, lvs and smartctl (read-only: -i -H -A).
 *
 * Each section starts with a "### <name>" line (after an empty line, as a
 * file such as /etc/os-release may not end with a newline); parseHostOutput
 * splits them. Every read runs under `timeout 3` (coreutils on the host;
 * without it, unguarded; the first journal read gets 6 s, see prevend), so
 * a hung NVMe sensor or df only empties its own
 * section. The most useful sections come first and sensors last: when the
 * whole run hits HOST_TIMEOUT, the sections printed so far are still parsed
 * and the container (named, so it can be found) is removed.
 */

let HOST_TIMEOUT = 15 * 1000;
const HOST_CONTAINER = "dappmanager-diag-host";

// The lines of a saved crash dump that say what happened (an EFI dump part
// starts with "Panic#2 Part1" or "Oops#1 Part1"). grep -E, in single quotes.
const CRASH_DUMP_LINES =
  "Panic#|Oops#|Kernel panic|BUG:|Oops:|RIP:|general protection|watchdog|Hardware Error|Machine check|NMI";

// How far the clock was off when this boot started: every journal entry
// has the wall clock and the time since boot, so the first entry of the
// boot (before network time set the clock) and the last one differ by the
// step. A clock that started fast makes Prometheus drop every sample until
// real time catches up. Also the hardware clock's mode (/etc/adjtime: UTC
// or LOCAL) and whether network time has synced.
const CLOCK_LINES = [
  "echo; echo '### clockfirst'; { $T journalctl -b 0 -q -o json --output-fields=_BOOT_ID --no-pager 2>/dev/null; } | head -n 1",
  "echo; echo '### clocklast'; $T journalctl -b 0 -q -o json --output-fields=_BOOT_ID --no-pager -n 1 2>/dev/null",
  "echo; echo '### clockrtc'; r /etc/adjtime",
  // synced: systemd-timesyncd leaves a file, chrony says "Leap status : Normal"
  "echo; echo '### clocksync'; for f in /run/systemd/timesync/synchronized; do [ -e \"$f\" ] && echo synced; done; $T chronyc -n tracking 2>/dev/null | grep -q '^Leap status *: Normal' && echo synced",
  // Which program keeps the time (chronyd, systemd-timesyncd or ntpd)
  "echo; echo '### clockdaemon'; for d in chronyd systemd-timesyncd ntpd; do pidof $d >/dev/null 2>&1 && echo $d; done",
  // Packages an install cut off by a power cut left half-done (unpacked,
  // half-configured, ...). Fix the clock finishes them first, and finishing
  // containerd or Docker restarts every app on the box.
  "echo; echo '### clockdpkg'; $T dpkg-query -W -f='${db:Status-Abbrev} ${Package}\\n' 2>/dev/null | awk 'substr($1, 2, 1) ~ /[HUFWt]/ { print $2 }'"
];

// Finishing one of these restarts Docker, and with it every app
const RESTARTS_APPS = /^(containerd|containerd\.io|docker\.io|docker-ce|runc)(:.*)?$/;

const HOST_SCRIPT = [
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  'T=""; TJ=""; command -v timeout >/dev/null 2>&1 && T="timeout -k 1 3" && TJ="timeout -k 1 6"',
  'r() { $T cat "$1" 2>/dev/null; }',
  "echo; echo '### uptime'; r /proc/uptime",
  // dmesg -T prints the host's local time: its UTC offset dates the lines
  "echo; echo '### tz'; $T date +%z",
  "echo; echo '### loadavg'; r /proc/loadavg",
  "echo; echo '### cores'; $T grep -c '^processor' /proc/cpuinfo",
  "echo; echo '### meminfo'; r /proc/meminfo",
  "echo; echo '### os'; r /etc/os-release",
  "echo; echo '### kernel'; $T uname -r",
  "echo; echo '### dmesg'; { $T dmesg -T 2>/dev/null || $T dmesg 2>/dev/null; } | tail -n 400",
  "echo; echo '### links'; $T ip -o link",
  "echo; echo '### addrs'; $T ip -o -4 addr",
  "echo; echo '### routes'; $T ip route",
  // name operstate carrier wireless|-   (carrier cannot be read while the
  // interface is down: empty)
  "echo; echo '### netstate'; for n in /sys/class/net/*; do b=${n##*/}; w=-; [ -d \"$n/wireless\" ] && w=wireless; echo \"$b $(r $n/operstate) $(r $n/carrier) $w\"; done",
  "echo; echo '### df'; $T df -kP /",
  // The boot before this one, from the persistent journal (AVADO OS keeps
  // it): when it started, its last lines (a proper shutdown ends with
  // "Journal stopped") and its last kernel lines. Empty without a journal
  // of an earlier boot. The first read finds the boot in a journal of a few
  // hundred MB that is not in memory yet and can take more than 3 s on a
  // busy box (seen on a customer box: no start time), so it gets 6 s and
  // reads what matters most, how the boot ended; the reads after it are fast.
  "echo; echo '### prevend'; $TJ journalctl -b -1 -q -o short-iso --no-pager -n 3 2>/dev/null",
  "echo; echo '### prevstart'; { $T journalctl -b -1 -q -o short-iso --no-pager 2>/dev/null; } | head -n 1",
  "echo; echo '### prevkernel'; $T journalctl -k -b -1 -q -o short-iso --no-pager -n 300 2>/dev/null",
  // Crash dumps the kernel saved (EFI pstore; systemd-pstore moves them to
  // /var/lib/systemd/pstore at boot): "<mtime> <path>", the newest 5, and the
  // crash lines of the newest
  "echo; echo '### crashdumps'; for f in /sys/fs/pstore/* /var/lib/systemd/pstore/*/*; do [ -f \"$f\" ] && echo \"$($T stat -c %Y \"$f\" 2>/dev/null) $f\"; done | sort -n | tail -n 5",
  `echo; echo '### crashlast'; for f in $(ls -t /sys/fs/pstore/* /var/lib/systemd/pstore/*/* 2>/dev/null | head -n 1); do $T grep -aE '${CRASH_DUMP_LINES}' "$f" | head -n 15; done`,
  // NVMe drives: "<controller> <TAB> model <TAB> firmware <TAB> state" from
  // /sys (state "live" while it works), the power-saving limit (APST, 0 =
  // off) and each drive's own health record (smartctl, which AVADO OS has
  // installed since October 2023; "@@ <controller>" then its JSON, or
  // "@@ <controller> missing"). The serial number is dropped when parsed.
  "echo; echo '### nvme'; for c in /sys/class/nvme/nvme*; do [ -d \"$c\" ] || continue; printf '%s\\t%s\\t%s\\t%s\\n' \"${c##*/}\" \"$(r $c/model)\" \"$(r $c/firmware_rev)\" \"$(r $c/state)\"; done",
  "echo; echo '### nvmeapst'; r /sys/module/nvme_core/parameters/default_ps_max_latency_us",
  "echo; echo '### smart'; for c in /sys/class/nvme/nvme*; do n=${c##*/}; [ -c \"/dev/$n\" ] || continue; command -v smartctl >/dev/null 2>&1 || { echo \"@@ $n missing\"; continue; }; echo \"@@ $n\"; $T smartctl -j -i -H -A \"/dev/$n\" 2>/dev/null; done",
  ...CLOCK_LINES,
  // The system disk's layout: AVADO OS puts it on LVM, by default one
  // volume across both drives (either failing stops the box).
  // "lv|vg|segtype|devices" per segment
  "echo; echo '### lvm'; $T lvs --noheadings --separator '|' -o lv_name,vg_name,segtype,devices 2>/dev/null",
  // hwmon-name <TAB> label <TAB> millidegrees
  "echo; echo '### hwmon'; for h in /sys/class/hwmon/hwmon*; do [ -d \"$h\" ] || continue; nm=$(r $h/name); for t in $h/temp*_input; do [ -f \"$t\" ] || continue; l=${t%_input}_label; printf '%s\\t%s\\t%s\\n' \"$nm\" \"$(r $l)\" \"$(r $t)\"; done; done",
  "echo; echo '### end'"
].join("\n");

const hostCommandArgs = () => [
  "run",
  "--rm",
  "--name",
  HOST_CONTAINER,
  "--privileged",
  "--net=host",
  "--pid=host",
  "-v",
  "/:/host",
  "busybox",
  "chroot",
  "/host",
  "sh",
  "-c",
  HOST_SCRIPT
];

const removeHostContainer = () =>
  run("docker", ["rm", "-f", HOST_CONTAINER], { timeout: HOST_TIMEOUT }).catch(() => null);

const firstLine = s => (s || "").trim().split("\n")[0];

async function runOnce() {
  let res;
  try {
    res = await run("docker", hostCommandArgs(), { timeout: HOST_TIMEOUT });
  } catch (e) {
    if (!e.timedOut) throw e;
    // Killing the docker CLI does not stop the container. Not awaited: a read
    // stuck in the kernel (a hung NVMe) can keep `docker rm -f` waiting too,
    // and the sections already read must come back now.
    removeHostContainer();
    if (!/^### /m.test(e.stdout || "")) throw e;
    return { output: e.stdout, error: `${e.message}, kept the sections read until then` };
  }
  if (res.code !== 0) {
    const err = Error(firstLine(res.stderr) || `exit code ${res.code}`);
    err.conflict = /already in use/i.test(res.stderr);
    throw err;
  }
  return { output: res.stdout, error: null };
}

let inFlight = null;

/**
 * Runs the host script: one run at a time per process, concurrent callers
 * share it
 * @returns {Promise<{ output: string, error: string|null }>} error: why the
 *   output is partial (timed out), null when complete
 */
function runHostScript() {
  if (!inFlight) {
    inFlight = (async () => {
      try {
        return await runOnce();
      } catch (e) {
        // A container left by a DAPPMANAGER that died mid-run
        if (!e.conflict) throw e;
        await removeHostContainer();
        return runOnce();
      }
    })().finally(() => (inFlight = null));
  }
  return inFlight;
}

/** "### name" sections -> { name: [lines] }, every line scrubbed */
function splitSections(out) {
  const sections = {};
  let current = null;
  for (const line of String(out || "").split("\n")) {
    const m = line.match(/^### (\S+)\s*$/);
    if (m) {
      current = m[1];
      sections[current] = [];
    } else if (current) {
      sections[current].push(scrub(line));
    }
  }
  return sections;
}

const lines = (sections, name) => (sections[name] || []).filter(l => l.trim() !== "");
const round1 = n => Math.round(n * 10) / 10;
const num = s => {
  if (s === null || s === undefined || String(s).trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

function parseMeminfo(ls) {
  const kb = {};
  for (const l of ls) {
    const m = l.match(/^(\w+):\s+(\d+)/);
    if (m) kb[m[1]] = Number(m[2]);
  }
  const mb = k => (Number.isFinite(kb[k]) ? Math.round(kb[k] / 1024) : null);
  const swapTotal = mb("SwapTotal");
  const swapFree = mb("SwapFree");
  return {
    memTotalMB: mb("MemTotal"),
    memAvailableMB: mb("MemAvailable"),
    swapTotalMB: swapTotal,
    swapUsedMB: swapTotal !== null && swapFree !== null ? swapTotal - swapFree : null
  };
}

function parseOs(ls) {
  for (const l of ls) {
    const m = l.match(/^PRETTY_NAME=(.*)$/);
    if (m) return m[1].replace(/^["']|["']$/g, "");
  }
  return null;
}

// Filesystem 1024-blocks Used Available Capacity Mounted on
function parseDf(ls) {
  const row = ls.find(l => /\s\/\s*$/.test(l)) || ls[1];
  if (!row) return null;
  const f = row.trim().split(/\s+/);
  const gb = kb => (Number.isFinite(Number(kb)) ? round1(Number(kb) / 1024 / 1024) : null);
  return { totalGB: gb(f[1]), usedGB: gb(f[2]), availableGB: gb(f[3]) };
}

function parseTemperatures(ls) {
  const temps = [];
  for (const l of ls) {
    const [name, label, milli] = l.split("\t");
    const c = num((milli || "").trim());
    // A sensor that reads 0 (unwired acpitz) or an absurd value is no reading
    if (c === null || c <= 0 || c > 150 * 1000) continue;
    const n = [name, label].map(s => (s || "").trim()).filter(Boolean).join(" ");
    temps.push({ name: n || "sensor", celsius: round1(c / 1000) });
  }
  return temps;
}

const DMESG = {
  oom: /Out of memory|oom-kill|Killed process/,
  hardware: /I\/O error|nvme.*(timeout|reset controller|failed|abort)|ata\d.*(error|failed command)|EXT4-fs error|Machine Check|Hardware Error|critical temperature|thermal.*(critical|shutdown)/i,
  // Boot messages that name the same words but report no fault
  hardwareNot: /Thermal monitoring|thermal_sys|mce: CPU supports|Shutdown timeout set to/i,
  // "wlan" plus the predictable names Debian gives Wi-Fi (wlp3s0, wlx…)
  network: /link (is )?(down|up)|carrier|NETDEV WATCHDOG|\bwl\w*.*(disconnect|deauth)/i,
  // An empty SATA port, and Docker's own interfaces that go up and down with
  // every container
  networkNot: /SATA link|docker|veth|br-/i,
  // The network card stopped sending: one line is enough to matter
  // (r8169/most drivers, igc/igb/e1000e)
  nic: /NETDEV WATCHDOG|transmit queue \d+ timed out|Detected Hardware Unit Hang|Detected Tx Unit Hang|Reset adapter unexpectedly/i,
  // The kernel crashed or saw a freeze
  crash: /Kernel panic|\bBUG:|\bOops\b|general protection fault|soft lockup|hard LOCKUP|blocked for more than \d+ seconds|watchdog: BUG/i,
  // ... but a program that crashed is not the kernel ("traps: zerotier-one[1503]
  // general protection fault ip:… in ld-musl…", "segfault at")
  crashNot: /\btraps: |segfault at/,
  // Docker's interfaces coming and going: not what the box was doing
  noise: /veth|\bbr-\w+|docker\d|promiscuous mode|entered (blocking|forwarding|disabled) state|IPv6: ADDRCONF/i
};
// Every link comes up once while the box boots: not a flapping network
const BOOT_QUIET_MS = 180 * 1000;
// ... and goes down once while it shuts down
const SHUTDOWN_QUIET_MS = 60 * 1000;
// The journal's last words on a proper shutdown or reboot
const CLEAN_END = /systemd-journald\[\d+\]: Journal stopped|systemd-shutdown\[1\]:/;

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/**
 * The time of a `dmesg -T` line ("[Mon Oct 13 22:01:02 2026] …", the host's
 * local time) in ms, with the host's UTC offset ("+0200"); null when either
 * is unknown
 */
function dmesgTime(line, tz) {
  const m = line.match(/^\[\w{3} (\w{3})\s+(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4})\]/);
  const z = String(tz || "").trim().match(/^([+-])(\d\d)(\d\d)$/);
  if (!m || !z || MONTHS[m[1]] === undefined) return null;
  const offsetMin = (z[1] === "-" ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3]));
  return Date.UTC(Number(m[6]), MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) - offsetMin * 60 * 1000;
}

/**
 * @param {string[]} ls dmesg -T lines
 * @param {object} context { tz: "+0200", bootMs } network lines from the
 *   first 3 minutes after boot are left out
 */
function parseDmesg(ls, { tz = null, bootMs = null } = {}) {
  const afterBoot = l => {
    const t = dmesgTime(l, tz);
    return t === null || bootMs === null || t >= bootMs + BOOT_QUIET_MS;
  };
  return classifyKernel(ls, afterBoot);
}

const last10 = list => list.slice(-10);

/**
 * Kernel lines by kind, the last 10 of each
 * @param {string[]} ls kernel lines
 * @param {function} settled false for a line whose link changes are part of
 *   a boot or a shutdown
 */
function classifyKernel(ls, settled) {
  return {
    oom: last10(ls.filter(l => DMESG.oom.test(l))),
    hardware: last10(ls.filter(l => DMESG.hardware.test(l) && !DMESG.hardwareNot.test(l))),
    network: last10(ls.filter(l => DMESG.network.test(l) && !DMESG.networkNot.test(l) && settled(l))),
    nic: last10(ls.filter(l => DMESG.nic.test(l)))
  };
}

/**
 * The time of a `journalctl -o short-iso` line ("2026-10-20T22:34:36+0200
 * AVADO kernel: …"; systemd 250 and newer write "+02:00") in ms, or null
 */
function journalTime(line) {
  const m = String(line || "").match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?([+-]\d\d):?(\d\d)\s/);
  if (!m) return null;
  const t = Date.parse(`${m[1]}${m[2]}:${m[3]}`);
  return Number.isFinite(t) ? t : null;
}

// The kernel's first line of every boot
const KERNEL_FIRST_LINE = / kernel: Linux version /;

const isoOrNull = t => (t === null ? null : new Date(t).toISOString());

/**
 * The boot before this one, from the journal: did it end with a proper
 * shutdown, and what did the kernel say before it ended. Null when the
 * journal has no earlier boot.
 * @returns {object|null} { startedAt, endedAt (its last journal line; after
 *   a power cut the journal may miss up to its last 5 minutes),
 *   cleanShutdown (true, false, or null when unknown), oom, hardware,
 *   network, nic, crash (kernel lines, last 10 each), lastLines (its last 15
 *   kernel lines without Docker's interface noise) }
 */
function parsePreviousBoot(sections) {
  const end = lines(sections, "prevend");
  const kernel = lines(sections, "prevkernel");
  if (!end.length && !kernel.length) return null;
  // Without its first line (the read timed out), the kernel's first line of
  // that boot, when the last 300 kernel lines reach back that far
  const startMs =
    journalTime(lines(sections, "prevstart")[0]) ||
    (kernel.length && KERNEL_FIRST_LINE.test(kernel[0]) ? journalTime(kernel[0]) : null);
  const endMs = journalTime(end[end.length - 1]) || journalTime(kernel[kernel.length - 1]);
  const cleanShutdown = end.length ? end.some(l => CLEAN_END.test(l)) : null;
  const settled = l => {
    const t = journalTime(l);
    if (t === null) return true;
    if (startMs !== null && t < startMs + BOOT_QUIET_MS) return false;
    return !(cleanShutdown && endMs !== null && t > endMs - SHUTDOWN_QUIET_MS);
  };
  return Object.assign(
    { startedAt: isoOrNull(startMs), endedAt: isoOrNull(endMs), cleanShutdown },
    classifyKernel(kernel, settled),
    {
      crash: last10(kernel.filter(l => DMESG.crash.test(l) && !DMESG.crashNot.test(l))),
      lastLines: kernel.filter(l => !DMESG.noise.test(l)).slice(-15)
    }
  );
}

/**
 * Crash dumps the kernel saved: null when there are none
 * @returns {object|null} { files: [{ savedAt, file }] oldest first, the
 *   newest 5; lastLines: the crash lines of the newest, up to 15 }
 */
function parseCrashDumps(sections) {
  const files = [];
  for (const l of lines(sections, "crashdumps")) {
    const m = l.trim().match(/^(?:(\d+)\s+)?(\/\S+)$/);
    if (!m) continue;
    files.push({ savedAt: m[1] ? new Date(Number(m[1]) * 1000).toISOString() : null, file: m[2] });
  }
  if (!files.length) return null;
  return { files, lastLines: lines(sections, "crashlast").slice(0, 15) };
}

// smartctl's NVMe health record, the parts that say whether the drive is
// failing. Never the serial number.
function parseSmartJson(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    return { smart: null, smartError: text.trim() ? "unreadable smartctl output" : "smartctl gave no answer" };
  }
  const h = j && j.nvme_smart_health_information_log;
  if (!h || typeof h !== "object") {
    const messages = ((j && j.smartctl && j.smartctl.messages) || []).map(m => m && m.string).filter(Boolean);
    return { smart: null, smartError: messages.join("; ") || "no health record" };
  }
  const n = v => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    smart: {
      passed: j.smart_status && typeof j.smart_status.passed === "boolean" ? j.smart_status.passed : null,
      criticalWarning: n(h.critical_warning),
      temperature: n(h.temperature),
      availableSpare: n(h.available_spare),
      spareThreshold: n(h.available_spare_threshold),
      percentUsed: n(h.percentage_used),
      mediaErrors: n(h.media_errors),
      errorLogEntries: n(h.num_err_log_entries),
      unsafeShutdowns: n(h.unsafe_shutdowns),
      powerOnHours: n(h.power_on_hours),
      // a data unit is 1000 blocks of 512 bytes
      writtenTB: n(h.data_units_written) === null ? null : Math.round((h.data_units_written * 512000) / 1e10) / 100,
      warningTempMinutes: n(h.warning_temp_time),
      criticalTempMinutes: n(h.critical_comp_time)
    },
    smartError: null,
    capacityBytes: n(j.nvme_total_capacity) || n(j.user_capacity && j.user_capacity.bytes),
    model: typeof j.model_name === "string" ? j.model_name : null,
    firmware: typeof j.firmware_version === "string" ? j.firmware_version : null
  };
}

/**
 * The NVMe drives: what /sys says and each one's health record. null
 * without any NVMe drive (or when the run was cut short before it).
 * @returns {object|null} { apstMaxLatencyUs (0 = power saving off), drives:
 *   [{ name, model, firmware, state, capacityBytes, smart, smartError }] }
 */
function parseNvme(sections) {
  const drives = [];
  for (const l of lines(sections, "nvme")) {
    const [name, model, firmware, state] = l.split("\t").map(v => (v || "").trim());
    if (!/^nvme\d+$/.test(name)) continue;
    drives.push({ name, model: model || null, firmware: firmware || null, state: state || null, capacityBytes: null, smart: null, smartError: "not read" });
  }
  if (!drives.length) return null;
  const chunks = {};
  let current = null;
  for (const l of sections.smart || []) {
    const m = l.match(/^@@ (nvme\d+)( missing)?\s*$/);
    if (m) {
      current = m[1];
      chunks[current] = m[2] ? null : [];
      continue;
    }
    if (current && chunks[current]) chunks[current].push(l);
  }
  for (const d of drives) {
    if (!(d.name in chunks)) continue;
    if (chunks[d.name] === null) {
      d.smartError = "smartctl is not installed";
      continue;
    }
    const r = parseSmartJson(chunks[d.name].join("\n"));
    d.smart = r.smart;
    d.smartError = r.smartError;
    if (r.capacityBytes) d.capacityBytes = r.capacityBytes;
    if (!d.model && r.model) d.model = r.model;
    if (!d.firmware && r.firmware) d.firmware = r.firmware;
  }
  return { apstMaxLatencyUs: num((lines(sections, "nvmeapst")[0] || "").trim()), drives };
}

/**
 * The LVM volumes and the devices under them: [{ lv, vg, segtype, devices }]
 * ("linear" over two drives: either failing stops the box), or null
 */
function parseLvm(ls) {
  const byLv = new Map();
  for (const l of ls) {
    const [lv, vg, segtype, devices] = l.split("|").map(v => (v || "").trim());
    if (!lv || !vg) continue;
    const key = `${vg}/${lv}`;
    const entry = byLv.get(key) || { lv, vg, segtype: segtype || null, devices: [] };
    for (const d of (devices || "").split(",")) {
      const dev = d.replace(/\(\d+\)$/, "").trim();
      if (dev && !entry.devices.includes(dev)) entry.devices.push(dev);
    }
    byLv.set(key, entry);
  }
  return byLv.size ? [...byLv.values()] : null;
}

// The boot time a journal entry implies (wall clock minus time since boot),
// in µs, or null
function bootClockUs(line) {
  try {
    const j = JSON.parse(line);
    const real = Number(j.__REALTIME_TIMESTAMP);
    const mono = Number(j.__MONOTONIC_TIMESTAMP);
    return Number.isFinite(real) && Number.isFinite(mono) && real > 0 ? real - mono : null;
  } catch (e) {
    return null;
  }
}

/**
 * The box's clock: how far it was off when this boot started (seconds,
 * positive = fast; 0 when it was never stepped), the hardware clock's mode
 * and whether network time has synced.
 * @returns {object|null} { offsetAtBootSeconds, rtcLocal (true|false|null),
 *   synced (true, or null when unknown), timeDaemon ("chronyd",
 *   "systemd-timesyncd", "ntpd" or null) }, null when nothing was read
 */
function parseClock(sections) {
  const first = bootClockUs(lines(sections, "clockfirst")[0]);
  const last = bootClockUs(lines(sections, "clocklast")[0]);
  const rtc = lines(sections, "clockrtc")[2];
  const synced = lines(sections, "clocksync").some(l => l.trim() === "synced");
  const daemon = lines(sections, "clockdaemon").length;
  if (first === null && last === null && rtc === undefined && !synced && !daemon) return null;
  const unfinishedInstall = lines(sections, "clockdpkg")
    .map(l => l.trim())
    .filter(Boolean);
  return {
    offsetAtBootSeconds: first !== null && last !== null ? Math.round((first - last) / 1e6) : null,
    rtcLocal: rtc === undefined ? null : /^\s*LOCAL\s*$/.test(rtc),
    synced: synced || null,
    timeDaemon: (lines(sections, "clockdaemon")[0] || "").trim() || null,
    unfinishedInstall,
    restartsApps: unfinishedInstall.some(p => RESTARTS_APPS.test(p))
  };
}

// Private, shared, link-local and loopback ranges; any other IPv4 address on
// an interface is the box's public address and is not returned
const PRIVATE_IPV4 = [
  [10, 0, 8],
  [172, 16, 12],
  [192, 168, 16],
  [100, 64, 10],
  [169, 254, 16],
  [127, 0, 8]
];

function isPrivateIpv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const value = ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
  return PRIVATE_IPV4.some(([a, b, bits]) => {
    const base = ((a << 24) >>> 0) + (b << 16);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((base & mask) >>> 0);
  });
}

const maskPublic = ip => (isPrivateIpv4(ip) ? ip : "<public>");

// Interfaces that are not a way out of the box
const VIRTUAL_IFACE = /^(lo|veth.*|docker\d*|br-.*)$/;

function parseInterfaces(sections) {
  const state = {};
  for (const l of lines(sections, "netstate")) {
    const f = l.trim().split(/\s+/);
    // "eth0 up 1 -", "eth1 down  -" (carrier unreadable while down)
    const name = f[0];
    const wireless = f[f.length - 1] === "wireless";
    const operstate = f.length >= 3 ? f[1] : null;
    const carrier = f.length >= 4 ? f[2] : null;
    state[name] = { operstate, carrier, wireless };
  }
  const ipv4 = {};
  for (const l of lines(sections, "addrs")) {
    // 2: eth0    inet 192.168.1.5/24 brd 192.168.1.255 scope global dynamic eth0\       valid_lft ...
    const m = l.match(/^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)/);
    if (m) (ipv4[m[1]] = ipv4[m[1]] || []).push(m[2]);
  }
  const interfaces = [];
  const seen = new Set();
  for (const l of lines(sections, "links")) {
    // 2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 ... state UP ...
    const m = l.match(/^\d+:\s+([^:@\s]+)(?:@\S+)?:\s+<([^>]*)>/);
    if (!m) continue;
    const name = m[1];
    if (VIRTUAL_IFACE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const flags = m[2].split(",");
    const s = state[name] || {};
    const wifi = s.wireless || /^wl/.test(name);
    const type = wifi ? "wifi" : /^(eth|en)/.test(name) ? "ethernet" : "other";
    const up = s.operstate ? s.operstate === "up" : flags.includes("UP") && flags.includes("LOWER_UP");
    // carrier: "1" link, "0" no link; unreadable (interface down) counts as no link
    const carrier = s.carrier !== null && s.carrier !== undefined ? s.carrier === "1" : flags.includes("LOWER_UP");
    // The kernel's idle tunnel devices (sit0, gre0, tunl0, bond0…): down,
    // no address, nothing to say
    if (type === "other" && !up && !(ipv4[name] || []).length) continue;
    interfaces.push({ name, type, up, carrier, ipv4: (ipv4[name] || []).map(maskPublic) });
  }
  return interfaces;
}

function parseDefaultRoute(ls) {
  let best = null;
  for (const l of ls) {
    if (!/^default\s/.test(l)) continue;
    const dev = l.match(/\bdev\s+(\S+)/);
    const via = l.match(/\bvia\s+(\S+)/);
    const metric = l.match(/\bmetric\s+(\d+)/);
    const route = {
      interface: dev ? dev[1] : null,
      gateway: via ? via[1] : null,
      metric: metric ? Number(metric[1]) : 0
    };
    if (!best || route.metric < best.metric) best = route;
  }
  return best ? { interface: best.interface, gateway: best.gateway } : null;
}

/**
 * @param {string} out the host script's output
 * @param {number} now ms
 * @returns {{ host: object, network: { interfaces, defaultRoute } }}
 */
function parseHostOutput(out, now = Date.now()) {
  const sections = splitSections(out);
  // A run cut short keeps the sections it printed; none at all is an error
  if (!Object.keys(sections).length) throw Error("unexpected output of the host script");
  const uptime = num((lines(sections, "uptime")[0] || "").split(/\s+/)[0]);
  const uptimeSeconds = uptime === null ? null : Math.floor(uptime);
  const load = (lines(sections, "loadavg")[0] || "").split(/\s+/).slice(0, 3).map(num);
  const host = Object.assign(
    {
      uptimeSeconds,
      bootedAt: uptimeSeconds === null ? null : new Date(now - uptimeSeconds * 1000).toISOString(),
      loadavg: load.length === 3 ? load : null,
      cores: num((lines(sections, "cores")[0] || "").trim())
    },
    parseMeminfo(lines(sections, "meminfo")),
    {
      kernel: (lines(sections, "kernel")[0] || "").trim() || null,
      os: parseOs(lines(sections, "os")),
      rootDisk: parseDf(lines(sections, "df")),
      temperatures: parseTemperatures(lines(sections, "hwmon")),
      dmesg: parseDmesg(lines(sections, "dmesg"), {
        tz: (lines(sections, "tz")[0] || "").trim() || null,
        bootMs: uptimeSeconds === null ? null : now - uptimeSeconds * 1000
      }),
      previousBoot: parsePreviousBoot(sections),
      crashDumps: parseCrashDumps(sections),
      nvme: parseNvme(sections),
      clock: parseClock(sections),
      lvm: parseLvm(lines(sections, "lvm"))
    }
  );
  return {
    host,
    network: {
      interfaces: parseInterfaces(sections),
      defaultRoute: parseDefaultRoute(lines(sections, "routes"))
    }
  };
}

module.exports = {
  HOST_SCRIPT,
  CLOCK_LINES,
  parseClockOutput: out => parseClock(splitSections(out)),
  HOST_TIMEOUT,
  HOST_CONTAINER,
  isPrivateIpv4,
  // Tests only
  _setHostTimeout: ms => (HOST_TIMEOUT = ms),
  hostCommandArgs,
  runHostScript,
  parseHostOutput
};
