/**
 * Pure controller decision dispatch (ADR 0042 D2).
 *
 * Accepts one JSON document naming either `"crash-loop"` or `"autoscale"` with its validated
 * policy, controller state, observations/metrics, sources/pricing, and current timestamp, and
 * returns the evaluator's deterministic decision. Zero filesystem, network, or Docker access.
 */
import {
  AutoscalePolicySchema,
  CrashLoopRollbackPolicySchema,
  SwarmAutoscalePolicySchema,
  WorkerAutoscalePolicySchema,
} from "@opscrew/plan-schema";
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
import { evaluateSwarmAutoscaleDecision, type SwarmServiceDecision } from "./swarm-autoscale";
import { evaluateWorkersRun, type WorkerDecision } from "./workers";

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

/** The workers' part of an autoscale request (feature 100). */
const WorkersRequestSchema = z.strictObject({
  policy: WorkerAutoscalePolicySchema,
  state: z.unknown(),
  readings: z.unknown(),
  costs: z.unknown(),
});

const AutoscaleRequestSchema = z
  .strictObject({
    controller: z.literal("autoscale"),
    /** The web copies' policy; absent when the recipe scales workers only. */
    policy: AutoscalePolicySchema.optional(),
    state: z.unknown().optional(),
    metrics: z.unknown().optional(),
    pricing: z.unknown().optional(),
    workers: WorkersRequestSchema.optional(),
    nowMs: z.number(),
    lease: z.unknown().optional(),
  })
  .refine((req) => req.policy !== undefined || req.workers !== undefined, {
    path: ["policy"],
    message: "a web policy or a workers section is required",
  });

const SwarmAutoscaleRequestSchema = z.strictObject({
  controller: z.literal("swarm-autoscale"),
  policy: SwarmAutoscalePolicySchema,
  state: z.unknown(),
  observations: z.unknown(),
  pricing: z.unknown(),
  nowMs: z.number(),
  lease: z.unknown().optional(),
});

export const ControllerDecisionRequestSchema = z.discriminatedUnion("controller", [
  CrashLoopRequestSchema,
  AutoscaleRequestSchema,
  SwarmAutoscaleRequestSchema,
]);

export type ControllerDecisionRequest = z.input<typeof ControllerDecisionRequestSchema>;
export type ControllerDecision =
  | CrashLoopDecision
  | AutoscaleDecision
  | WorkerDecision
  | SwarmServiceDecision;

export type ControllerDecisionResult =
  | {
      ok: true;
      decision: ControllerDecision;
      /** With workers: what every other party of this run gets, none of them a change. */
      others?: ControllerDecision[];
    }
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
  if (req.controller === "swarm-autoscale") {
    const lease = req.lease as AutoscaleLease | undefined;
    return {
      ok: true,
      ...evaluateSwarmAutoscaleDecision(
        req.policy,
        req.state,
        req.observations,
        req.pricing,
        req.nowMs,
        lease,
      ),
    };
  }
  const lease = req.lease as AutoscaleLease | undefined;
  const web =
    req.policy === undefined
      ? undefined
      : evaluateAutoscaleDecision(
          req.policy,
          req.state as AutoscaleControllerState,
          req.metrics as AutoscaleMetrics,
          req.pricing as AutoscalePricing,
          req.nowMs,
          lease,
        );
  if (req.workers !== undefined) {
    const { lastScaleAtMs } = (req.state ?? {}) as { lastScaleAtMs?: unknown };
    return {
      ok: true,
      ...evaluateWorkersRun({
        ...req.workers,
        nowMs: req.nowMs,
        lease,
        web: web && {
          decision: web,
          lastScaleAtMs: typeof lastScaleAtMs === "number" ? lastScaleAtMs : undefined,
        },
      }),
    };
  }
  if (web === undefined) return { ok: false, error: "Nothing to decide." };
  return { ok: true, decision: web };
}
