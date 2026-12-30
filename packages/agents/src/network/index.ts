/**
 * The private network of an app's servers and the user's devices (feature 018, ADR 0022):
 * allocation, keys, each server's host steps, its state and a device's configuration. A plan that
 * sends to another environment's monitoring server (feature 020) has that server as a member too,
 * on an interface of its own there.
 */
export {
  type AllocatedNetwork,
  allocateNetwork,
  allocatePoolSlots,
  moveAppMember,
  type NetworkHostFacts,
  nextDeviceAddress,
} from "./allocate";
export {
  applyNetworkPlansTogether,
  missingLoadedPresharedPeers,
  type NetworkPlanInputs,
  networkPlanInputs,
  networkPlanStep,
  peerPresharedKeys,
  removedPeers,
} from "./apply";
export { deviceConfig } from "./device";
export { hasPublicAddress, PREVIOUS_MEMBER, publicEndpoints } from "./endpoints";
export {
  meshNetworkFilterHostPlan,
  networkHostPlan,
  publicSshHostPlan,
  tailscaleMeshHostPlan,
} from "./host-plans";
export { serverNetworkInputs } from "./inputs";
export {
  generatePairPresharedKeys,
  type KeyMaker,
  type PskMaker,
  presharedPairKey,
  serverPeerPresharedKeys,
  type WireGuardKeyPair,
  wireGuardPresharedKey,
  x25519KeyPair,
} from "./keys";
export { type MonitoringOwner, monitoringOwner } from "./owner";
export {
  type NetworkLink,
  type ReadNetworkServices,
  readNetwork,
} from "./read";
export {
  KEEPALIVE_SECONDS,
  meshNetworkFilterParams,
  nativePageRules,
  networkFilterRules,
  networkRemovalSteps,
  networkSteps,
  servesCopies,
  wireGuardEndpoint,
} from "./steps";
export {
  type TailscaleOAuthCredentials,
  type TailscalePolicyApi,
  TailscalePolicyClient,
  type TailscalePolicyClientOptions,
  type TailscalePolicySnapshot,
  tailscaleOAuthFromEnv,
} from "./tailscale-api";
