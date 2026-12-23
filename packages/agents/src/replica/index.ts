/** A PostgreSQL's standby (057): `opscrew db promote` and `opscrew db replica rebuild`. */
export { PROMOTE_COMMAND } from "./commands";
export { isPromotionEnding } from "./left-over";
export { promoteReplica } from "./promote";
export { type ReplicaCommandOptions, rebuildReplica } from "./rebuild";
