/**
 * Pure controller decision dispatch (ADR 0042 D2).
 *
 * Accepts one JSON document naming either `"crash-loop"` or `"autoscale"` with its validated
 * policy, controller state, observations/metrics, sources/pricing, and current timestamp, and
 * returns the evaluator's deterministic decision. Zero filesystem, network, or Docker access.
 */
import { AutoscalePolicySchema, CrashLoopRollbackPolicySchema } from "@opscrew/plan-schema";
import { z } from "zod";
import {
  type AutoscaleControllerState,
  type AutoscaleDecision,
  type AutoscaleLease,
  type AutoscaleMetrics,
  type AutoscalePricing,
  evaluateAutoscaleDecision,
} from "./autoscale";
import {
  type CrashLoopControllerStateInput,
  type CrashLoopDecision,
  type CrashLoopObservation,
  type CrashLoopReleaseSources,
  evaluateCrashLoopRollback,
} from "./crash-loop";

const CrashLoopRequestSchema = z.strictObject({
  controller: z.literal("crash-loop"),
  policy: CrashLoopRollbackPolicySchema,
  state: z.unknown(),
  observation: z.unknown(),
  sources: z
    .strictObject({
      recordedDigestImage: z.string().optional(),
    })
    .default({}),
  nowMs: z.number(),
});

const AutoscaleRequestSchema = z.strictObject({
  controller: z.literal("autoscale"),
  policy: AutoscalePolicySchema,
  state: z.unknown(),
  metrics: z.unknown(),
  pricing: z.unknown(),
  nowMs: z.number(),
  lease: z.unknown().optional(),
});

export const ControllerDecisionRequestSchema = z.discriminatedUnion("controller", [
  CrashLoopRequestSchema,
  AutoscaleRequestSchema,
]);

export type ControllerDecisionRequest = z.input<typeof ControllerDecisionRequestSchema>;
export type ControllerDecision = CrashLoopDecision | AutoscaleDecision;

export type ControllerDecisionResult =
  | { ok: true; decision: ControllerDecision }
  | { ok: false; error: string };

/**
 * Evaluates a single JSON request for either controller, failing closed with `{ ok: false, error }`
 * when the envelope or policy does not validate.
 */
export function evaluateControllerDecision(input: unknown): ControllerDecisionResult {
  const parsed = ControllerDecisionRequestSchema.safeParse(input);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `Invalid controller decision input: ${summary}` };
  }
  const req = parsed.data;
  if (req.controller === "crash-loop") {
    const decision = evaluateCrashLoopRollback(
      req.policy,
      req.state as CrashLoopControllerStateInput,
      req.observation as CrashLoopObservation,
      req.sources as CrashLoopReleaseSources,
      req.nowMs,
    );
    return { ok: true, decision };
  }
  const decision = evaluateAutoscaleDecision(
    req.policy,
    req.state as AutoscaleControllerState,
    req.metrics as AutoscaleMetrics,
    req.pricing as AutoscalePricing,
    req.nowMs,
    req.lease as AutoscaleLease | undefined,
  );
  return { ok: true, decision };
}
