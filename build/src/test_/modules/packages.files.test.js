const fs = require("fs");
const os = require("os");
const path = require("path");
const proxyquire = require("proxyquire");
const expect = require("chai").expect;
const sinon = require("sinon");

// On real files: what a download that fails leaves behind
describe("Module: packages.download, files on disk", () => {
  const name = "teku.avado.dnp.dappnode.eth";
  const manifest = {
    name,
    version: "0.0.2",
    image: { path: "teku_0.0.2.tar.xz", hash: "/ipfs/QmImage", size: 10 }
  };
  let shown, dir, composePath, manifestPath, imagePath, downloadImage, load, download;

  beforeEach(() => {
    shown = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "packages-"));
    const params = { REPO_DIR: `${dir}/`, DNCORE_DIR: dir, DNP_NETWORK: "n", DNS_SERVICE: "1.1.1.1", CONTAINER_NAME_PREFIX: "DAppNodePackage-" };
    const pkgDir = path.join(dir, name);
    fs.mkdirSync(pkgDir);
    composePath = path.join(pkgDir, "docker-compose.yml");
    manifestPath = path.join(pkgDir, "dappnode_package.json");
    imagePath = path.join(pkgDir, "teku_0.0.2.tar.xz");
    fs.writeFileSync(composePath, "installed compose");
    fs.writeFileSync(manifestPath, "installed manifest");
    downloadImage = sinon.stub().callsFake(async () => fs.writeFileSync(imagePath, "image"));
    load = sinon.stub().resolves();
    const { download: fn } = proxyquire("modules/packages", {
      "modules/downloadImage": (...args) => downloadImage(...args),
      "modules/docker": { load: (...args) => load(...args) },
      "utils/generate": { manifest: () => "new manifest", dockerCompose: () => "new compose" },
      "utils/logUi": ({ message }) => shown.push(message),
      params
    });
    download = () => fn({ pkg: { manifest }, id: name });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const error = promise => promise.then(() => null, e => e);
  const files = () => [fs.readFileSync(composePath, "utf8"), fs.readFileSync(manifestPath, "utf8")];
  const installed = ["installed compose", "installed manifest"];

  it("a download that succeeds writes the new files and leaves nothing else", async () => {
    await download();
    expect(files()).to.deep.equal(["new compose", "new manifest"]);
    expect(fs.readdirSync(path.dirname(composePath)).sort()).to.deep.equal(["dappnode_package.json", "docker-compose.yml"]);
  });

  it("the progress does not go past 100% or back when a second attempt starts over", async () => {
    downloadImage = async (hash, p, { onChunk }) => {
      for (const received of [2, 6, 2, 6, 10]) onChunk(Buffer.alloc(2), received);
      fs.writeFileSync(imagePath, "image");
    };
    await download();
    expect(shown.filter(m => /%/.test(m))).to.deep.equal(["Downloading 20%", "Downloading 60%", "Downloading 100%"]);
  });

  it("the installed files stay until the new image is loaded", async () => {
    let during;
    load = async () => (during = files());
    await download();
    expect(during).to.deep.equal(installed);
  });

  it("a download that fails keeps the installed version's files, so Restart still works", async () => {
    downloadImage = sinon.stub().rejects(Error("Timeout expired"));
    const e = await error(download());
    expect(e.message).to.equal(`Can't download ${name} image: Timeout expired`);
    expect(files()).to.deep.equal(installed);
  });

  it("an image Docker cannot load: the installed files stay, the image file is deleted", async () => {
    load = sinon.stub().rejects(Error("Command failed: docker load"));
    const e = await error(download());
    expect(e.message).to.include("docker load");
    expect(files()).to.deep.equal(installed);
    expect(fs.existsSync(imagePath)).to.equal(false);
  });

  const full = "Your AVADO's disk is full. Free up some space and try again.";
  it("a full disk is named in plain words, while downloading", async () => {
    downloadImage = sinon.stub().rejects(Error("ENOSPC: no space left on device, write"));
    expect((await error(download())).message).to.equal(full);
    expect(files()).to.deep.equal(installed);
  });

  it("a full disk is named in plain words, while loading", async () => {
    load = sinon.stub().rejects(Error("Error processing tar file(exit status 1): write /usr/lib/x: no space left on device"));
    expect((await error(download())).message).to.equal(full);
    expect(fs.existsSync(imagePath)).to.equal(false);
  });
});
