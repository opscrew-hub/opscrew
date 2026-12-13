import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { z } from "zod";
import { ComponentNameSchema, StorageSchema } from "./components";
import {
  CloudProviderSchema,
  CommandLineSchema,
  CurrencySchema,
  DataCriticalitySchema,
  DeployProviderSchema,
  FqdnSchema,
  hostPlanProviderIds,
  IsoDateTimeSchema,
  RegionSchema,
  RepoPathSchema,
  ServiceKindSchema,
  UptimeSchema,
  UserScaleSchema,
} from "./enums";

/** The fields the requirements' rules across fields read. */
interface RequirementsRuleFields {
  provider: string;
  region?: string | undefined;
  dnsProvider: string;
  domain?: string | undefined;
}

/**
 * The requirements' rules across fields: a region for a server OpsCrew creates as a cloud target,
 * and a domain for a DNS provider. A provider whose servers are set up by host plans (ADR 0029,
 * D15) needs no region: design makes its server an own target's `created` one, on the user's own
 * hardware. `declarations` are the generated list's; a test passes its own.
 */
export function checkRequirements(
  value: RequirementsRuleFields,
  ctx: z.RefinementCtx,
  declarations: Parameters<typeof hostPlanProviderIds>[0] = CLOUD_PROVIDER_DECLARATIONS,
): void {
  if (
    CloudProviderSchema.safeParse(value.provider).success &&
    !hostPlanProviderIds(declarations).has(value.provider) &&
    value.region === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["region"],
      message: `is required when provider is "${value.provider}"`,
    });
  }
  if (value.dnsProvider !== "none" && value.domain === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["domain"],
      message: `is required when dnsProvider is "${value.dnsProvider}"`,
    });
  }
}

/** `opscrew/requirements.yaml`: the user's answers from the interview. */
export const RequirementsSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    answeredAt: IsoDateTimeSchema,
    expectedMonthlyUsers: UserScaleSchema,
    /**
     * The monthly hosting budget. 0 only for an app on a server another of the user's apps runs
     * on, which needs none (the interview's `server.shares`): the interview asks a positive amount
     * of every other app.
     */
    budgetMonthly: z.strictObject({
      amount: z.number().nonnegative(),
      currency: CurrencySchema,
    }),
    /** Where to run the app. */
    provider: DeployProviderSchema,
    /**
     * Where most users are; picks the provider's location. Required only for a server OpsCrew
     * creates as a cloud target: a server the user owns or runs Portainer on, one OpsCrew creates
     * on the user's own hardware (a provider whose servers are set up by host plans), and the
     * user's own computer and hosting account stay where they are, and the server-less targets
     * have no location, so a region given for them is ignored.
     */
    region: RegionSchema.optional(),
    uptime: UptimeSchema,
    dataCriticality: DataCriticalitySchema,
    /** Lower-case FQDN, for example `app.example.com`. */
    domain: FqdnSchema.optional(),
    /** `cloudflare` or `other` requires `domain`. */
    dnsProvider: z.enum(["cloudflare", "other", "none"]),
    /**
     * Whether the app keeps each service where it is hosted now, by kind: `true` keeps it (for
     * example `supabase` instead of Postgres on the server), `false` lets OpsCrew run one on the
     * server. A hosted service the app uses with no answer is kept; any other kind is kept only
     * when its answer is `true`. For `s3`, only `false` lets OpsCrew plan a bucket: `true` and no
     * answer keep the app's own storage (FR-1316a).
     */
    keepExternalServices: z.partialRecord(ServiceKindSchema, z.boolean()).default(() => ({})),
    /**
     * Where OpsCrew creates the app's bucket when `keepExternalServices.s3` is `false`: one of the
     * providers design offers for the target (`garage` on every target). Absent: design picks the
     * default.
     */
    objectStorage: StorageSchema.shape.objectStorage.unwrap().shape.provider.optional(),
    /** Commands of detected workers that no convention gives one (BullMQ, asynq, river), by worker name. */
    workerCommands: z.record(ComponentNameSchema, CommandLineSchema).optional(),
    /** Used for TLS certificate registration. */
    contactEmail: z.email().optional(),
    /** In a repository with several apps: the repo-relative directory of the app to deploy. */
    appDir: RepoPathSchema.optional(),
    /**
     * Sign each pushed image with cosign keyless (absent means no). For a private repository, the
     * repository's name and workflow appear in Sigstore's public log; the interview says so.
     */
    signImages: z.boolean().optional(),
    /**
     * Tag each deploy that passes its health check: a git tag, or a tag plus a GitHub Release naming
     * the image digest (absent means off).
     */
    deployTags: z.enum(["off", "tag", "tag-and-release"]).optional(),
    /**
     * Default for LUKS2 encryption at rest on server targets (`plan.dataEncryption`, feature 081,
     * FR-8102). Written by interview and read by design as the default for every environment it
     * creates; absent means off.
     */
    encryptData: z.boolean().optional(),
    /** Free text from the user. */
    notes: z.string().optional(),
  })
  .superRefine((value, ctx) => checkRequirements(value, ctx));
export type Requirements = z.infer<typeof RequirementsSchema>;
