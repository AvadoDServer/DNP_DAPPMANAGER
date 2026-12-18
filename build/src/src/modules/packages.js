const { promisify } = require("util");
const getPath = require("utils/getPath");
const generate = require("utils/generate");
const fs = require("fs");
const validate = require("utils/validate");
const restartPatch = require("modules/restartPatch");
const logUi = require("utils/logUi");
const params = require("params");
const docker = require("modules/docker");
const downloadImage = require("modules/downloadImage");
const semver = require("semver");
const { hostDevicesPresent } = require("modules/hostDevices");
const { requestedHostDevices } = require("utils/composeLimits");
const logs = require("logs.js")(module);

// Promisify fs methods
const removeFile = promisify(fs.unlink);
const writeFile = promisify(fs.writeFile);
const renameFile = promisify(fs.rename);

/**
 * Writes a file in one step: a full disk or a power cut leaves the old file
 * as it was, never a half one.
 */
async function replaceFile(path, data) {
  const newPath = `${path}.new`;
  try {
    await writeFile(newPath, data);
    await renameFile(newPath, path);
  } catch (e) {
    await removeFile(newPath).catch(() => {});
    throw e;
  }
}

const DISK_FULL = "Your AVADO's disk is full. Free up some space and try again.";
const isDiskFull = e => /ENOSPC|no space left on device/i.test(e.message);

/**
 * Handles the download of a package.
 * @param {object} kwargs which should contain at least
 * - pkg: packageReq + its manifest. It is expected that in the previous step of the
 *        installation the manifest is attached to this object.
 * - id: task id to allow progress updates
 * @returns {*}
 */
async function download({ pkg, id }) {
  // call IPFS, store the file in the repo's folder
  // load the image to docker
  const { manifest } = pkg;
  const { name, version, isCore } = manifest;
  // Construct image path, if not provided
  // "admin.dnp.dappnode.eth_0.2.0.tar.xz"
  const imageName = manifest.image.path || `${name}_${version}.tar.xz`;
  const imageHash = manifest.image.hash;
  const imageSize = manifest.image.size;

  const manifestFile = generate.manifest(manifest);
  // Devices that are not on this AVADO are left out, or docker would refuse
  // to create the container (e.g. a Zigbee stick that is not plugged in)
  const presentDevices = manifest.image && manifest.image.devices !== undefined
    ? await hostDevicesPresent(requestedHostDevices(manifest.image))
    : undefined;
  const dockerCompose = generate.dockerCompose(manifest, params, {
    presentDevices,
    onNote: note => {
      logs.warn(`${name}: ${note}`);
      logUi({ id, name, message: note });
    }
  });
  logUi({ id, name, message: dockerCompose });

  logUi({ id, name, message: "OK - Starting download..." });
  const imagePath = validate.path(
    getPath.image(name, imageName, params, isCore)
  );
  // Keep track of the bytes downloaded. Log UI every 2%
  const onChunk = onChunkFactory(imageSize, 2, function(percent, bytes) {
    const message =
      percent > 100
        ? `Downloading (${bytes} / ${imageSize} expected bytes) 100%`
        : `Downloading ${percent}%`;
    logUi({ id, name, message });
  });

  // Wrap in try / catch to format the error
  try {
    await downloadImage(imageHash, imagePath, { onChunk });
  } catch (e) {
    e.message = isDiskFull(e) ? DISK_FULL : `Can't download ${name} image: ${e.message}`;
    throw e;
  }

  logUi({ id, name, message: "Loading image..." });
  try {
    await docker.load(imagePath);
  } catch (e) {
    await removeFile(imagePath).catch(() => {});
    if (isDiskFull(e)) e.message = DISK_FULL;
    throw e;
  }

  logUi({ id, name, message: "Cleaning files..." });
  await removeFile(imagePath);

  // Write manifest and docker-compose, only now: an install that fails before
  // must leave the installed version's files. A Restart removes the container
  // and creates it from them, and the new version's image is not there.
  await replaceFile(
    validate.path(getPath.manifest(name, params, isCore)),
    manifestFile
  );
  await replaceFile(
    validate.path(getPath.dockerCompose(name, params, isCore)),
    dockerCompose
  );
  await writeFile("/tmp/lastCompose", dockerCompose).catch(() => {});

  // Final log
  logUi({ id, name, message: "Package downloaded" });
}

/**
 * Handles the execution of a package.
 * @param {object} kwargs which should contain at least
 * - pkg: packageReq + its manifest. It is expected that in the previous step of the
 *        installation the manifest is attached to this object.
 * - id: task id to allow progress updates
 * - noStart: the user stopped the package. Its container is recreated with
 *   the new version but not started (`docker-compose up --no-start`), the
 *   way DAppNode's installer keeps a stopped package stopped
 * @returns {*}
 */
async function run({ pkg, id, timeout = 180, noStart = false }) {
  const { name, manifest } = pkg;
  const { isCore, version } = manifest;
  const dockerComposePath = getPath.dockerCompose(name, params, isCore);

  if (noStart && name != "dappmanager.dnp.dappnode.eth") {
    logUi({ id, name, message: "updating, it stays stopped as you left it... " });
    await docker.compose.create(dockerComposePath);
  } else {
    await start({ name, version, id, dockerComposePath, timeout });
  }

  // Clean old images. This command can throw errors.
  // If the images were removed successfuly the dappmanger will print logs:
  // Untagged: package.dnp.dappnode.eth:0.1.6
  logUi({ id, name, message: "cleaning old images" });
  const currentImgs = await docker.images().catch(() => "");
  await docker
    .rmi(
      (currentImgs || "").split(/\r|\n/).filter(p => {
        const [pName, pVer] = p.split(":");
        return pName === name && semver.valid(pVer) && pVer !== version;
      })
    )
    .catch(() => {});

  // Final log
  logUi({ id, name, message: noStart ? "package updated, still stopped" : "package started" });
}

async function start({ name, version, id, dockerComposePath, timeout }) {
  logUi({ id, name, message: "starting package... " });
  // patch to prevent installer from crashing
  if (name == "dappmanager.dnp.dappnode.eth") {
    await restartPatch(name + ":" + version);
  } else {
    await docker.compose.up(dockerComposePath, { timeout });
  }
}

// Utilities

/**
 * Utility to abstract the chunk progress tracking
 * @param {number} totalAmount Total amount to compute the ratio against
 * @param {number} resolution callback is called every ${resolution} %
 * @param {function} callback function(percent, currentAmount) {}
 */
function onChunkFactory(totalAmount, resolution, callback) {
  let prevPercent = 0;
  // A second attempt starts at 0 again: nothing new to show until it has passed the first
  return function(chunk, currentAmount) {
    const ratio = currentAmount / totalAmount;
    const percent = resolution * Math.ceil((100 * ratio) / resolution);
    if (percent > prevPercent) {
      prevPercent = percent;
      callback(percent, currentAmount);
    }
  };
}

module.exports = {
  download,
  run
};
