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
// apt-get update and install each get 5 minutes (a slow line), and so does
// finishing an install that was cut off earlier
let FIX_TIMEOUT = 18 * 60 * 1000;

const READ_SCRIPT = [
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  'T=""; command -v timeout >/dev/null 2>&1 && T="timeout -k 1 3"',
  'r() { $T cat "$1" 2>/dev/null; }',
  ...CLOCK_LINES,
  "echo; echo '### end'"
].join("\n");

// Runs in all of PID 1's namespaces (nsenter), i.e. as a program on the
// host itself, so apt, its maintainer scripts and systemctl work as usual.
// Prints NOTSYNCED, or "RTC UTC|FAIL", "DPKG FINISHED" when it had to finish
// an earlier install, then "CHRONY ALREADY|INSTALLED [SYNCED]|FAIL <why>".
//
// Installing chrony removes the time service in use (systemd-timesyncd), so
// the box must never be left without one:
// 1. everything is downloaded first: when chrony can't be fetched (Debian
//    11's security archive answers 404 since its support ended), nothing
//    but the hardware clock changes;
// 2. the time service in use is saved (its .deb, in /var/cache/avado-clockfix)
//    before it is replaced. Debian's mirror keeps only the newest version of
//    a release (of systemd-timesyncd 247.3-7 only +deb11u5; +deb11u2 and
//    +deb11u6 to u8, found on customer boxes, answer 404), so an older or a
//    security version is built from its installed files instead, as
//    dpkg-repack does. When neither works, chrony is not installed;
// 3. chronyd that does not start is tried once without its syscall filter
//    (Debian's "-F 1", which some kernels can't load);
// The hardware clock goes to UTC first, and the kernel's timezone offset to 0
// so its 11-minute sync does not write local time back (seen on the test box).
// 4. chronyd that still does not run is removed and the saved time service
//    put back; once chronyd runs, the service it replaced is stopped.
//
// An install that was cut off earlier (a power cut, a forced restart) leaves
// dpkg unfinished, and apt then refuses everything, a download too ("E: dpkg
// was interrupted, you must manually run 'dpkg --configure -a'": seen on a
// customer's box). dpkg finishes it first, as a unit of the host's systemd
// and without a pipe back to this script: the script runs in a container,
// and finishing a Docker package restarts Docker, which would cut dpkg off
// again. A unit that takes longer than 5 minutes keeps running (only the
// wait for it ends); the next click finds it done, or still at it.
const FIX_SCRIPT = `
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export DEBIAN_FRONTEND=noninteractive
synced=no
[ -e /run/systemd/timesync/synchronized ] && synced=yes
if command -v chronyc >/dev/null 2>&1 && chronyc -n tracking 2>/dev/null | grep -q '^Leap status *: Normal'; then synced=yes; fi
if [ "$synced" != yes ]; then echo NOTSYNCED; exit 0; fi
# A box that started with its hardware clock in local time has the kernel
# writing local time back to it every 11 minutes while the time is synced
# (its timezone offset, set at boot). With the offset at 0 it writes UTC, as
# on a box that started in UTC. settimeofday(NULL, {0, 0}): syscall 164 on
# x86_64, through perl (perl-base is on every Debian).
if [ "$(uname -m)" = x86_64 ] && perl -e 'my $tz = pack(q(ii), 0, 0); exit(syscall(164, 0, $tz) == 0 ? 0 : 1)' >/dev/null 2>&1; then echo "KERNELTZ UTC"; else echo "KERNELTZ FAIL"; fi
if timeout 30 hwclock --systohc --utc >/dev/null 2>&1; then echo "RTC UTC"; else echo "RTC FAIL"; fi
# systemd says which time service runs (pidof can miss a process, e.g. under emulation)
active() { systemctl is-active --quiet "$1" 2>/dev/null; }
if active chrony; then echo "CHRONY ALREADY"; exit 0; fi
APT="timeout 300 apt-get -q -y -o DPkg::Lock::Timeout=60 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"
BACK=/var/cache/avado-clockfix
fail() { echo "CHRONY FAIL $1"; exit 0; }
why() { w=$(printf '%s\\n' "$1" | grep -E '^(E|Err):' | tail -n 1 | cut -c1-200); [ -n "$w" ] && echo "$w" || echo "$2"; }
running() { active chrony; }
waitfor() { i=0; while [ $i -lt "$1" ] && ! running; do sleep 1; i=$((i+1)); done; running; }
restore() {
  ls "$BACK"/*.deb >/dev/null 2>&1 || fail "$1; NO TIME SERVICE RUNS: nothing saved to put back"
  timeout 120 dpkg -r chrony >/dev/null 2>&1
  timeout 120 dpkg -i "$BACK"/*.deb >/dev/null 2>&1
  for s in $(cat "$BACK/services" 2>/dev/null); do systemctl enable --now "$s" >/dev/null 2>&1; done
  sleep 2
  for s in $(cat "$BACK/services" 2>/dev/null); do active "$s" && fail "$1; the time service from before was put back"; done
  fail "$1; NO TIME SERVICE RUNS: the one from before could not be started again"
}
unfinished() { printf '%s\\n' "$1" | grep -q "dpkg was interrupted"; }
# PKG VERSION: the way back built from what dpkg installed, as dpkg-repack
# does (the package's files as they are now, its control data and maintainer
# scripts), for a version no longer on the Debian mirror. A folder with files
# under it is made as a folder with the owner and mode of what it is on the
# host, never copied: on a merged-/usr box (the Debian 11 installer's
# default) /lib is a link to /usr/lib, and a copied link breaks the files
# under it. The rest (files, links, empty folders) is copied as it is.
repack() {
  W="$BACK/work"; R="$W/root"; deb="$BACK/\${1}_\${2}_rebuilt.deb"
  rm -rf "$W"; mkdir -p "$R/DEBIAN" || return 1
  dpkg-query -L "$1" 2>/dev/null | awk '/^\\// && $0 != "/." { f = substr($0, 2); all[++n] = f; k = split(f, a, "/"); p = a[1]; for (i = 1; i < k; i++) { parent[p] = 1; p = p "/" a[i + 1] } }
    END { for (i = 1; i <= n; i++) print ((all[i] in parent) ? "d " : "f ") all[i] }' > "$W/list"
  ok=yes
  while IFS= read -r e; do
    f=\${e#? }
    case "$e" in
      d*) m=$(stat -L -c '%u:%g %a' "/$f" 2>/dev/null) && mkdir -p "$R/$f" && chown "\${m% *}" "$R/$f" && chmod "\${m#* }" "$R/$f" || ok=no;;
      *) printf '%s\\n' "$f";;
    esac
  done < "$W/list" > "$W/files"
  if [ "$ok" = yes ] && [ -s "$W/list" ] \\
    && tar -C / --no-recursion -cf "$W/data.tar" -T "$W/files" 2>/dev/null \\
    && tar -C "$R" -xpf "$W/data.tar" 2>/dev/null \\
    && dpkg-query -s "$1" 2>/dev/null | awk '/^[^ ]/ { skip = ($0 ~ /^(Status|Conffiles|Config-Version):/) } !skip' > "$R/DEBIAN/control" \\
    && dpkg-query -W -f='\${Conffiles}\\n' "$1" 2>/dev/null | awk 'NF == 2 { print $1 }' > "$R/DEBIAN/conffiles"; then
    [ -s "$R/DEBIAN/conffiles" ] || rm -f "$R/DEBIAN/conffiles"
    for x in preinst postinst prerm postrm config templates triggers shlibs symbols md5sums; do
      for f in /var/lib/dpkg/info/"$1".$x /var/lib/dpkg/info/"$1":*.$x; do [ -f "$f" ] && cp -p "$f" "$R/DEBIAN/$x"; done
    done
    timeout 120 dpkg-deb --build "$R" "$deb" >/dev/null 2>&1 && [ "$(dpkg-deb -f "$deb" Package)" = "$1" ] && [ "$(dpkg-deb -f "$deb" Version)" = "$2" ] && { rm -rf "$W"; return 0; }
  fi
  rm -rf "$W"; rm -f "$deb"; return 1
}
out=$($APT --download-only install chrony 2>&1); rc=$?
finished=no
if [ $rc -ne 0 ] && unfinished "$out"; then
  timeout 300 systemd-run --quiet --wait --collect --unit=avado-dpkg-configure -E DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a >/dev/null 2>&1; frc=$?
  out=$($APT --download-only install chrony 2>&1); rc=$?
  if [ $rc -ne 0 ] && unfinished "$out" && ! active avado-dpkg-configure; then
    fail "an earlier software install on the box was cut off and could not be finished (dpkg exit code $frc), so chrony was not installed"
  fi
  finished=yes
fi
# dpkg still at it (this click's unit after its 5 minutes, or an earlier
# click's): apt can't get dpkg's lock meanwhile
if [ $rc -ne 0 ] && active avado-dpkg-configure; then fail "an earlier software install on the box is still being finished, try again in a few minutes"; fi
[ "$finished" = yes ] && echo "DPKG FINISHED"
if [ $rc -ne 0 ]; then
  timeout 300 apt-get -q -o DPkg::Lock::Timeout=60 update >/dev/null 2>&1
  out=$($APT --download-only install chrony 2>&1); rc=$?
fi
[ $rc -eq 0 ] || fail "$(why "$out" "could not download chrony (apt-get exit code $rc)"), nothing else was changed"
rm -rf "$BACK"; mkdir -p "$BACK"
for p in systemd-timesyncd:systemd-timesyncd ntp:ntp openntpd:openntpd; do
  pkg=\${p%%:*}; svc=\${p#*:}
  dpkg-query -W -f='\${Status}' "$pkg" 2>/dev/null | grep -q "ok installed" || continue
  v=$(dpkg-query -W -f='\${Version}' "$pkg")
  (cd "$BACK" && timeout 120 apt-get -q download "$pkg=$v" >/dev/null 2>&1) || repack "$pkg" "$v" || fail "the time service in use ($pkg $v) could not be saved for a way back, so chrony was not installed"
  echo "$svc" >> "$BACK/services"
done
out=$($APT install chrony 2>&1); rc=$?
if [ $rc -ne 0 ]; then
  running && fail "$(why "$out" "apt-get exit code $rc"), but chronyd runs"
  restore "$(why "$out" "apt-get exit code $rc")"
fi
if ! waitfor 15; then
  sed -i 's/^DAEMON_OPTS=.*/DAEMON_OPTS="-F 0"/' /etc/default/chrony 2>/dev/null
  systemctl restart chrony >/dev/null 2>&1
  waitfor 10 || restore "chrony was installed but did not start"
fi
# The service chrony replaced must not keep running next to it (removing
# its package normally stops it)
for s in $(cat "$BACK/services" 2>/dev/null); do systemctl stop "$s" >/dev/null 2>&1; done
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
  if (lines.includes("NOTSYNCED")) return { notSynced: true, kernelTz: null, rtc: null, dpkgFinished: false, chrony: null, chronySynced: false, chronyError: null };
  const rtc = lines.includes("RTC UTC") ? "utc" : lines.includes("RTC FAIL") ? "failed" : null;
  const c = lines.find(l => l.startsWith("CHRONY ")) || "";
  const chrony = /^CHRONY ALREADY/.test(c) ? "already" : /^CHRONY INSTALLED/.test(c) ? "installed" : /^CHRONY FAIL/.test(c) ? "failed" : null;
  return {
    notSynced: false,
    kernelTz: lines.includes("KERNELTZ UTC") ? "utc" : lines.includes("KERNELTZ FAIL") ? "failed" : null,
    rtc,
    dpkgFinished: lines.includes("DPKG FINISHED"),
    chrony,
    chronySynced: /^CHRONY INSTALLED SYNCED/.test(c),
    chronyError: chrony === "failed" ? c.replace(/^CHRONY FAIL\s*/, "") || "unknown error" : null
  };
}

/**
 * The hardware clock in UTC, set from the system clock, and chrony. Changes
 * nothing unless network time has set the clock.
 * @returns {Promise<{ notSynced, kernelTz: "utc"|"failed"|null, rtc: "utc"|"failed"|null,
 *   dpkgFinished (an install that was cut off earlier had to be finished first), chrony: "already"|"installed"|"failed"|null, chronySynced, chronyError }>}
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
