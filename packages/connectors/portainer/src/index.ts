/**
 * @opscrew/connector-portainer: the adapter for a Portainer the user already runs (feature 010):
 * a certificate-pinned client, read-only inspection, stack plans approved by hash (`stack-apply`)
 * and their apply and teardown. See `specs/010-portainer-target/contracts/portainer-adapter.md`.
 *
 * Certificate fingerprints are returned and compared in one canonical form: `SHA256:` and the 32
 * digest bytes as upper-case hex pairs separated by colons (`SHA256:AB:CD:…`), as Node's
 * `fingerprint256` and `openssl x509 -fingerprint -sha256` show them.
 */

export {
  type ApplySecrets,
  type ApplyStackOptions,
  type ApplyStackResult,
  applyStackPlan,
  applySwarmScalerStack,
  StackApplyError,
  snapshotStepHint,
} from "./apply";
export {
  answerLost,
  type ContainerInspection,
  type ContainerSummary,
  type DockerInfo,
  type NetworkInspection,
  PORTAINER_TOKEN_STEPS,
  PortainerApiError,
  type PortainerClient,
  type PortainerClientDeps,
  type PortainerEnvironment,
  portainerClient,
  SWARM_ADDON_SECRET_LABEL,
  type SwarmConfigSummary,
  type SwarmServiceSummary,
} from "./client";
export {
  type ContainerFigures,
  type ContainerLogLine,
  incompleteLogWarning,
  type ServiceLogResult,
  type StackServiceState,
  sinceAfter,
} from "./docker";
export {
  createDrillStack,
  type DesiredDrillStack,
  type DrillFound,
  type DrillRemoval,
  type DrillStackDeploy,
  type DrillStackOptions,
  drillStackName,
  planDrillStack,
  removeDrillStack,
  startDrillApp,
} from "./drill";
export type { PortainerFacts, PortainerStackFacts } from "./facts";
export { normalizeCertFingerprint, sameCertFingerprint } from "./fingerprint";
export { dockerArchitecture, environmentKind, inspectPortainer } from "./inspect";
export {
  askedFor,
  joinedLogLines,
  LINE_LEFT_OUT,
  LogLineJoiner,
  withoutCutStart,
} from "./log-parts";
export {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  DEPLOY_BRANCH,
  DEPLOY_COMPOSE_FILE,
  DEPLOY_REFERENCE,
  type DeployBranch,
  isDeployBranch,
  opscrewNames,
  opscrewStackNames,
  PREVIEW_GATE_MARKER,
  type PreviewGateNames,
  previewGateNames,
  SWARM_NODE_LABEL,
  SWARM_SCALER_MANAGED_MARKER,
  SWARM_SCALER_STACK_SUFFIX,
  SWARM_SERVICE_LABEL,
  SWARM_STACK_LABEL,
  swarmScalerStackName,
} from "./names";
export {
  type CertificateDetails,
  fetchCertificateFingerprint,
  inspectCertificate,
  type PinnedRequest,
  type PinnedRequestInit,
  type PinnedStream,
  type PinnedStreamInit,
  PortainerCertificateError,
  type PortainerEndpoint,
  PortainerNoAnswerError,
  pinnedRequest,
  pinnedStream,
  type TlsConnect,
} from "./pinned";
export {
  applySwarmAddonStack,
  applySwarmScheduleStack,
  type CreatedRecord,
  CreatedRecordSchema,
  type DesiredNextStacks,
  type DesiredStacks,
  type DesiredSwarmAddonStack,
  type DesiredSwarmScalerStack,
  type DesiredSwarmScheduleStack,
  type DesiredValueFingerprints,
  PORTAINER_SWARM_ADDON_NAMES,
  type PortainerSwarmAddonName,
  planNextStacks,
  planStacks,
  planStackTeardown,
  planSwarmAddonStack,
  planSwarmScalerStack,
  planSwarmScheduleStack,
  type StackChange,
  type StackPlan,
  SWARM_ADDON_MANAGED_MARKER,
  SWARM_SCHEDULE_MANAGED_MARKER,
  stackPlanHash,
  swarmAddonStackName,
  swarmScheduleStackName,
} from "./plan";
export {
  type ApplyPreviewGateOptions,
  applyPreviewGate,
  type DesiredPreviewGate,
  inspectPreviewGate,
  type OtherStack,
  type PreviewGateApproval,
  type PreviewGateFacts,
  planPreviewGate,
  planPreviewGateRemoval,
  previewGateDifferences,
  type RemovePreviewGateOptions,
  removePreviewGate,
  runInPreviewGate,
} from "./preview-gate";
export { valueFingerprint, valueFingerprints } from "./values";
