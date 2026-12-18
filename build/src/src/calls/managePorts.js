const upnpc = require("modules/upnpc");

// "failed with code 718 (ConflictInMappingEntry)", "failed with code : 714"
const FAILED = /failed with code.*/;
const NOT_OPEN = /code[ :]+714\b/; // NoSuchEntryInArray

/**
 * Why a port could not be opened or closed. When upnpc itself fails, the
 * error has the whole command and upnpc's reason is in its output.
 */
function reasonOf(e) {
  const reason = `${e.message}\n${e.stdout || ""}`.match(FAILED);
  if (reason) return reason[0].trim();
  return /^Command failed/.test(e.message) ? "the router did not confirm it" : e.message;
}

/**
 * Open or closes requested ports
 *
 * @param {string} action: "open" or "close" (string)
 * @param {array} ports: array of port objects
 * ports = [ { number: 30303, type: TCP }, ... ]
 */
const managePorts = async ({ action, ports }) => {
  if (!Array.isArray(ports)) {
    throw Error(`kwarg ports must be an array: ${JSON.stringify(ports)}`);
  }
  if (action !== "open" && action !== "close") {
    throw Error(`Unkown manage ports action: ${action}`);
  }

  // One after the other, and all of them: one port that fails does not stop the rest
  const failed = [];
  let reason;
  for (const port of ports) {
    try {
      // upnpc can also end well without having done it
      if ((await upnpc[action](port)) !== true) throw Error("the router did not confirm it");
    } catch (e) {
      const why = reasonOf(e);
      if (action === "close" && NOT_OPEN.test(why)) continue; // it was closed already
      failed.push(port);
      reason = reason || why;
    }
  }

  // portsString = "30303 TCP, 30303 UDP"
  const portsString = list => list.map(p => `${p.number} ${p.type}`).join(", ");
  if (failed.length) throw Error(`Could not ${action} ports ${portsString(failed)}: ${reason}`);

  return {
    message: `${action === "open" ? "Opened" : "Closed"} ports ${portsString(ports)}`,
    logMessage: true,
    userAction: true
  };
};

module.exports = managePorts;
