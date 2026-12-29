/**
 * @opscrew/connector-kubernetes: CA-pinned zero-third-party-dependency HTTPS/SSA Kubernetes
 * adapter, single-namespace RBAC pre-flight, Argo CD / Flux conflict detection, and hash-bound
 * `K8sPlan` planning and execution (ADR 0046, Feature 111).
 */

export {
  computeCaSha256,
  inspectTokenExpiry,
  K8S_ENV_CA_DATA,
  K8S_ENV_NAMESPACE,
  K8S_ENV_SERVER,
  K8S_ENV_TOKEN,
  type LoadK8sConfigOptions,
  loadK8sConnectionConfig,
  normalizeClusterServer,
  type TokenExpiryInfo,
} from "./kubeconfig";
export {
  buildExecEnv,
  buildRequestPath,
  createK8sClient,
  createK8sTransport,
  defaultExecFileRunner,
  EXEC_ENV_ALLOWLIST,
  type ExecFileRunner,
  type K8sTransportDeps,
  resolveExecCredential,
} from "./transport";
export {
  compareResourceKeys,
  K8S_NAMESPACE_PATTERN,
  K8S_RESOURCE_ROUTES,
  K8sApiError,
  type K8sApplyOptions,
  type K8sAuth,
  type K8sClient,
  type K8sConnectionConfig,
  type K8sHttpMethod,
  type K8sList,
  type K8sManagedFieldEntry,
  type K8sObjectMeta,
  type K8sResource,
  type K8sResourceRef,
  type K8sResourceRoute,
  type K8sStatusCause,
  type K8sTransport,
  type K8sTransportRequest,
  type K8sTransportResponse,
  type K8sTransportStreamResponse,
  OPSCREW_APP_LABEL,
  OPSCREW_CI_FIELD_MANAGER,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_FIELD_MANAGER,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
  OPSCREW_SECRET_HASH_ANNOTATION,
  resourceCollectionPath,
  resourceItemPath,
} from "./types";
