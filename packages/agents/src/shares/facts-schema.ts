/**
 * The schema of the server's facts (feature 095), on its own so the server record
 * (`shared/server-record.ts`) can keep them in `own.shares` without importing the first app's
 * readers: `facts.ts` reads and writes them, and re-exports both names.
 */
import {
  AppKeySchema,
  type DeployPlan,
  DeployPlanSchema,
  EnvironmentNameSchema,
} from "@opscrew/plan-schema";
import { z } from "zod";

/**
 * The first app's plan, parsed as `DeployPlanSchema` parses it, and typed as the parsed plan on
 * both sides: the facts only ever hold a parsed plan, and the server record that keeps them
 * (`own.shares.facts`) must take its own output back as input (its updaters read, change and
 * write the record).
 */
const FactsPlanSchema = DeployPlanSchema as unknown as z.ZodType<DeployPlan, DeployPlan>;

/**
 * The server's facts (data-model.md "Server facts"): the first app's key and environment, its
 * plan as parsed, its server's addresses, where its deploy login reaches the server and the host
 * key it pinned. Strict: no key file path, no token, no secret, and no fingerprint taken on trust.
 */
export const SharedServerFactsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("opscrew-shared-server"),
  app: AppKeySchema.optional(),
  environment: EnvironmentNameSchema,
  plan: FactsPlanSchema,
  address: z.strictObject({ ipv4: z.ipv4(), ipv6: z.ipv6().optional() }),
  login: z.strictObject({ host: z.union([z.ipv4(), z.ipv6()]), port: z.int().min(1).max(65535) }),
  hostKey: z.strictObject({
    type: z.string().regex(/^[a-z0-9@.-]+$/),
    key: z.string().regex(/^[A-Za-z0-9+/]+={0,3}$/),
  }),
});

/** The server's facts ({@link SharedServerFactsSchema}). */
export type SharedServerFacts = z.output<typeof SharedServerFactsSchema>;
