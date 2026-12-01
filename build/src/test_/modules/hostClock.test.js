const proxyquire = require("proxyquire");
const expect = require("chai").expect;
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const hostClock = require("modules/hostClock");

/**
 * FIX_SCRIPT in a real shell, with fake host programs in front of the PATH:
 * `timeout` runs its command, `sleep` returns at once, chronyc/pidof/apt-get
 * and hwclock act as `state` says and note what they were asked.
 */
function runFixScript(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clockfix-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "log");
  fs.writeFileSync(log, "");
  const flag = name => path.join(dir, name);
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n${body}\n`, { mode: 0o755 });
  if (state.chronyRunning) fs.writeFileSync(flag("chronyd"), "");
  if (state.chronyInstalled) fs.writeFileSync(flag("chronyc-installed"), "");
  tool("timeout", "shift; exec \"$@\"");
  tool("sleep", "exit 0");
  tool("hwclock", state.hwclockFails ? "exit 1" : "exit 0");
  tool("pidof", `[ "$1" = chronyd ] && [ -e ${flag("chronyd")} ] && exit 0; exit 1`);
  tool("systemctl", "exit 0");
  // network time: from chrony (installed) or none on this Mac (no /run/systemd/timesync)
  tool("chronyc", `[ -e ${flag("chronyc-installed")} ] || exit 127; ${state.synced ? 'echo "Leap status     : Normal"' : 'echo "Leap status     : Not synchronised"'}`);
  const installOk = `touch ${flag("chronyd")} ${flag("chronyc-installed")}; echo "Setting up chrony"; exit 0`;
  tool(
    "apt-get",
    `case "$*" in
  *update*) touch ${flag("updated")}; exit 0;;
  *install*)
    ${state.apt === "ok" ? installOk : ""}
    ${state.apt === "needs-update" ? `[ -e ${flag("updated")} ] && { ${installOk}; }; echo "E: Unable to locate package chrony"; exit 100` : ""}
    ${state.apt === "lock" ? 'echo "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 812 (unattended-upgr)"; exit 100' : ""}
    ${state.apt === "silent" ? "exit 1" : ""}
    ;;
esac`
  );
  const script = hostClock.FIX_SCRIPT.replace(/^export PATH=.*$/m, `export PATH=${bin}:/usr/bin:/bin`);
  const res = spawnSync("sh", ["-c", script], { encoding: "utf8" });
  return { out: res.stdout, log: fs.readFileSync(log, "utf8") };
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

  describe("the fix script (a real shell, fake host programs)", () => {
    it("changes nothing before network time has set the clock", () => {
      const { out, log } = runFixScript({ apt: "ok" });
      expect(out.trim()).to.equal("NOTSYNCED");
      expect(log).to.not.include("hwclock");
      expect(log).to.not.include("apt-get");
    });

    it("hardware clock to UTC, then chrony installed and synced", () => {
      // A box synced by systemd-timesyncd (/run/systemd/timesync) can't be
      // faked here, so the fake chronyc reports the sync
      const { out, log } = runFixScript({ synced: true, chronyInstalled: true, apt: "ok" });
      expect(out.trim().split("\n")).to.deep.equal(["RTC UTC", "CHRONY INSTALLED SYNCED"]);
      expect(log).to.include("hwclock --systohc --utc");
      expect(log).to.match(/apt-get -q -y -o DPkg::Lock::Timeout=60 .*install chrony/);
      expect(log).to.not.include("update");
    });

    it("chrony already running: only the hardware clock", () => {
      const { out, log } = runFixScript({ synced: true, chronyInstalled: true, chronyRunning: true, apt: "ok" });
      expect(out.trim().split("\n")).to.deep.equal(["RTC UTC", "CHRONY ALREADY"]);
      expect(log).to.not.include("apt-get");
    });

    it("old package lists: apt-get update, then the install works", () => {
      const { out, log } = runFixScript({ synced: true, chronyInstalled: true, apt: "needs-update" });
      expect(out.trim().split("\n")).to.deep.equal(["RTC UTC", "CHRONY INSTALLED SYNCED"]);
      expect(log).to.match(/apt-get .*update/);
    });

    it("apt fails: the hardware clock stays fixed and the reason comes back", () => {
      let { out } = runFixScript({ synced: true, chronyInstalled: true, apt: "lock" });
      expect(out.trim().split("\n")).to.deep.equal(["RTC UTC", "CHRONY FAIL E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 812 (unattended-upgr)"]);
      ({ out } = runFixScript({ synced: true, chronyInstalled: true, apt: "silent" }));
      expect(out.trim().split("\n")).to.deep.equal(["RTC UTC", "CHRONY FAIL apt-get exit code 1"]);
    });

    it("the hardware clock can't be written: says so and still installs chrony", () => {
      const { out } = runFixScript({ synced: true, chronyInstalled: true, apt: "ok", hwclockFails: true });
      expect(out.trim().split("\n")).to.deep.equal(["RTC FAIL", "CHRONY INSTALLED SYNCED"]);
    });
  });

  it("parseFixOutput", () => {
    expect(hostClock.parseFixOutput("NOTSYNCED\n")).to.deep.equal({ notSynced: true, rtc: null, chrony: null, chronySynced: false, chronyError: null });
    expect(hostClock.parseFixOutput("RTC UTC\nCHRONY INSTALLED\n")).to.deep.equal({ notSynced: false, rtc: "utc", chrony: "installed", chronySynced: false, chronyError: null });
    expect(hostClock.parseFixOutput("RTC UTC\nCHRONY INSTALLED SYNCED\n")).to.include({ chrony: "installed", chronySynced: true });
    expect(hostClock.parseFixOutput("RTC UTC\nCHRONY ALREADY\n")).to.include({ chrony: "already" });
    expect(hostClock.parseFixOutput("RTC FAIL\nCHRONY FAIL E: Unable to locate package chrony\n")).to.deep.equal({
      notSynced: false,
      rtc: "failed",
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
    expect(await m.readClock()).to.deep.equal({ offsetAtBootSeconds: null, rtcLocal: false, synced: null, timeDaemon: "chronyd" });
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
    expect(r.result).to.deep.equal({ rtc: "utc", chrony: "installed", chronySynced: true, chronyError: null });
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
    answer = () => new Promise(resolve => (release = resolve));
    const first = fixClock();
    err = await fixClock().catch(e => e);
    expect(err.message).to.equal("The clock is being fixed already. Wait a few minutes and look again.");
    release({ notSynced: false, rtc: "utc", chrony: "already", chronySynced: false, chronyError: null });
    expect((await first).message).to.equal("Clock: the built-in clock is set correctly; chrony already keeps the time");
  });
});
