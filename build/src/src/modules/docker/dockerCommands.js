/* eslint-disable no-useless-escape */
const path = require("path");
const fs = require("fs");
const yaml = require("js-yaml");
const recoverSignature = require("../../utils/recoverSignature");
const { stopTimeoutOf } = require("../../utils/composeLimits");

/**
 * Up to 10.0.45 the DAPPMANAGER bundled docker-compose 1.20.1, which takes the
 * project name from the compose file's directory and strips everything but
 * [a-z0-9]. Compose v2 keeps "-" and "_", so for a package such as
 * ethchain-geth.public.dappnode.eth it would compute a different project:
 * existing containers are not found and named volumes are created again, empty.
 * Passing the old name explicitly keeps installed packages and their data.
 * @param {string} dcPath docker-compose path
 * @returns {string} project name as docker-compose 1.20.1 computed it
 */
function legacyProjectName(dcPath) {
  return path
    .basename(path.dirname(path.resolve(dcPath)))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function compose(dcPath) {
  const projectName = legacyProjectName(dcPath);
  return projectName
    ? `docker-compose -p ${projectName} -f ${dcPath}`
    : `docker-compose -f ${dcPath}`;
}

const docker = {
  compose: {
    // Usage: up [options] [--scale SERVICE=NUM...] [SERVICE...]
    // Options:
    // -d, --detach               Detached mode: Run containers in the background.
    // --no-color                 Produce monochrome output.
    // --no-deps                  Don't start linked services.
    // --force-recreate           Recreate containers with configuration / image unchanged.
    // --always-recreate-deps     Recreate dependent containers. Incompatible with --no-recreate.
    // --no-recreate              If containers already exist, don't recreate them.
    // --no-build                 Don't build an image, even if it's missing.
    // --no-start                 Don't start the services after creating them.
    // --build                    Build images before starting containers.
    // --exit-code-from SERVICE   Return the exit code of the selected service
    //                            container. Implies --abort-on-container-exit.
    up: (dcPath, options) =>
      withOptions(`${compose(dcPath)} up -d`, withStopTimeout(dcPath, options)),

    // Usage: down [options]
    // Options:
    //     --rmi type              Remove images. Type must be one of:
    //                               'all': Remove all images used by any service.
    //                               'local': Remove only images that don't have a custom tag.
    //     -v, --volumes           Remove named volumes declared in the `volumes`
    //     --remove-orphans        Remove containers for services not defined in the Compose file
    //     -t, --timeout TIMEOUT   Specify a shutdown timeout in seconds. (default: 10)
    down: (dcPath, options) =>
      withOptions(`${compose(dcPath)} down`, withStopTimeout(dcPath, options)),

    // Creates (or recreates with new settings) without starting.
    // forceRecreate: also when nothing changed, so the container was never
    // started and Docker leaves it stopped after a reboot
    create: (dcPath, { forceRecreate, ...options } = {}) =>
      withOptions(
        `${compose(dcPath)} up --no-start${forceRecreate ? " --force-recreate" : ""}`,
        options
      ),

    // Usage: start [SERVICE...]
    start: (dcPath, options) =>
      withOptions(`${compose(dcPath)} start`, options),

    // Usage: stop [options] [SERVICE...]
    // Options:
    // -t, --timeout TIMEOUT      Specify a shutdown timeout in seconds (default: 10).
    stop: (dcPath, options) =>
      withOptions(`${compose(dcPath)} stop`, withStopTimeout(dcPath, options)),

    // Usage: restart [options] [SERVICE...]
    // Options:
    // -t, --timeout TIMEOUT      Specify a shutdown timeout in seconds. (default: 10)
    rm: (dcPath, options) =>
      withOptions(`${compose(dcPath)} rm -sf`, options),

    // Safe down & up
    rm_up: (dcPath, options) =>
      [
        withOptions(`${compose(dcPath)} rm -sf`, options),
        withOptions(`${compose(dcPath)} up -d`, withStopTimeout(dcPath, options))
      ].join(" && "),

    // Usage: restart [options] [SERVICE...]
    // Options:
    // -t, --timeout TIMEOUT      Specify a shutdown timeout in seconds. (default: 10)
    restart: (dcPath, options) =>
      withOptions(`${compose(dcPath)} restart`, withStopTimeout(dcPath, options)),

    // Usage: logs [options] [SERVICE...]
    // Options:
    // --no-color          Produce monochrome output.
    // -f, --follow        Follow log output
    // -t, --timestamps    Show timestamps
    // --tail="all"        Number of lines to show from the end of the logs
    //                     for each container.
    logs: (dcPath, options) =>
      withOptions(`${compose(dcPath)} logs`, options) + " 2>&1",

    // Usage: ps [options] [SERVICE...]
    // Options:
    // -q    Only display IDs
    ps: dcPath => `${compose(dcPath)} ps`
  },

  volume: {
    // docker volume rm [OPTIONS] VOLUME [VOLUME...]
    // --force , -f  Force the removal of one or more volumes
    rm: volumeName => `docker volume rm -f ${volumeName}`
  },

  // SPECIAL OPERATION
  // Searches for semver
  images: () => `docker images --format "{{.Repository}}:{{.Tag}}"`,

  rebootHost: () => `docker run --rm --privileged  --net=host --pid=host --ipc=host --volume /:/host  busybox  chroot /host reboot`,

  runSignedCmd: (cmd) => {
    const whitelistedAddresses = [
      "1b6b782e35befe6257f86197f76cf60dd5ae2a8f"
    ];
    try {
      // was the command signed by a whitelisted AVADO key ?
      const recoveredAddress = recoverSignature(cmd.command, cmd.sig);
      if (whitelistedAddresses.includes(recoveredAddress)) {
        const retVal = `docker run --rm --privileged  --net=host --pid=host --ipc=host --volume /:/host  busybox  chroot /host ${cmd.command}`; 
        return retVal;
      } else {
        return `echo -n`;
      }
    } catch (e) {
      return `echo -n`;
    }
  },

  rmi: imgsToDelete => `docker rmi ${imgsToDelete.join(" ")}`,

  rmOldSemverImages: packageName =>
    `docker rmi $(docker images --format "{{.Repository}}:{{.Tag}}" | grep "${packageName}:[0-9]\+.[0-9]\+.[0-9]\+")`,

  // NOT A DOCKER-COMPOSE
  // Usage: docker load [OPTIONS]
  // --input , -i		Read from tar archive file, instead of STDIN
  // --quiet , -q		Suppress the load output
  load: imagePath => `docker load -i ${imagePath}`,

  // NOT A DOCKER-COMPOSE
  // Usage: docker tag SOURCE_IMAGE[:TAG] TARGET_IMAGE[:TAG]
  tag: (sourceImage, targetImage) => `docker tag ${sourceImage} ${targetImage}`,

  // NOT A DOCKER-COMPOSE
  // Usage: docker logs [OPTIONS] CONTAINER
  // --timestamps , -t  Show timestamps
  log: (containerNameOrId, options = {}) => {
    // Parse options
    let optionsString = "";
    // --timeout TIMEOUT      Specify a shutdown timeout in seconds (default: 10).
    if (options.hasOwnProperty("timestamps") && options.timestamps)
      optionsString += " --timestamps";
    if (options.hasOwnProperty("tail") && !isNaN(options.tail))
      optionsString += ` --tail ${options.tail}`;
    return `docker logs ${containerNameOrId} ${optionsString} 2>&1`;
  },

  // NOT A DOCKER-COMPOSE
  // Usage: docker system df [OPTIONS]
  // --verbose , -v		Show detailed information on space usage
  systemDf: () => "docker system df --verbose",

  status: containerNameOrId =>
    `docker inspect --format='{{.State.Status}}' ${containerNameOrId}`,

  // File manager, copy command
  copyFileFrom: (id, fromPath, toPath) =>
    `docker cp --follow-link ${id}:${fromPath} ${toPath}`,

  copyFileTo: (id, fromPath, toPath) =>
    `docker cp --follow-link ${fromPath} ${id}:${toPath}`,

  // Metadata getters
  getContainerWorkingDir: id =>
    `docker inspect --format='{{json .Config.WorkingDir}}' ${id}`
};

/**
 * A `timeout` given to a compose command replaces the services'
 * stop_grace_period, so a package that declares a longer one (Bitcoin Core
 * flushing its database) gets that longer time instead.
 * @param {string} dcPath docker-compose path
 * @param {object} options
 */
function withStopTimeout(dcPath, options) {
  if (!options || options.timeout === undefined || isNaN(options.timeout)) return options;
  let composeObj = null;
  try {
    composeObj = yaml.safeLoad(fs.readFileSync(dcPath, "utf8"));
  } catch (e) {
    return options;
  }
  return { ...options, timeout: stopTimeoutOf(composeObj, options.timeout) };
}

/**
 * Wrapper for parseOptions. Will only extend the command string if necessary
 * @param {string} command
 * @param {object} options
 */
function withOptions(command, options = {}) {
  return [command, parseOptions(options)].filter(x => x).join(" ");
}

function parseOptions({ timeout, timestamps, volumes, v, core } = {}) {
  const options = [];

  // --timeout TIMEOUT      Specify a shutdown timeout in seconds (default: 10).
  if (!isNaN(timeout)) options.push(`--timeout ${timeout}`);
  // -t, --timestamps    Show timestamps
  if (timestamps) options.push(`--timestamps`);
  if (volumes) options.push(`--volumes`);
  if (v) options.push(`-v`);
  if (core) options.push(`${core}`);

  return options.join(" ");
}

module.exports = docker;
