const proxyquire = require("proxyquire");
const expect = require("chai").expect;

// upnpc 2.2.1 (Debian 11) ends with code 2 when the router refuses. The reason
// is in its output; the shell's error message has only the command
describe("upnpc: close", () => {
  const closeWith = error =>
    proxyquire("modules/upnpc/close", {
      "./upnpcCommand": proxyquire("modules/upnpc/upnpcCommand", {
        "utils/shell": async cmd => {
          throw Object.assign(Error(`Command failed: ${cmd}\n${error.stderr || ""}`), { code: error.code, stdout: error.stdout });
        }
      })
    });
  const failure = error => closeWith(error)({ number: 4999, type: "TCP" }).then(() => "closed", e => e.message);

  it("gives the router's reason, not the command", async () => {
    const stdout = "Local LAN ip address : 172.23.0.3\nUPNP_DeletePortMapping() failed with code : 714\n";
    expect(await failure({ code: 2, stdout })).to.equal("Error closing port: failed with code : 714");
  });

  it("no router with UPnP", async () => {
    const stderr = "No IGD UPnP Device found on the network !\nupnpc : miniupnpc library test client, version 2.2.1.\n";
    expect(await failure({ code: 1, stdout: "", stderr })).to.equal("NOUPNP: No UPnP device available");
  });
});
