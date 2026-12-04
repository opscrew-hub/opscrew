/**
 * Re-exports the one-time crash-loop rollback policy evaluator from `@opscrew/controllers` (ADR 0042).
 * Kept here so existing callers of `@opscrew/agents`'s scaling module continue to work unchanged.
 */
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
} from "@opscrew/controllers";
