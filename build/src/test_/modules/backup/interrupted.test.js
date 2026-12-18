const expect = require("chai").expect;
const fs = require("fs");
const os = require("os");
const path = require("path");
const proxyquire = require("proxyquire");
const helper = require("modules/backup/helper");

const PRYSM = "eth2validator.avado.dnp.dappnode.eth";

describe("Backup: interrupted jobs", () => {
  describe("after a restart of the DAPPMANAGER", () => {
    it("removes a helper from before, but never one that was started since", async () => {
      const commands = [];
      let helpers = ["avado-backup-run"];
      const backup = proxyquire("modules/backup", {
        "utils/shell": async cmd => {
          commands.push(cmd);
          await new Promise(resolve => setImmediate(resolve));
          if (cmd.startsWith("docker ps")) return helpers.join("\n");
          if (cmd.startsWith("docker rm -f")) helpers = helpers.filter(h => !cmd.endsWith(h));
          return "";
        }
      });
      await Promise.all([backup.ready(), backup.ready()]);
      expect(helpers).to.deep.equal([]);
      helpers = ["avado-backup-restore"];
      await backup.ready();
      expect(helpers, "a new helper").to.deep.equal(["avado-backup-restore"]);
      expect(commands.filter(c => c.startsWith("docker ps"))).to.have.length(1);
    });

    it("tells the owner when a restore was cut off, and leaves a finished one alone", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
      const params = { ...require("params"), DNCORE_DIR: dir, "@noCallThru": true };
      const file = path.join(dir, "backup", "state.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const after = async state => {
        fs.writeFileSync(file, JSON.stringify(state));
        await proxyquire("modules/backup", { params, "utils/shell": async () => "" }).ready();
        return JSON.parse(fs.readFileSync(file, "utf8"));
      };
      const done = { at: "2026-12-01T10:00:00.000Z", ok: true };
      const cut = await after({ lastRestore: done, running: { kind: "restore", at: "2026-12-18T17:00:00.000Z" } });
      expect(cut.running).to.equal(null);
      expect(cut.lastRestore).to.include({ at: "2026-12-18T17:00:00.000Z", ok: false });
      expect(cut.lastRestore.error).to.match(/restarted during the restore/);
      expect((await after({ lastRestore: done, running: { kind: "backup", at: "x" } })).lastRestore).to.deep.equal(done);
      expect((await after({ lastRestore: done, running: null })).lastRestore).to.deep.equal(done);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    for (const [call, kwargs] of [["setup", {}], ["startBackup", {}], ["find", {}], ["startRestore", {}]])
      it(`${call} waits for that clean-up`, async () => {
        let cleaned = false;
        const backup = proxyquire("modules/backup", {
          "utils/shell": async cmd => {
            await new Promise(resolve => setTimeout(resolve, 5));
            if (cmd.startsWith("docker volume rm")) cleaned = true;
            return "";
          }
        });
        await backup[call](kwargs).catch(() => {});
        expect(cleaned).to.equal(true);
      });
  });

  describe("apps after a restore", () => {
    function setupApps() {
      const calls = [];
      const backup = proxyquire("modules/backup", {
        "utils/getPath": { dockerComposeSmart: name => name, "@noCallThru": true },
        "modules/docker": {
          compose: { create: async name => calls.push(`create ${name}`) },
          safe: { compose: { up: async name => calls.push(`start ${name}`) } },
          "@noCallThru": true
        }
      });
      return { backup, calls };
    }
    const app = { name: PRYSM, wasRunning: true, items: [{ name: "validator", validator: true }] };

    it("a validator whose restore was refused runs again", async () => {
      const { backup, calls } = setupApps();
      await backup.restartAfterRestore([app], { packages: [{ name: PRYSM, ok: false, items: [], error: "refused" }] });
      expect(calls).to.deep.equal([`start ${PRYSM}`]);
    });

    it("a validator with half-restored files stays stopped", async () => {
      const { backup, calls } = setupApps();
      const { keptStopped } = await backup.restartAfterRestore([app], {
        packages: [{ name: PRYSM, ok: false, items: [], halfRestored: true, error: "disk" }]
      });
      expect(calls).to.deep.equal([`create ${PRYSM}`]);
      expect(keptStopped).to.deep.equal([app]);
    });
  });

  // Docker starts a stopped container with "restart: always" again when the box
  // reboots, but not one that was never started
  describe("before the files of a restore are copied", () => {
    const VAULT = "vaultwarden.avado.dnp.dappnode.eth";
    const TEKU = "teku.avado.dnp.dappnode.eth";
    function setupStop(failing) {
      const calls = [];
      const backup = proxyquire("modules/backup", {
        "utils/getPath": { dockerComposeSmart: name => name, "@noCallThru": true },
        "modules/docker": {
          compose: {
            stop: async name => calls.push(`stop ${name}`),
            start: async name => calls.push(`start ${name}`),
            create: async (name, o) => {
              if (name === failing) throw Error("compose");
              calls.push(`create ${name} ${JSON.stringify(o)}`);
            }
          },
          "@noCallThru": true
        }
      });
      return { backup, calls };
    }
    const validator = name => ({ name, wasRunning: true, items: [{ name: "validator", validator: true }] });
    const vault = { name: VAULT, wasRunning: true, items: [{ name: "data" }] };

    it("validators become containers that a reboot can't start, stopped ones too", async () => {
      const { backup, calls } = setupStop();
      const stopped = [];
      await backup.stopForRestore([validator(PRYSM), { ...validator(TEKU), wasRunning: false }, vault, { ...vault, name: "x", wasRunning: false }], stopped);
      expect(calls).to.deep.equal([
        `stop ${PRYSM}`,
        `create ${PRYSM} {"forceRecreate":true}`,
        `create ${TEKU} {"forceRecreate":true}`,
        `stop ${VAULT}`
      ]);
      expect(stopped.map(p => p.name)).to.deep.equal([PRYSM, VAULT]);
    });

    it("a failed job starts the other apps again, validators only when no file was copied yet", async () => {
      for (const [copying, expected] of [[false, [`start ${PRYSM}`, `start ${VAULT}`]], [true, [`start ${VAULT}`]]]) {
        const { backup, calls } = setupStop();
        await backup.startAfterFailedRestore([validator(PRYSM), vault], copying);
        expect(calls).to.deep.equal(expected);
      }
    });

    it("remembers what it stopped when a later app fails", async () => {
      const { backup } = setupStop(TEKU);
      const stopped = [];
      const error = await backup.stopForRestore([vault, validator(TEKU)], stopped).then(() => null, e => e);
      expect(error.message).to.equal("compose");
      expect(stopped.map(p => p.name)).to.deep.equal([VAULT, TEKU]);
    });

    it("compose create can recreate a container without starting it", () => {
      const commands = require("modules/docker/dockerCommands");
      expect(commands.compose.create("/a/teku/docker-compose.yml", { forceRecreate: true })).to.match(/ up --no-start --force-recreate$/);
      expect(commands.compose.create("/a/teku/docker-compose.yml")).to.match(/ up --no-start$/);
    });
  });

  describe("restoreItem: the files of one item", () => {
    let root, item;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "half-"));
      item = { name: "validator", dst: path.join(root, "_data"), aside: path.join(root, "aside"), only: ["settings.json", "data-*/validator"] };
      fs.mkdirSync(path.join(item.dst, "data-mainnet/validator"), { recursive: true });
      fs.mkdirSync(path.join(item.dst, "data-mainnet/beacon"), { recursive: true });
      fs.writeFileSync(path.join(item.dst, "settings.json"), "now");
      fs.writeFileSync(path.join(item.dst, "data-mainnet/validator/now"), "now");
      fs.writeFileSync(path.join(item.dst, "data-mainnet/beacon/db"), "chain");
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
    const read = p => fs.readFileSync(path.join(item.dst, p), "utf8");
    const write = async dst => {
      fs.writeFileSync(path.join(dst, "settings.json"), "backup");
      fs.mkdirSync(path.join(dst, "data-mainnet/validator"), { recursive: true });
      fs.writeFileSync(path.join(dst, "data-mainnet/validator/key"), "backup");
    };

    it("puts the backup in place and keeps what was there aside", async () => {
      await helper.restoreItem(item, write);
      expect(read("settings.json")).to.equal("backup");
      expect(fs.existsSync(path.join(item.dst, "data-mainnet/validator/now"))).to.equal(false);
      expect(fs.readFileSync(path.join(item.aside, "data-mainnet/validator/now"), "utf8")).to.equal("now");
      expect(read("data-mainnet/beacon/db")).to.equal("chain");
    });

    it("puts everything back as it was when the disk fails halfway", async () => {
      let error;
      await helper
        .restoreItem(item, async dst => {
          await write(dst);
          throw Error("input/output error");
        })
        .catch(e => (error = e));
      expect(error.message).to.match(/^The restore stopped halfway\. Your app is back as it was\./);
      expect(error.message).to.not.include("input/output error");
      expect(error.halfRestored).to.equal(undefined);
      expect(read("settings.json")).to.equal("now");
      expect(read("data-mainnet/validator/now")).to.equal("now");
      expect(fs.existsSync(path.join(item.dst, "data-mainnet/validator/key"))).to.equal(false);
      expect(read("data-mainnet/beacon/db")).to.equal("chain");
    });

    it("says so when it can't put things back", async () => {
      let error;
      await helper
        .restoreItem(item, async dst => {
          await write(dst);
          fs.rmSync(item.aside, { recursive: true });
          throw Error("input/output error");
        })
        .catch(e => (error = e));
      expect(error.halfRestored).to.equal(true);
      expect(error.message).to.match(/stopped halfway.*Do not start this app/);
    });
  });

  // Teku runs as its own user (1000). With /data/data-mainnet belonging to root
  // it can't write its key next to the validator folder, and never starts.
  describe("whose folder it is", () => {
    const ROOT = "0:0";
    const TEKU = "1000:1000";
    let root, item, owners, helper;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-"));
      item = { name: "validator", dst: path.join(root, "_data"), aside: path.join(root, "aside"), only: ["settings.json", "data-*/validator"] };
      // Tests don't run as root: the owners are kept here, new files are root's
      owners = {};
      helper = proxyquire("modules/backup/helper", {
        fs: {
          chownSync: (p, uid, gid) => (owners[p] = `${uid}:${gid}`),
          lstatSync: p => {
            const stat = fs.lstatSync(p);
            [stat.uid, stat.gid] = (owners[p] || ROOT).split(":").map(Number);
            return stat;
          }
        }
      });
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const folder = (rel, owner, mode = 0o755, base = item.dst) => {
      const p = path.join(base, rel);
      fs.mkdirSync(p, { recursive: true });
      fs.chmodSync(p, mode);
      owners[p] = owner;
    };
    const owner = (rel, base = item.dst) => owners[path.join(base, rel)] || ROOT;
    const mode = (rel, base = item.dst) => (fs.statSync(path.join(base, rel)).mode & 0o777).toString(8);
    // restic gives every folder in the backup the owner it has there
    const restic = parent => async dst => {
      folder("data-mainnet", parent, 0o755, dst);
      folder("data-mainnet/validator", TEKU, 0o700, dst);
    };

    it("a backup keeps the owner and the mode of the folders around the files", () => {
      const src = path.join(root, "src");
      const dst = path.join(root, "stage");
      folder("data-mainnet/validator", TEKU, 0o700, src);
      folder("data-mainnet", TEKU, 0o750, src);
      fs.writeFileSync(path.join(src, "data-mainnet/validator/key"), "key");
      fs.writeFileSync(path.join(src, "settings.json"), "{}");
      expect(helper.stageCopy(src, dst, item.only)).to.equal(2);
      expect(fs.readFileSync(path.join(dst, "data-mainnet/validator/key"), "utf8")).to.equal("key");
      expect(owner("data-mainnet", dst)).to.equal(TEKU);
      expect(mode("data-mainnet", dst)).to.equal("750");
    });

    it("a new app: an older backup's root folder goes to the app", async () => {
      folder(".", "1000:0");
      await helper.restoreItem(item, restic(ROOT));
      expect(owner("data-mainnet")).to.equal(TEKU);
      expect(owner(".")).to.equal("1000:0");
    });

    it("an app with data: its folder stays as it was", async () => {
      folder("data-mainnet/beacon", "1000:50");
      folder("data-mainnet", "1000:50", 0o770);
      await helper.restoreItem(item, restic(ROOT));
      expect(owner("data-mainnet")).to.equal("1000:50");
      expect(mode("data-mainnet")).to.equal("770");
    });

    it("also when the disk fails halfway", async () => {
      folder("data-mainnet/validator", TEKU);
      folder("data-mainnet", TEKU, 0o770);
      const error = await helper
        .restoreItem(item, async dst => {
          await restic(ROOT)(dst);
          throw Error("input/output error");
        })
        .catch(e => e);
      expect(error.message).to.match(/Your app is back as it was/);
      expect(owner("data-mainnet")).to.equal(TEKU);
      expect(mode("data-mainnet")).to.equal("770");
    });

    it("a folder that did not exist at all goes to the owner of what is in it", async () => {
      item.dst = path.join(root, "_data/app/keys");
      item.only = undefined;
      folder("_data", TEKU, 0o755, root);
      await helper.restoreItem(item, async dst => folder("key", TEKU, 0o700, dst));
      expect(owner("_data/app", root)).to.equal(TEKU);
      expect(owner("_data/app/keys", root)).to.equal(TEKU);
    });

    it("an app that runs as root: everything stays root's", async () => {
      folder(".", ROOT);
      await helper.restoreItem(item, async dst => {
        folder("data-mainnet", ROOT, 0o755, dst);
        folder("data-mainnet/validator", ROOT, 0o700, dst);
      });
      expect(owner("data-mainnet")).to.equal(ROOT);
    });

    it("never follows a link out of the app's folder", async () => {
      const outside = path.join(root, "outside");
      folder("validator", TEKU, 0o700, outside);
      folder(".", TEKU);
      fs.symlinkSync(outside, path.join(item.dst, "data-link"));
      await helper.restoreItem({ ...item, aside: undefined }, async () => {});
      expect(owners[outside]).to.equal(undefined);
      expect(owners[path.join(item.dst, "data-link")]).to.equal(undefined);
    });
  });
});
