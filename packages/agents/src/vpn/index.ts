/** `opscrew vpn`: the user's devices on an app's private network (feature 018, US3). */
export {
  deviceConfigFile,
  type VpnAddOptions,
  type VpnAddResult,
  type VpnRemoveOptions,
  type VpnRemoveResult,
  vpnAdd,
  vpnRemove,
} from "./devices";
export {
  type VpnConnection,
  type VpnGrantOptions,
  type VpnGrantResult,
  type VpnRevokeOptions,
  type VpnRevokeResult,
  vpnGrant,
  vpnRevoke,
} from "./grants";
export { databaseAccessHint } from "./hint";
export {
  type VpnDevice,
  type VpnDeviceLink,
  type VpnListResult,
  vpnList,
} from "./list";
export { loginFilePath, type VpnLoginFile } from "./login-file";
export {
  type VpnMeshOptions,
  type VpnMeshResult,
  vpnMesh,
} from "./mesh";
export {
  adminPageNamed,
  type VpnPageGrantOptions,
  type VpnPageGrantResult,
  vpnGrantPage,
  vpnRevokePage,
} from "./pages";
export type { VpnServices } from "./servers";
