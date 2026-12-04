/**
 * Re-exports the bounded autoscaling policy evaluator from `@opscrew/controllers` (ADR 0042).
 * Kept here so existing callers of `@opscrew/agents`'s scaling module continue to work unchanged.
 */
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
} from "@opscrew/controllers";
