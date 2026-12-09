const expect = require("chai").expect;
const proxyquire = require("proxyquire");
const { parseHostOutput, HOST_SCRIPT, HOST_TIMEOUT, hostCommandArgs, CLOCK_LINES } = require("modules/diagnostics/host");

// HAND-WRITTEN sample of the host script's output, from the formats of
// /proc/uptime, /proc/loadavg, /proc/meminfo, /etc/os-release, df -kP,
// `ip -o link`, `ip -o -4 addr`, `ip route`, /sys/class/net and hwmon on a
// Debian 12 box using Wi-Fi with an unplugged Ethernet port. Not captured
// from a real box.
const SAMPLE = [
  "### uptime",
  "7260.51 54321.00",
  "### loadavg",
  "2.15 1.80 1.42 3/812 12345",
  "### cores",
  "16",
  "### meminfo",
  "MemTotal:       32768000 kB",
  "MemFree:          512000 kB",
  "MemAvailable:    1024000 kB",
  "SwapTotal:       2097148 kB",
  "SwapFree:          97148 kB",
  "### os",
  'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
  'NAME="Debian GNU/Linux"',
  "### kernel",
  "6.1.0-26-amd64",
  "### df",
  "Filesystem     1024-blocks       Used Available Capacity Mounted on",
  "/dev/nvme0n1p2 1919727620 1612571200 209478660      89% /",
  "### links",
  "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\\    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00",
  "2: enp2s0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 qdisc mq state DOWN mode DEFAULT group default qlen 1000\\    link/ether 00:11:22:33:44:55 brd ff:ff:ff:ff:ff:ff",
  "3: wlp3s0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DORMANT group default qlen 1000\\    link/ether 66:77:88:99:aa:bb brd ff:ff:ff:ff:ff:ff",
  "4: docker0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default \\    link/ether 02:42:ac:11:00:01 brd ff:ff:ff:ff:ff:ff",
  "5: br-4f2a1c: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default \\    link/ether 02:42:ac:21:00:01 brd ff:ff:ff:ff:ff:ff",
  "7: veth1a2b3c@if6: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue master br-4f2a1c state UP mode DEFAULT group default \\    link/ether 3a:44:55:66:77:88 brd ff:ff:ff:ff:ff:ff link-netnsid 0",
  "8: tun0: <POINTOPOINT,MULTICAST,NOARP,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UNKNOWN mode DEFAULT group default qlen 500\\    link/none ",
  "### addrs",
  "1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever",
  "3: wlp3s0    inet 192.168.1.23/24 brd 192.168.1.255 scope global dynamic wlp3s0\\       valid_lft 85000sec preferred_lft 85000sec",
  "4: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever",
  "8: tun0    inet 10.20.0.1/24 scope global tun0\\       valid_lft forever preferred_lft forever",
  "### routes",
  "default via 192.168.1.1 dev wlp3s0 proto dhcp metric 600 ",
  "default via 192.168.0.1 dev enp2s0 proto dhcp metric 20100 linkdown ",
  "172.33.0.0/16 dev br-4f2a1c proto kernel scope link src 172.33.1.7 ",
  "192.168.1.0/24 dev wlp3s0 proto kernel scope link src 192.168.1.23 metric 600 ",
  "### netstate",
  "br-4f2a1c up 1 -",
  "docker0 up 1 -",
  "enp2s0 down 0 -",
  "lo unknown 1 -",
  "tun0 unknown 1 -",
  "veth1a2b3c up 1 -",
  "wlp3s0 up 1 wireless",
  "### hwmon",
  "acpitz\t\t27800",
  "nvme\tComposite\t81850",
  "nvme\tSensor 1\t79850",
  "k10temp\tTctl\t65125",
  "amdgpu\tedge\t",
  "acpitz\t\t0",
  "pch_cannonlake\t\t-40000",
  "bogus\tbroken\t255000",
  "### tz",
  "+0200",
  "### dmesg",
  // boot (the box booted 07:59:00Z = 09:59:00 local): no fault, all ignored
  "[Wed Oct 14 09:59:01 2026] mce: CPU0: Thermal monitoring enabled (TM1)",
  "[Wed Oct 14 09:59:01 2026] mce: CPU supports 10 MCE banks",
  "[Wed Oct 14 09:59:01 2026] MCE: In-kernel MCE decoding enabled.",
  "[Wed Oct 14 09:59:02 2026] nvme nvme0: Shutdown timeout set to 8 seconds",
  "[Wed Oct 14 09:59:01 2026] thermal_sys: Registered thermal governor 'step_wise'",
  "[Wed Oct 14 09:59:02 2026] ACPI: thermal: Thermal Zone [TZ00] (28 C)",
  "[Wed Oct 14 09:59:03 2026] ata1: SATA link down (SStatus 0 SControl 300)",
  "[Wed Oct 14 09:59:10 2026] r8169 0000:02:00.0 enp2s0: Link is Down",
  "[Wed Oct 14 09:59:14 2026] e1000e: enp2s0 NIC Link is Up 1000 Mbps Full Duplex, Flow Control: None",
  // after boot
  "[Wed Oct 14 10:03:02 2026] r8169 0000:02:00.0 enp2s0: Link is Down",
  "[Wed Oct 14 10:03:09 2026] r8169 0000:02:00.0 enp2s0: Link is Up - 1Gbps/Full - flow control rx/tx",
  "[Wed Oct 14 10:05:00 2026] br-4f2a1c: port 3(veth1a2b3c) entered disabled state",
  "[Wed Oct 14 10:05:00 2026] veth1a2b3c: link is down",
  "[Wed Oct 14 10:10:44 2026] nvme nvme0: I/O 12 QID 3 timeout, reset controller",
  "[Wed Oct 14 10:20:00 2026] ata2.00: failed command: READ FPDMA QUEUED",
  "[Wed Oct 14 10:30:00 2026] mce: [Hardware Error]: Machine check events logged",
  "[Wed Oct 14 10:40:00 2026] java invoked oom-killer: gfp_mask=0x140cca(GFP_HIGHUSER_MOVABLE|__GFP_COMP), order=0, oom_score_adj=0",
  "[Wed Oct 14 10:40:00 2026] Out of memory: Killed process 4242 (java) total-vm:30000000kB, anon-rss:20000000kB",
  "[Wed Oct 14 10:41:00 2026] wlp3s0: deauthenticating from 11:22:33:44:55:66 by local choice (Reason: 3=DEAUTH_LEAVING)",
  "### end",
  ""
].join("\n");

describe("Module: diagnostics/host", () => {
  const now = Date.parse("2026-10-14T10:00:00Z");

  it("parses the box: uptime, load, memory, disk, OS, temperatures, kernel log", () => {
    const { host } = parseHostOutput(SAMPLE, now);
    expect(host.uptimeSeconds).to.equal(7260);
    expect(host.bootedAt).to.equal(new Date(now - 7260 * 1000).toISOString());
    expect(host.loadavg).to.deep.equal([2.15, 1.8, 1.42]);
    expect(host.cores).to.equal(16);
    expect(host.memTotalMB).to.equal(32000);
    expect(host.memAvailableMB).to.equal(1000);
    expect(host.swapTotalMB).to.equal(2048);
    expect(host.swapUsedMB).to.equal(2048 - 95);
    expect(host.kernel).to.equal("6.1.0-26-amd64");
    expect(host.os).to.equal("Debian GNU/Linux 12 (bookworm)");
    expect(host.rootDisk).to.deep.equal({ totalGB: 1830.8, usedGB: 1537.9, availableGB: 199.8 });
    expect(host.temperatures).to.deep.equal([
      { name: "acpitz", celsius: 27.8 },
      { name: "nvme Composite", celsius: 81.9 },
      { name: "nvme Sensor 1", celsius: 79.9 },
      { name: "k10temp Tctl", celsius: 65.1 }
    ]);
    expect(host.dmesg.oom).to.have.length(2);
    // boot lines that name thermal/MCE/SATA are not faults
    expect(host.dmesg.hardware).to.deep.equal([
      "[Wed Oct 14 10:10:44 2026] nvme nvme0: I/O 12 QID 3 timeout, reset controller",
      "[Wed Oct 14 10:20:00 2026] ata2.00: failed command: READ FPDMA QUEUED",
      "[Wed Oct 14 10:30:00 2026] mce: [Hardware Error]: Machine check events logged"
    ]);
    // no boot link lines, no SATA port, no Docker veth noise
    expect(host.dmesg.network).to.deep.equal([
      "[Wed Oct 14 10:03:02 2026] r8169 0000:02:00.0 enp2s0: Link is Down",
      "[Wed Oct 14 10:03:09 2026] r8169 0000:02:00.0 enp2s0: Link is Up - 1Gbps/Full - flow control rx/tx",
      "[Wed Oct 14 10:41:00 2026] wlp3s0: deauthenticating from 11:22:33:44:55:66 by local choice (Reason: 3=DEAUTH_LEAVING)"
    ]);
  });

  it("the reviewer's boot sample: nothing to report", () => {
    const boot = [
      "### uptime",
      "100.00 50.00",
      "### tz",
      "+0000",
      "### dmesg",
      "[Wed Oct 14 09:58:21 2026] mce: CPU0: Thermal monitoring enabled (TM1)",
      "[Wed Oct 14 09:58:21 2026] thermal_sys: Registered thermal governor 'step_wise'",
      "[Wed Oct 14 09:58:22 2026] ACPI: thermal: Thermal Zone [TZ00] (28 C)",
      "[Wed Oct 14 09:58:22 2026] MCE: In-kernel MCE decoding enabled.",
      "[Wed Oct 14 09:58:22 2026] nvme nvme0: Shutdown timeout set to 10 seconds",
      "[Wed Oct 14 09:58:23 2026] ata1: SATA link down (SStatus 0 SControl 300)",
      "[Wed Oct 14 09:58:30 2026] r8169 0000:02:00.0 enp2s0: Link is Down",
      "[Wed Oct 14 09:58:34 2026] r8169 0000:02:00.0 enp2s0: Link is Up - 1Gbps/Full",
      "[Wed Oct 14 09:58:35 2026] e1000e: eno1 NIC Link is Up 1000 Mbps Full Duplex"
    ].join("\n");
    const { host } = parseHostOutput(boot, now);
    expect(host.dmesg).to.deep.equal({ oom: [], hardware: [], network: [], nic: [] });
  });

  it("critical temperature and thermal shutdown are hardware faults", () => {
    const out = [
      "### uptime",
      "99999.00 1.00",
      "### dmesg",
      "[Wed Oct 14 09:00:00 2026] thermal thermal_zone0: critical temperature reached (105 C), shutting down",
      "[Wed Oct 14 09:00:01 2026] CPU0: Core temperature above threshold, cpu clock throttled"
    ].join("\n");
    const { host } = parseHostOutput(out, now);
    expect(host.dmesg.hardware).to.have.length(1);
    expect(host.dmesg.hardware[0]).to.include("critical temperature");
  });

  // Captured from the test box (Debian 11, systemd 247) with the host script,
  // trimmed: the boot before ended with a reboot from the terminal
  const PREV_CLEAN = [
    "### prevstart",
    "2026-10-05T09:16:08+0200 AVADO kernel: Linux version 5.10.0-18-amd64 (debian-kernel@lists.debian.org) (gcc-10 (Debian 10.2.1-6) 10.2.1 20210110, GNU ld (GNU Binutils for Debian) 2.35.2) #1 SMP Debian 5.10.140-1 (2022-09-02)",
    "### prevend",
    "2026-10-20T22:34:36+0200 AVADO systemd-shutdown[1]: Syncing filesystems and block devices.",
    "2026-10-20T22:34:36+0200 AVADO systemd-shutdown[1]: Sending SIGTERM to remaining processes...",
    "2026-10-20T22:34:36+0200 AVADO systemd-journald[361]: Journal stopped",
    "### prevkernel",
    "2026-10-20T04:43:19+0200 AVADO kernel: traps: zerotier-one[1770838] general protection fault ip:7f00a69b3ad3 sp:7f00a61ba788 error:0 in ld-musl-x86_64.so.1[7f00a6982000+57000]",
    "2026-10-20T22:34:34+0200 AVADO kernel: device veth986d113 left promiscuous mode",
    "2026-10-20T22:34:34+0200 AVADO kernel: br-27250cd47b76: port 7(veth986d113) entered disabled state",
    "2026-10-20T22:34:36+0200 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Down",
    "2026-10-20T22:34:36+0200 AVADO systemd-shutdown[1]: Syncing filesystems and block devices.",
    "2026-10-20T22:34:36+0200 AVADO systemd-shutdown[1]: Sending SIGTERM to remaining processes...",
    "### crashdumps",
    "### crashlast",
    "### end"
  ].join("\n");

  it("the boot before: a proper shutdown, its link going down while it shut down is no fault", () => {
    const { host } = parseHostOutput(PREV_CLEAN, now);
    expect(host.previousBoot).to.deep.equal({
      startedAt: "2026-10-05T07:16:08.000Z",
      endedAt: "2026-10-20T20:34:36.000Z",
      cleanShutdown: true,
      oom: [],
      hardware: [],
      network: [],
      nic: [],
      // a program that crashed (zerotier-one) is not a kernel crash
      crash: [],
      lastLines: [
        "2026-10-20T04:43:19+0200 AVADO kernel: traps: zerotier-one[1770838] general protection fault ip:7f00a69b3ad3 sp:7f00a61ba788 error:0 in ld-musl-x86_64.so.1[7f00a6982000+57000]",
        "2026-10-20T22:34:36+0200 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Down",
        "2026-10-20T22:34:36+0200 AVADO systemd-shutdown[1]: Syncing filesystems and block devices.",
        "2026-10-20T22:34:36+0200 AVADO systemd-shutdown[1]: Sending SIGTERM to remaining processes..."
      ]
    });
    expect(host.crashDumps).to.equal(null);
  });

  it("the boot before: no proper shutdown (captured from the test box: power cut)", () => {
    const out = [
      "### prevstart",
      "2026-09-24T09:29:48+0200 AVADO kernel: Linux version 5.10.0-18-amd64 (debian-kernel@lists.debian.org) #1 SMP Debian 5.10.140-1 (2022-09-02)",
      "### prevend",
      "2026-10-05T09:17:03+0200 AVADO sudo[3876414]: pam_unix(sudo:session): session closed for user root",
      "2026-10-05T09:17:08+0200 AVADO sudo[3876427]:    avado : PWD=/home/avado ; USER=root ; COMMAND=/usr/bin/grep -qiE checkpoint /dev/fd/63",
      "### prevkernel",
      "2026-10-04T14:18:46+0200 AVADO kernel: br-27250cd47b76: port 9(veth07b1a67) entered forwarding state",
      "2026-10-04T14:18:47+0200 AVADO kernel: eth0: renamed from veth115dfb7",
      "2026-10-04T14:18:47+0200 AVADO kernel: IPv6: ADDRCONF(NETDEV_CHANGE): veth07b1a67: link becomes ready"
    ].join("\n");
    const { host } = parseHostOutput(out, now);
    expect(host.previousBoot.cleanShutdown).to.equal(false);
    expect(host.previousBoot.startedAt).to.equal("2026-09-24T07:29:48.000Z");
    expect(host.previousBoot.endedAt).to.equal("2026-10-05T07:17:08.000Z");
    // Docker's interfaces only: nothing to show
    expect(host.previousBoot.lastLines).to.deep.equal([]);
  });

  it("the boot before: a crash, a frozen network card and a flapping link before it stopped", () => {
    const out = [
      "### prevstart",
      "2026-11-30T05:14:00+02:00 AVADO kernel: Linux version 6.1.0-26-amd64",
      "### prevend",
      "2026-11-30T07:59:58+02:00 AVADO kernel: INFO: task kworker/3:1:123 blocked for more than 120 seconds.",
      "### prevkernel",
      // links coming up while it booted
      "2026-11-30T05:14:20+02:00 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Up - 1Gbps/Full",
      "2026-11-30T07:40:00+02:00 AVADO kernel: NETDEV WATCHDOG: enp2s0 (r8169): transmit queue 0 timed out",
      "2026-11-30T07:40:01+02:00 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Down",
      "2026-11-30T07:40:05+02:00 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Up - 1Gbps/Full",
      "2026-11-30T07:50:00+02:00 AVADO kernel: java invoked oom-killer: gfp_mask=0x140cca(GFP_HIGHUSER_MOVABLE|__GFP_COMP), order=0, oom_score_adj=0",
      "2026-11-30T07:55:00+02:00 AVADO kernel: watchdog: BUG: soft lockup - CPU#2 stuck for 22s! [java:4242]",
      "2026-11-30T07:59:58+02:00 AVADO kernel: INFO: task kworker/3:1:123 blocked for more than 120 seconds.",
      // no proper shutdown: a link going down at the end counts
      "2026-11-30T07:59:58+02:00 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Down"
    ].join("\n");
    const { host } = parseHostOutput(out, now);
    const p = host.previousBoot;
    expect(p.cleanShutdown).to.equal(false);
    // systemd 250 and newer: "+02:00"
    expect(p.startedAt).to.equal("2026-11-30T03:14:00.000Z");
    expect(p.endedAt).to.equal("2026-11-30T05:59:58.000Z");
    expect(p.nic).to.deep.equal(["2026-11-30T07:40:00+02:00 AVADO kernel: NETDEV WATCHDOG: enp2s0 (r8169): transmit queue 0 timed out"]);
    expect(p.network).to.have.length(4);
    expect(p.network[0]).to.include("NETDEV WATCHDOG");
    expect(p.network[3]).to.include("07:59:58+02:00 AVADO kernel: r8169 0000:02:00.0 enp2s0: Link is Down");
    expect(p.oom).to.have.length(1);
    expect(p.crash).to.deep.equal([
      "2026-11-30T07:55:00+02:00 AVADO kernel: watchdog: BUG: soft lockup - CPU#2 stuck for 22s! [java:4242]",
      "2026-11-30T07:59:58+02:00 AVADO kernel: INFO: task kworker/3:1:123 blocked for more than 120 seconds."
    ]);
    expect(p.lastLines).to.have.length(8);
  });

  it("the boot before: its last 15 kernel lines", () => {
    const kernel = Array.from({ length: 20 }, (_, i) => `2026-11-30T07:${String(i + 10).padStart(2, "0")}:00+0200 AVADO kernel: line ${i}`);
    const out = ["### prevend", "2026-11-30T07:59:00+0200 AVADO systemd-journald[361]: Journal stopped", "### prevkernel", ...kernel].join("\n");
    const { host } = parseHostOutput(out, now);
    expect(host.previousBoot.lastLines).to.have.length(15);
    expect(host.previousBoot.lastLines[14]).to.include("line 19");
    // no start line: no boot-time filter, and no crash
    expect(host.previousBoot.startedAt).to.equal(null);
    expect(host.previousBoot.crash).to.deep.equal([]);
  });

  it("the boot before: no start line (its read timed out), the kernel's first line of that boot instead", () => {
    // papacoins 2026-12-01: "? to 2026-11-30T20:33:44", and the links coming
    // up while it booted counted as network trouble
    const kernelFrom = first => [
      ...first,
      "2026-11-30T21:08:49+0100 AVADO kernel: r8169 0000:02:00.0 eno1: Link is Down",
      "2026-11-30T21:08:52+0100 AVADO kernel: r8169 0000:02:00.0 eno1: Link is Up - 1Gbps/Full - flow control rx/tx",
      "2026-11-30T21:09:00+0100 AVADO kernel: 8021q: 802.1Q VLAN Support v1.8"
    ];
    const out = first =>
      ["### prevend", "2026-11-30T21:33:44+0100 AVADO dockerd[812]: level=info msg=\"ignoring event\"", "### prevstart", "### prevkernel", ...kernelFrom(first)].join("\n");
    const p = parseHostOutput(out(["2026-11-30T21:08:47+0100 AVADO kernel: Linux version 5.10.0-18-amd64 (debian-kernel@lists.debian.org)"]), now).host.previousBoot;
    expect(p.startedAt).to.equal("2026-11-30T20:08:47.000Z");
    expect(p.endedAt).to.equal("2026-11-30T20:33:44.000Z");
    expect(p.cleanShutdown).to.equal(false);
    expect(p.network).to.deep.equal([]);
    // the 300 lines don't reach back to it: start unknown, nothing guessed
    const q = parseHostOutput(out([]), now).host.previousBoot;
    expect(q.startedAt).to.equal(null);
    expect(q.network).to.have.length(2);
  });

  it("the first journal read gets 6 s and reads how the boot ended; the whole run 15 s", () => {
    expect(HOST_SCRIPT).to.include('&& TJ="timeout -k 1 6"');
    expect(HOST_SCRIPT).to.include("echo; echo '### prevend'; $TJ journalctl -b -1");
    expect(HOST_SCRIPT.indexOf("journalctl")).to.equal(HOST_SCRIPT.indexOf("$TJ journalctl") + 4);
    expect(HOST_TIMEOUT).to.equal(15000);
  });

  // smartctl 7.2 -j -i -H -A of an NVMe drive (trimmed; the serial number
  // is in it and must never come out)
  const smartJson = (log = {}, extra = {}) =>
    JSON.stringify(
      {
        json_format_version: [1, 0],
        smartctl: { version: [7, 2], exit_status: 0 },
        device: { name: "/dev/nvme0", type: "nvme", protocol: "NVMe" },
        model_name: "Samsung SSD 990 PRO 2TB",
        serial_number: "S7DNNJ0W123456X",
        firmware_version: "4B2QJXD7",
        nvme_total_capacity: 2000398934016,
        smart_status: { passed: true, nvme: { value: 0 } },
        nvme_smart_health_information_log: {
          critical_warning: 0,
          temperature: 47,
          available_spare: 100,
          available_spare_threshold: 10,
          percentage_used: 3,
          data_units_read: 123456789,
          data_units_written: 234567890,
          power_cycles: 61,
          power_on_hours: 7311,
          unsafe_shutdowns: 45,
          media_errors: 0,
          num_err_log_entries: 12,
          warning_temp_time: 0,
          critical_comp_time: 0,
          ...log
        },
        ...extra
      },
      null,
      2
    );

  it("NVMe drives: what /sys says, each one's health record, never the serial number", () => {
    const out = [
      "### nvme",
      "nvme0\tSamsung SSD 990 PRO 2TB                 \t4B2QJXD7\tlive",
      "nvme1\tWD_BLACK SN850X 2000GB\t620311WD\tlive",
      "### nvmeapst",
      "100000",
      "### smart",
      "@@ nvme0",
      smartJson(),
      "@@ nvme1",
      smartJson(
        { critical_warning: 4, media_errors: 17, available_spare: 8, percentage_used: 101, critical_comp_time: 12 },
        { model_name: "WD_BLACK SN850X 2000GB", smart_status: { passed: false, nvme: { value: 4 } } }
      ),
      "### lvm",
      "  root|rootvg|linear|/dev/nvme0n1p3(0)",
      "  root|rootvg|linear|/dev/nvme1n1(0)",
      "  swap_1|rootvg|linear|/dev/nvme0n1p3(476000)"
    ].join("\n");
    const { host } = parseHostOutput(out, now);
    expect(JSON.stringify(host)).to.not.include("S7DNNJ0W123456X");
    expect(host.nvme.apstMaxLatencyUs).to.equal(100000);
    expect(host.nvme.drives).to.have.length(2);
    expect(host.nvme.drives[0]).to.deep.equal({
      name: "nvme0",
      model: "Samsung SSD 990 PRO 2TB",
      firmware: "4B2QJXD7",
      state: "live",
      capacityBytes: 2000398934016,
      smart: {
        passed: true,
        criticalWarning: 0,
        temperature: 47,
        availableSpare: 100,
        spareThreshold: 10,
        percentUsed: 3,
        mediaErrors: 0,
        errorLogEntries: 12,
        unsafeShutdowns: 45,
        powerOnHours: 7311,
        writtenTB: 120.1,
        warningTempMinutes: 0,
        criticalTempMinutes: 0
      },
      smartError: null
    });
    expect(host.nvme.drives[1].smart).to.include({ passed: false, criticalWarning: 4, mediaErrors: 17, availableSpare: 8, percentUsed: 101, criticalTempMinutes: 12 });
    expect(host.lvm).to.deep.equal([
      { lv: "root", vg: "rootvg", segtype: "linear", devices: ["/dev/nvme0n1p3", "/dev/nvme1n1"] },
      { lv: "swap_1", vg: "rootvg", segtype: "linear", devices: ["/dev/nvme0n1p3"] }
    ]);
  });

  it("NVMe drives without smartctl, a drive that stopped, a drive smartctl couldn't read", () => {
    const out = [
      "### nvme",
      "nvme0\tSamsung SSD 980 PRO 2TB\t5B2QGXA7\tlive",
      "nvme1\tKINGSTON SNV2S2000G\tSBM02103\tdead",
      "nvme2\tCT2000P3SSD8\tP9CR30A\tlive",
      "### nvmeapst",
      "0",
      "### smart",
      "@@ nvme0 missing",
      "@@ nvme1",
      JSON.stringify({ smartctl: { exit_status: 2, messages: [{ string: "Smartctl open device: /dev/nvme1 failed: No such device", severity: "error" }] } }),
      "@@ nvme2"
    ].join("\n");
    const { host } = parseHostOutput(out, now);
    const [a, b, c] = host.nvme.drives;
    expect(host.nvme.apstMaxLatencyUs).to.equal(0);
    expect(a).to.include({ state: "live", smart: null, smartError: "smartctl is not installed" });
    expect(b).to.include({ state: "dead", smart: null, smartError: "Smartctl open device: /dev/nvme1 failed: No such device" });
    expect(c).to.include({ smart: null, smartError: "smartctl gave no answer" });
    expect(host.lvm).to.equal(null);
  });

  it("the clock: 52 minutes fast when this boot started (test box 2026-12-01: hardware clock in local time, drifted)", () => {
    // journalctl -o json: wall clock and time since boot, in µs
    const entry = (realtime, monotonic) => JSON.stringify({ __CURSOR: "s=1", __REALTIME_TIMESTAMP: String(realtime), __MONOTONIC_TIMESTAMP: String(monotonic), _BOOT_ID: "b" });
    const BOOT_US = Date.parse("2026-12-01T09:05:52Z") * 1000;
    const FAST_US = 52 * 60 * 1e6;
    const out = (first, last, rtc = "LOCAL", synced = true, daemon = "systemd-timesyncd") =>
      [
        "### clockfirst",
        first,
        "### clocklast",
        last,
        "### clockrtc",
        "0.000000 1606312476 0.000000",
        "1606312476",
        rtc,
        "### clocksync",
        synced ? "synced" : "",
        "### clockdaemon",
        daemon
      ].join("\n");
    // the first entry 2 s after boot, read off the fast clock; the last one 6 min in, after network time
    let c = parseHostOutput(out(entry(BOOT_US + FAST_US + 2e6, 2e6), entry(BOOT_US + 360e6, 360e6)), now).host.clock;
    expect(c).to.deep.equal({ offsetAtBootSeconds: 3120, rtcLocal: true, synced: true, timeDaemon: "systemd-timesyncd", unfinishedInstall: [], restartsApps: false });
    // a clock that started 90 s slow, hardware clock in UTC, not synced (yet)
    c = parseHostOutput(out(entry(BOOT_US - 90e6 + 2e6, 2e6), entry(BOOT_US + 360e6, 360e6), "UTC", false, "chronyd"), now).host.clock;
    expect(c).to.deep.equal({ offsetAtBootSeconds: -90, rtcLocal: false, synced: null, timeDaemon: "chronyd", unfinishedInstall: [], restartsApps: false });
    // never stepped
    c = parseHostOutput(out(entry(BOOT_US + 2e6, 2e6), entry(BOOT_US + 360e6, 360e6)), now).host.clock;
    expect(c.offsetAtBootSeconds).to.equal(0);
    // no journal: offset unknown
    c = parseHostOutput(out("", "", "LOCAL", true, ""), now).host.clock;
    expect(c).to.deep.equal({ offsetAtBootSeconds: null, rtcLocal: true, synced: true, timeDaemon: null, unfinishedInstall: [], restartsApps: false });
    expect(parseHostOutput(SAMPLE, now).host.clock).to.equal(null);
  });

  it("clock: lists the packages an interrupted install left half-done, and whether finishing them restarts every app", () => {
    const base = ["### clockrtc", "0.0 0 0.0", "0", "UTC", "### clocksync", "synced", "### clockdaemon", "systemd-timesyncd"];
    // a power cut during an apt run left containerd unpacked but not configured (Jessiequeen's box, 2026-12-09)
    let c = parseHostOutput([...base, "### clockdpkg", "containerd.io", "man-db"].join("\n"), now).host.clock;
    expect(c.unfinishedInstall).to.deep.equal(["containerd.io", "man-db"]);
    expect(c.restartsApps).to.equal(true);
    c = parseHostOutput([...base, "### clockdpkg", "man-db"].join("\n"), now).host.clock;
    expect(c.unfinishedInstall).to.deep.equal(["man-db"]);
    expect(c.restartsApps).to.equal(false);
    // nothing half-done, or an older DAPPMANAGER's output without the section
    c = parseHostOutput([...base, "### clockdpkg"].join("\n"), now).host.clock;
    expect(c.unfinishedInstall).to.deep.equal([]);
    expect(c.restartsApps).to.equal(false);
    c = parseHostOutput(base.join("\n"), now).host.clock;
    expect(c.unfinishedInstall).to.deep.equal([]);
  });

  it("the clock lines ask dpkg for half-done packages", () => {
    expect(CLOCK_LINES.join("\n")).to.include("### clockdpkg");
    expect(CLOCK_LINES.join("\n")).to.include("db:Status-Abbrev");
  });

  it("no NVMe drive (or an older run): null", () => {
    const { host } = parseHostOutput(SAMPLE, now);
    expect(host.nvme).to.equal(null);
    expect(host.lvm).to.equal(null);
  });

  it("no earlier boot in the journal, no crash dumps: null", () => {
    const { host } = parseHostOutput(SAMPLE, now);
    expect(host.previousBoot).to.equal(null);
    expect(host.crashDumps).to.equal(null);
  });

  it("the saved crash dumps and the crash lines of the newest", () => {
    const out = [
      "### uptime",
      "100.00 50.00",
      "### crashdumps",
      "1732460000 /var/lib/systemd/pstore/173246000000001/dmesg-efi-173246000001001",
      "1764470000 /sys/fs/pstore/dmesg-efi-176447000001001",
      " /sys/fs/pstore/dmesg-efi-176447000002001",
      "### crashlast",
      "Panic#1 Part1",
      "<0>[ 9000.123456] Kernel panic - not syncing: Fatal exception in interrupt",
      "<4>[ 9000.100000] RIP: 0010:net_rx_action+0x29f/0x3c0",
      "### end"
    ].join("\n");
    const { host } = parseHostOutput(out, now);
    expect(host.crashDumps).to.deep.equal({
      files: [
        { savedAt: "2024-11-24T14:53:20.000Z", file: "/var/lib/systemd/pstore/173246000000001/dmesg-efi-173246000001001" },
        { savedAt: "2025-11-30T02:33:20.000Z", file: "/sys/fs/pstore/dmesg-efi-176447000001001" },
        // stat failed: no time
        { savedAt: null, file: "/sys/fs/pstore/dmesg-efi-176447000002001" }
      ],
      lastLines: [
        "Panic#1 Part1",
        "<0>[ 9000.123456] Kernel panic - not syncing: Fatal exception in interrupt",
        "<4>[ 9000.100000] RIP: 0010:net_rx_action+0x29f/0x3c0"
      ]
    });
  });

  it("a frozen network card in this boot's kernel log", () => {
    const out = SAMPLE.replace("### end", "[Wed Oct 14 10:50:00 2026] NETDEV WATCHDOG: enp2s0 (r8169): transmit queue 0 timed out\n### end");
    const { host } = parseHostOutput(out, now);
    expect(host.dmesg.nic).to.deep.equal(["[Wed Oct 14 10:50:00 2026] NETDEV WATCHDOG: enp2s0 (r8169): transmit queue 0 timed out"]);
  });

  it("parses the interfaces without docker's, and the default route with the lowest metric", () => {
    const { network } = parseHostOutput(SAMPLE, now);
    expect(network.interfaces).to.deep.equal([
      { name: "enp2s0", type: "ethernet", up: false, carrier: false, ipv4: [] },
      { name: "wlp3s0", type: "wifi", up: true, carrier: true, ipv4: ["192.168.1.23"] },
      { name: "tun0", type: "other", up: false, carrier: true, ipv4: ["10.20.0.1"] }
    ]);
    expect(network.defaultRoute).to.deep.equal({ interface: "wlp3s0", gateway: "192.168.1.1" });
  });

  it("keeps only the last 10 matching kernel lines per kind", () => {
    const lines = Array.from({ length: 15 }, (_, i) => `[x] Out of memory: Killed process ${i} (geth)`);
    const out = SAMPLE.replace("### end", [...lines, "### end"].join("\n"));
    const { host } = parseHostOutput(out, now);
    expect(host.dmesg.oom).to.have.length(10);
    expect(host.dmesg.oom[9]).to.include("Killed process 14");
  });

  it("an empty hwmon, no swap, no default route", () => {
    const out = SAMPLE.replace(/### hwmon[\s\S]*?### dmesg/, "### hwmon\n### dmesg")
      .replace("SwapTotal:       2097148 kB", "SwapTotal:             0 kB")
      .replace("SwapFree:          97148 kB", "SwapFree:              0 kB")
      .replace(/### routes[\s\S]*?### netstate/, "### routes\n### netstate");
    const { host, network } = parseHostOutput(out, now);
    expect(host.temperatures).to.deep.equal([]);
    expect(host.swapUsedMB).to.equal(0);
    expect(network.defaultRoute).to.equal(null);
  });

  it("rejects output without sections", () => {
    expect(() => parseHostOutput("chroot: can't execute 'sh'", now)).to.throw(/unexpected output/);
  });

  it("is ONE named, privileged busybox run that chroots into the host and only reads", () => {
    const args = hostCommandArgs();
    expect(args.slice(0, 13)).to.deep.equal([
      "run", "--rm", "--name", "dappmanager-diag-host", "--privileged", "--net=host", "--pid=host", "-v", "/:/host", "busybox", "chroot", "/host", "sh"
    ]);
    expect(args[14]).to.equal(HOST_SCRIPT);
    for (const s of ["uptime", "tz", "loadavg", "meminfo", "os", "kernel", "df", "links", "addrs", "routes", "netstate", "hwmon", "dmesg", "prevstart", "prevend", "prevkernel", "crashdumps", "crashlast", "nvme", "nvmeapst", "smart", "lvm", "clockfirst", "clocklast", "clockrtc", "clocksync", "clockdaemon"]) {
      // on its own line even after a file without a final newline
      expect(HOST_SCRIPT).to.include(`echo; echo '### ${s}'`);
    }
    const noRedirects = HOST_SCRIPT.replace(/2>\/dev\/null|>\/dev\/null|2>&1/g, "");
    expect(noRedirects).to.not.match(/\b(rm|mv|kill|reboot|tee|dd)\b|>/);
  });

  it("every read is under timeout when the host has it; sensors come last", () => {
    expect(HOST_SCRIPT).to.include('command -v timeout >/dev/null 2>&1 && T="timeout -k 1 3"');
    const body = HOST_SCRIPT.split("\n").filter(l => l.startsWith("echo; echo '### ") && !l.includes("### end"));
    for (const l of body) {
      const cmd = l.replace(/^echo; echo '### \w+'; /, "");
      // r = $T cat; loops read through r
      expect(cmd, l).to.match(/^(r |\$T |\$TJ |\{ \$T |for )/);
      if (cmd.startsWith("for ")) expect(cmd).to.not.match(/\$\(cat /);
    }
    expect(body[body.length - 1]).to.include("### hwmon");
    expect(HOST_SCRIPT.indexOf("### dmesg")).to.be.below(HOST_SCRIPT.indexOf("### df"));
  });

  function loadRunner(run) {
    const host = proxyquire("modules/diagnostics/host", { "./exec": { run } });
    return host;
  }

  it("runs the script and returns its output", async () => {
    const calls = [];
    const host = loadRunner(async (file, args, opts) => {
      calls.push({ file, args, opts });
      return { code: 0, stdout: SAMPLE, stderr: "" };
    });
    expect(await host.runHostScript()).to.deep.equal({ output: SAMPLE, error: null });
    expect(calls).to.have.length(1);
    expect(calls[0].opts).to.deep.equal({ timeout: 15000 });
  });

  it("at the time limit: returns the sections printed so far at once, the container is removed in the background", async () => {
    const calls = [];
    // cut while reading the sensors
    const partial = SAMPLE.slice(0, SAMPLE.indexOf("### hwmon") + "### hwmon\nacpitz\t\t27800\n".length);
    // Like exec.run: the docker CLI is killed at the timeout; the stuck
    // container makes `docker rm -f` hang too
    const host = loadRunner((file, args, opts) => {
      calls.push(args.slice(0, 3));
      if (args[0] === "run") {
        return new Promise((resolve, reject) =>
          setTimeout(() => reject(Object.assign(Error("timed out after 0 s"), { timedOut: true, stdout: partial })), opts.timeout)
        );
      }
      return new Promise(() => {});
    });
    host._setHostTimeout(30);
    const t0 = Date.now();
    const { output, error } = await host.runHostScript();
    expect(Date.now() - t0).to.be.below(200);
    expect(error).to.equal("timed out after 0 s, kept the sections read until then");
    expect(calls[1]).to.deep.equal(["rm", "-f", "dappmanager-diag-host"]);
    const parsed = parseHostOutput(output, now);
    expect(parsed.host.uptimeSeconds).to.equal(7260);
    expect(parsed.host.rootDisk.totalGB).to.equal(1830.8);
    expect(parsed.network.defaultRoute).to.deep.equal({ interface: "wlp3s0", gateway: "192.168.1.1" });
    expect(parsed.host.temperatures).to.deep.equal([{ name: "acpitz", celsius: 27.8 }]);
  });

  it("a timeout before any section is an error, the container is still removed", async () => {
    const calls = [];
    const host = loadRunner(async (file, args) => {
      calls.push(args[0]);
      if (args[0] === "run") throw Object.assign(Error("timed out after 10 s"), { timedOut: true, stdout: "" });
      return { code: 0, stdout: "", stderr: "" };
    });
    let err;
    await host.runHostScript().catch(e => (err = e));
    expect(err.message).to.equal("timed out after 10 s");
    expect(calls).to.deep.equal(["run", "rm"]);
  });

  it("a container left from an earlier run is removed and the run retried once", async () => {
    const calls = [];
    let first = true;
    const host = loadRunner(async (file, args) => {
      calls.push(args[0]);
      if (args[0] === "run" && first) {
        first = false;
        return { code: 125, stdout: "", stderr: 'docker: Error response from daemon: Conflict. The container name "/dappmanager-diag-host" is already in use by container "abc".' };
      }
      return { code: 0, stdout: args[0] === "run" ? SAMPLE : "", stderr: "" };
    });
    expect((await host.runHostScript()).output).to.equal(SAMPLE);
    expect(calls).to.deep.equal(["run", "rm", "run"]);
  });

  it("concurrent callers share one run", async () => {
    let runs = 0;
    const host = loadRunner(async () => {
      runs++;
      await new Promise(r => setTimeout(r, 10));
      return { code: 0, stdout: SAMPLE, stderr: "" };
    });
    const [a, b] = await Promise.all([host.runHostScript(), host.runHostScript()]);
    expect(a).to.equal(b);
    expect(runs).to.equal(1);
    await host.runHostScript();
    expect(runs).to.equal(2);
  });

  it("masks public IPv4 addresses on interfaces", () => {
    const out = SAMPLE.replace("inet 10.20.0.1/24", "inet 84.255.200.7/24");
    const { network } = parseHostOutput(out, now);
    expect(network.interfaces.find(i => i.name === "tun0").ipv4).to.deep.equal(["<public>"]);
    expect(network.interfaces.find(i => i.name === "wlp3s0").ipv4).to.deep.equal(["192.168.1.23"]);
    expect(JSON.stringify(network)).to.not.include("84.255.200.7");
    const { isPrivateIpv4 } = require("modules/diagnostics/host");
    for (const ip of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "100.127.255.254", "169.254.1.1", "127.0.0.1"]) {
      expect(isPrivateIpv4(ip), ip).to.equal(true);
    }
    for (const ip of ["172.32.0.1", "172.15.0.1", "100.128.0.1", "8.8.8.8", "192.169.0.1", "1.1.1.1"]) {
      expect(isPrivateIpv4(ip), ip).to.equal(false);
    }
  });

  it("scrubs every host line", () => {
    const secret = "f".repeat(64);
    const out = SAMPLE.replace("### end", `[Wed Oct 14 11:00:00 2026] nvme nvme0: I/O error key ${secret} password=hunter2\n### end`);
    const { host } = parseHostOutput(out, now);
    const json = JSON.stringify(host);
    expect(json).to.not.include(secret);
    expect(json).to.not.include("hunter2");
  });
});
