const expect = require("chai").expect;
const fs = require("fs");
const os = require("os");
const path = require("path");
const helper = require("modules/backup/helper");
const { backupItemsOf } = require("modules/backup/items");

// Two wallets written by Prysm's own validator program, v7.4.0 ("wallet
// create", "accounts import"). WALLET holds the example key that the EIP-2335
// standard publishes, so nothing here is secret. EMPTY is a new wallet.
const KEY = "0x9612d7a727c9d0a22e185a1c768478dfe919cada9266988cb32359c11f2b7b27f4ae4040902382ae2910c15e2b420d07";
const WALLET = {
  password: "58b3cb14a4abff8fd126f22c",
  keystore: "{\"crypto\": {\"checksum\": {\"function\": \"sha256\", \"message\": \"855ff498927ef44ab68a17c81719e900868fdfe0e4eff26cfee3208becd3353a\", \"params\": {}}, \"cipher\": {\"function\": \"aes-128-ctr\", \"message\": \"5befda0570c0d933f72ffe6f69720c6ce036a1abbe7e90bbf161ce6f31f80ecfbc0c425ef28975a8ec753bba53e29dfdda5ee2e1197912a201c259b544237b21f12c4c89a76b069458fecea0087cf0d180da2ed3b5e353f70cf22fb9a614e54a21371b5b84ee8318e7289b0cbbfb84b5f2c751c291a5f45d9cb5f3f76da72d7aff18c198e259019540f2dde99a0f4491ef085784638f35ae71dc6da31ebfe646558a3dd996\", \"params\": {\"iv\": \"7a6a6e83af9ce8ead029f7bf264b61b5\"}}, \"kdf\": {\"function\": \"pbkdf2\", \"message\": \"\", \"params\": {\"c\": 262144, \"dklen\": 32, \"prf\": \"hmac-sha256\", \"salt\": \"6c37e44265a6b0cdcc77501e04fb68d8a9068f907f1f4be2609d659c980ee288\"}}}, \"uuid\": \"acc70bcb-d8f3-47a9-b9d1-b128c62c48b6\", \"version\": 4, \"name\": \"keystore\"}"
};
const EMPTY = {
  password: "7e1b5d3efc2094b4da30cf8b",
  keystore: "{\"crypto\": {\"checksum\": {\"function\": \"sha256\", \"message\": \"4012ca6a6048a7523a1bc43ae9b402a3ca2bdd3033ae90a7c9cc30bd303f159b\", \"params\": {}}, \"cipher\": {\"function\": \"aes-128-ctr\", \"message\": \"36d3d00dd338c30a2210e8e87faacf5834b83f7dd35d460de26687d6c794572f9ac53de75c745582e32b112ee8a525\", \"params\": {\"iv\": \"fe103b9f5c3c0a2600a8168772a520ef\"}}, \"kdf\": {\"function\": \"pbkdf2\", \"message\": \"\", \"params\": {\"c\": 262144, \"dklen\": 32, \"prf\": \"hmac-sha256\", \"salt\": \"278b9c0f535430fd6840dedeb698f5cde271f53d9b638c4c8a826a5f91691a4b\"}}}, \"uuid\": \"d4157d7b-682a-454b-b61b-e5d573d17e18\", \"version\": 4, \"name\": \"keystore\"}"
};

const ITEM = backupItemsOf("eth2validator.avado.dnp.dappnode.eth", {}).items[0];
const KEYSTORE = ".eth2validators/direct/accounts/all-accounts.keystore.json";
const PASSWORD = ".eth2validators/walletpassword.txt";

describe("Backup: validator keys in Prysm's wallet", () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "prysm-"));
    fs.mkdirSync(path.dirname(path.join(root, KEYSTORE)), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function put(keystore, password) {
    if (keystore !== undefined) fs.writeFileSync(path.join(root, KEYSTORE), keystore);
    if (password !== undefined) fs.writeFileSync(path.join(root, PASSWORD), password);
  }
  const keysNow = () => [...helper.pubkeysInDir(root, ITEM.keys)];
  function codeOf(fn) {
    try {
      fn();
    } catch (e) {
      return e.code;
    }
    return "no error";
  }

  it("sees the keys in the wallet", () => {
    put(WALLET.keystore, WALLET.password);
    expect(keysNow()).to.deep.equal([KEY]);
  });

  it("reads the password file as Prysm does, with a line end", () => {
    put(WALLET.keystore, WALLET.password + "\r\n");
    expect(keysNow()).to.deep.equal([KEY]);
  });

  it("sees no keys in a new wallet, or without one", () => {
    expect(keysNow()).to.deep.equal([]);
    put(EMPTY.keystore, EMPTY.password);
    expect(keysNow()).to.deep.equal([]);
  });

  it("says so when the wallet can't be read, instead of no keys", () => {
    put(WALLET.keystore);
    expect(codeOf(keysNow), "no password file").to.equal("keysUnreadable");
    put(WALLET.keystore, EMPTY.password);
    expect(codeOf(keysNow), "wrong password").to.equal("keysUnreadable");
    put(WALLET.keystore.slice(0, 300), WALLET.password);
    expect(codeOf(keysNow), "cut off file").to.equal("keysUnreadable");
    put("", WALLET.password);
    expect(codeOf(keysNow), "empty file").to.equal("keysUnreadable");
  });

  it("never puts the password or a private key in the message", () => {
    put(WALLET.keystore.slice(0, 300), WALLET.password);
    try {
      keysNow();
    } catch (e) {
      expect(e.message).to.not.include(WALLET.password);
      expect(e.message).to.not.include("0000000019d668");
      return;
    }
    throw Error("did not throw");
  });

  describe("checkValidatorKeys, before anything is restored", () => {
    const TEKU = { name: "teku.avado.dnp.dappnode.eth", title: "Teku" };
    const PRYSM = { name: "eth2validator.avado.dnp.dappnode.eth", title: "Prysm validator" };
    const keys = (...k) => () => new Set(k);
    const unreadable = () => {
      throw new helper.JobError("keysUnreadable", "x");
    };
    const check = o => helper.checkValidatorKeys({ pkg: PRYSM, installed: keys(), backup: keys(KEY), others: [], ...o });
    async function refusal(o) {
      try {
        await check(o);
      } catch (e) {
        return e;
      }
      return { code: "no error" };
    }

    it("allows keys that run nowhere else, and says how many", async () => {
      expect(await check({ others: [{ ...TEKU, read: keys("0x" + "a".repeat(96)) }] })).to.equal(1);
    });

    it("refuses when another validator app has the key", async () => {
      const e = await refusal({ others: [{ ...TEKU, read: keys(KEY) }] });
      expect(e.code).to.equal("keysElsewhere");
      expect(e.message).to.include("Teku");
    });

    it("refuses when the app already has keys", async () => {
      expect((await refusal({ installed: keys(KEY) })).code).to.equal("hasKeys");
    });

    it("refuses when it can't tell which keys are in the backup, the app or another app", async () => {
      for (const o of [{ backup: unreadable }, { installed: unreadable }, { others: [{ ...TEKU, read: unreadable }] }]) {
        const e = await refusal(o);
        expect(e.code).to.equal("keysUnreadable");
        expect(e.message).to.include("Nothing was restored");
      }
      expect((await refusal({ others: [{ ...TEKU, read: unreadable }] })).message).to.include("Teku");
    });

    it("doesn't look at other apps when the backup has no keys", async () => {
      expect(await check({ backup: keys(), others: [{ ...TEKU, read: unreadable }] })).to.equal(0);
    });
  });
});
