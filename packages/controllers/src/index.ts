/**
 * `@opscrew/controllers`: pure policy evaluators and bundled decision program for OpsCrew's
 * bounded autoscaler and one-time crash-loop rollback controllers (ADR 0042).
 */
export {
  type AutoscaleBillingMode,
  type AutoscaleMetric,
  type AutoscalePolicy,
  type AutoscalePolicyInput,
  AutoscalePolicySchema,
  type ControllerInstallFacts,
  type CrashLoopRollbackPolicy,
  type CrashLoopRollbackPolicyInput,
  CrashLoopRollbackPolicySchema,
  checkAutoscalePolicyForPlan,
  controllerInstallIssues,
  type MetricTrigger,
  type MetricTriggerInput,
  MetricTriggerSchema,
  type PinnedReleaseDigest,
  PinnedReleaseDigestSchema,
  type WorkerAutoscalePolicy,
  WorkerAutoscalePolicySchema,
} from "@opscrew/plan-schema";
export {
  type AutoscaleControllerState,
  AutoscaleControllerStateSchema,
  type AutoscaleDecision,
  type AutoscaleLease,
  AutoscaleLeaseSchema,
  type AutoscaleMetrics,
  AutoscaleMetricsSchema,
  type AutoscalePricing,
  AutoscalePricingSchema,
  evaluateAutoscaleDecision,
  type MetricReading,
  MetricReadingSchema,
  type ParsedAutoscalePricing,
  recordAutoscaleAudit,
  type TargetControllerAuditMeta,
} from "./autoscale";
export {
  type CrashLoopControllerState,
  type CrashLoopControllerStateInput,
  CrashLoopControllerStateSchema,
  type CrashLoopDecision,
  type CrashLoopObservation,
  CrashLoopObservationSchema,
  type CrashLoopReleaseSources,
  evaluateCrashLoopRollback,
  type ReleaseSchemaMarkers,
  ReleaseSchemaMarkersSchema,
  recordCrashLoopAudit,
} from "./crash-loop";
export {
  type ControllerDecision,
  type ControllerDecisionRequest,
  ControllerDecisionRequestSchema,
  type ControllerDecisionResult,
  evaluateControllerDecision,
} from "./decision";
export { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "./generated/bundle";
export { POOL_SCRIPT, POOL_SHA256 } from "./generated/pool-bundle";
export { CONTROLLER_DECISION_VERSION } from "./generated/version";
export {
  bootIdOf,
  newPoolSlots,
  PoolIdSchema,
  type PoolRecipe,
  PoolRecipeSchema,
  type PoolSlotRecord,
  type PoolSlotState,
  type PoolSlots,
  parsePoolSlots,
  parsePoolWanted,
} from "./pool";
export {
  evaluateWorkersRun,
  type ScalingRunDecision,
  type WorkerCosts,
  WorkerCostsSchema,
  type WorkerDecision,
  type WorkerReadings,
  WorkerReadingsSchema,
  type WorkerState,
  WorkerStateSchema,
  type WorkersState,
  WorkersStateSchema,
  workerCopyOrder,
} from "./workers";
