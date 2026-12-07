// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts and Go templates for Docker CLI on remote host.
/**
 * Own Docker Swarm manager adapter over SSH (Feature 075, Wave 2C):
 * - Read-only inspection (`inspectSwarmHost`) checks Docker Swarm state (`docker info`), manager
 *   control (`ControlAvailable`), cluster ID, existing stacks (`docker stack ls`), and Swarm
 *   services (`docker service ls`), without ever running `docker swarm init`.
 * - Hash-bound plans (`planSwarmDeploy`, `planSwarmRemove`, `swarmPlanHash`) bind the cluster ID,
 *   stack name, stack YAML SHA-256 digest, and expected env key names (never secret values).
 * - `applySwarmPlan` enforces the SHA-256 `approvedHash`, verifies `stackContent` digest and exact
 *   `env` keys, streams secrets solely over stdin (base64-encoded per line, exported in memory —
 *   never written to disk as `stack.env` and never in CLI arguments), and executes
 *   `docker stack deploy -c <path> --with-registry-auth --prune --resolve-image always <stack>`.
 * - Teardown (`action: "remove"`) requires `allowDestroy: true` and typed `confirmStackName`.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, OpsCrewError, sha256Hex, zodIssues } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { buildScript, shellQuote } from "./shell";

/** Schema version of {@link SwarmHostPlan}. */
export const SWARM_HOST_PLAN_VERSION = 1;

const SwarmAppNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, { message: "must be a lowercase app name" });

const SWARM_STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_STACK_BYTES = 64 * 1024;
const MAX_ENV_VALUE_BYTES = 64 * 1024;
const INSPECT_TIMEOUT_MS = 30_000;
const DEPLOY_TIMEOUT_MS = 5 * 60_000;

const SECTION_SWARM = "---OPSCREW_SWARM_INFO---";
const SECTION_STACKS = "---OPSCREW_SWARM_STACKS---";
const SECTION_SERVICES = "---OPSCREW_SWARM_SERVICES---";

/** Blocking finding from inspecting or planning a user's own Docker Swarm manager. */
export const SwarmFindingCodeSchema = z.enum([
  "swarm-inactive",
  "swarm-worker-node",
  "swarm-cluster-id-missing",
  "stack-name-taken",
  "ports-taken",
  "stack-not-found",
]);
export type SwarmFindingCode = z.infer<typeof SwarmFindingCodeSchema>;

export const SwarmFindingSchema = z.strictObject({
  code: SwarmFindingCodeSchema,
  message: z.string().min(1),
  hint: z.string().min(1),
});
export type SwarmFinding = z.infer<typeof SwarmFindingSchema>;

export const SwarmStackEntrySchema = z.strictObject({
  name: z.string().min(1),
  services: z.number().int().nonnegative(),
});
export type SwarmStackEntry = z.infer<typeof SwarmStackEntrySchema>;

export const SwarmServiceEntrySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  stack: z.string().optional(),
  replicas: z.string(),
  publishedPorts: z.array(z.number().int().positive()),
});
export type SwarmServiceEntry = z.infer<typeof SwarmServiceEntrySchema>;

export const SwarmHostFactsSchema = z.strictObject({
  active: z.boolean(),
  controlAvailable: z.boolean(),
  clusterId: z.string().min(1).optional(),
  nodes: z.number().int().nonnegative().optional(),
  managers: z.number().int().nonnegative().optional(),
  stacks: z.array(SwarmStackEntrySchema),
  services: z.array(SwarmServiceEntrySchema),
  findings: z.array(SwarmFindingSchema),
});
export type SwarmHostFacts = z.infer<typeof SwarmHostFactsSchema>;

const DockerSwarmInfoSchema = z.object({
  LocalNodeState: z.string().optional(),
  ControlAvailable: z.boolean().optional(),
  Nodes: z.number().int().nonnegative().optional(),
  Managers: z.number().int().nonnegative().optional(),
  Cluster: z.object({ ID: z.string().optional() }).nullable().optional(),
});

const DockerStackRowSchema = z.object({
  Name: z.string().min(1),
  Services: z.union([z.number(), z.string()]),
});

const DockerServiceRowSchema = z.object({
  ID: z.string().min(1),
  Name: z.string().min(1),
  Replicas: z.string().default("0/0"),
  Ports: z.string().default(""),
});

/** Extracts published host/ingress TCP/UDP port numbers from Docker's `Ports` summary (`*:80->80/tcp, *:443->443/tcp`). */
export function parseSwarmPublishedPorts(portsText: string): number[] {
  const ports = new Set<number>();
  for (const match of portsText.matchAll(/:(\d+)->/g)) {
    const port = Number(match[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** Read-only shell script that inspects Docker Swarm status, stacks, and services. */
export const SWARM_INSPECT_SCRIPT = buildScript(
  "swarm-inspect",
  {},
  `
echo ${shellQuote(SECTION_SWARM)}
docker info --format '{{json .Swarm}}'
echo ${shellQuote(SECTION_STACKS)}
docker stack ls --format '{{json .}}' 2>/dev/null || true
echo ${shellQuote(SECTION_SERVICES)}
docker service ls --format '{{json .}}' 2>/dev/null || true
`,
  { tolerant: true },
);

function parseJsonLines<T>(block: string, schema: z.ZodType<T>, label: string): T[] {
  const out: T[] = [];
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OpsCrew could not parse JSON from ${label} on the Swarm manager.`,
      );
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Unexpected ${label} output: ${zodIssues(parsed.error, 2)}`,
      );
    }
    out.push(parsed.data);
  }
  return out;
}

/** Parses the stdout of {@link SWARM_INSPECT_SCRIPT} into validated {@link SwarmHostFacts}. */
export function parseSwarmInspectOutput(stdout: string): SwarmHostFacts {
  const swarmIdx = stdout.indexOf(SECTION_SWARM);
  const stacksIdx = stdout.indexOf(SECTION_STACKS);
  const servicesIdx = stdout.indexOf(SECTION_SERVICES);
  if (swarmIdx === -1 || stacksIdx === -1 || servicesIdx === -1) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew received incomplete output while inspecting Docker Swarm over SSH.",
      { hint: "Check that Docker is installed and the login can run `docker info`." },
    );
  }
  const swarmBlock = stdout.slice(swarmIdx + SECTION_SWARM.length, stacksIdx).trim();
  const stacksBlock = stdout.slice(stacksIdx + SECTION_STACKS.length, servicesIdx).trim();
  const servicesBlock = stdout.slice(servicesIdx + SECTION_SERVICES.length).trim();

  const swarmRows = parseJsonLines(swarmBlock, DockerSwarmInfoSchema, "docker info");
  const info = swarmRows[0];
  if (info === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew received no Swarm information from `docker info` on the host.",
      { hint: "Check that Docker is running and the login has Docker access." },
    );
  }

  const active = info.LocalNodeState === "active";
  const controlAvailable = info.ControlAvailable === true;
  const clusterId = info.Cluster?.ID?.trim() || undefined;
  const findings: SwarmFinding[] = [];

  if (!active) {
    findings.push({
      code: "swarm-inactive",
      message: "Docker Swarm is not active on this server.",
      hint: "Initialize or join your Docker Swarm cluster yourself (`docker swarm init`), or deploy in standalone Compose mode instead. OpsCrew never initializes Swarm clusters.",
    });
  } else if (!controlAvailable) {
    findings.push({
      code: "swarm-worker-node",
      message: "This server is a Docker Swarm worker node, which cannot deploy Swarm stacks.",
      hint: "Connect OpsCrew to a Swarm manager node instead, then run the command again.",
    });
  } else if (clusterId === undefined) {
    findings.push({
      code: "swarm-cluster-id-missing",
      message: "Docker did not report a Swarm cluster ID on this manager node.",
      hint: "Check `docker info` on the manager node and ensure Swarm is healthy.",
    });
  }

  const stacks: SwarmStackEntry[] =
    active && controlAvailable
      ? parseJsonLines(stacksBlock, DockerStackRowSchema, "docker stack ls")
          .map((row) => ({
            name: row.Name,
            services: Math.max(0, Number.parseInt(String(row.Services), 10) || 0),
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

  const stackNames = new Set(stacks.map((s) => s.name));
  const services: SwarmServiceEntry[] =
    active && controlAvailable
      ? parseJsonLines(servicesBlock, DockerServiceRowSchema, "docker service ls")
          .map((row) => {
            const prefix = row.Name.includes("_") ? row.Name.split("_", 1)[0] : undefined;
            const stack = prefix !== undefined && stackNames.has(prefix) ? prefix : undefined;
            return {
              id: row.ID,
              name: row.Name,
              ...(stack !== undefined && { stack }),
              replicas: row.Replicas,
              publishedPorts: parseSwarmPublishedPorts(row.Ports),
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

  return SwarmHostFactsSchema.parse({
    active,
    controlAvailable,
    ...(clusterId !== undefined && { clusterId }),
    ...(info.Nodes !== undefined && { nodes: info.Nodes }),
    ...(info.Managers !== undefined && { managers: info.Managers }),
    stacks,
    services,
    findings,
  });
}

/** Inspects a user's own Docker Swarm manager over SSH (strictly read-only). */
export async function inspectSwarmHost(remote: RemoteExec): Promise<SwarmHostFacts> {
  const result = await remote.run(`sh -c ${shellQuote(SWARM_INSPECT_SCRIPT)}`, {
    timeoutMs: INSPECT_TIMEOUT_MS,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to inspect Docker Swarm on the host (${result.timedOut ? "timed out" : `exit code ${result.exitCode}`}).`,
      { hint: "Check SSH connectivity and that the login can run `docker info`." },
    );
  }
  return parseSwarmInspectOutput(result.stdout);
}

/** Canonical Swarm stack name for an OpsCrew app (`opscrew-<app>`). */
export function swarmStackName(app: string): string {
  const parsed = SwarmAppNameSchema.safeParse(app);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid app name "${app}" for a Swarm stack.`);
  }
  return `opscrew-${parsed.data}`;
}

/** Canonical stack YAML path on the Swarm manager (`/srv/apps/<app>/swarm-stack.yaml`). */
export function swarmStackFilePath(app: string): string {
  const parsed = SwarmAppNameSchema.safeParse(app);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid app name "${app}" for a Swarm stack.`);
  }
  return `${APPS_DIR}/${parsed.data}/swarm-stack.yaml`;
}

/** Hash-bound plan for deploying or removing a Swarm stack on the user's own Swarm manager. */
export const SwarmHostPlanSchema = z.strictObject({
  schemaVersion: z.literal(SWARM_HOST_PLAN_VERSION),
  action: z.enum(["deploy", "remove"]),
  app: SwarmAppNameSchema,
  stackName: z.string().regex(SWARM_STACK_NAME_RE),
  clusterId: z.string().min(1).max(128),
  stackFilePath: z.string().min(1).max(256),
  /** SHA-256 hex digest of the rendered Swarm YAML (`deploy` only). */
  stackFileSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Sorted list of environment variable names required at apply (never values). */
  envKeys: z.array(z.string().regex(ENV_KEY_RE)).max(256),
  /** Whether the stack already existed on the Swarm at plan time. */
  replacingExisting: z.boolean(),
  findings: z.array(SwarmFindingSchema),
});
export type SwarmHostPlan = z.infer<typeof SwarmHostPlanSchema>;

/** SHA-256 hash of a {@link SwarmHostPlan} (canonical JSON). */
export function swarmPlanHash(plan: SwarmHostPlan): string {
  return sha256Hex(canonicalJson(SwarmHostPlanSchema.parse(plan)));
}

export interface PlanSwarmDeployInput {
  app: string;
  /** Rendered Swarm v3.8 YAML (validated; contains no secrets). */
  stackContent: string;
  /** Sorted environment variable names referenced by `stackContent` (values supplied at apply). */
  envKeys: readonly string[];
  /** Host/ingress ports this stack publishes (e.g. `[80, 443]`), checked for conflicts. */
  ports?: readonly number[];
  /** Whether OpsCrew already recorded owning this Swarm stack on this cluster. */
  ownedByOpsCrew?: boolean;
}

/** Builds a hash-bound Swarm deploy plan from read-only {@link SwarmHostFacts}. */
export function planSwarmDeploy(facts: SwarmHostFacts, input: PlanSwarmDeployInput): SwarmHostPlan {
  const stackName = swarmStackName(input.app);
  const stackFilePath = swarmStackFilePath(input.app);
  if (
    input.stackContent.trim() === "" ||
    input.stackContent.includes("\0") ||
    Buffer.byteLength(input.stackContent, "utf8") > MAX_STACK_BYTES
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Swarm stack content must be non-empty UTF-8 text of at most 64 KiB without NUL bytes.",
    );
  }
  const envKeys = [...new Set(input.envKeys)].sort();
  for (const key of envKeys) {
    if (!ENV_KEY_RE.test(key)) {
      throw new OpsCrewError("INVALID_INPUT", `Invalid environment variable name "${key}".`);
    }
  }

  const findings: SwarmFinding[] = [...facts.findings];
  const existing = facts.stacks.find((s) => s.name === stackName);
  if (existing !== undefined && input.ownedByOpsCrew !== true) {
    findings.push({
      code: "stack-name-taken",
      message: `Docker Swarm already has a stack named "${stackName}" (${existing.services} services) that OpsCrew did not create.`,
      hint: `OpsCrew never overwrites a Swarm stack it did not create. Choose another app name or remove "${stackName}" yourself.`,
    });
  }

  if (input.ports !== undefined && input.ports.length > 0) {
    const wanted = new Set(input.ports);
    const taken = new Set<number>();
    const owners = new Set<string>();
    for (const svc of facts.services) {
      if (svc.stack === stackName) continue;
      for (const port of svc.publishedPorts) {
        if (wanted.has(port)) {
          taken.add(port);
          owners.add(svc.stack ?? svc.name);
        }
      }
    }
    if (taken.size > 0) {
      const sorted = [...taken].sort((a, b) => a - b);
      findings.push({
        code: "ports-taken",
        message: `Swarm ingress port${sorted.length === 1 ? "" : "s"} ${sorted.join(", ")} ${sorted.length === 1 ? "is" : "are"} already published by ${[...owners].sort().join(", ")}.`,
        hint: "Free the ports, use a reverse proxy port, or serve the app behind a Cloudflare Tunnel.",
      });
    }
  }

  return SwarmHostPlanSchema.parse({
    schemaVersion: SWARM_HOST_PLAN_VERSION,
    action: "deploy",
    app: input.app,
    stackName,
    clusterId: facts.clusterId ?? "unavailable",
    stackFilePath,
    stackFileSha256: sha256Hex(input.stackContent),
    envKeys,
    replacingExisting: existing !== undefined,
    findings,
  });
}

/** Builds a hash-bound Swarm stack removal plan (destroy-grade). */
export function planSwarmRemove(
  facts: SwarmHostFacts,
  input: { app: string; ownedByOpsCrew: boolean },
): SwarmHostPlan {
  const stackName = swarmStackName(input.app);
  const stackFilePath = swarmStackFilePath(input.app);
  const findings: SwarmFinding[] = [...facts.findings];
  const existing = facts.stacks.find((s) => s.name === stackName);
  if (existing === undefined) {
    findings.push({
      code: "stack-not-found",
      message: `Docker Swarm has no stack named "${stackName}" to remove.`,
      hint: "Run `docker stack ls` on the Swarm manager to inspect running stacks.",
    });
  } else if (!input.ownedByOpsCrew) {
    findings.push({
      code: "stack-name-taken",
      message: `Swarm stack "${stackName}" is not recorded as owned by OpsCrew, so OpsCrew refuses to remove it.`,
      hint: `Remove "${stackName}" manually with \`docker stack rm ${stackName}\` if you created it yourself.`,
    });
  }

  return SwarmHostPlanSchema.parse({
    schemaVersion: SWARM_HOST_PLAN_VERSION,
    action: "remove",
    app: input.app,
    stackName,
    clusterId: facts.clusterId ?? "unavailable",
    stackFilePath,
    envKeys: [],
    replacingExisting: existing !== undefined,
    findings,
  });
}

export interface ApplySwarmDeployOptions {
  approvedHash: string;
  /** Must match `plan.stackFileSha256`. */
  stackContent: string;
  /** Exact values for `plan.envKeys` (streamed over stdin only, never written to disk or argv). */
  env: Readonly<Record<string, string>>;
}

export interface ApplySwarmRemoveOptions {
  approvedHash: string;
  allowDestroy: boolean;
  /** Must equal `plan.stackName` exactly. */
  confirmStackName: string;
}

/**
 * Encodes `env` pairs as `KEY\tBASE64(VALUE)\n` lines for stdin-only secret injection into POSIX `sh`.
 * Never writes secrets to disk or CLI arguments.
 */
function encodeEnvStdin(
  env: Readonly<Record<string, string>>,
  expectedKeys: readonly string[],
): string {
  const missing = expectedKeys.filter((k) => typeof env[k] !== "string");
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Missing environment values required by the approved Swarm plan: ${missing.join(", ")}.`,
    );
  }
  const extra = Object.keys(env).filter((k) => !expectedKeys.includes(k));
  if (extra.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Environment keys not in the approved Swarm plan: ${extra.join(", ")}.`,
    );
  }
  const lines: string[] = [];
  for (const key of expectedKeys) {
    const value = env[key] as string;
    if (value.includes("\0") || Buffer.byteLength(value, "utf8") > MAX_ENV_VALUE_BYTES) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Value of ${key} must be at most 64 KiB without NUL bytes.`,
      );
    }
    lines.push(`${key}\t${Buffer.from(value, "utf8").toString("base64")}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Applies an approved {@link SwarmHostPlan} on the Swarm manager over SSH.
 * Enforces SHA-256 `approvedHash`, blocks on any finding, verifies stack YAML digest, streams
 * secrets exclusively over stdin, and requires `allowDestroy` + typed stack name for removals.
 */
export async function applySwarmPlan(
  remote: RemoteExec,
  plan: SwarmHostPlan,
  options: ApplySwarmDeployOptions | ApplySwarmRemoveOptions,
): Promise<{ action: "deploy" | "remove"; stackName: string }> {
  const valid = SwarmHostPlanSchema.parse(plan);
  if (
    !isPlanHash(options.approvedHash) ||
    options.approvedHash.toLowerCase() !== swarmPlanHash(valid)
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "This Swarm plan is not the one that was approved, so OpsCrew changes nothing on the Swarm.",
      { hint: "Generate a fresh Swarm plan and approve it by its SHA-256 hash." },
    );
  }
  if (valid.findings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot change the Swarm yet: ${valid.findings.map((f) => f.message).join(" ")}`,
      { hint: valid.findings.map((f) => f.hint).join(" ") },
    );
  }

  if (valid.action === "remove") {
    const removeOpts = options as ApplySwarmRemoveOptions;
    if (removeOpts.allowDestroy !== true || removeOpts.confirmStackName !== valid.stackName) {
      throw new OpsCrewError(
        "DESTROY_NOT_APPROVED",
        `Removing Swarm stack "${valid.stackName}" requires allowDestroy and typing "${valid.stackName}".`,
        { hint: `Confirm by typing ${valid.stackName} explicitly.` },
      );
    }
    const removeScript = buildScript(
      "swarm-remove",
      { STACK_NAME: valid.stackName, STACK_FILE: valid.stackFilePath },
      `
docker stack rm "$STACK_NAME"
rm -f "$STACK_FILE"
`,
    );
    const res = await remote.run(`sh -c ${shellQuote(removeScript)}`, {
      timeoutMs: DEPLOY_TIMEOUT_MS,
    });
    if (res.timedOut || res.exitCode !== 0) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Failed to remove Swarm stack "${valid.stackName}" (${res.timedOut ? "timed out" : `exit code ${res.exitCode}`}).`,
      );
    }
    return { action: "remove", stackName: valid.stackName };
  }

  const deployOpts = options as ApplySwarmDeployOptions;
  if (
    valid.stackFileSha256 === undefined ||
    sha256Hex(deployOpts.stackContent) !== valid.stackFileSha256
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The Swarm stack YAML no longer matches the SHA-256 digest in the approved plan.",
      { hint: "Create and approve a fresh Swarm plan for the updated stack file." },
    );
  }
  const envStdin = encodeEnvStdin(deployOpts.env, valid.envKeys);

  // 1. Write non-secret stack YAML atomically (mode 0640).
  const writeScript = buildScript(
    "swarm-write-stack",
    { STACK_FILE: valid.stackFilePath },
    `
STACK_DIR="$(dirname "$STACK_FILE")"
mkdir -p "$STACK_DIR"
TMP_FILE="$STACK_FILE.tmp.$$"
trap 'rm -f "$TMP_FILE"' EXIT
cat > "$TMP_FILE"
chmod 0640 "$TMP_FILE"
mv "$TMP_FILE" "$STACK_FILE"
trap - EXIT
`,
  );
  const wrote = await remote.run(`sh -c ${shellQuote(writeScript)}`, {
    input: deployOpts.stackContent,
    timeoutMs: INSPECT_TIMEOUT_MS,
  });
  if (wrote.timedOut || wrote.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to write Swarm stack file ${valid.stackFilePath} (${wrote.timedOut ? "timed out" : `exit code ${wrote.exitCode}`}).`,
    );
  }

  // 2. Stream secrets via stdin into memory and deploy the Swarm stack with --prune.
  const deployScript = buildScript(
    "swarm-deploy",
    { STACK_NAME: valid.stackName, STACK_FILE: valid.stackFilePath },
    `
while IFS='	' read -r _k _b64; do
  [ -n "$_k" ] || continue
  _v="$(printf '%s' "$_b64" | base64 -d)"
  export "$_k=$_v"
done
unset _k _b64 _v
docker stack deploy -c "$STACK_FILE" --with-registry-auth --prune --resolve-image always "$STACK_NAME"
`,
  );
  const deployed = await remote.run(`sh -c ${shellQuote(deployScript)}`, {
    input: envStdin,
    timeoutMs: DEPLOY_TIMEOUT_MS,
  });
  if (deployed.timedOut || deployed.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Failed to deploy Swarm stack "${valid.stackName}" (${deployed.timedOut ? "timed out" : `exit code ${deployed.exitCode}`}).`,
      {
        hint: `Check \`docker stack ps ${valid.stackName}\` on the Swarm manager for task errors.`,
      },
    );
  }
  return { action: "deploy", stackName: valid.stackName };
}
