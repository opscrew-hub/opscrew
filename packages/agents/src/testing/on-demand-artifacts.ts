// Its own file, and types only from the package: a test's mock of the package loads it.
import type { DeployPlan } from "@opscrew/plan-schema";

/**
 * What a test's `vi.mock("@opscrew/plan-schema")` takes over from the `real` package so a command can
 * save, read and change a plan with a pool, which the schema refuses until T10008: such a plan is
 * kept in memory, by its file. Every other artifact, and a plan without a pool, is the real one's.
 */
export function onDemandArtifacts(real: typeof import("@opscrew/plan-schema")) {
  const plans = new Map<string, DeployPlan>();
  const kept = (kind: string, file: string) => (kind === "plan" ? plans.get(file) : undefined);
  const hasPool = (kind: string, value: unknown): value is DeployPlan =>
    kind === "plan" && (value as DeployPlan | undefined)?.scaling?.pool !== undefined;
  /** What commands that change a plan parse it with: all but its pool and policies is checked. */
  const parsePlan = (value: unknown): DeployPlan => {
    if (!hasPool("plan", value)) return real.DeployPlanSchema.parse(value);
    const { scaling, ...rest } = value;
    return { ...real.DeployPlanSchema.parse(rest), scaling: structuredClone(scaling) };
  };
  return {
    ...real,
    DeployPlanSchema: Object.create(real.DeployPlanSchema, { parse: { value: parsePlan } }),
    readArtifact: async (kind: "plan", file: string) =>
      structuredClone(kept(kind, file)) ?? real.readArtifact(kind, file),
    readOptionalArtifact: async (kind: "plan", file: string) =>
      structuredClone(kept(kind, file)) ?? real.readOptionalArtifact(kind, file),
    serializeArtifact: (kind: "plan", value: DeployPlan) =>
      hasPool(kind, value) ? JSON.stringify(value) : real.serializeArtifact(kind, value),
    writeArtifact: async (kind: "plan", file: string, value: DeployPlan) => {
      if (!hasPool(kind, value)) {
        plans.delete(file);
        return real.writeArtifact(kind, file, value);
      }
      const { scaling: _pool, ...rest } = value;
      await real.writeArtifact(kind, file, rest as DeployPlan);
      plans.set(file, structuredClone(value));
    },
  } as unknown as typeof import("@opscrew/plan-schema");
}
