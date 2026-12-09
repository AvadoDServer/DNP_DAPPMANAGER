const proxyquire = require("proxyquire");
const expect = require("chai").expect;
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const hostClock = require("modules/hostClock");

/**
 * FIX_SCRIPT in a real shell, with fake host programs in front of the PATH.
 * `state`: synced, chronyRunning (before), apt ("ok" | "needs-update" |
 * "lock" | "silent" | "install-fails" | "unfinished": dpkg was cut off
 * earlier, apt refuses everything until it has finished), finish (what
 * finishing it does: "ok" | "fails" | "timeout"), finishRunning (an earlier
 * try is still at it), saveFails (the time service in use can't be
 * downloaded again), chronyStarts ("yes" | "without-filter" | "never"),
 * hwclockFails. Every fake notes what it was asked in `log`.
 */
function runFixScript(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clockfix-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "log");
  fs.writeFileSync(log, "");
  const flag = name => path.join(dir, name);
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`, { mode: 0o755 });
  const starts = state.chronyStarts || "yes";
  if (state.chronyRunning) fs.writeFileSync(flag("chrony-active"), "");
  fs.writeFileSync(flag("timesyncd-active"), "");
  tool("timeout", 'shift; exec "$@"');
  tool("sleep", "exit 0");
  tool("hwclock", state.hwclockFails ? "exit 1" : "exit 0");
  tool("pidof", "exit 1");
  tool("uname", "echo x86_64");
  tool("perl", state.kernelTzFails ? "exit 1" : "exit 0");
  tool("sed", `touch ${flag("filter-off")}`);
  tool("cat", `[ "$1" = "${dir}/back/services" ] && { echo systemd-timesyncd; exit 0; }; exec /bin/cat "$@"`);
  // network time: chrony says it once it runs (no /run/systemd/timesync here)
  tool("chronyc", `${state.synced ? 'echo "Leap status     : Normal"' : 'echo "Leap status     : Not synchronised"'}`);
  tool(
    "systemctl",
    `case "$*" in
  "is-active --quiet chrony") [ -e ${flag("chrony-active")} ];;
  "is-active --quiet systemd-timesyncd") [ -e ${flag("timesyncd-active")} ];;
  "is-active --quiet avado-dpkg-configure") [ -e ${flag("unit-active")} ];;
  "restart chrony") [ "${starts}" = without-filter ] && [ -e ${flag("filter-off")} ] && touch ${flag("chrony-active")}; exit 0;;
  "enable --now systemd-timesyncd") touch ${flag("timesyncd-active")}; exit 0;;
  *) exit 0;;
esac`
  );
  tool(
    "dpkg-query",
    `case "$*" in
  "-L "*) printf '/.\\n/etc\\n/etc/systemd\\n/etc/systemd/timesyncd.conf\\n/lib\\n/lib/systemd\\n/lib/systemd/systemd-timesyncd\\ndiverted by other to: /usr/x\\n';;
  "-s "*) printf 'Package: systemd-timesyncd\\nStatus: install ok installed\\nPriority: optional\\nVersion: 247.3-7+deb11u5\\nConffiles:\\n /etc/systemd/timesyncd.conf 0123\\n /etc/old.conf 4567 obsolete\\nDescription: minimal NTP client\\n a longer description\\n';;
  *Conffiles*) printf ' /etc/systemd/timesyncd.conf 0123\\n /etc/old.conf 4567 obsolete\\n';;
  *Status*) printf "install ok installed";;
  *Version*) printf "247.3-7+deb11u5";;
esac`
  );
  // The way back built from the installed files (when its version is no
  // longer on the mirror): what went into it is kept for the test to read
  tool("tar", `case "$4" in -cf) cp "$7" ${flag("tar-files")}; : > "$5";; esac; exit 0`);
  // The host's folders: /lib is a link to /usr/lib on a merged-/usr system
  tool("stat", 'echo "0:0 755"');
  tool("chown", "exit 0");
  tool("chmod", "exit 0");
  tool(
    "dpkg-deb",
    `case "$1" in
  --build) ${state.repackFails ? "exit 2" : `cp "$2/DEBIAN/control" ${flag("built-control")}; cp "$2/DEBIAN/conffiles" ${flag("built-conffiles")} 2>/dev/null; (cd "$2" && find . -type d ! -path ./DEBIAN | sort) > ${flag("built-dirs")}; : > "$3"; exit 0`};;
  -f) case "$3" in Package) echo systemd-timesyncd;; Version) echo 247.3-7+deb11u5;; esac;;
esac`
  );
  tool("dpkg", `case "$1" in -r) rm -f ${flag("chrony-active")};; -i) : ;; esac; exit 0`);
  // The host's systemd runs "dpkg --configure -a" as a unit. After 5 minutes
  // timeout ends the wait (124) and the unit goes on. While dpkg runs apt
  // can't get its lock; it only says "interrupted" when no dpkg runs.
  const finish = state.finish || "ok";
  if (state.finishRunning) fs.writeFileSync(flag("unit-active"), "");
  tool("systemd-run", finish === "ok" ? `touch ${flag("dpkg-finished")}; exit 0` : finish === "timeout" ? `touch ${flag("unit-active")}; exit 124` : "exit 1");
  const unfinished = `[ -e ${flag("unit-active")} ] && { echo "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 900 (dpkg)"; exit 100; }
[ -e ${flag("dpkg-finished")} ] || { echo "E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem. "; exit 100; }`;
  const installOk = `rm -f ${flag("timesyncd-active")}; [ "${starts}" = yes ] && touch ${flag("chrony-active")}; echo "Setting up chrony"; exit 0`;
  tool(
    "apt-get",
    `case "$*" in
  *update*) touch ${flag("updated")}; exit 0;;
esac
${state.apt === "unfinished" ? unfinished : ""}
case "$*" in
  *download*systemd-timesyncd=*) ${state.saveFails ? 'echo "E: Version 247.3-7+deb11u8 for systemd-timesyncd was not found"; exit 100' : "touch systemd-timesyncd_247.3-7+deb11u5_amd64.deb; exit 0"};;
  *--download-only*)
    ${state.apt === "needs-update" ? `[ -e ${flag("updated")} ] && exit 0; echo "E: Unable to locate package chrony"; exit 100` : ""}
    ${state.apt === "lock" ? 'echo "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 812 (unattended-upgr)"; exit 100' : ""}
    ${state.apt === "silent" ? "exit 1" : ""}
    exit 0;;
  *install*)
    ${state.apt === "install-fails" ? `rm -f ${flag("timesyncd-active")}; echo "E: Sub-process /usr/bin/dpkg returned an error code (1)"; exit 100` : installOk};;
esac`
  );
  const script = hostClock.FIX_SCRIPT.replace(/^export PATH=.*$/m, `export PATH=${bin}:/usr/bin:/bin`).replace("BACK=/var/cache/avado-clockfix", `BACK=${dir}/back`);
  const res = spawnSync("sh", ["-c", script], { encoding: "utf8" });
  const isOn = name => fs.existsSync(flag(name));
  const read = name => (isOn(name) ? fs.readFileSync(flag(name), "utf8") : null);
  return {
    out: res.stdout,
    log: fs.readFileSync(log, "utf8"),
    chrony: isOn("chrony-active"),
    timesyncd: isOn("timesyncd-active"),
    back: isOn("back") ? fs.readdirSync(flag("back")).sort() : [],
    built: { files: read("tar-files"), dirs: read("built-dirs"), control: read("built-control"), conffiles: read("built-conffiles") }
  };
}

describe("Module: hostClock", () => {
  it("reads in a busybox chroot of the host, without network, only the clock sections", () => {
    const args = hostClock.readArgs();
    expect(args.slice(0, 11)).to.deep.equal(["run", "--rm", "--name", "dappmanager-clock-host", "--privileged", "--network", "none", "--pid=host", "-v", "/:/host", "busybox"]);
    expect(args.slice(11, 15)).to.deep.equal(["chroot", "/host", "sh", "-c"]);
    for (const s of ["clockfirst", "clocklast", "clockrtc", "clocksync", "clockdaemon", "end"]) expect(hostClock.READ_SCRIPT).to.include(`echo '### ${s}'`);
    expect(hostClock.READ_SCRIPT.replace(/2>\/dev\/null|>\/dev\/null|2>&1/g, "")).to.not.match(/\b(rm|mv|kill|apt-get|hwclock)\b|>/);
  });

  it("fixes in all of PID 1's namespaces, so apt and systemctl work as on the host", () => {
    expect(hostClock.fixArgs().slice(0, 18)).to.deep.equal(["run", "--rm", "--name", "dappmanager-clock-fix", "--privileged", "--net=host", "--pid=host", "busybox", "nsenter", "-t", "1", "-m", "-u", "-i", "-n", "-p", "--", "/bin/sh"]);
  });

  describe("the fix script (a real shell, fake host programs)", function () {
    // Each one runs a real shell and some ten fake programs
    this.timeout(15000);
    // The kernel timezone line is checked on its own (first test)
    const lines = out => out.trim().split("\n").filter(l => !l.startsWith("KERNELTZ "));

    it("changes nothing before network time has set the clock", () => {
      const r = runFixScript({ apt: "ok" });
      expect(r.out.trim()).to.equal("NOTSYNCED");
      expect(r.log).to.not.include("hwclock");
      expect(r.log).to.not.include("apt-get");
    });

    it("hardware clock to UTC; chrony downloaded, the way back saved, then installed and synced", () => {
      const r = runFixScript({ synced: true, apt: "ok" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY INSTALLED SYNCED"]);
      expect(r.out.trim().split("\n")[0]).to.equal("KERNELTZ UTC");
      expect(r.log).to.match(/perl -e my \$tz = pack\(q\(ii\), 0, 0\); exit\(syscall\(164, 0, \$tz\)/);
      const order = ["perl -e", "hwclock --systohc --utc", "--download-only install chrony", "download systemd-timesyncd=247.3-7+deb11u5", "-o Dpkg::Options::=--force-confold install chrony"].map(s => r.log.indexOf(s));
      expect(order.every(i => i >= 0)).to.equal(true);
      expect([...order].sort((a, b) => a - b)).to.deep.equal(order);
      expect(r.log).to.include("DPkg::Lock::Timeout=60");
      expect(r.log).to.not.include("update");
      expect(r).to.include({ chrony: true, timesyncd: false });
      expect(r.log).to.include("systemctl stop systemd-timesyncd");
    });

    it("chrony already runs: only the hardware clock", () => {
      const r = runFixScript({ synced: true, chronyRunning: true, apt: "ok" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY ALREADY"]);
      expect(r.log).to.not.include("apt-get");
    });

    it("old package lists: apt-get update, then it works", () => {
      const r = runFixScript({ synced: true, apt: "needs-update" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY INSTALLED SYNCED"]);
      expect(r.log).to.match(/apt-get .*update/);
    });

    it("chrony can't be downloaded (apt locked, Debian 11's security archive gone): nothing but the hardware clock changes", () => {
      let r = runFixScript({ synced: true, apt: "lock" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY FAIL E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 812 (unattended-upgr), nothing else was changed"]);
      expect(r.log).to.not.match(/force-confold install chrony/);
      expect(r).to.include({ chrony: false, timesyncd: true });
      r = runFixScript({ synced: true, apt: "silent" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY FAIL could not download chrony (apt-get exit code 1), nothing else was changed"]);
    });

    it("the time service's version is no longer on the mirror: the way back is built from its installed files, then chrony is installed", () => {
      // Most boxes: of systemd-timesyncd 247.3-7 only +deb11u5 is on deb.debian.org
      const r = runFixScript({ synced: true, apt: "ok", saveFails: true });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY INSTALLED SYNCED"]);
      const order = ["download systemd-timesyncd=247.3-7+deb11u5", "dpkg-query -L systemd-timesyncd", "tar -C / --no-recursion -cf", "dpkg-deb --build", "-o Dpkg::Options::=--force-confold install chrony"].map(s => r.log.indexOf(s));
      expect(order.every(i => i >= 0)).to.equal(true);
      expect([...order].sort((a, b) => a - b)).to.deep.equal(order);
      // Every file and folder dpkg installed, without "/." and diversion notes.
      // A folder with files under it is made as a folder, never copied: on a
      // merged-/usr box (the Debian 11 installer's default) /lib is a link
      // to /usr/lib, and a copied link breaks the files under it.
      expect(r.built.dirs).to.equal(".\n./etc\n./etc/systemd\n./lib\n./lib/systemd\n");
      expect(r.built.files).to.equal("etc/systemd/timesyncd.conf\nlib/systemd/systemd-timesyncd\n");
      expect(r.log).to.match(/stat -L -c %u:%g %a \/lib\n/);
      // Its control data without what only an installed package has
      expect(r.built.control).to.equal("Package: systemd-timesyncd\nPriority: optional\nVersion: 247.3-7+deb11u5\nDescription: minimal NTP client\n a longer description\n");
      expect(r.built.conffiles).to.equal("/etc/systemd/timesyncd.conf\n");
      expect(r.back).to.deep.equal(["services", "systemd-timesyncd_247.3-7+deb11u5_rebuilt.deb"]);
      expect(r).to.include({ chrony: true, timesyncd: false });
    });

    it("chronyd never starts after a rebuilt way back: the rebuilt package is put back", () => {
      const r = runFixScript({ synced: true, apt: "ok", saveFails: true, chronyStarts: "never" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY FAIL chrony was installed but did not start; the time service from before was put back"]);
      expect(r.log).to.match(/dpkg -i .*systemd-timesyncd_247\.3-7\+deb11u5_rebuilt\.deb/);
      expect(r).to.include({ chrony: false, timesyncd: true });
    });

    it("the time service in use can be neither downloaded nor rebuilt: chrony is not installed", () => {
      const r = runFixScript({ synced: true, apt: "ok", saveFails: true, repackFails: true });
      expect(lines(r.out)).to.deep.equal([
        "RTC UTC",
        "CHRONY FAIL the time service in use (systemd-timesyncd 247.3-7+deb11u5) could not be saved for a way back, so chrony was not installed",
      ]);
      expect(r.log).to.not.match(/force-confold install chrony/);
      expect(r.back).to.deep.equal([]);
      expect(r).to.include({ chrony: false, timesyncd: true });
    });

    it("a version still on the mirror is downloaded, not rebuilt", () => {
      const r = runFixScript({ synced: true, apt: "ok" });
      expect(r.log).to.not.include("dpkg-deb");
      expect(r.back).to.deep.equal(["services", "systemd-timesyncd_247.3-7+deb11u5_amd64.deb"]);
    });

    it("chronyd starts only without its syscall filter: tried once with -F 0", () => {
      const r = runFixScript({ synced: true, apt: "ok", chronyStarts: "without-filter" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY INSTALLED SYNCED"]);
      expect(r.log).to.include('sed -i s/^DAEMON_OPTS=.*/DAEMON_OPTS="-F 0"/ /etc/default/chrony');
      expect(r.log).to.include("systemctl restart chrony");
    });

    it("chronyd never starts: chrony is removed and the time service from before put back", () => {
      const r = runFixScript({ synced: true, apt: "ok", chronyStarts: "never" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY FAIL chrony was installed but did not start; the time service from before was put back"]);
      expect(r.log).to.include("dpkg -r chrony");
      expect(r.log).to.match(/dpkg -i .*systemd-timesyncd_247\.3-7\+deb11u5_amd64\.deb/);
      expect(r).to.include({ chrony: false, timesyncd: true });
    });

    it("the install itself fails: the time service from before is put back", () => {
      const r = runFixScript({ synced: true, apt: "install-fails" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY FAIL E: Sub-process /usr/bin/dpkg returned an error code (1); the time service from before was put back"]);
      expect(r.timesyncd).to.equal(true);
    });

    it("an install that was cut off earlier (dpkg unfinished): the host's systemd finishes it, then chrony is installed", () => {
      const r = runFixScript({ synced: true, apt: "unfinished" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "DPKG FINISHED", "CHRONY INSTALLED SYNCED"]);
      // A unit of the host and no pipe to this script: finishing a Docker package restarts Docker, which ends this script
      expect(r.log).to.include("systemd-run --quiet --wait --collect --unit=avado-dpkg-configure -E DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a\n");
      expect(r.log.indexOf("systemd-run")).to.be.below(r.log.indexOf("force-confold install chrony"));
      expect(r).to.include({ chrony: true, timesyncd: false });
    });

    it("dpkg is left alone when apt works", () => {
      for (const apt of ["ok", "needs-update", "lock", "silent"]) expect(runFixScript({ synced: true, apt }).log).to.not.include("systemd-run");
    });

    it("the cut-off install can't be finished: chrony is not installed and the time service stays", () => {
      const r = runFixScript({ synced: true, apt: "unfinished", finish: "fails" });
      expect(lines(r.out)).to.deep.equal(["RTC UTC", "CHRONY FAIL an earlier software install on the box was cut off and could not be finished (dpkg exit code 1), so chrony was not installed"]);
      expect(r.log).to.not.match(/force-confold install chrony/);
      expect(r).to.include({ chrony: false, timesyncd: true });
    });

    it("finishing it takes longer than this fix waits, or an earlier try is still at it: try again later", () => {
      const later = ["RTC UTC", "CHRONY FAIL an earlier software install on the box is still being finished, try again in a few minutes"];
      let r = runFixScript({ synced: true, apt: "unfinished", finish: "timeout" });
      expect(lines(r.out)).to.deep.equal(later);
      expect(r.log).to.include("systemd-run");
      expect(r.log).to.not.match(/force-confold install chrony/);
      expect(r).to.include({ chrony: false, timesyncd: true });
      r = runFixScript({ synced: true, apt: "unfinished", finishRunning: true });
      expect(lines(r.out)).to.deep.equal(later);
      expect(r.log).to.not.include("systemd-run");
    });

    it("the kernel timezone can't be set: says so, the rest goes on", () => {
      const r = runFixScript({ synced: true, apt: "ok", kernelTzFails: true });
      expect(r.out.trim().split("\n")).to.deep.equal(["KERNELTZ FAIL", "RTC UTC", "CHRONY INSTALLED SYNCED"]);
    });

    it("the hardware clock can't be written: says so and still installs chrony", () => {
      const r = runFixScript({ synced: true, apt: "ok", hwclockFails: true });
      expect(lines(r.out)).to.deep.equal(["RTC FAIL", "CHRONY INSTALLED SYNCED"]);
    });
  });

  it("parseFixOutput", () => {
    expect(hostClock.parseFixOutput("NOTSYNCED\n")).to.deep.equal({ notSynced: true, kernelTz: null, rtc: null, dpkgFinished: false, chrony: null, chronySynced: false, chronyError: null });
    expect(hostClock.parseFixOutput("KERNELTZ UTC\nRTC UTC\nCHRONY INSTALLED\n")).to.deep.equal({ notSynced: false, kernelTz: "utc", rtc: "utc", dpkgFinished: false, chrony: "installed", chronySynced: false, chronyError: null });
    expect(hostClock.parseFixOutput("RTC UTC\nDPKG FINISHED\nCHRONY INSTALLED SYNCED\n")).to.include({ dpkgFinished: true, chrony: "installed", chronySynced: true });
    expect(hostClock.parseFixOutput("RTC UTC\nCHRONY INSTALLED SYNCED\n")).to.include({ chrony: "installed", chronySynced: true });
    expect(hostClock.parseFixOutput("RTC UTC\nCHRONY ALREADY\n")).to.include({ chrony: "already" });
    expect(hostClock.parseFixOutput("KERNELTZ FAIL\nRTC FAIL\nCHRONY FAIL E: Unable to locate package chrony\n")).to.deep.equal({
      notSynced: false,
      kernelTz: "failed",
      rtc: "failed",
      dpkgFinished: false,
      chrony: "failed",
      chronySynced: false,
      chronyError: "E: Unable to locate package chrony"
    });
  });

  it("a fix still running is never removed: the second one is told to wait", async () => {
    const calls = [];
    const m = proxyquire("modules/hostClock", {
      "modules/diagnostics/exec": {
        run: async (file, args) => {
          calls.push(args.slice(0, 4).join(" "));
          return { code: 125, stdout: "", stderr: 'docker: Error response from daemon: Conflict. The container name "/dappmanager-clock-fix" is already in use' };
        }
      }
    });
    let err;
    await m.fixClock().catch(e => (err = e));
    expect(err.message).to.equal("The clock is being fixed already. Wait a few minutes and look again.");
    expect(calls).to.deep.equal(["run --rm --name dappmanager-clock-fix"]);
  });

  it("a read left over by a DAPPMANAGER that died is removed and the read tried again", async () => {
    const calls = [];
    let first = true;
    const m = proxyquire("modules/hostClock", {
      "modules/diagnostics/exec": {
        run: async (file, args) => {
          calls.push(args.slice(0, 4).join(" "));
          if (args[0] === "rm") return { code: 0, stdout: "", stderr: "" };
          if (first) {
            first = false;
            return { code: 125, stdout: "", stderr: "Conflict. The container name is already in use" };
          }
          return { code: 0, stdout: "### clockrtc\n0.0 0 0.0\n0\nUTC\n### clockdaemon\nchronyd\n### end\n", stderr: "" };
        }
      }
    });
    expect(await m.readClock()).to.deep.equal({ offsetAtBootSeconds: null, rtcLocal: false, synced: null, timeDaemon: "chronyd", unfinishedInstall: [], restartsApps: false });
    expect(calls).to.deep.equal(["run --rm --name dappmanager-clock-host", "rm -f dappmanager-clock-host", "run --rm --name dappmanager-clock-host"]);
  });
});

describe("Calls > getClock and fixClock", () => {
  const CLOCK = { offsetAtBootSeconds: 3120, rtcLocal: true, synced: true, timeDaemon: "systemd-timesyncd" };
  const load = hostClock => {
    const getClock = proxyquire("calls/getClock", { "modules/hostClock": hostClock });
    getClock._reset();
    const fixClock = proxyquire("calls/fixClock", { "modules/hostClock": hostClock, "./getClock": getClock });
    return { getClock, fixClock };
  };

  it("getClock: one read for every caller, reused, and read again after a fix", async () => {
    let reads = 0;
    const { getClock, fixClock } = load({
      readClock: async () => (reads++, CLOCK),
      fixClock: async () => ({ notSynced: false, rtc: "utc", chrony: "installed", chronySynced: true, chronyError: null })
    });
    const [a, b] = await Promise.all([getClock(), getClock()]);
    expect(a.result).to.include(CLOCK);
    expect(b.result.readAt).to.equal(a.result.readAt);
    await getClock();
    expect(reads).to.equal(1);
    const r = await fixClock();
    expect(r.message).to.equal("Clock: the built-in clock is set correctly; chrony keeps the time now");
    expect(r.result).to.deep.equal({ rtc: "utc", dpkgFinished: false, chrony: "installed", chronySynced: true, chronyError: null });
    await getClock();
    expect(reads).to.equal(2);
  });

  it("getClock: a failed read is null", async () => {
    const { getClock } = load({
      readClock: async () => {
        throw Error("docker not available");
      }
    });
    expect(await getClock()).to.deep.equal({ message: "Could not read the clock", result: null });
  });

  it("fixClock: before network time, a failed clock, chrony that can't be installed, a second click", async () => {
    let answer;
    let release;
    const { fixClock } = load({ fixClock: () => (typeof answer === "function" ? answer() : Promise.resolve(answer)) });
    answer = { notSynced: true };
    let err = await fixClock().catch(e => e);
    expect(err.message).to.equal(require("calls/fixClock").MESSAGES.notSynced);
    answer = { notSynced: false, rtc: "failed", chrony: "failed", chronyError: "E: Unable to locate package chrony" };
    err = await fixClock().catch(e => e);
    expect(err.message).to.equal("Could not set the built-in clock. Nothing else was changed.");
    answer = { notSynced: false, rtc: "utc", chrony: "failed", chronySynced: false, chronyError: "E: Unable to locate package chrony" };
    expect((await fixClock()).message).to.equal(
      "Clock: the built-in clock is set correctly; chrony could not be installed (E: Unable to locate package chrony), so the standard time service keeps the time as before"
    );
    answer = { notSynced: false, rtc: "utc", dpkgFinished: true, chrony: "installed", chronySynced: true, chronyError: null };
    const finished = await fixClock();
    expect(finished.message).to.equal("Clock: the built-in clock is set correctly; a software install that was cut off earlier was finished; chrony keeps the time now");
    expect(finished.result).to.deep.equal({ rtc: "utc", dpkgFinished: true, chrony: "installed", chronySynced: true, chronyError: null });
    answer = () => new Promise(resolve => (release = resolve));
    const first = fixClock();
    err = await fixClock().catch(e => e);
    expect(err.message).to.equal("The clock is being fixed already. Wait a few minutes and look again.");
    release({ notSynced: false, rtc: "utc", chrony: "already", chronySynced: false, chronyError: null });
    expect((await first).message).to.equal("Clock: the built-in clock is set correctly; chrony already keeps the time");
  });
});
