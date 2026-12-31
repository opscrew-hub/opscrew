import { canonicalJson, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import type { VolumeSummary } from "./client";
import type { PortainerFacts, PortainerFinding, PortainerStackFacts } from "./facts";
import { findings as finding } from "./findings";
import {
  AppNameSchema,
  DEPLOY_COMPOSE_FILE,
  isDeployBranch,
  isDrillScratchVolume,
  NEXT_STACK_CHANGE_IDS,
  NEXT_STACKS,
  type NextStackChangeId,
  nextStackName,
  OPSCREW_APP_LABEL,
  OpsCrewNameSchema,
  type OpsCrewNames,
  opscrewNames,
  ROLE_NAMES,
  ROLES,
  type Role,
  SWARM_SCALER_MANAGED_MARKER,
  SwarmConfigNameSchema,
  stackName,
  swarmScalerStackName,
  VolumeNameSchema,
} from "./names";

/** Version of the stack plan format (`StackPlan.schemaVersion`). */
export const STACK_PLAN_SCHEMA_VERSION = 1;

/**
 * Stack plan changes, in the order a setup applies them (teardown: updater, connector, volumes,
 * app, Swarm configs, registry); a Swarm setup removes the app's configs that neither its stack
 * nor its services name (`swarm-configs`, action `remove`) right after the app stack. `tunnel-next-stack` and
 * `tunnel-connector-next-stack` only in the beside stacks' plan ({@link planNextStacks}),
 * `drill-stack` only in a restore drill's (`planDrillStack`).
 */
export const STACK_CHANGE_IDS = [
  "registry",
  "swarm-configs",
  "app-stack",
  "updater-stack",
  "tunnel-connector-stack",
  "volumes",
  "tunnel-next-stack",
  "tunnel-connector-next-stack",
  "drill-stack",
  "snapshot-schedule-stack",
  "addon-stack",
  "scaler-stack",
  "preview-gate-stack",
] as const;
export type StackChangeId = (typeof STACK_CHANGE_IDS)[number];

// --- Schemas --------------------------------------------------------------------------------------

const EnvKeySchema = z
  .string()
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: "must be an environment variable name" });

export const ComposeTextSchema = z
  .string()
  .min(1)
  .max(64 * 1024)
  .refine((text) => !text.includes("\0"), { message: "must not contain NUL bytes" });

/** A connector's Compose file (rendered by `@opscrew/iac-templates`): only `${TUNNEL_TOKEN}`. */
const TunnelComposeSchema = ComposeTextSchema.refine(
  (text) => composeVariables(text).join(",") === "TUNNEL_TOKEN",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose interpolation, not a JavaScript template.
  { message: "must use ${TUNNEL_TOKEN} and no other variable" },
);

const LoginNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, {
  message: "must be a user name",
});

const RepositoryUrlSchema = z
  .string()
  .max(2048)
  .refine(
    (text) => {
      try {
        const url = new URL(text);
        return (
          url.protocol === "https:" &&
          url.username === "" &&
          url.password === "" &&
          url.search === "" &&
          url.hash === ""
        );
      } catch {
        return false;
      }
    },
    { message: "must be an https:// repository URL without a login" },
  );

const PortSchema = z.int().min(1).max(65535);

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, { message: "must be a SHA-256 (hex)" });

/**
 * What OpsCrew created in Portainer (`.opscrew/server.json` → `portainer.created`), with the
 * same rules as `server.json`.
 */
export const CreatedRecordSchema = z
  .strictObject({
    stacks: z
      .array(
        z.strictObject({
          id: z.int().positive(),
          name: OpsCrewNameSchema,
          role: z.enum(ROLE_NAMES),
        }),
      )
      .max(3),
    /** The registry entry OpsCrew added (administrator token only). */
    registryId: z.int().positive().optional(),
    /** The app stack's named volumes (deleted only with data deletion). */
    volumes: z.array(VolumeNameSchema).max(64),
  })
  .superRefine((record, ctx) => {
    const seen = { ids: new Set<number>(), names: new Set<string>(), roles: new Set<string>() };
    record.stacks.forEach((stack, i) => {
      if (seen.ids.has(stack.id) || seen.names.has(stack.name) || seen.roles.has(stack.role)) {
        ctx.addIssue({ code: "custom", path: ["stacks", i], message: "lists a stack twice" });
      }
      seen.ids.add(stack.id);
      seen.names.add(stack.name);
      seen.roles.add(stack.role);
    });
  });
export type CreatedRecord = z.infer<typeof CreatedRecordSchema>;

/** A non-secret parameter of a change (names, ids, hashes, env keys, the stack file of a string stack). */
const ParamValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export type StackParamValue = z.infer<typeof ParamValueSchema>;

/** One Portainer change, shown to the user and bound by the plan hash. */
const StackChangeSchema = z.strictObject({
  id: z.enum(STACK_CHANGE_IDS),
  /** Plain English, e.g. "Create the Git stack opscrew-shop from the branch opscrew-deploy". */
  title: z.string().min(1),
  state: z.enum(["in-place", "change", "blocked"]),
  /** Why it is blocked, what is already there, or what to know before applying. */
  reason: z.string().optional(),
  /** Non-secret parameters only; secrets are supplied at apply. */
  params: z.record(z.string(), ParamValueSchema),
});
export type StackChange = z.infer<typeof StackChangeSchema>;

const FindingSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  hint: z.string(),
});

/**
 * The hashed plan approved as `stack-apply` (data-model "Stack plan"); unknown keys are refused
 * so the hash covers everything.
 */
export const StackPlanSchema = z.strictObject({
  schemaVersion: z.literal(STACK_PLAN_SCHEMA_VERSION),
  purpose: z.enum([
    "setup",
    "teardown",
    "drill",
    "snapshot-schedule",
    "addon",
    "scaler",
    "preview-gate",
  ]),
  app: AppNameSchema,
  environmentId: z.int().positive(),
  /** Present when the target environment is a Docker Swarm manager (bound by `stackPlanHash`). */
  swarmId: z.string().min(1).max(128).optional(),
  changes: z.array(StackChangeSchema).max(8),
  findings: z.array(FindingSchema),
  /** What OpsCrew had created before this plan; apply returns the record after it. */
  record: CreatedRecordSchema,
  /** Teardown only: whether the recorded volumes are deleted. */
  deleteData: z.boolean().optional(),
  /**
   * SHA-256 over the keyed fingerprints of the values this plan sends (`valueFingerprints`), when
   * the desired stacks gave them; apply recomputes it from the secrets and refuses a mismatch.
   */
  valuesDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type StackPlan = z.infer<typeof StackPlanSchema>;

const FingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/, {
  message: "must be a valueFingerprints() result",
});
const FingerprintsSchema = z.record(EnvKeySchema, FingerprintSchema);

/** `valueFingerprints()` of the values on this computer, per stack, and of the webhook id. */
const DesiredValueFingerprintsSchema = z.strictObject({
  /** The app stack's `Env` (every key in `envKeys`). */
  app: FingerprintsSchema.optional(),
  /** The updater stack's `Env` (every `${VAR}` of its stack file). */
  updater: FingerprintsSchema.optional(),
  /** The connector stack's `Env` (`TUNNEL_TOKEN`). */
  connector: FingerprintsSchema.optional(),
  /** `valueFingerprint(key, "webhook", webhookId)`. */
  webhook: FingerprintSchema.optional(),
  /**
   * `valueFingerprint(key, "repositoryToken", token)`: needed when a change sends the repository
   * token (the app stack created, updated or redeployed from a private repository).
   */
  repositoryToken: FingerprintSchema.optional(),
  /**
   * `valueFingerprint(key, "registryToken", token)`: needed when a change sends the registry
   * token (the registry entry added, or its token replaced).
   */
  registryToken: FingerprintSchema.optional(),
});
export type DesiredValueFingerprints = z.infer<typeof DesiredValueFingerprintsSchema>;

/** What OpsCrew wants in Portainer for one app (see contracts/portainer-adapter.md). */
const DesiredStacksSchema = z
  .strictObject({
    /** OpsCrew stack names derive from it: `opscrew-<app>`, `opscrew-<app>-updater`, … */
    app: AppNameSchema,
    environmentId: z.int().positive(),
    repository: z.strictObject({
      /** `https://` without a login (the token is supplied at apply). */
      url: RepositoryUrlSchema,
      /** The environment's deploy branch (iac-templates' `portainerDeployBranch`). */
      branch: z.string().refine(isDeployBranch, {
        message:
          "must be an OpsCrew deploy branch (opscrew-deploy, or opscrew-deploy-<environment>)",
      }),
      composeFile: z.literal(DEPLOY_COMPOSE_FILE),
      private: z.boolean(),
      /** User name sent with the read-only token (default `x-access-token`). */
      username: LoginNameSchema.optional(),
    }),
    /** The app's variables (values supplied at apply). */
    envKeys: z
      .array(EnvKeySchema)
      .max(500)
      .refine((keys) => new Set(keys).size === keys.length, { message: "lists a variable twice" }),
    /** The image's registry; with `private`, Portainer needs a registry entry to pull it. */
    registry: z
      .strictObject({
        url: z.literal("ghcr.io"),
        private: z.boolean(),
        /**
         * User name of the registry entry's login (default: the entry's name, as Portainer refuses
         * two entries with the same URL and user name; GHCR checks only the token).
         */
        username: LoginNameSchema.optional(),
      })
      .optional(),
    redeploy: z.enum(["updater", "cloudflare"]),
    /** Rendered by `@opscrew/iac-templates`; its `${VARS}` are supplied at apply (`updaterEnv`). */
    updater: z.strictObject({ compose: ComposeTextSchema }).optional(),
    /** Rendered by `@opscrew/iac-templates`; it may only use `${TUNNEL_TOKEN}`. */
    tunnelConnector: z.strictObject({ compose: TunnelComposeSchema }).optional(),
    /** Host ports the app stack publishes (80 and 443 for Caddy, the proxy port, or publicPorts); checked free. */
    ports: z
      .array(
        z.union([
          PortSchema,
          z.strictObject({ port: PortSchema, protocol: z.enum(["tcp", "udp"]) }),
        ]),
      )
      .max(64)
      .optional(),
    /**
     * Swarm only: the external configs the app stack names (iac-templates' `renderSwarmStack` with
     * `configs: "external"`), each `opscrew-<app>-…` and named after its content; the plan creates
     * those the Swarm does not have before the app stack, bound to their SHA-256.
     */
    swarmConfigs: z
      .array(z.strictObject({ name: SwarmConfigNameSchema, sha256: Sha256Schema }))
      .max(32)
      .optional(),
    /**
     * Swarm only, and required there: the SHA-256 of the stack file provision commits to the deploy
     * branch (`compose.yaml`). The plan binds it; apply is handed the file and refuses another.
     */
    stackSha256: Sha256Schema.optional(),
    /** Docker names of the app stack's named volumes (`opscrew-<app>_<volume>`), recorded at apply. */
    volumes: z.array(VolumeNameSchema).max(64).optional(),
    /**
     * The scheduled drills' scratch volumes (`opscrew-<app>_<service>_drill`, empty between runs)
     * the app stack no longer has and no container uses (their schedule was turned off): the plan
     * removes those the record lists, unless Portainer shows one as another project's.
     */
    scratchVolumes: z.array(VolumeNameSchema).max(64).optional(),
    /** What OpsCrew created before (`server.json` → `portainer.created`); absent on the first run. */
    record: CreatedRecordSchema.optional(),
    /**
     * Keyed fingerprints of the local values, so a changed value (or webhook) plans an update
     * naming the keys only, and the plan is bound to them (`valuesDigest`; apply refuses a plan
     * that sends values without it). When given: `app`, `webhook`, and `updater` (updater mode) or
     * `connector` (cloudflare mode). Compare them with a client made with the same `valueKey`.
     */
    valueFingerprints: DesiredValueFingerprintsSchema.optional(),
    /**
     * Tokens to send again (rotation; Portainer never shows them back, so this is explicit):
     * `repository` plans a Git update of the app stack (private repository only), `registry` a
     * token update of the registry entry OpsCrew added (private image, administrator token). Each
     * needs the token's fingerprint in `valueFingerprints`.
     */
    replaceTokens: z
      .strictObject({ repository: z.boolean().optional(), registry: z.boolean().optional() })
      .optional(),
  })
  .refine(
    (desired) =>
      (desired.volumes ?? []).every((name) => name.startsWith(`opscrew-${desired.app}_`)),
    {
      message: "each volume must be one of the app stack's (opscrew-<app>_<name>)",
      path: ["volumes"],
    },
  )
  .refine(
    (desired) => {
      const names = (desired.swarmConfigs ?? []).map((config) => config.name);
      return (
        new Set(names).size === names.length &&
        names.every((name) => name.startsWith(`opscrew-${desired.app}-`))
      );
    },
    {
      message: "each must be one of the app stack's configs (opscrew-<app>-…), named once",
      path: ["swarmConfigs"],
    },
  )
  .refine(
    (desired) =>
      (desired.scratchVolumes ?? []).every(
        (name) =>
          isDrillScratchVolume(`opscrew-${desired.app}`, name) &&
          !(desired.volumes ?? []).includes(name),
      ),
    {
      message:
        "each must be a scheduled drill's scratch volume (opscrew-<app>_<service>_drill) the app stack no longer has",
      path: ["scratchVolumes"],
    },
  )
  .refine((desired) => desired.redeploy !== "updater" || desired.updater !== undefined, {
    message: "the updater stack's Compose file is required in updater mode",
    path: ["updater"],
  })
  .refine((desired) => desired.redeploy !== "cloudflare" || desired.tunnelConnector !== undefined, {
    message: "the connector stack's Compose file is required in cloudflare mode",
    path: ["tunnelConnector"],
  })
  // With fingerprints, every part the mode uses is given, so no changed value goes unnoticed.
  .refine((desired) => desired.valueFingerprints?.app !== undefined || !desired.valueFingerprints, {
    message: "is required with valueFingerprints (the app stack's values)",
    path: ["valueFingerprints", "app"],
  })
  .refine(
    (desired) => desired.valueFingerprints?.webhook !== undefined || !desired.valueFingerprints,
    {
      message: "is required with valueFingerprints (the app stack's webhook id)",
      path: ["valueFingerprints", "webhook"],
    },
  )
  .refine(
    (desired) =>
      desired.redeploy !== "updater" ||
      desired.valueFingerprints?.updater !== undefined ||
      !desired.valueFingerprints,
    {
      message: "is required with valueFingerprints in updater mode (the updater's values)",
      path: ["valueFingerprints", "updater"],
    },
  )
  .refine(
    (desired) =>
      desired.redeploy !== "cloudflare" ||
      desired.valueFingerprints?.connector !== undefined ||
      !desired.valueFingerprints,
    {
      message: "is required with valueFingerprints in cloudflare mode (the connector's token)",
      path: ["valueFingerprints", "connector"],
    },
  )
  // A replaced token is always sent bound to the approved one.
  .refine((desired) => desired.replaceTokens?.repository !== true || desired.repository.private, {
    message: "needs a private repository (a public one has no token to replace)",
    path: ["replaceTokens", "repository"],
  })
  .refine(
    (desired) =>
      desired.replaceTokens?.repository !== true ||
      desired.valueFingerprints?.repositoryToken !== undefined,
    {
      message: "is required to replace the repository token (the plan is bound to the new token)",
      path: ["valueFingerprints", "repositoryToken"],
    },
  )
  .refine(
    (desired) => desired.replaceTokens?.registry !== true || desired.registry?.private === true,
    {
      message: "needs a private image (a public one has no registry entry to update)",
      path: ["replaceTokens", "registry"],
    },
  )
  .refine(
    (desired) =>
      desired.replaceTokens?.registry !== true ||
      desired.valueFingerprints?.registryToken !== undefined,
    {
      message: "is required to replace the registry token (the plan is bound to the new token)",
      path: ["valueFingerprints", "registryToken"],
    },
  );
export type DesiredStacks = z.infer<typeof DesiredStacksSchema>;

// --- Hash ----------------------------------------------------------------------------------------

/** SHA-256 (lower-case hex) of the canonical JSON of the plan: the hash `stack-apply` binds. */
export function stackPlanHash(plan: StackPlan): string {
  return sha256Hex(canonicalJson(plan));
}

/** The `${VARS}` (and `$VARS`) a Compose file interpolates, sorted; `$$` escapes are skipped. */
export function composeVariables(compose: string): string[] {
  const found = new Set<string>();
  const text = compose.replace(/\$\$/g, "");
  for (const match of text.matchAll(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:?+-][^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
  )) {
    const name = match[1] ?? match[2];
    if (name !== undefined) found.add(name);
  }
  return [...found].sort();
}

/**
 * The values a plan's changes send to Portainer: env keys per stack, the webhook id, and the
 * repository and registry tokens.
 */
export interface SentValues {
  app?: string[];
  updater?: string[];
  connector?: string[];
  /** The beside stacks' env keys, by stack name. */
  next?: Record<string, string[]>;
  webhook: boolean;
  repositoryToken: boolean;
  registryToken: boolean;
}

/** Actions that send a stack's full `Env` (and, for a private Git stack, the repository token). */
const SENDS_ENV = new Set(["create", "update", "redeploy"]);

/** Which values the `change`d entries of a plan send (shared by the planner and the apply). */
export function sentValues(changes: readonly StackChange[]): SentValues {
  const sent: SentValues = { webhook: false, repositoryToken: false, registryToken: false };
  for (const change of changes) {
    if (change.state !== "change") continue;
    const action = change.params.action;
    if (typeof action !== "string") continue;
    if (change.id === "registry") {
      // Adding the entry or replacing its token sends the registry token.
      if (action === "create" || action === "update") sent.registryToken = true;
      continue;
    }
    if (!SENDS_ENV.has(action)) continue;
    const keys = change.params.envKeys;
    const list = Array.isArray(keys) ? [...keys].sort() : [];
    if (change.id === "app-stack") {
      sent.app = list;
      // Creating the stack or saving its Git settings sends AutoUpdate.Webhook; a redeploy does not.
      if (action !== "redeploy") sent.webhook = true;
      if (change.params.repositoryAuthentication === true) sent.repositoryToken = true;
    } else if (change.id === "updater-stack") {
      sent.updater = list;
    } else if (change.id === "tunnel-connector-stack") {
      sent.connector = list;
    } else if (isNextStackChange(change.id)) {
      sent.next = { ...sent.next, [String(change.params.name)]: list };
    }
  }
  return sent;
}

/** True for a change of the beside stacks' plan. */
export function isNextStackChange(id: StackChangeId): id is NextStackChangeId {
  return id in NEXT_STACKS;
}

/** The fingerprints of the values a plan sends: the app's parts, and the beside stacks' by name. */
export type SentFingerprints = DesiredValueFingerprints & {
  next?: Record<string, Record<string, string>>;
};

/** SHA-256 over the canonical JSON (sorted keys) of the fingerprints of the values sent. */
export function valuesDigestOf(fingerprints: SentFingerprints): string {
  return sha256Hex(canonicalJson(fingerprints));
}

/** True when the plan sends no value at all. */
export function sendsNothing(sent: SentValues): boolean {
  return (
    sent.app === undefined &&
    sent.updater === undefined &&
    sent.connector === undefined &&
    sent.next === undefined &&
    !sent.webhook &&
    !sent.repositoryToken &&
    !sent.registryToken
  );
}

/** The fingerprints of exactly `keys` from `part`, or INVALID_INPUT naming what is missing. */
function pick(
  part: Record<string, string> | undefined,
  keys: readonly string[],
  label: string,
): Record<string, string> {
  const missing = keys.filter((key) => part?.[key] === undefined);
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `valueFingerprints.${label} lacks ${missing.join(", ")}, so the plan cannot be bound to the values it sends.`,
    );
  }
  return Object.fromEntries(keys.map((key) => [key, part?.[key] as string]));
}

/** The plan's `valuesDigest`, from the desired fingerprints of the values its changes send. */
function plannedDigest(
  changes: readonly StackChange[],
  fingerprints: DesiredValueFingerprints | undefined,
): string | undefined {
  if (fingerprints === undefined) return undefined;
  const sent = sentValues(changes);
  if (sendsNothing(sent)) return undefined;
  const parts: DesiredValueFingerprints = {};
  if (sent.app !== undefined) parts.app = pick(fingerprints.app, sent.app, "app");
  if (sent.updater !== undefined)
    parts.updater = pick(fingerprints.updater, sent.updater, "updater");
  if (sent.connector !== undefined) {
    parts.connector = pick(fingerprints.connector, sent.connector, "connector");
  }
  if (sent.webhook) parts.webhook = need(fingerprints.webhook, "webhook", "the webhook it sets");
  if (sent.repositoryToken) {
    parts.repositoryToken = need(
      fingerprints.repositoryToken,
      "repositoryToken",
      "the repository token it sends",
    );
  }
  if (sent.registryToken) {
    parts.registryToken = need(
      fingerprints.registryToken,
      "registryToken",
      "the registry token it sends",
    );
  }
  return valuesDigestOf(parts);
}

/** One fingerprint the plan's changes need, or INVALID_INPUT naming it. */
function need(value: string | undefined, name: string, what: string): string {
  if (value === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `valueFingerprints.${name} is missing, so the plan cannot be bound to ${what}.`,
    );
  }
  return value;
}

// --- Setup ---------------------------------------------------------------------------------------

/**
 * The Portainer changes that make `desired` true, in order: `registry` (administrator token
 * only), `app-stack`, then `updater-stack` or `tunnel-connector-stack` (and the removal of the
 * other one when the redeploy mode changed). Each is `in-place`, `change` or `blocked`; blocking
 * findings (a name taken by a stack OpsCrew did not create, a Compose project started outside
 * Portainer, no usable registry entry for a limited token, taken host ports) stop the apply. No
 * secret is part of the plan.
 */
export function planStacks(facts: PortainerFacts, desired: DesiredStacks): StackPlan {
  const d = parseDesired(desired);
  const env = facts.environment;
  if (env === undefined || env.id !== d.environmentId) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Inspect environment ${d.environmentId} with inspectPortainer before planning its stacks.`,
    );
  }
  if ((env.swarm === undefined) !== (d.stackSha256 === undefined)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      env.swarm === undefined
        ? "The stack file's SHA-256 (stackSha256) is only for a Docker Swarm environment; inspect it with allowSwarm first."
        : "A Swarm stack plan needs the stack file's SHA-256 (stackSha256), so the approval covers the file Portainer deploys.",
    );
  }
  const names = opscrewNames(d.app);
  const record = recordFor(d.record, names);
  const found: PortainerFinding[] = [...facts.findings];
  const admin = facts.user?.role === "admin";
  const changes: StackChange[] = [];
  const notes: string[] = [];

  if (d.registry?.private === true) {
    if (admin) {
      changes.push(registryChange(facts, d, names, record, found));
    } else {
      if (d.replaceTokens?.registry === true) {
        changes.push({
          id: "registry",
          title: "Replace the token of the ghcr.io registry entry",
          state: "blocked",
          reason:
            "Only a Portainer administrator's token can change registry entries: replace the token of the ghcr.io entry in Portainer (Registries) yourself, or run the command with an administrator's token.",
          params: { name: names.registry, url: "ghcr.io", replacesToken: "registry" },
        });
      }
      const usable = (facts.registries ?? []).find((entry) => isGhcr(entry.url));
      if (usable === undefined) {
        found.push(
          finding.registryMissing(
            facts.user?.username ?? "the token's user",
            facts.environment?.name ?? "the environment",
          ),
        );
      } else {
        notes.push(
          `Portainer pulls the private image with the registry entry ${usable.name} (${usable.url}).`,
        );
      }
    }
  }

  if (d.ports !== undefined && d.ports.length > 0) {
    if (admin && facts.publishedPorts !== undefined) {
      const taken: { port: number; protocol?: "tcp" | "udp"; project?: string }[] = [];
      for (const item of facts.publishedPorts) {
        if (item.project?.toLowerCase() === names.app) continue;
        for (const wanted of d.ports) {
          if (typeof wanted === "number") {
            if (item.port === wanted) {
              taken.push({
                port: item.port,
                ...(item.project !== undefined && { project: item.project }),
              });
            }
          } else if (
            item.port === wanted.port &&
            (item.protocol === undefined || item.protocol === wanted.protocol)
          ) {
            taken.push({
              port: item.port,
              protocol: wanted.protocol,
              ...(item.project !== undefined && { project: item.project }),
            });
          }
        }
      }
      if (taken.length > 0) found.push(finding.portsTaken(env.name, taken));
    } else {
      const labels = d.ports
        .map((entry) =>
          typeof entry === "number" ? String(entry) : `${entry.port}/${entry.protocol}`,
        )
        .sort((a, b) => {
          const [ap = "0", aproto = ""] = a.split("/");
          const [bp = "0", bproto = ""] = b.split("/");
          return Number(ap) - Number(bp) || aproto.localeCompare(bproto);
        });
      notes.push(
        `This token cannot see other users' containers: make sure host port${labels.length === 1 ? "" : "s"} ${labels.join(", ")} ${labels.length === 1 ? "is" : "are"} free on the host.`,
      );
    }
  }

  const configs = swarmConfigsChange(facts, d, found);
  if (configs !== undefined) changes.push(configs);

  const fingerprints = d.valueFingerprints;
  const app = appChange(facts, d, names, record, found, notes);
  changes.push(app);
  // Only once the new stack's configs and the services are known: the configs the services use
  // now are the running release's, which a failed update rolls back to, so only those of the
  // releases before it are left over.
  if (d.swarmConfigs !== undefined && facts.swarmServices !== undefined) {
    const kept = new Set([
      ...d.swarmConfigs.map((config) => config.name),
      ...facts.swarmServices.flatMap((service) => service.configs),
    ]);
    const stale = appConfigs(facts, d.app, names).filter((name) => !kept.has(name));
    if (stale.length > 0) {
      changes.push(
        removeConfigsChange(
          stale,
          "of releases before the running one; one a service still uses is left for the next run",
        ),
      );
    }
  }

  if (d.redeploy === "updater" && d.updater !== undefined) {
    changes.push(
      stringStackChange(
        facts,
        names.updater,
        "updater",
        d.updater.compose,
        record,
        found,
        fingerprints?.updater,
        // The updater never keeps calling a webhook the app stack no longer has.
        setsNewWebhook(app, facts, fingerprints?.webhook),
      ),
    );
  } else {
    const removal = removeOtherMode(facts, record, "updater", names.updater);
    if (removal !== undefined) changes.push(removal);
  }
  if (d.redeploy === "cloudflare" && d.tunnelConnector !== undefined) {
    changes.push(
      stringStackChange(
        facts,
        names.tunnelConnector,
        "tunnel-connector",
        d.tunnelConnector.compose,
        record,
        found,
        fingerprints?.connector,
      ),
    );
  } else {
    const removal = removeOtherMode(facts, record, "tunnel-connector", names.tunnelConnector);
    if (removal !== undefined) changes.push(removal);
  }
  // Never one on a Docker Swarm, whose removal would need its node: the app's Swarm stack has no
  // drill's volume to record, since the drills there run in the schedule's own stack.
  const scratch = scratchOf(facts, record, names, d.scratchVolumes);
  if (scratch.length > 0) {
    changes.push({
      id: "volumes",
      title: `${scratchLine(scratch)} (empty, left after their schedule was turned off)`,
      state: "change",
      params: { action: "remove", names: scratch },
    });
  }

  // Any of the app's names on a stack OpsCrew's record does not list blocks, whatever the mode.
  for (const name of ROLE_NAMES.map((role) => stackName(names, role))) {
    const visible = facts.stacks.find((stack) => stack.name.toLowerCase() === name);
    if (visible !== undefined && !record.stacks.some((stack) => stack.id === visible.id)) {
      found.push(finding.stackNameTaken(name, visible.id));
    }
  }

  const valuesDigest = plannedDigest(changes, fingerprints);
  return {
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: d.app,
    environmentId: d.environmentId,
    ...(env.swarm !== undefined && { swarmId: env.swarm.id }),
    changes,
    findings: unique(found),
    record,
    ...(valuesDigest !== undefined && { valuesDigest }),
  };
}

/**
 * The Swarm configs the app stack names that the Swarm does not have yet, created before the
 * stack, bound to their SHA-256 (`<name>=<sha256>`) and labelled with the app (`label`). One that exists with other content blocks:
 * OpsCrew never changes a config it did not create, and Swarm never changes a config's data.
 */
function swarmConfigsChange(
  facts: PortainerFacts,
  d: DesiredStacks,
  found: PortainerFinding[],
): StackChange | undefined {
  const wanted = d.swarmConfigs ?? [];
  if (wanted.length === 0) return undefined;
  if (facts.environment?.swarm === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Swarm configs are only for a Docker Swarm environment; inspect it with allowSwarm first.",
    );
  }
  const missing = [];
  for (const config of wanted) {
    const seen = facts.swarmConfigs?.find((item) => item.name === config.name);
    if (seen === undefined) missing.push(config);
    else if (seen.sha256 !== config.sha256) found.push(finding.swarmConfigTaken(config.name));
  }
  if (missing.length === 0) return undefined;
  const sorted = [...missing].sort((a, b) => a.name.localeCompare(b.name));
  return {
    id: "swarm-configs",
    title: `Create the Swarm config${sorted.length === 1 ? "" : "s"} ${sorted.map((config) => config.name).join(", ")} (the app stack's settings files)`,
    state: "change",
    params: {
      action: "create",
      configs: sorted.map((config) => `${config.name}=${config.sha256}`),
      label: `${OPSCREW_APP_LABEL}=${d.app}`,
    },
  };
}

/**
 * The app's Swarm configs Portainer shows, sorted: labelled `opscrew.app=<app>` and named
 * `opscrew-<app>-…`. The label tells `shop`'s configs from `shop-api`'s, whose names start alike.
 */
function appConfigs(facts: PortainerFacts, app: string, names: OpsCrewNames): string[] {
  return (facts.swarmConfigs ?? [])
    .filter((config) => config.app === app && config.name.startsWith(`${names.app}-`))
    .map((config) => config.name)
    .sort();
}

/** Removes the app's Swarm configs `names` (`why` ends the title). */
function removeConfigsChange(names: readonly string[], why: string): StackChange {
  return {
    id: "swarm-configs",
    title: `Remove the Swarm config${names.length === 1 ? "" : "s"} ${names.join(", ")} (${why})`,
    state: "change",
    params: { action: "remove", names: [...names] },
  };
}

function parseDesired(desired: DesiredStacks): DesiredStacks {
  const parsed = DesiredStacksSchema.safeParse(desired);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The desired Portainer stacks are not valid: ${zodIssues(parsed.error, 5)}`,
    );
  }
  return parsed.data;
}

/** The record, checked to belong to this app (each stack has the app's name for its role). */
function recordFor(record: CreatedRecord | undefined, names: OpsCrewNames): CreatedRecord {
  const valid = CreatedRecordSchema.parse(record ?? { stacks: [], volumes: [] });
  for (const stack of valid.stacks) {
    if (stack.name !== stackName(names, stack.role)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `OpsCrew's record lists the stack ${stack.name} as the ${stack.role} stack, which is not this app's (${stackName(names, stack.role)}).`,
        {
          hint: "Check .opscrew/server.json: it must be this project's record of what OpsCrew created in Portainer.",
        },
      );
    }
  }
  const foreign = valid.volumes.filter((name) => !name.startsWith(`${names.app}_`));
  if (foreign.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew's record lists volumes that are not the app stack's (${names.app}_…): ${foreign.join(", ")}.`,
      {
        hint: "Check .opscrew/server.json: OpsCrew records only its app stack's volumes, and never deletes others.",
      },
    );
  }
  return {
    stacks: sortByRole(valid.stacks),
    ...(valid.registryId !== undefined && { registryId: valid.registryId }),
    volumes: [...new Set(valid.volumes)].sort(),
  };
}

/**
 * True when Portainer shows the volume `name` with another Compose project than the app stack's
 * (or none): it belongs to someone else now. One Portainer does not show tells nothing.
 */
function foreignVolume(
  facts: PortainerFacts,
  names: OpsCrewNames,
  name: string,
  node?: string,
): boolean {
  const seen = facts.volumes?.find((volume) => volume.name === name && isOn(node, volume));
  return seen !== undefined && seen.project?.toLowerCase() !== names.app;
}

/**
 * True for a volume of the Swarm node `node`, by its host name: each node has volumes of its own. A
 * single Docker, which names no node, has them all.
 */
function isOn(node: string | undefined, volume: Pick<VolumeSummary, "nodeName">): boolean {
  return node === undefined || volume.nodeName === undefined || volume.nodeName === node;
}

/**
 * The scheduled drills' scratch volumes of `wanted` that `record` lists and Portainer does not show
 * as another project's, sorted.
 */
function scratchOf(
  facts: PortainerFacts,
  record: CreatedRecord,
  names: OpsCrewNames,
  wanted: readonly string[] | undefined,
  node?: string,
): string[] {
  return [...new Set(wanted ?? [])]
    .filter(
      (name) =>
        record.volumes.includes(name) &&
        isDrillScratchVolume(names.app, name) &&
        !foreignVolume(facts, names, name, node),
    )
    .sort();
}

/** "Remove the scheduled drills' scratch volume(s) …". */
function scratchLine(scratch: readonly string[]): string {
  return `Remove the scheduled drills' scratch volume${scratch.length === 1 ? "" : "s"} ${scratch.join(", ")}`;
}

/** Recorded stacks in record order (app, updater, connector). */
export function sortByRole(stacks: CreatedRecord["stacks"]): CreatedRecord["stacks"] {
  return [...stacks].sort((a, b) => ROLE_NAMES.indexOf(a.role) - ROLE_NAMES.indexOf(b.role));
}

type Located =
  | { kind: "ours"; stack: PortainerStackFacts }
  | { kind: "absent"; recordedId?: number }
  | { kind: "taken"; stack: PortainerStackFacts };

/** Where the stack of `role` stands: OpsCrew's (recorded and present), absent, or someone else's. */
function locate(facts: PortainerFacts, record: CreatedRecord, role: Role, name: string): Located {
  const recorded = record.stacks.find((stack) => stack.role === role);
  const visible = facts.stacks.find((stack) => stack.name.toLowerCase() === name);
  if (visible !== undefined) {
    return recorded !== undefined && recorded.id === visible.id
      ? { kind: "ours", stack: visible }
      : { kind: "taken", stack: visible };
  }
  return recorded === undefined ? { kind: "absent" } : { kind: "absent", recordedId: recorded.id };
}

/**
 * Blocks a stack name that is not OpsCrew's (a Portainer stack, or for admins a Compose project or
 * a Swarm stack deployed outside Portainer).
 */
function conflict(
  facts: PortainerFacts,
  located: Located,
  name: string,
  found: PortainerFinding[],
): string | undefined {
  const absent = located.kind === "absent";
  const project = absent
    ? facts.projects?.find((item) => item.name === name && item.containers > 0)
    : undefined;
  const swarmServices = absent
    ? (facts.swarmServices ?? []).filter((service) => service.stack?.toLowerCase() === name).length
    : 0;
  const blocker =
    located.kind === "taken"
      ? finding.stackNameTaken(name, located.stack.id)
      : project !== undefined
        ? finding.projectNameTaken(name, project.containers)
        : swarmServices > 0
          ? finding.swarmStackNameTaken(name, swarmServices)
          : undefined;
  if (blocker !== undefined) found.push(blocker);
  return blocker?.message;
}

function recreatedNote(located: Located): string | undefined {
  return located.kind === "absent" && located.recordedId !== undefined
    ? `OpsCrew's record lists stack ${located.recordedId}, but Portainer no longer has it (or this token cannot see it): it is created again.`
    : undefined;
}

function registryChange(
  facts: PortainerFacts,
  d: DesiredStacks,
  names: OpsCrewNames,
  record: CreatedRecord,
  found: PortainerFinding[],
): StackChange {
  const envName = facts.environment?.name ?? String(d.environmentId);
  const user = facts.user;
  const base = { name: names.registry, url: "ghcr.io" };
  if (facts.registryEntries === undefined || user === undefined) {
    return {
      id: "registry",
      title: `Registry entry ${names.registry} for ghcr.io`,
      state: "blocked",
      reason: "OpsCrew could not list Portainer's registry entries with this token.",
      params: base,
    };
  }
  const grant = { grantUserId: user.id };
  const recorded =
    record.registryId === undefined
      ? undefined
      : facts.registryEntries.find((entry) => entry.id === record.registryId);
  if (recorded !== undefined) {
    if (!isGhcr(recorded.url)) {
      return {
        id: "registry",
        title: `Registry entry ${recorded.name} for ghcr.io`,
        state: "blocked",
        reason: `The registry entry OpsCrew added (${recorded.name}) now points to ${recorded.url}; OpsCrew does not change it back.`,
        params: { ...base, registryId: recorded.id },
      };
    }
    const granted = recorded.environments.includes(d.environmentId);
    if (d.replaceTokens?.registry === true) {
      if (recorded.name !== names.registry) {
        // Nothing read from Portainer is sent back: the update carries OpsCrew's own name.
        return {
          id: "registry",
          title: `Replace the token of the registry entry ${names.registry} (ghcr.io)`,
          state: "blocked",
          reason: `The registry entry OpsCrew added (id ${recorded.id}) is now named "${recorded.name}", not ${names.registry}, so OpsCrew does not send its token there. Rename it back to ${names.registry} in Portainer (Registries), then run the command again.`,
          params: { ...base, registryId: recorded.id, replacesToken: "registry" },
        };
      }
      // The grant is sent again too: harmless when it is there, and it holds whatever the
      // update does to the entry's grants.
      return {
        id: "registry",
        title: `Replace the token of the registry entry ${names.registry} (ghcr.io) and let ${user.username} use it on environment ${envName}`,
        state: "change",
        reason: `The registry token is sent again, as asked: Portainer never shows it back.${granted ? "" : " The entry is no longer usable on the environment, so it is granted again."}`,
        params: {
          action: "update",
          ...base,
          registryId: recorded.id,
          username: d.registry?.username ?? names.registry,
          replacesToken: "registry",
          ...grant,
        },
      };
    }
    if (granted) {
      return {
        id: "registry",
        title: `Registry entry ${recorded.name} for ghcr.io, usable on environment ${envName}`,
        state: "in-place",
        reason: "Already set up as planned.",
        params: { action: "keep", ...base, registryId: recorded.id },
      };
    }
    return {
      id: "registry",
      title: `Let ${user.username} use the registry entry ${recorded.name} on environment ${envName}`,
      state: "change",
      params: { action: "grant", ...base, registryId: recorded.id, ...grant },
    };
  }
  const taken = facts.registryEntries.find((entry) => entry.name === names.registry);
  if (taken !== undefined) {
    const blocker = finding.registryNameTaken(taken.name, taken.id);
    found.push(blocker);
    return {
      id: "registry",
      title: `Add the registry entry ${names.registry} for ghcr.io`,
      state: "blocked",
      reason: blocker.message,
      params: base,
    };
  }
  const others = facts.registryEntries.filter((entry) => isGhcr(entry.url));
  return {
    id: "registry",
    title: `Add the registry entry ${names.registry} for ghcr.io (with a read-only package token) and let ${user.username} use it on environment ${envName}`,
    state: "change",
    ...(record.registryId !== undefined && {
      reason: `OpsCrew's record lists registry entry ${record.registryId}, but Portainer no longer has it: it is added again.`,
    }),
    ...(others.length > 0 &&
      record.registryId === undefined && {
        reason: `Portainer already has another ghcr.io entry (${others.map((entry) => entry.name).join(", ")}); OpsCrew adds its own for this app.`,
      }),
    params: {
      action: "create",
      ...base,
      username: d.registry?.username ?? names.registry,
      ...grant,
    },
  };
}

function appChange(
  facts: PortainerFacts,
  d: DesiredStacks,
  names: OpsCrewNames,
  record: CreatedRecord,
  found: PortainerFinding[],
  notes: string[],
): StackChange {
  const located = locate(facts, record, "app", names.app);
  const envKeys = [...d.envKeys].sort();
  const { branch } = d.repository;
  const reference = `refs/heads/${branch}`;
  const params: Record<string, StackParamValue> = {
    name: names.app,
    repository: d.repository.url,
    reference,
    composeFile: DEPLOY_COMPOSE_FILE,
    repositoryAuthentication: d.repository.private,
    ...(d.repository.private && { repositoryUsername: d.repository.username ?? "x-access-token" }),
    envKeys,
    webhook: true,
    forcePullImage: false,
    volumes: [...new Set(d.volumes ?? [])].sort(),
    ...(d.stackSha256 !== undefined && { stackSha256: d.stackSha256 }),
  };
  const blocked = conflict(facts, located, names.app, found);
  if (blocked !== undefined) {
    return {
      id: "app-stack",
      title: `Create the Git stack ${names.app}`,
      state: "blocked",
      reason: blocked,
      params,
    };
  }
  const reasons = [...notes];
  if (located.kind === "absent") {
    const recreated = recreatedNote(located);
    if (recreated !== undefined) reasons.unshift(recreated);
    return {
      id: "app-stack",
      title: `Create the Git stack ${names.app} from the branch ${branch} (${DEPLOY_COMPOSE_FILE}), redeployed through its webhook`,
      state: "change",
      ...reason(reasons),
      params: { action: "create", ...params },
    };
  }
  const stack = located.stack;
  const differences: string[] = [];
  const git = stack.gitConfig;
  // Portainer 2.45 loads GitConfig from the stack's source; when it is missing, OpsCrew compares
  // only what it can see (the live test, T1008, checks the shape).
  if (git !== undefined) {
    if (!sameRepository(git.url, d.repository.url)) differences.push("the repository");
    if (git.referenceName !== reference) differences.push("the branch");
    if (git.configFilePath !== DEPLOY_COMPOSE_FILE) differences.push("the compose file path");
    if (git.authenticated !== d.repository.private) differences.push("the repository access");
  }
  if (!sameList(stack.envKeys, envKeys)) differences.push("the environment variables");
  const values = changedValues(stack.envFingerprints, envKeys, d.valueFingerprints?.app);
  if (values.text !== undefined) differences.push(values.text);
  const wanted = d.valueFingerprints?.webhook;
  if (
    stack.autoUpdate?.webhook !== true ||
    stack.autoUpdate.forcePullImage ||
    (wanted !== undefined && stack.autoUpdate.webhookFingerprint !== wanted)
  ) {
    differences.push("the webhook");
  }
  if (stack.autoUpdate?.interval !== undefined) differences.push("scheduled Git polling");
  // Portainer never shows the repository token back: replacing it is asked for explicitly.
  const replaces = d.replaceTokens?.repository === true;
  if (replaces) differences.push("the repository token (replaced)");
  if (stack.status === 4) reasons.unshift(ERROR_STATE_NOTE);
  const changed = changedParam(values.keys);
  if (differences.length > 0) {
    return {
      id: "app-stack",
      title: `Update the Git stack ${names.app}: ${differences.join(", ")} (the full environment is sent again and the stack is redeployed from ${branch})`,
      state: "change",
      ...reason(reasons),
      params: {
        action: "update",
        ...params,
        stackId: stack.id,
        differences,
        ...changed,
        ...(replaces && { replacesToken: "repository" }),
      },
    };
  }
  const recovery = recover(stack, `the Git stack ${names.app}`, `from the branch ${branch}`);
  if (recovery !== undefined) {
    return {
      id: "app-stack",
      title: recovery.title,
      state: "change",
      ...reason(reasons),
      params: { ...params, action: recovery.action, stackId: stack.id },
    };
  }
  return {
    id: "app-stack",
    title: `Git stack ${names.app} from the branch ${branch}`,
    state: "in-place",
    reason: ["Already set up as planned.", ...reasons].join(" "),
    params: { action: "keep", ...params, stackId: stack.id },
  };
}

/**
 * Whether applying the app stack's change may give it another webhook than Portainer has: a new
 * stack, or an update (which sets `AutoUpdate.Webhook`) unless the webhook is known to be the same
 * (Portainer's fingerprint equals the desired one).
 */
function setsNewWebhook(
  app: StackChange,
  facts: PortainerFacts,
  wanted: string | undefined,
): boolean {
  if (app.state !== "change") return false;
  if (app.params.action === "create") return true;
  if (app.params.action !== "update") return false;
  const stack = facts.stacks.find((item) => item.id === app.params.stackId);
  const same =
    stack?.autoUpdate?.webhook === true &&
    wanted !== undefined &&
    stack.autoUpdate.webhookFingerprint === wanted;
  return !same;
}

/** `changedValues`: the keys whose values change (names only), when there are any. */
function changedParam(keys: readonly string[]): Record<string, StackParamValue> {
  return keys.length > 0 ? { changedValues: [...keys] } : {};
}

const ERROR_STATE_NOTE =
  "Portainer reports the stack in an error state: before the next deploy Portainer removes all of its containers, so nothing runs until a deploy succeeds.";

/** A stack in error (Status 4) is redeployed; a stopped one (Status 2) is started. */
function recover(
  stack: PortainerStackFacts,
  label: string,
  from: string,
): { title: string; action: "redeploy" | "start" } | undefined {
  if (stack.status === 4) {
    const last = stack.deploymentStatus.at(-1)?.message;
    return {
      title: `Redeploy ${label} ${from}: Portainer reports its last deploy failed${last === undefined ? "" : ` ("${last}")`} (the full environment is sent again)`,
      action: "redeploy",
    };
  }
  if (stack.status === 2) {
    return { title: `Start ${label} again: Portainer reports it stopped`, action: "start" };
  }
  return undefined;
}

/**
 * Which values differ, by key only: the desired fingerprints against Portainer's. When Portainer's
 * are unknown (the client had no value key), every value is sent again: the safe direction.
 */
function changedValues(
  remote: Record<string, string> | undefined,
  keys: readonly string[],
  desired: Record<string, string> | undefined,
): { keys: string[]; text?: string } {
  if (desired === undefined) return { keys: [] };
  if (remote === undefined) {
    return keys.length === 0
      ? { keys: [] }
      : {
          keys: [...keys],
          text: "the values (OpsCrew cannot compare them without its value key, so it sends them again)",
        };
  }
  const changed = keys.filter((key) => desired[key] === undefined || remote[key] !== desired[key]);
  return changed.length === 0
    ? { keys: [] }
    : {
        keys: changed,
        text: `the value${changed.length === 1 ? "" : "s"} of ${changed.join(", ")}`,
      };
}

function stringStackChange(
  facts: PortainerFacts,
  name: string,
  role: "updater" | "tunnel-connector",
  compose: string,
  record: CreatedRecord,
  found: PortainerFinding[],
  fingerprints: Record<string, string> | undefined,
  appWebhookChanges = false,
): StackChange {
  return composeStackChange(
    facts,
    {
      id: ROLES[role].change,
      label: role === "updater" ? "updater stack" : "Cloudflare connector stack",
      purpose:
        role === "updater"
          ? "asks Portainer once a minute, through the app stack's webhook, to redeploy it when the deploy branch changed"
          : "lets the deploy workflow reach Portainer's webhook only through Cloudflare Access",
      name,
      compose,
      located: locate(facts, record, role, name),
    },
    found,
    fingerprints,
    appWebhookChanges,
  );
}

/** A stack made from a Compose file OpsCrew gives (not from Git), and where it stands. */
interface ComposeStack {
  id: StackChangeId;
  /** What the stack is, e.g. "updater stack". */
  label: string;
  /** What it does, shown when it is created. */
  purpose: string;
  name: string;
  compose: string;
  located: Located;
}

/** The change that makes `stack` run its Compose file with the values of `fingerprints`. */
function composeStackChange(
  facts: PortainerFacts,
  { id, label, purpose, name, compose, located }: ComposeStack,
  found: PortainerFinding[],
  fingerprints: Record<string, string> | undefined,
  appWebhookChanges = false,
): StackChange {
  const params: Record<string, StackParamValue> = {
    name,
    compose,
    composeSha256: sha256Hex(compose),
    envKeys: composeVariables(compose),
  };
  const blocked = conflict(facts, located, name, found);
  if (blocked !== undefined) {
    return { id, title: `Create the ${label} ${name}`, state: "blocked", reason: blocked, params };
  }
  if (located.kind === "absent") {
    return {
      id,
      title: `Create the ${label} ${name} (${purpose})`,
      state: "change",
      ...reason([recreatedNote(located)].filter((text): text is string => text !== undefined)),
      params: { action: "create", ...params },
    };
  }
  const stack = located.stack;
  const differences: string[] = [];
  const keys = composeVariables(compose);
  if (stack.fileSha256 !== sha256Hex(compose)) differences.push("its stack file");
  if (!sameList(stack.envKeys, keys)) differences.push("its environment variables");
  const values = changedValues(stack.envFingerprints, keys, fingerprints);
  if (values.text !== undefined) differences.push(values.text);
  if (appWebhookChanges) differences.push("the app stack's webhook, which it calls");
  const notes = stack.status === 4 ? [ERROR_STATE_NOTE] : [];
  if (differences.length > 0) {
    return {
      id,
      title: `Update the ${label} ${name}: ${differences.join(", ")} (the full environment is sent again)`,
      state: "change",
      ...reason(notes),
      params: {
        action: "update",
        ...params,
        stackId: stack.id,
        differences,
        ...changedParam(values.keys),
      },
    };
  }
  const recovery = recover(stack, `the ${label} ${name}`, "with the same stack file");
  if (recovery !== undefined) {
    return {
      id,
      title: recovery.title,
      state: "change",
      ...reason(notes),
      params: { ...params, action: recovery.action, stackId: stack.id },
    };
  }
  return {
    id,
    title: `The ${label} ${name}`,
    state: "in-place",
    reason: "Already set up as planned.",
    params: { action: "keep", ...params, stackId: stack.id },
  };
}

/** When the redeploy mode changed: remove the other mode's stack OpsCrew created. */
function removeOtherMode(
  facts: PortainerFacts,
  record: CreatedRecord,
  role: "updater" | "tunnel-connector",
  name: string,
): StackChange | undefined {
  const recorded = record.stacks.find((stack) => stack.role === role);
  if (recorded === undefined) return undefined;
  const id = ROLES[role].change;
  const visible = facts.stacks.find((stack) => stack.id === recorded.id);
  if (visible === undefined || visible.name.toLowerCase() !== name) {
    return {
      id,
      title: `Forget the stack ${name} (no longer needed for this redeploy mode)`,
      state: "change",
      reason: `Portainer does not show stack ${recorded.id} any more (removed, or this token cannot see it).`,
      params: { action: "forget", name, stackId: recorded.id },
    };
  }
  return {
    id,
    title: `Remove the stack ${name} OpsCrew created (not needed for this redeploy mode)`,
    state: "change",
    params: { action: "remove", name, stackId: recorded.id },
  };
}

// --- Teardown ------------------------------------------------------------------------------------

/** Findings that also stop a teardown (missing access); version and type findings do not. */
const TEARDOWN_BLOCKERS = new Set(["token-rejected", "access-denied", "environment-missing"]);

/**
 * The plan that removes exactly what `record` lists for `opts.app`, in order: the updater and
 * connector stacks, (with `deleteData`) the recorded volumes after stopping the app stack, or
 * (without it) only the drills' scratch volumes, the app stack, on a Swarm the app's configs
 * (labelled `opscrew.app=<app>`, named `opscrew-<app>-…`), then the registry entry. Stacks,
 * volumes and entries OpsCrew did not create are never part of it, nor is Portainer itself.
 */
export function planStackTeardown(
  facts: PortainerFacts,
  record: CreatedRecord,
  opts: {
    deleteData: boolean;
    app: string;
    /**
     * The recorded volume that holds no data (the version the site serves): deleted with the data
     * volumes, but never named or kept as the app's data.
     */
    versionVolume?: string;
    /**
     * The scheduled drills' scratch volumes (`opscrew-<app>_<service>_drill`, empty between runs):
     * those the record lists go with the app stack whatever `deleteData` says, never called data.
     */
    scratchVolumes?: readonly string[];
    /**
     * On a Docker Swarm, the host name of the node that keeps the app's data
     * (`PortainerClient.swarmNodeName`): volumes are deleted there and on no other node.
     */
    node?: string;
  },
): StackPlan {
  const env = facts.environment;
  if (env === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Inspect the environment with inspectPortainer before planning the teardown.",
    );
  }
  const parsedRecord = CreatedRecordSchema.safeParse(record);
  if (!parsedRecord.success) {
    throw new OpsCrewError("INVALID_INPUT", "OpsCrew's record of what it created is not valid.", {
      hint: "Check .opscrew/server.json → portainer.created.",
    });
  }
  const app = opts.app;
  const names = opscrewNames(app);
  const valid = recordFor(parsedRecord.data, names);
  const changes: StackChange[] = [];
  const stackOf = (role: Role) => valid.stacks.find((stack) => stack.role === role);

  for (const role of ["updater", "tunnel-connector"] as const) {
    const recorded = stackOf(role);
    if (recorded !== undefined) changes.push(removeStackChange(facts, recorded, role));
  }

  const appRecorded = stackOf("app");
  const appVisible =
    appRecorded === undefined
      ? undefined
      : facts.stacks.find((stack) => stack.id === appRecorded.id);
  const { node } = opts;
  const ofProject = (facts.volumes ?? []).filter(
    (volume) => volume.project?.toLowerCase() === names.app,
  );
  const projectVolumes = ofProject
    .filter((volume) => isOn(node, volume))
    .map((volume) => volume.name);
  const elsewhere = ofProject
    .filter((volume) => !isOn(node, volume))
    .map((volume) => `${volume.name} on ${volume.nodeName}`)
    .sort();
  const unrecorded = projectVolumes.filter((name) => !valid.volumes.includes(name)).sort();
  const scratch = scratchOf(facts, valid, names, opts.scratchVolumes, node);
  if (
    env.swarm !== undefined &&
    node === undefined &&
    (scratch.length > 0 || (opts.deleteData && valid.volumes.length > 0))
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Deleting the app's volumes on a Docker Swarm needs the node that has them. Nothing was changed.",
    );
  }
  const onNode: Record<string, string> = node === undefined ? {} : { node };
  const scratchText = `${scratchLine(scratch)} (empty between their runs: no data)`;
  if (opts.deleteData) {
    const kept = [
      ...(unrecorded.length > 0
        ? [
            ` Volumes of the app's project that OpsCrew did not record are kept: ${unrecorded.join(", ")}.`,
          ]
        : []),
      ...(elsewhere.length > 0
        ? [
            ` The app's data is on the node ${node}. Volumes of its stack on other nodes are kept: ${elsewhere.join(", ")}.`,
          ]
        : []),
    ].join("");
    // A recorded volume whose Compose project label (when Portainer shows it) is not the app's
    // stack belongs to someone else now: OpsCrew deletes none of them.
    const foreign = valid.volumes.filter((name) => foreignVolume(facts, names, name, node));
    // The version volume and the drills' scratch volumes hold no data: they are deleted with the
    // data volumes, but not called data.
    const data = valid.volumes.filter(
      (name) => name !== opts.versionVolume && !scratch.includes(name),
    );
    const lines = [
      ...(data.length > 0 ? [`Delete the app's data volumes ${data.join(", ")}`] : []),
      ...(opts.versionVolume !== undefined && valid.volumes.includes(opts.versionVolume)
        ? [`Delete the volume ${opts.versionVolume} (the version the site serves)`]
        : []),
      ...(scratch.length > 0 ? [scratchText] : []),
    ];
    const title = lines[0] ?? "Delete the app's data volumes";
    if (valid.volumes.length === 0) {
      changes.push({
        id: "volumes",
        title: "Delete the app's data volumes",
        state: "in-place",
        reason: `OpsCrew recorded no volumes for this app.${kept}`,
        params: { action: "remove", names: [] },
      });
    } else if (foreign.length > 0) {
      const projectOf = (name: string) =>
        facts.volumes?.find((volume) => volume.name === name && isOn(node, volume))?.project;
      const others = foreign.filter((name) => projectOf(name) !== undefined);
      const unlabelled = foreign.filter((name) => projectOf(name) === undefined);
      const [holds, them] = unlabelled.length === 1 ? ["it holds", "it"] : ["they hold", "them"];
      changes.push({
        id: "volumes",
        title,
        state: "blocked",
        reason: [
          ...(others.length === 0
            ? []
            : [
                `Portainer shows ${others.join(", ")} as belonging to ${others
                  .map((name) => `the project ${projectOf(name)}`)
                  .join(
                    ", ",
                  )}, not the app stack ${names.app}; OpsCrew deletes no volume that is not the app stack's. Check these volumes in Portainer, or destroy without deleting data.`,
              ]),
          ...(unlabelled.length === 0
            ? []
            : [
                `Portainer shows no stack for ${unlabelled.join(", ")}, and OpsCrew deletes no volume it can't tell is the app's. Run the command again without --delete-data. Then check that ${holds} only this app's data, and delete ${them} yourself under Volumes in Portainer.`,
              ]),
        ].join(" "),
        params: { action: "remove", names: valid.volumes, ...onNode },
      });
    } else {
      const reason = [...lines.slice(1).map((line) => `${line}, too.`), kept.trim()]
        .filter((text) => text !== "")
        .join(" ");
      changes.push({
        id: "volumes",
        title:
          data.length > 0
            ? `${title} (this cannot be undone; OpsCrew does not back them up)`
            : title,
        state: "change",
        ...(reason !== "" && { reason }),
        params: {
          action: "remove",
          names: valid.volumes,
          ...onNode,
          ...(appVisible !== undefined &&
            appVisible.status !== 2 && { stopStackId: appVisible.id }),
        },
      });
    }
  }
  if (appRecorded !== undefined) {
    const change = removeStackChange(facts, appRecorded, "app");
    if (!opts.deleteData && change.state === "change") {
      // The drills' scratch volumes hold no data: they go with the app stack anyway, after
      // stopping it (its loops use them) and while its access lets a limited token see them (R9).
      if (scratch.length > 0) {
        changes.push({
          id: "volumes",
          title: scratchText,
          state: "change",
          params: {
            action: "remove",
            names: scratch,
            ...onNode,
            ...(appVisible !== undefined &&
              appVisible.status !== 2 && { stopStackId: appVisible.id }),
          },
        });
      }
      const volumes = [...new Set([...valid.volumes, ...projectVolumes])]
        .filter((name) => name !== opts.versionVolume && !scratch.includes(name))
        .sort();
      if (volumes.length > 0) {
        change.reason = `Its named volumes (the app's data) are kept: ${volumes.join(", ")}.`;
      }
    }
    changes.push(change);
  }
  // After the app stack, whose services used them.
  const configs = appConfigs(facts, app, names);
  if (configs.length > 0) {
    changes.push(removeConfigsChange(configs, "the app stack's settings files"));
  }

  if (valid.registryId !== undefined) changes.push(removeRegistryChange(facts, valid, names));

  return {
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "teardown",
    app,
    environmentId: env.id,
    ...(env.swarm !== undefined && { swarmId: env.swarm.id }),
    changes,
    findings: unique(facts.findings.filter((item) => TEARDOWN_BLOCKERS.has(item.code))),
    record: valid,
    deleteData: opts.deleteData,
  };
}

function removeStackChange(
  facts: PortainerFacts,
  recorded: CreatedRecord["stacks"][number],
  role: Role,
): StackChange {
  const id = ROLES[role].change;
  const title = `Remove the stack ${recorded.name}`;
  const params = { action: "remove", name: recorded.name, stackId: recorded.id };
  const visible = facts.stacks.find((stack) => stack.id === recorded.id);
  if (visible !== undefined && visible.name.toLowerCase() === recorded.name) {
    return { id, title, state: "change", params };
  }
  const other = facts.stacks.find((stack) => stack.name.toLowerCase() === recorded.name);
  return {
    id,
    title,
    state: "in-place",
    reason:
      other !== undefined
        ? `Stack ${recorded.id} is gone; Portainer has another stack named ${recorded.name} (id ${other.id}) that OpsCrew did not create, and OpsCrew leaves it alone.`
        : `Portainer does not show stack ${recorded.id} any more (removed, or this token cannot see it).`,
    params: { ...params, action: "forget" },
  };
}

function removeRegistryChange(
  facts: PortainerFacts,
  record: CreatedRecord,
  names: OpsCrewNames,
): StackChange {
  const registryId = record.registryId as number;
  const title = `Remove the registry entry ${names.registry} OpsCrew added`;
  const params = { action: "remove", name: names.registry, registryId };
  if (facts.user?.role !== "admin" || facts.registryEntries === undefined) {
    return {
      id: "registry",
      title,
      state: "blocked",
      reason:
        "Only an administrator can remove registry entries: run the command with an administrator's token in PORTAINER_API_KEY.",
      params,
    };
  }
  const entry = facts.registryEntries.find((item) => item.id === registryId);
  if (entry === undefined) {
    return {
      id: "registry",
      title,
      state: "in-place",
      reason: `Portainer no longer has registry entry ${registryId}.`,
      params: { ...params, action: "forget" },
    };
  }
  if (!isGhcr(entry.url)) {
    return {
      id: "registry",
      title: `Remove the registry entry ${entry.name}`,
      state: "blocked",
      reason: `Registry entry ${registryId} now points to ${entry.url}, not ghcr.io; OpsCrew does not remove it. Remove it in Portainer yourself if it is no longer used.`,
      params,
    };
  }
  return {
    id: "registry",
    title: `Remove the registry entry ${entry.name} OpsCrew added`,
    state: "change",
    params: { ...params, name: entry.name },
  };
}

// --- Beside stacks (the move to another Cloudflare account) -------------------------------------

/**
 * The app's beside stacks to run or remove while it moves to another Cloudflare account (feature
 * 028): see {@link planNextStacks}.
 */
export interface DesiredNextStacks {
  /** The stacks' names derive from it: `opscrew-<app>-tunnel-next`, `opscrew-<app>-portainer-tunnel-next`. */
  app: string;
  environmentId: number;
  /**
   * The beside stacks to run, as `renderNextConnectorStacks` renders them (each Compose file uses
   * only `${TUNNEL_TOKEN}`), or `"remove"` to remove both.
   */
  stacks: readonly { name: string; compose: string }[] | "remove";
  /**
   * By stack name, `valueFingerprints(valueKey, { TUNNEL_TOKEN: token })` of the token it gets
   * (every stack to run needs it); `{}` to remove.
   */
  fingerprints: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

const DesiredNextStacksSchema = z
  .strictObject({
    app: AppNameSchema,
    environmentId: z.int().positive(),
    stacks: z.union([
      z.literal("remove"),
      z
        .array(z.strictObject({ name: z.string(), compose: TunnelComposeSchema }))
        .max(NEXT_STACK_CHANGE_IDS.length),
    ]),
    fingerprints: z.record(z.string(), FingerprintsSchema),
  })
  .superRefine((desired, ctx) => {
    if (desired.stacks === "remove" || !AppNameSchema.safeParse(desired.app).success) return;
    const names = NEXT_STACK_CHANGE_IDS.map((id) => nextStackName(desired.app, id));
    const seen = new Set<string>();
    desired.stacks.forEach((stack, i) => {
      if (!names.includes(stack.name) || seen.has(stack.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["stacks", i, "name"],
          message: `must be one of ${names.join(" and ")}, once`,
        });
      }
      seen.add(stack.name);
      if (desired.fingerprints[stack.name]?.TUNNEL_TOKEN === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["fingerprints", stack.name],
          message: "needs the fingerprint of its TUNNEL_TOKEN (the plan is bound to the token)",
        });
      }
    });
  });

/** True for a stack that looks like a beside stack: from a stack file, its only value TUNNEL_TOKEN. */
export function isBesideStack(stack: Pick<PortainerStackFacts, "gitConfig" | "envKeys">): boolean {
  return stack.gitConfig === undefined && sameList(stack.envKeys, ["TUNNEL_TOKEN"]);
}

/** What each beside stack does, shown when it is created. */
const NEXT_PURPOSES: Record<NextStackChangeId, string> = {
  "tunnel-next-stack":
    "runs the new account's tunnel connector for the app beside the current one, on the app stack's network",
  "tunnel-connector-next-stack":
    "lets the deploy workflow reach Portainer's webhook through the new account's Cloudflare Access, beside the current connector",
};

/**
 * The stack plan of the app's beside stacks while it moves to another Cloudflare account
 * ({@link NEXT_STACKS}), approved by its hash like any other (`stack-apply`). With `stacks`, each
 * given one is created, updated (its file, or its `TUNNEL_TOKEN` by fingerprint), redeployed,
 * started or in place, and the plan is bound to the tokens it sends (`valuesDigest`); with
 * `"remove"`, both are removed (in place when absent). They are found by name, as OpsCrew keeps no
 * record of them; the app's own stacks, the registry and the record are never part of this plan,
 * and no token is.
 */
export function planNextStacks(facts: PortainerFacts, desired: DesiredNextStacks): StackPlan {
  const parsed = DesiredNextStacksSchema.safeParse(desired);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The beside Portainer stacks are not valid: ${zodIssues(parsed.error, 5)}`,
    );
  }
  const d = parsed.data;
  if (facts.environment === undefined || facts.environment.id !== d.environmentId) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Inspect environment ${d.environmentId} with inspectPortainer before planning its stacks.`,
    );
  }
  const { stacks } = d;
  const remove = stacks === "remove";
  const found: PortainerFinding[] = [];
  const changes: StackChange[] = [];
  for (const id of NEXT_STACK_CHANGE_IDS) {
    const name = nextStackName(d.app, id);
    const visible = facts.stacks.find((stack) => stack.name.toLowerCase() === name);
    // A stack of the name is the beside stack only when it looks like one (a stack file using only
    // TUNNEL_TOKEN): another app's Git stack may have the name (`opscrew-shop-tunnel-next`).
    const located: Located =
      visible === undefined
        ? { kind: "absent" }
        : isBesideStack(visible)
          ? { kind: "ours", stack: visible }
          : { kind: "taken", stack: visible };
    if (remove) {
      const title = `Remove the stack ${name}`;
      if (located.kind === "taken") {
        const blocker = finding.stackNameTaken(name, located.stack.id);
        found.push(blocker);
        changes.push({ id, title, state: "blocked", reason: blocker.message, params: { name } });
      } else {
        changes.push(
          located.kind === "absent"
            ? {
                id,
                title,
                state: "in-place",
                reason:
                  "Portainer has no stack of this name (removed, or this token cannot see it).",
                params: { action: "absent", name },
              }
            : {
                id,
                title,
                state: "change",
                params: { action: "remove", name, stackId: located.stack.id },
              },
        );
      }
      continue;
    }
    const given = stacks.find((stack) => stack.name === name);
    if (given === undefined) continue;
    changes.push(
      composeStackChange(
        facts,
        {
          id,
          label: "new Cloudflare account's connector stack",
          purpose: NEXT_PURPOSES[id],
          name,
          compose: given.compose,
          located,
        },
        found,
        d.fingerprints[name],
      ),
    );
  }
  const sent = sentValues(changes).next;
  const valuesDigest =
    sent === undefined
      ? undefined
      : valuesDigestOf({
          next: Object.fromEntries(
            Object.entries(sent).map(([name, keys]) => [
              name,
              pick(d.fingerprints[name], keys, `next.${name}`),
            ]),
          ),
        });
  const blockers = remove
    ? facts.findings.filter((item) => TEARDOWN_BLOCKERS.has(item.code))
    : facts.findings;
  return {
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: remove ? "teardown" : "setup",
    app: d.app,
    environmentId: d.environmentId,
    changes,
    findings: unique([...blockers, ...found]),
    record: { stacks: [], volumes: [] },
    ...(valuesDigest !== undefined && { valuesDigest }),
  };
}

// --- Portainer Swarm static snapshot schedule & drill stack (T11309, FR-11311) -------------------

/** Canonical marker line identifying an OpsCrew-managed static Portainer Swarm schedule stack (L5). */
export const SWARM_SCHEDULE_MANAGED_MARKER = "# OpsCrew-Managed: swarm-snapshot-schedule";

/** Stack name of Portainer Swarm's separate static scheduled snapshot stack (`opscrew-<app>-snapshots`). */
export function swarmScheduleStackName(app: string): string {
  return `${opscrewNames(app).app}-snapshots`;
}

/** Static non-Git Swarm schedule stack compose: no Docker socket, no Portainer key, no ports, pinned to a node. */
const SwarmScheduleComposeSchema = ComposeTextSchema.refine((text) => !/docker\.sock/i.test(text), {
  message: "must not mount the Docker socket",
})
  .refine((text) => !/PORTAINER_API_KEY/.test(text), {
    message: "must not reference PORTAINER_API_KEY",
  })
  .refine((text) => !/^\s*ports\s*:/m.test(text), {
    message: "must publish no ports",
  })
  .refine((text) => /node\.id\s*==\s*[a-z0-9]{25}/.test(text), {
    message: "must pin services to dataNodeId (node.id == <id>)",
  });

const DesiredSwarmScheduleStackSchema = z
  .strictObject({
    app: AppNameSchema,
    environmentId: z.int().positive(),
    swarmId: z.string().min(1).max(128),
    action: z.enum(["install", "remove"]),
    compose: SwarmScheduleComposeSchema.optional(),
    /**
     * The app stack's volumes the compose file mounts (`external`), created before it where Docker
     * has none: Docker makes one that a service mounts first without the app stack's label, and
     * writes over that label when a stack file declares it, so teardown would take it for another's.
     */
    volumes: z
      .strictObject({
        names: z.array(VolumeNameSchema),
        /** The node the compose file is pinned to (`PortainerClient.swarmNodeName`). */
        node: z.string().min(1).max(255),
      })
      .optional(),
  })
  .superRefine(({ app, volumes }, ctx) => {
    const prefix = `${opscrewNames(app).app}_`;
    if (volumes?.names.some((name) => !name.startsWith(prefix))) {
      ctx.addIssue({ code: "custom", path: ["volumes"], message: `must all start with ${prefix}` });
    }
  });
export type DesiredSwarmScheduleStack = z.input<typeof DesiredSwarmScheduleStackSchema>;

/**
 * Plans the separate static (non-Git, non-webhook) Portainer Swarm snapshot schedule & drill stack
 * (`opscrew-<app>-snapshots`). Refuses if:
 * - a Git stack holds that name;
 * - an existing static stack with that name is NOT OpsCrew-owned (`existingOwner === "other"`, L5);
 * - the compose file mounts the Docker socket, references `PORTAINER_API_KEY`, publishes ports, or
 *   omits `node.id ==`.
 */
export function planSwarmScheduleStack(
  found: {
    stacks: readonly { id: number; name: string; gitConfig?: unknown }[];
    /** Ownership of an existing stack matching `opscrew-<app>-snapshots` (L5). Defaults to `"opscrew"` when unknown. */
    existingOwner?: "opscrew" | "other";
    /** Raw compose text of the existing stack, used to verify OpsCrew's managed marker when supplied (L5). */
    existingCompose?: string;
  },
  desired: DesiredSwarmScheduleStack,
): StackPlan {
  const parsed = DesiredSwarmScheduleStackSchema.safeParse(desired);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Swarm snapshot schedule stack plan is invalid: ${zodIssues(parsed.error, 5)}`,
    );
  }
  const d = parsed.data;
  const name = swarmScheduleStackName(d.app);
  const existing = found.stacks.find((s) => s.name.toLowerCase() === name);

  if (existing?.gitConfig !== undefined) {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "snapshot-schedule",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes: [
        {
          id: "snapshot-schedule-stack",
          title: `Manage static snapshot schedule stack ${name}`,
          state: "blocked",
          reason: `Your Portainer has a Git stack named ${name}, which OpsCrew refuses to overwrite (scheduled snapshots must run in a static non-Git stack).`,
          params: { action: d.action, name, stackId: existing.id },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  // L5: verify ownership before modifying or removing an existing static stack of the same name.
  const isForeignOwner =
    existing !== undefined &&
    (found.existingOwner === "other" ||
      (found.existingCompose !== undefined &&
        !found.existingCompose.includes(SWARM_SCHEDULE_MANAGED_MARKER)));
  if (existing !== undefined && isForeignOwner) {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "snapshot-schedule",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes: [
        {
          id: "snapshot-schedule-stack",
          title: `Manage static snapshot schedule stack ${name}`,
          state: "blocked",
          reason: `Your Portainer already has a stack named ${name} that was not created by OpsCrew. OpsCrew refuses to overwrite or remove a user-owned stack; rename or remove it first.`,
          params: { action: d.action, name, stackId: existing.id },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  if (d.action === "remove") {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "snapshot-schedule",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes:
        existing === undefined
          ? [
              {
                id: "snapshot-schedule-stack",
                title: `Static snapshot schedule stack ${name} is already absent`,
                state: "in-place",
                params: { action: "remove", name },
              },
            ]
          : [
              {
                id: "snapshot-schedule-stack",
                title: `Remove static snapshot schedule stack ${name}`,
                state: "change",
                params: { action: "remove", name, stackId: existing.id },
              },
            ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  if (d.compose === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Installing the Swarm snapshot schedule stack requires compose content.",
    );
  }
  const envKeys = composeVariables(d.compose).sort();
  const { volumes } = d;
  const appStack = opscrewNames(d.app).app;
  return {
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "snapshot-schedule",
    app: d.app,
    environmentId: d.environmentId,
    swarmId: d.swarmId,
    changes: [
      ...(volumes === undefined || volumes.names.length === 0
        ? []
        : [
            {
              id: "volumes" as const,
              title: `Create the volumes ${volumes.names.join(", ")} for the app stack ${appStack} on the node ${volumes.node} where they don't exist yet`,
              state: "change" as const,
              params: { action: "create", ...volumes, stack: appStack },
            },
          ]),
      {
        id: "snapshot-schedule-stack",
        title: `${existing === undefined ? "Create" : "Update"} static non-Git snapshot schedule stack ${name}`,
        state: "change",
        params: {
          action: existing === undefined ? "create" : "update",
          name,
          ...(existing === undefined ? {} : { stackId: existing.id }),
          composeSha256: sha256Hex(d.compose),
          envKeys,
        },
      },
    ],
    findings: [],
    record: { stacks: [], volumes: [] },
  };
}

/**
 * Applies a hash-approved {@link planSwarmScheduleStack} plan against Portainer (B1, L5).
 */
export async function applySwarmScheduleStack(
  client: Pick<
    import("./client").PortainerClient,
    | "createSwarmStringStack"
    | "updateStringStack"
    | "removeStack"
    | "listVolumes"
    | "createStackVolume"
  >,
  plan: StackPlan,
  options: {
    approvedHash: string;
    compose?: string;
    env?: Readonly<Record<string, string>>;
    allowDestroy?: boolean;
  },
): Promise<{ applied: boolean; stackId?: number; removed?: boolean }> {
  const expected = stackPlanHash(plan);
  if (options.approvedHash !== expected) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm snapshot schedule stack plan does not match the approved hash. Nothing in Portainer was changed.",
    );
  }
  const change = plan.changes.find((c) => c.id === "snapshot-schedule-stack");
  if (change === undefined || change.state === "in-place") return { applied: false };
  if (change.state === "blocked") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      change.reason ?? "The Swarm snapshot schedule stack plan is blocked.",
    );
  }
  const action = String(change.params.action ?? "");
  const name = String(change.params.name ?? "");
  if (action === "remove") {
    if (options.allowDestroy !== true) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Removing Swarm snapshot schedule stack ${name} requires allowDestroy.`,
      );
    }
    const stackId = Number(change.params.stackId);
    await client.removeStack(stackId, plan.environmentId);
    return { applied: true, stackId, removed: true };
  }
  const compose = options.compose;
  if (compose === undefined || sha256Hex(compose) !== String(change.params.composeSha256 ?? "")) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm snapshot schedule compose text does not match the approved plan digest.",
    );
  }
  const volumes = plan.changes.find((c) => c.id === "volumes");
  if (volumes !== undefined) {
    const node = String(volumes.params.node);
    const existing = await client.listVolumes(plan.environmentId);
    for (const volume of volumes.params.names as string[]) {
      if (existing.some((each) => each.name === volume && isOn(node, each))) continue;
      await client.createStackVolume(plan.environmentId, {
        name: volume,
        stack: String(volumes.params.stack),
        node,
      });
    }
  }
  const envKeys = Array.isArray(change.params.envKeys) ? (change.params.envKeys as string[]) : [];
  const env = envKeys.map((key) => ({ name: key, value: options.env?.[key] ?? "" }));
  if (action === "create") {
    if (!plan.swarmId) {
      throw new OpsCrewError("INVALID_INPUT", "Creating a Swarm schedule stack requires swarmId.");
    }
    const created = await client.createSwarmStringStack(plan.environmentId, plan.swarmId, {
      name,
      compose,
      env,
    });
    return { applied: true, stackId: created.id };
  }
  const stackId = Number(change.params.stackId);
  await client.updateStringStack(stackId, plan.environmentId, { compose, env, prune: true });
  return { applied: true, stackId };
}

// --- Shared Swarm add-on stacks on Portainer Swarm (Feature 113, T11313, FR-11318) ---------------

export const PORTAINER_SWARM_ADDON_NAMES = [
  "monitoring",
  "beszel",
  "grafana-cloud",
  "gitea",
  "headscale",
] as const;
export type PortainerSwarmAddonName = (typeof PORTAINER_SWARM_ADDON_NAMES)[number];

/** Marker proving a Portainer Swarm add-on stack is managed by OpsCrew. */
export const SWARM_ADDON_MANAGED_MARKER = "# OpsCrew-Managed: swarm-addon";

/** Stack name for a shared Swarm add-on in Portainer: `opscrew-<addon>`. */
export function swarmAddonStackName(addon: PortainerSwarmAddonName): string {
  return `opscrew-${addon}`;
}

export const DesiredSwarmAddonStackSchema = z.strictObject({
  app: AppNameSchema,
  addon: z.enum(PORTAINER_SWARM_ADDON_NAMES),
  environmentId: z.int().positive(),
  swarmId: z.string().min(1).max(128),
  action: z.enum(["install", "remove"]),
  compose: ComposeTextSchema.optional(),
  /** The stack's Swarm secrets, made before it; each name ends in its value's hash. */
  secretNames: z.array(SwarmConfigNameSchema).optional(),
  /** Its Swarm secrets that are there and that it goes on using. */
  keptSecretNames: z.array(SwarmConfigNameSchema).optional(),
  /** The variables that keep the value the stack has in Portainer. */
  keptEnvKeys: z.array(z.string().min(1).max(128)).optional(),
  /** The stack stays as it is; `reason` says why when it differs from this one. */
  keep: z.strictObject({ reason: z.string().optional() }).optional(),
  /** What the change means for the project that set the stack up. */
  notes: z.array(z.string().min(1).max(1000)).optional(),
});
export type DesiredSwarmAddonStack = z.infer<typeof DesiredSwarmAddonStackSchema>;

/**
 * Plans creating/reusing or removing a shared static Swarm add-on stack (`opscrew-<addon>`) in
 * Portainer (FR-11318):
 * - Reuses an existing OpsCrew-managed stack for a second app (`state: "in-place"`, `action: "reuse"`).
 * - Never overwrites or removes a Git stack or user-owned stack missing `SWARM_ADDON_MANAGED_MARKER`.
 * - Never removes a stack while `found.usedByOtherStacks` is non-empty (`state: "in-place"`,
 *   `action: "keep"`, naming the stacks still using it).
 * - Leaves the stack as it is with `keep`, for the reason it gives: whose settings the stack has
 *   decides that (`swarmAddonChange` of the templates). One that changes names the other apps that
 *   use it (`usedBy`), so the plan's hash binds them.
 */
export function planSwarmAddonStack(
  found: {
    stacks: readonly PortainerStackFacts[];
    existingCompose?: string;
    /** Other stacks whose services still carry `dev.opscrew.addon.<addon>`. */
    usedByOtherStacks?: readonly string[];
    /** The names of the add-on's Swarm secrets there are now. */
    secretNames?: readonly string[];
  },
  desired: DesiredSwarmAddonStack,
): StackPlan {
  const d = DesiredSwarmAddonStackSchema.parse(desired);
  const name = swarmAddonStackName(d.addon);
  const existing = found.stacks.find((s) => s.name.toLowerCase() === name);
  const secretNames = [...(d.secretNames ?? [])].sort();
  const liveSecretNames = [...(found.secretNames ?? [])].sort();
  const namesIn = (key: string, names: string[]) => (names.length === 0 ? {} : { [key]: names });
  const keptSecretNames = [...(d.keptSecretNames ?? [])].sort();
  const usedBy = [...new Set(found.usedByOtherStacks ?? [])].sort();
  const installParams = {
    ...namesIn("secretNames", secretNames),
    ...namesIn(
      "oldSecretNames",
      liveSecretNames.filter((secret) => ![...secretNames, ...keptSecretNames].includes(secret)),
    ),
    ...namesIn("keptSecretNames", keptSecretNames),
    ...namesIn("keptEnvKeys", [...(d.keptEnvKeys ?? [])].sort()),
    ...namesIn("usedBy", usedBy),
    ...namesIn("notes", d.notes ?? []),
  };

  if (existing !== undefined && existing.gitConfig !== undefined) {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "addon",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes: [
        {
          id: "addon-stack",
          title: `Manage shared Swarm add-on stack ${name}`,
          state: "blocked",
          reason: `Your Portainer has a Git stack named ${name}, which OpsCrew refuses to overwrite (Swarm add-on stacks must be static non-Git stacks).`,
          params: { action: d.action, name, stackId: existing.id },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  const isForeignOwner =
    existing !== undefined &&
    found.existingCompose !== undefined &&
    !found.existingCompose.includes(SWARM_ADDON_MANAGED_MARKER);
  if (existing !== undefined && isForeignOwner) {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "addon",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes: [
        {
          id: "addon-stack",
          title: `Manage shared Swarm add-on stack ${name}`,
          state: "blocked",
          reason: `Your Portainer already has a stack named ${name} that was not created by OpsCrew. OpsCrew refuses to overwrite or remove a user-owned stack; rename or remove it first.`,
          params: { action: d.action, name, stackId: existing.id },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  if (d.action === "remove") {
    if (existing === undefined) {
      return {
        schemaVersion: STACK_PLAN_SCHEMA_VERSION,
        purpose: "addon",
        app: d.app,
        environmentId: d.environmentId,
        swarmId: d.swarmId,
        changes: [
          {
            id: "addon-stack",
            title: `Shared Swarm add-on stack ${name} is already absent`,
            state: "in-place",
            params: { action: "remove", name },
          },
        ],
        findings: [],
        record: { stacks: [], volumes: [] },
      };
    }
    if (usedBy.length > 0) {
      return {
        schemaVersion: STACK_PLAN_SCHEMA_VERSION,
        purpose: "addon",
        app: d.app,
        environmentId: d.environmentId,
        swarmId: d.swarmId,
        changes: [
          {
            id: "addon-stack",
            title: `Keep shared Swarm add-on stack ${name} (still used by ${usedBy.join(", ")})`,
            state: "in-place",
            reason: `Shared Swarm add-on stack ${name} is still used by ${usedBy.join(", ")}, so OpsCrew keeps it running.`,
            params: { action: "keep", name, stackId: existing.id, usedBy },
          },
        ],
        findings: [],
        record: { stacks: [], volumes: [] },
      };
    }
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "addon",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes: [
        {
          id: "addon-stack",
          title: `Remove shared Swarm add-on stack ${name}`,
          state: "change",
          params: {
            action: "remove",
            name,
            stackId: existing.id,
            ...namesIn("secretNames", liveSecretNames),
            ...namesIn("notes", d.notes ?? []),
          },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  // action === "install": reuse existing OpsCrew-managed stack when compose matches, or update in place (L3).
  if (d.compose === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Creating shared Swarm add-on stack ${name} requires compose content.`,
    );
  }
  const envKeys = composeVariables(d.compose).sort();
  if (existing !== undefined) {
    const unchanged =
      found.existingCompose !== undefined && found.existingCompose.trim() === d.compose.trim();
    if (unchanged || d.keep !== undefined) {
      return {
        schemaVersion: STACK_PLAN_SCHEMA_VERSION,
        purpose: "addon",
        app: d.app,
        environmentId: d.environmentId,
        swarmId: d.swarmId,
        changes: [
          {
            id: "addon-stack",
            title: `Reuse existing shared Swarm add-on stack ${name}`,
            state: "in-place",
            reason:
              d.keep?.reason ??
              `Shared Swarm add-on stack ${name} already runs on this Swarm with the latest configuration; reusing it as-is.`,
            params: {
              action: "reuse",
              name,
              stackId: existing.id,
              ...(d.keep?.reason === undefined ? {} : { differs: true }),
            },
          },
        ],
        findings: [],
        record: { stacks: [], volumes: [] },
      };
    }
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "addon",
      app: d.app,
      environmentId: d.environmentId,
      swarmId: d.swarmId,
      changes: [
        {
          id: "addon-stack",
          title: `Update static shared Swarm add-on stack ${name}`,
          state: "change",
          params: {
            action: "update",
            name,
            stackId: existing.id,
            composeSha256: sha256Hex(d.compose),
            envKeys,
            ...installParams,
          },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }
  return {
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "addon",
    app: d.app,
    environmentId: d.environmentId,
    swarmId: d.swarmId,
    changes: [
      {
        id: "addon-stack",
        title: `Create static shared Swarm add-on stack ${name}`,
        state: "change",
        params: {
          action: "create",
          name,
          composeSha256: sha256Hex(d.compose),
          envKeys,
          ...installParams,
        },
      },
    ],
    findings: [],
    record: { stacks: [], volumes: [] },
  };
}

/** How often, and how far apart, a Swarm secret that a service still uses is tried again. */
const SECRET_REMOVAL_TRIES = 10;
const SECRET_REMOVAL_PAUSE_MS = 2000;

/** The names in a change's `key`. */
function namesOf(
  change: StackChange,
  key: "secretNames" | "oldSecretNames" | "keptEnvKeys",
): string[] {
  const names = change.params[key];
  return Array.isArray(names) ? names : [];
}

/** Applies a hash-approved {@link planSwarmAddonStack} plan against Portainer (FR-11318). */
export async function applySwarmAddonStack(
  client: Pick<import("./client").PortainerClient, "createSwarmStringStack" | "removeStack"> &
    Partial<
      Pick<
        import("./client").PortainerClient,
        | "updateStringStack"
        | "listSwarmAddonSecrets"
        | "createSwarmAddonSecret"
        | "removeSwarmSecret"
      >
    >,
  plan: StackPlan,
  options: {
    approvedHash: string;
    compose?: string;
    env?: Readonly<Record<string, string>>;
    /** The values of the plan's `secretNames`, by name. */
    secrets?: Readonly<Record<string, string>>;
    allowDestroy?: boolean;
    /** The pause between two tries to remove a secret a service still uses. */
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<{
  applied: boolean;
  stackId?: number;
  removed?: boolean;
  /** Secrets to remove that a service still used after every try. */
  leftSecrets?: string[];
}> {
  const expected = stackPlanHash(plan);
  if (options.approvedHash !== expected) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm add-on stack plan does not match the approved hash. Nothing in Portainer was changed.",
    );
  }
  const change = plan.changes.find((c) => c.id === "addon-stack");
  if (change === undefined || change.state === "in-place") return { applied: false };
  if (change.state === "blocked") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      change.reason ?? "The Swarm add-on stack plan is blocked.",
    );
  }
  const action = String(change.params.action ?? "");
  const name = String(change.params.name ?? "");
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /**
   * Removes the secrets, again for up to 20 seconds while a service uses one: Swarm replaces its
   * tasks after Portainer has answered. Those still in use then are returned, for the user to remove.
   */
  const removeSecrets = async (key: "secretNames" | "oldSecretNames") => {
    let left = namesOf(change, key);
    for (let attempt = 1; left.length > 0; attempt += 1) {
      const inUse: string[] = [];
      for (const secret of left) {
        const result = await client.removeSwarmSecret?.(plan.environmentId, secret);
        if (result === "in-use") inUse.push(secret);
      }
      left = inUse;
      if (attempt === SECRET_REMOVAL_TRIES) break;
      if (left.length > 0) await sleep(SECRET_REMOVAL_PAUSE_MS);
    }
    return left.length === 0 ? {} : { leftSecrets: left };
  };
  if (action === "remove") {
    if (options.allowDestroy !== true) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Removing shared Swarm add-on stack ${name} requires allowDestroy.`,
      );
    }
    const stackId = Number(change.params.stackId);
    await client.removeStack(stackId, plan.environmentId);
    return { applied: true, stackId, removed: true, ...(await removeSecrets("secretNames")) };
  }
  const compose = options.compose;
  if (compose === undefined || sha256Hex(compose) !== String(change.params.composeSha256 ?? "")) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm add-on stack compose text does not match the approved plan digest.",
    );
  }
  const envKeys = Array.isArray(change.params.envKeys) ? (change.params.envKeys as string[]) : [];
  // B3: fail closed if any required env key is missing or empty.
  const keptEnvKeys = namesOf(change, "keptEnvKeys");
  const givenKeys = envKeys.filter((key) => !keptEnvKeys.includes(key));
  const missingEnv = givenKeys.filter((key) => {
    const val = options.env?.[key];
    return val === undefined || val === "";
  });
  if (missingEnv.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot deploy Swarm add-on stack "${name}" in Portainer: missing required environment ${missingEnv.length === 1 ? "value" : "values"} (${missingEnv.join(", ")}). Nothing in Portainer was changed.`,
      {
        hint: "Provide the add-on's required secrets or configuration values and run the command again.",
      },
    );
  }
  const secretNames = namesOf(change, "secretNames");
  const secrets = options.secrets ?? {};
  if (
    Object.keys(secrets).sort().join(" ") !== secretNames.join(" ") ||
    secretNames.some((secret) => {
      const value = secrets[secret] ?? "";
      return value === "" || !secret.endsWith(`-${sha256Hex(value).slice(0, 12)}`);
    })
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The secrets for Swarm add-on stack "${name}" are not the ones the approved plan names. Nothing in Portainer was changed.`,
      { hint: "Run the command again and approve the new plan." },
    );
  }
  if (action === "create" && !plan.swarmId) {
    throw new OpsCrewError("INVALID_INPUT", "Creating a Swarm add-on stack requires swarmId.");
  }
  if (secretNames.length > 0) {
    if (client.listSwarmAddonSecrets === undefined || client.createSwarmAddonSecret === undefined) {
      throw new OpsCrewError("INTERNAL", "This Portainer client cannot make Swarm secrets.");
    }
    const live = await client.listSwarmAddonSecrets(plan.environmentId);
    for (const secret of secretNames) {
      if (live.some((found) => found.name === secret)) continue;
      await client.createSwarmAddonSecret(plan.environmentId, {
        name: secret,
        value: secrets[secret] as string,
        addon: name.replace(/^opscrew-/, ""),
      });
    }
  }
  const env = givenKeys.map((key) => ({ name: key, value: options.env?.[key] as string }));
  if (action === "update") {
    const stackId = Number(change.params.stackId);
    if (client.updateStringStack === undefined) {
      throw new OpsCrewError(
        "INTERNAL",
        `Portainer client cannot update Swarm add-on stack "${name}" (updateStringStack unavailable).`,
      );
    }
    await client.updateStringStack(stackId, plan.environmentId, {
      compose,
      env,
      prune: true,
      ...(keptEnvKeys.length === 0 ? {} : { keepEnv: keptEnvKeys }),
    });
    return { applied: true, stackId, ...(await removeSecrets("oldSecretNames")) };
  }
  const created = await client.createSwarmStringStack(plan.environmentId, plan.swarmId as string, {
    name,
    compose,
    env,
  });
  return { applied: true, stackId: created.id, ...(await removeSecrets("oldSecretNames")) };
}

/** Input for planning the static non-Git Portainer Swarm autoscaler stack (`opscrew-<app>-scaler`, T11323). */
export interface DesiredSwarmScalerStack {
  readonly app: string;
  readonly environment: string;
  readonly environmentId: number;
  readonly swarmId: string;
  readonly action: "install" | "remove";
  readonly allowScaleInRemoval?: boolean;
  readonly compose?: string;
  readonly recipeSha256?: string;
  readonly configs?: readonly { readonly name: string; readonly sha256: string }[];
}

/**
 * Plans installation, update, or removal of a separate static (string-created, non-Git,
 * non-webhook) Swarm autoscaler stack `opscrew-<app>-scaler` in Portainer (FR-11324, FR-11325,
 * ADR 0042 Swarm amendment).
 *
 * Security invariants enforced at plan time:
 * - Refuses any compose carrying `PORTAINER_API_KEY`.
 * - Refuses any compose lacking `read_only: true`, `cap_drop`, `node.role == manager`, or
 *   `internal: true`, or declaring published `ports:`.
 * - Binds the immutable content-hashed Swarm `config` recipe digest and compose digest into
 *   `stackPlanHash`.
 * - Requires typed `<app>-<env>` and `allowDestroy: true` when `allowScaleInRemoval` is true.
 */
export function planSwarmScalerStack(
  facts: {
    readonly stacks: readonly { readonly id: number; readonly name: string }[];
    readonly existingCompose?: string;
  },
  desired: DesiredSwarmScalerStack,
): StackPlan {
  const name = swarmScalerStackName(desired.app);
  const confirmPhrase = `${desired.app}-${desired.environment}`;
  const existing = facts.stacks.find((s) => s.name === name);

  if (
    existing !== undefined &&
    (facts.existingCompose === undefined ||
      !facts.existingCompose.includes(SWARM_SCALER_MANAGED_MARKER))
  ) {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "scaler",
      app: desired.app,
      environmentId: desired.environmentId,
      swarmId: desired.swarmId,
      changes: [
        {
          id: "scaler-stack",
          title: `Refuse to touch unmanaged stack ${name}`,
          state: "blocked",
          reason:
            facts.existingCompose === undefined
              ? `Stack ${name} already exists in Portainer, but its compose file could not be read to verify OpsCrew's managed marker (${SWARM_SCALER_MANAGED_MARKER}).`
              : `Stack ${name} already exists in Portainer without OpsCrew's managed marker (${SWARM_SCALER_MANAGED_MARKER}). Remove or rename it first.`,
          params: { action: desired.action, name, stackId: existing.id },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  if (desired.action === "remove") {
    if (existing === undefined) {
      return {
        schemaVersion: STACK_PLAN_SCHEMA_VERSION,
        purpose: "scaler",
        app: desired.app,
        environmentId: desired.environmentId,
        swarmId: desired.swarmId,
        changes: [
          {
            id: "scaler-stack",
            title: `Swarm autoscaler stack ${name} is already absent`,
            state: "in-place",
            params: { action: "noop", name, confirmPhrase },
          },
        ],
        findings: [],
        record: { stacks: [], volumes: [] },
      };
    }
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "scaler",
      app: desired.app,
      environmentId: desired.environmentId,
      swarmId: desired.swarmId,
      changes: [
        {
          id: "scaler-stack",
          title: `Remove static Swarm autoscaler stack ${name}`,
          state: "change",
          params: {
            action: "remove",
            name,
            stackId: existing.id,
            confirmPhrase,
            requiresAllowDestroy: true,
          },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  const compose = desired.compose;
  if (compose === undefined || !compose.includes(SWARM_SCALER_MANAGED_MARKER)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Installing static Swarm autoscaler stack ${name} requires OpsCrew-rendered compose text.`,
    );
  }
  if (compose.includes("PORTAINER_API_KEY")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "A Swarm autoscaler stack must NEVER contain PORTAINER_API_KEY (ADR 0042 Swarm amendment).",
    );
  }
  if (
    !compose.includes("read_only: true") ||
    !compose.includes("cap_drop:") ||
    !compose.includes("node.role == manager") ||
    !compose.includes("internal: true") ||
    /^\s+ports:/m.test(compose)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Static Swarm autoscaler stack ${name} must be read_only, cap_drop ALL, manager-pinned, internal-only, and publish zero ports.`,
    );
  }
  const recipeSha256 = desired.recipeSha256 ?? "";
  if (!/^[0-9a-f]{64}$/.test(recipeSha256)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Installing static Swarm autoscaler stack ${name} requires a valid 64-hex recipeSha256.`,
    );
  }
  const configs = desired.configs ?? [];
  const configNames = configs.map((c) => c.name);
  const configHashes = configs.map((c) => `${c.name}=${c.sha256}`);
  const allowScaleInRemoval = desired.allowScaleInRemoval === true;
  const composeSha256 = sha256Hex(compose);

  if (
    existing !== undefined &&
    facts.existingCompose !== undefined &&
    sha256Hex(facts.existingCompose) === composeSha256
  ) {
    return {
      schemaVersion: STACK_PLAN_SCHEMA_VERSION,
      purpose: "scaler",
      app: desired.app,
      environmentId: desired.environmentId,
      swarmId: desired.swarmId,
      changes: [
        {
          id: "scaler-stack",
          title: `Static non-Git Swarm autoscaler stack ${name} is up to date`,
          state: "in-place",
          params: {
            action: "noop",
            name,
            stackId: existing.id,
            confirmPhrase,
            recipeSha256,
            composeSha256,
          },
        },
      ],
      findings: [],
      record: { stacks: [], volumes: [] },
    };
  }

  return {
    schemaVersion: STACK_PLAN_SCHEMA_VERSION,
    purpose: "scaler",
    app: desired.app,
    environmentId: desired.environmentId,
    swarmId: desired.swarmId,
    changes: [
      {
        id: "scaler-stack",
        title: `${existing === undefined ? "Create" : "Update"} static non-Git Swarm autoscaler stack ${name}`,
        state: "change",
        params: {
          action: existing === undefined ? "create" : "update",
          name,
          ...(existing === undefined ? {} : { stackId: existing.id }),
          confirmPhrase,
          allowScaleInRemoval,
          requiresAllowDestroy: allowScaleInRemoval,
          composeSha256: sha256Hex(compose),
          recipeSha256,
          configNames,
          configHashes,
        },
      },
    ],
    findings: [],
    record: { stacks: [], volumes: [] },
  };
}

// --- Helpers -------------------------------------------------------------------------------------

function reason(parts: readonly string[]): { reason?: string } {
  return parts.length === 0 ? {} : { reason: parts.join(" ") };
}

function unique(list: readonly PortainerFinding[]): PortainerFinding[] {
  const seen = new Set<string>();
  return list.filter((finding) => {
    const key = `${finding.code}\n${finding.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((item, i) => item === right[i]);
}

function sameRepository(a: string | undefined, b: string): boolean {
  const normal = (text: string) => {
    try {
      const url = new URL(text);
      return `${url.host}${url.pathname}`
        .toLowerCase()
        .replace(/\/+$/, "")
        .replace(/\.git$/, "");
    } catch {
      return text;
    }
  };
  return a !== undefined && normal(a) === normal(b);
}

function isGhcr(url: string): boolean {
  return /^(?:https?:\/\/)?ghcr\.io\/?$/i.test(url.trim());
}
