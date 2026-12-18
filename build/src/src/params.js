/**
 * DAPPMANAGER Parameters. This parameters are modified on execution for testing
 */

module.exports = {
  // Autobahn parameters
  autobahnUrl: "ws://my.wamp.dnp.dappnode.eth:8080/ws",
  autobahnRealm: "dappnode_admin",

  // Installer paths
  CACHE_DIR: "./cache/",
  REPO_DIR: "./dnp_repo/",
  DNCORE_DIR: "DNCORE",
  TEMP_TRANSFER_DIR: "DNCORE/.temp-transfer",

  // Docker compose parameters
  DNS_SERVICE: "172.33.1.2",
  DNP_NETWORK: "dncore_network",
  CONTAINER_NAME_PREFIX: "DAppNodePackage-",
  CONTAINER_CORE_NAME_PREFIX: "DAppNodeCore-",

  // IPFS parameters
  IPFS: process.env.IPFS_REDIRECT || "my.ipfs.dnp.dappnode.eth",
  IPFS_API_PORT: 5001,
  IPFS_TIMEOUT: 30 * 1000,
  // A download attempt ends when nothing arrives for this long
  IPFS_STALL_TIMEOUT: 3 * 60 * 1000,
  // AVADO IPFS nodes that hold every store build, used until rpc.ava.do has
  // named the current ones (ipfsHostNodes, see modules/ipfsNode storePeers)
  // and when none of those answers.
  IPFS_STORE_PEERS: [
    "/ip4/193.77.62.65/tcp/4001/p2p/12D3KooWRzB1bqrouQvRzj6KG8yLMaGBdnabpqGQav5ftEgi2H7F",
    "/ip4/89.142.199.58/tcp/4001/p2p/12D3KooWE7jVMykmZjKiPh5hXJmAgBinE6LDKchLiQAuyJiixmsY"
  ],

  // Web3 parameters
  WEB3HOSTWS: "ws://my.ethchain.dnp.dappnode.eth:8546",
  WEB3HOSTHTTP: "http://my.ethchain.dnp.dappnode.eth:8545",
  CHAIN_DATA_UNTIL: 0,

  // User Action Logs filename
  userActionLogsFilename: "DNCORE/userActionLogs.log"
};
