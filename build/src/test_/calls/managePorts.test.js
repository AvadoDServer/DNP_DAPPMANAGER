const proxyquire = require("proxyquire");
const chai = require("chai");
const expect = require("chai").expect;

chai.should();

describe("Call function: managePorts", function() {
  let done, answers;
  // Like modules/upnpc: true when the router did it, undefined when upnpc
  // ended well without saying so, an error for everything else
  const answer = what => async port => {
    await new Promise(resolve => setTimeout(resolve, 1));
    const a = answers[port.number];
    if (a instanceof Error) throw a;
    if (a === false) return undefined;
    done.push(`${what} ${port.number} ${port.type}`);
    return true;
  };
  const managePorts = proxyquire("calls/managePorts", {
    "modules/upnpc": { open: answer("open"), close: answer("close") }
  });
  // What the shell gives for upnpc 2.2.1 (Debian 11): exit code 2, the reason only in stdout
  const upnpcFailed = reason =>
    Object.assign(Error("Command failed: docker run --rm --privileged  --net=host busybox  chroot /host upnpc -e DAppNode -r 1 TCP \n"), {
      code: 2,
      stdout: `Found valid IGD : http://192.168.1.1:5001/WANPPPConnection:1\nLocal LAN ip address : 192.168.1.2\n${reason}\n`
    });
  const failure = async kwargs => {
    try {
      await managePorts(kwargs);
    } catch (e) {
      return e.message;
    }
    return "--- managePorts did not throw ---";
  };
  const ports = [{ number: 30303, type: "TCP" }, { number: 30303, type: "UDP" }, { number: 9001, type: "TCP" }];

  beforeEach(() => {
    done = [];
    answers = {};
  });

  it("should open the requested ports, and say so once they are", async () => {
    const res = await managePorts({ action: "open", ports });
    expect(done).to.deep.equal(["open 30303 TCP", "open 30303 UDP", "open 9001 TCP"]);
    expect(res.message).to.equal("Opened ports 30303 TCP, 30303 UDP, 9001 TCP");
  });

  it("should close the requested ports", async () => {
    const res = await managePorts({ action: "close", ports });
    expect(done).to.have.length(3);
    expect(res.message).to.equal("Closed ports 30303 TCP, 30303 UDP, 9001 TCP");
  });

  it("does not say Opened for a port that is not, and still opens the others", async () => {
    answers[30303] = upnpcFailed("AddPortMapping(30303, 30303, 192.168.1.2) failed with code 718 (ConflictInMappingEntry)");
    const message = await failure({ action: "open", ports });
    expect(message).to.equal("Could not open ports 30303 TCP, 30303 UDP: failed with code 718 (ConflictInMappingEntry)");
    expect(done).to.deep.equal(["open 9001 TCP"]);
  });

  it("an older upnpc ends well although the port is not open", async () => {
    answers[9001] = false;
    expect(await failure({ action: "open", ports })).to.equal("Could not open ports 9001 TCP: the router did not confirm it");
  });

  it("no router with UPnP", async () => {
    answers[9001] = Error("NOUPNP: No UPnP device available");
    expect(await failure({ action: "open", ports })).to.equal("Could not open ports 9001 TCP: NOUPNP: No UPnP device available");
  });

  it("the reason never shows the command that was run", async () => {
    answers[9001] = upnpcFailed("");
    expect(await failure({ action: "open", ports })).to.equal("Could not open ports 9001 TCP: the router did not confirm it");
  });

  it("a port that was not open any more counts as closed", async () => {
    answers[30303] = upnpcFailed("UPNP_DeletePortMapping() failed with code : 714");
    answers[9001] = Error("Error closing port: failed with code : 714");
    expect((await managePorts({ action: "close", ports })).message).to.equal("Closed ports 30303 TCP, 30303 UDP, 9001 TCP");
    answers[9001] = Error("Error closing port: failed with code : 501");
    expect(await failure({ action: "close", ports })).to.equal("Could not close ports 9001 TCP: failed with code : 501");
  });

  it("should throw an error with wrong ports variable", async () => {
    expect(await failure({ action: "open", ports: "not an array" })).to.include("kwarg ports must be an array");
  });

  it("should throw an error for an unknown action", async () => {
    expect(await failure({ action: "toggle", ports })).to.include("toggle");
    expect(done).to.deep.equal([]);
  });
});
