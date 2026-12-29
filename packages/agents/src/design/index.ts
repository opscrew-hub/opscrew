/** Architect: sizing, provider options and costs, code-change derivation and the design phase. */
export { backupsOnOrderPage, orderPageBackupsText } from "./backups";
export { convertMoney, costFor, EXCHANGE_RATE_NOTE, priceLabel } from "./cost";
export { CICD_SET_FIELDS } from "./git-host";
export { JS_SET_FIELDS } from "./js-runtime";
export {
  buildKubernetesOption,
  isKubernetesPlan,
  KUBERNETES_ETCD_ENCRYPTION_NOTE,
  KUBERNETES_HPA_METRICS_NOTE,
  KUBERNETES_MIN_VERSION,
  KUBERNETES_OPTION_ID,
  KUBERNETES_PRICE_NOTE,
  KUBERNETES_SERVER_TYPE,
  type KubernetesOptionInput,
  kubernetesBootstrapRbacPath,
  kubernetesDisclosureLines,
  kubernetesIngressNote,
  kubernetesRbacScopeNote,
  kubernetesTokenExpiryNote,
  renderKubernetesBootstrapFile,
  writeKubernetesBootstrapRbac,
} from "./kubernetes";
export { type BuildDesignOptionsInput, buildDesignOptions } from "./options";
export { OWN_SERVER_BACKUPS_NOTE, OWN_SERVER_LOCATION } from "./own";
export { PHP_SET_FIELDS } from "./php-runtime";
export {
  type PlacementEstimate,
  type PlacementEstimateInput,
  placementEstimate,
} from "./placement";
export {
  PORTAINER_HOST_NOTE,
  PORTAINER_SERVER_TYPE,
  portainerBackupsNote,
  portainerHasData,
  portainerNotes,
} from "./portainer";
export { PYTHON_SET_FIELDS } from "./python-runtime";
export { RUBY_SET_FIELDS } from "./ruby-runtime";
export {
  type DesignPreview,
  type DesignResult,
  type OwnServerDesignInput,
  type PreviewDesignOptions,
  previewDesignOptions,
  type RunDesignOptions,
  resolveCatalog,
  runDesign,
} from "./run";
export {
  autoscaleDesignLines,
  copyLatencyWarnings,
  copyServerLimits,
  loadBalancerDesignLines,
  type PgBouncerScalingResult,
  pgBouncerScaling,
  statelessReadinessWarnings,
} from "./scaling";
export { serverlessTargetsFor } from "./serverless";
