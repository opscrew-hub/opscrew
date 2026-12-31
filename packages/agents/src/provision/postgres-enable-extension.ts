/**
 * Same-image in-place enablement for trusted PostgreSQL extensions (feature 045):
 * when an existing database adds extensions without changing its pinned PostgreSQL image family
 * (for example adding `pg_trgm` or `pgcrypto` on `postgres:17-alpine`, `pgvector`, or `postgis`),
 * OpsCrew probes the running container read-only and checks `pg_available_extension_versions.trusted`
 * dynamically (never a hard-coded list). If every missing extension is trusted, OpsCrew shows a
 * SHA-256 hash-bound plan and, after approval, enables them inside one transaction as `app_owner`
 * (`SET LOCAL ROLE app_owner; CREATE EXTENSION IF NOT EXISTS "<name>" CASCADE;`), verifies them
 * with `extensionsCheck`, and records the updated extension set in `generated_values.json`.
 *
 * Untrusted extensions (where `pg_available_extension_versions.trusted` is not true) are never
 * enabled in place: they stay on the snapshot-backed rebuild or refusal path.
 */
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  errorMessage,
  listText,
  OpsCrewError,
  POSTGRES_NO_TRANSACTION_LIMIT,
  POSTGRES_SESSION,
  sha256Hex,
} from "@opscrew/core";
import {
  extensionsCheck,
  ownNamesInPublic,
  POSTGRES_OWNER,
  READ_COMMITTED,
  shellQuote,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  AppNameSchema,
  type DeployPlan,
  isCloudTarget,
  POSTGRES_EXTENSIONS,
  type PostgresExtension,
  postgresImageVariant,
  postgresLogins,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { isOwnSwarmPlan } from "../own/swarm";
import { withoutData } from "../retarget/server-ops";
import { planFile } from "../runners/words";
import { requestApproval } from "../shared/approvals";
import { hasDeployment } from "../shared/server-address";
import type { PostgresRebuild, RebuildChange, RebuildContext } from "./postgres-rebuild";

/** Bumped whenever the in-place enablement plan's meaning changes. */
const ENABLE_PLAN_VERSION = 1;

const ENABLE_TITLE = "Enable trusted PostgreSQL extensions in place for ";

const SUPPORTED: ReadonlySet<string> = new Set(POSTGRES_EXTENSIONS);
const NAME = /^[a-z][a-z0-9-]*$/;
const HEX = /^[0-9a-f]{64}$/;
const PROBE_MS = 60_000;
/** With the wait for other transactions, half a minute at most ({@link ownNamesInPublic}). */
const APPLY_MS = 150_000;
/** Enough for the longest refusal here but its names, which end it ({@link ownNamesInPublic}). */
const STDERR_LIMIT = 600;

/** The CLI and MCP can accept an exact extension-enable hash in scripts. */
export function isPostgresExtensionEnableRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(ENABLE_TITLE) &&
    NAME.test(request.title.slice(ENABLE_TITLE.length)) &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** Which image variant a recorded extension list implies. */
function variantOfRecorded(recorded: readonly string[]): "postgres" | "pgvector" | "postgis" {
  if (recorded.includes("vector")) return "pgvector";
  if (recorded.some((name) => name === "postgis" || name.startsWith("postgis_"))) return "postgis";
  return "postgres";
}

/** Whether `change` is an additive-only extension change on the same PostgreSQL image family. */
export function isSameImageExtensionAddition(change: RebuildChange): boolean {
  const removed = change.recorded.filter((name) => !change.planned.includes(name));
  const added = change.planned.filter((name) => !change.recorded.includes(name));
  if (removed.length > 0 || added.length === 0) return false;
  return variantOfRecorded(change.recorded) === postgresImageVariant(change.service);
}

/**
 * Static preconditions for same-image trusted extension enablement.
 * Empty when the change can proceed to the read-only server probe.
 */
export function enableExtensionRefusals(
  plan: DeployPlan,
  change: RebuildChange,
  o: { ownerKept: boolean; others: number },
): string[] {
  const reasons: string[] = [];
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    reasons.push(
      `it runs on ${plan.target.provider}, and in-place extension enablement covers only a cloud server OpsCrew created or your own Linux server with Docker Compose`,
    );
  }
  if (isOwnSwarmPlan(plan)) {
    reasons.push("it runs on a Docker Swarm, and this covers only Docker Compose");
  }
  if (!hasDeployment(plan)) reasons.push("the plan records no deployment of it");
  if (plan.move !== undefined) reasons.push(`a move of ${plan.move.service} is in progress`);
  if (plan.environment?.previews !== undefined) reasons.push("it is a preview environment");
  if (change.service.server !== undefined) {
    reasons.push(
      `it runs on extra server ${change.service.server}, and in-place extension enablement covers the app server`,
    );
  }
  if (o.others > 0) reasons.push("other databases' extensions change in the same run");
  if (!postgresLogins(change.service) || !o.ownerKept) {
    reasons.push(
      "it doesn't use separate logins yet (switch it first: add `logins: separate` alone and run `opscrew provision`)",
    );
  }
  if (!isSameImageExtensionAddition(change)) {
    reasons.push("the change removes extensions or switches PostgreSQL images");
  }
  return reasons;
}

function validatedExtensions(list: readonly string[]): PostgresExtension[] {
  const unique: PostgresExtension[] = [];
  const seen = new Set<string>();
  for (const name of list) {
    if (!SUPPORTED.has(name)) {
      throw new Error(`Unsupported PostgreSQL extension: ${JSON.stringify(name)}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      unique.push(name as PostgresExtension);
    }
  }
  return unique.sort();
}

function sqlString(name: PostgresExtension): string {
  return `'${name.replaceAll("'", "''")}'`;
}

function sqlIdent(name: PostgresExtension): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Available extension row read from `pg_available_extensions` + `pg_available_extension_versions`. */
export const ExtensionAvailabilitySchema = z.strictObject({
  name: z.string().min(1),
  trusted: z.boolean(),
  defaultVersion: z.string(),
  installedVersion: z.string(),
});
export type ExtensionAvailability = z.infer<typeof ExtensionAvailabilitySchema>;

/** Read-only catalog facts of the running container for in-place trusted enablement. */
export const EnableProbeFactsSchema = z.strictObject({
  container: z.string().regex(HEX),
  image: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  digests: z.array(z.string().min(1)),
  arch: z.string().min(1),
  serverVersionNum: z.number().int().positive(),
  databaseOwner: z.string().min(1),
  publicOwner: z.string().min(1),
  ownerIsSuperuser: z.boolean(),
  eventTriggers: z.number().int().nonnegative(),
  extensions: z.array(z.string().min(1)),
  available: z.array(ExtensionAvailabilitySchema),
});
export type EnableProbeFacts = z.infer<typeof EnableProbeFactsSchema>;

export interface EnableProbeLook {
  containers: number;
  facts?: EnableProbeFacts;
}

/**
 * Read-only probe script for in-place trusted extension enablement.
 * Queries `pg_available_extension_versions.trusted` dynamically on the running container.
 */
export function enableProbeScript(
  app: string,
  service: string,
  requested: readonly PostgresExtension[],
): string {
  if (!AppNameSchema.safeParse(app).success || !NAME.test(service)) {
    throw new Error(`Not an app or service name: ${JSON.stringify([app, service])}`);
  }
  const names = validatedExtensions(requested);
  if (names.length === 0) throw new Error("No extensions to probe.");
  const list = names.map(sqlString).join(", ");
  const sql = [
    "SET search_path = pg_catalog;",
    "SELECT 'serverVersionNum=' || current_setting('server_version_num');",
    "SELECT 'databaseOwner=' || pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'app';",
    "SELECT 'publicOwner=' || pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public';",
    `SELECT 'ownerIsSuperuser=' || coalesce((SELECT rolsuper::text FROM pg_roles WHERE rolname = '${POSTGRES_OWNER}'), 'missing');`,
    "SELECT 'eventTriggers=' || count(*) FROM pg_event_trigger;",
    "SELECT 'extension=' || extname FROM pg_extension ORDER BY 1;",
    `SELECT 'avail=' || e.name || '|' || coalesce(v.trusted::text, 'f') || '|' || coalesce(e.default_version, '') || '|' || coalesce(e.installed_version, '') FROM pg_available_extensions e LEFT JOIN pg_available_extension_versions v ON v.name = e.name AND v.version = e.default_version WHERE e.name IN (${list}) ORDER BY e.name;`,
  ].join("\n");
  return [
    `ids="$(docker ps --no-trunc -q --filter label=com.docker.compose.project=${app} --filter label=com.docker.compose.service=${service})" || exit 3`,
    `n="$(printf '%s\\n' "$ids" | grep -c . || true)"`,
    'echo "containers=$n"',
    '[ "$n" = 1 ] || exit 0',
    'id="$ids"',
    'echo "container=$id"',
    `img="$(docker inspect -f '{{.Image}}' "$id")" || exit 3`,
    'echo "image=$img"',
    `docker image inspect -f '{{range .RepoDigests}}digest={{.}}{{println}}{{end}}arch={{.Architecture}}' "$img" || exit 3`,
    `printf '%s\\n' ${shellQuote(sql)} | docker exec -i -e ${shellQuote(`PGOPTIONS=${POSTGRES_SESSION}`)} "$id" psql -X -q -At -v ON_ERROR_STOP=1 -U app -d app || exit 3`,
  ].join("\n");
}

const MULTI = new Set(["digest", "extension", "avail"]);

function probeError(service: string, why: string): OpsCrewError {
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read ${service} on the app's server to check extension trust: ${why}. Nothing was changed.`,
    {
      hint: `Check that ${service} runs (\`docker compose ps ${service}\` in the app's folder on the server), then run the command again.`,
    },
  );
}

/** Parses stdout from {@link enableProbeScript}. */
export function parseEnableProbe(service: string, stdout: string): EnableProbeLook {
  const single = new Map<string, string>();
  const multi = new Map<string, string[]>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const at = line.indexOf("=");
    if (at <= 0) throw probeError(service, "its output was not what OpsCrew expects");
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    if (MULTI.has(key)) {
      multi.set(key, [...(multi.get(key) ?? []), value]);
    } else if (single.has(key)) {
      throw probeError(service, "its output was not what OpsCrew expects");
    } else {
      single.set(key, value);
    }
  }
  const int = (key: string): number => {
    const text = single.get(key) ?? "";
    return /^\d+$/.test(text) ? Number(text) : Number.NaN;
  };
  const containers = int("containers");
  if (!Number.isInteger(containers)) {
    throw probeError(service, "its output was not what OpsCrew expects");
  }
  if (containers !== 1) return { containers };
  const ownerSuper = single.get("ownerIsSuperuser");
  if (ownerSuper !== "t" && ownerSuper !== "f") {
    throw probeError(service, "its output was not what OpsCrew expects");
  }
  const available = (multi.get("avail") ?? []).map((entry) => {
    const parts = entry.split("|");
    if (parts.length !== 4) throw probeError(service, "its output was not what OpsCrew expects");
    const [name, trusted, defaultVersion, installedVersion] = parts;
    if (trusted !== "t" && trusted !== "f") {
      throw probeError(service, "its output was not what OpsCrew expects");
    }
    return {
      name: name ?? "",
      trusted: trusted === "t",
      defaultVersion: defaultVersion ?? "",
      installedVersion: installedVersion ?? "",
    };
  });
  const parsed = EnableProbeFactsSchema.safeParse({
    container: single.get("container"),
    image: single.get("image"),
    digests: multi.get("digest") ?? [],
    arch: single.get("arch"),
    serverVersionNum: int("serverVersionNum"),
    databaseOwner: single.get("databaseOwner"),
    publicOwner: single.get("publicOwner"),
    ownerIsSuperuser: ownerSuper === "t",
    eventTriggers: int("eventTriggers"),
    extensions: [...(multi.get("extension") ?? [])].sort(),
    available,
  });
  if (!parsed.success) throw probeError(service, "its output was not what OpsCrew expects");
  return { containers, facts: parsed.data };
}

/** Runs {@link enableProbeScript} read-only on `remote`. */
export async function probeTrustedExtensions(
  remote: RemoteExec,
  app: string,
  service: string,
  requested: readonly PostgresExtension[],
  redact: (text: string) => string,
): Promise<EnableProbeLook> {
  const command = `sh -c ${shellQuote(enableProbeScript(app, service, requested))}`;
  let result: Awaited<ReturnType<RemoteExec["run"]>>;
  try {
    result = await remote.run(command, { timeoutMs: PROBE_MS });
  } catch (error) {
    throw probeError(service, redact(errorMessage(error)).slice(0, STDERR_LIMIT));
  }
  if (result.timedOut === true) {
    throw probeError(service, "it did not finish within 1 minute");
  }
  if (result.exitCode !== 0) {
    const text = redact(withoutData(result.stderr).trim()).slice(0, STDERR_LIMIT);
    throw probeError(service, text === "" ? `exit code ${result.exitCode}` : text);
  }
  return parseEnableProbe(service, result.stdout);
}

/**
 * Checks the live catalog facts from {@link probeTrustedExtensions}.
 * Refuses untrusted extensions dynamically using `pg_available_extension_versions.trusted`.
 */
export function enableFactRefusals(
  look: EnableProbeLook,
  service: string,
  added: readonly PostgresExtension[],
): string[] {
  const facts = look.facts;
  if (facts === undefined) {
    return [
      `${look.containers} containers of ${service} run on the app's server, and enabling extensions in place needs exactly one`,
    ];
  }
  const reasons: string[] = [];
  if (facts.databaseOwner !== POSTGRES_OWNER || facts.publicOwner !== POSTGRES_OWNER) {
    reasons.push(
      `its database or schema public isn't owned by ${POSTGRES_OWNER} (separate logins setup isn't complete)`,
    );
  }
  if (facts.ownerIsSuperuser) {
    reasons.push(`${POSTGRES_OWNER} has superuser rights`);
  }
  if (facts.eventTriggers > 0) {
    reasons.push(
      `it has ${facts.eventTriggers} event trigger${facts.eventTriggers === 1 ? "" : "s"} (remove them with DROP EVENT TRIGGER)`,
    );
  }
  const byName = new Map(facts.available.map((row) => [row.name, row]));
  const missingFromImage: string[] = [];
  const untrusted: string[] = [];
  for (const name of added) {
    const row = byName.get(name);
    if (row === undefined) {
      missingFromImage.push(name);
      continue;
    }
    const alreadyInstalled =
      facts.extensions.includes(name) || row.installedVersion.trim().length > 0;
    if (!alreadyInstalled && !row.trusted) {
      untrusted.push(name);
    }
  }
  if (missingFromImage.length > 0) {
    reasons.push(
      `its running PostgreSQL image does not offer ${listText(missingFromImage)} in pg_available_extensions`,
    );
  }
  if (untrusted.length > 0) {
    reasons.push(
      `${listText(untrusted)} ${untrusted.length === 1 ? "is" : "are"} not marked trusted in PostgreSQL (pg_available_extension_versions.trusted = false) and cannot be enabled in place as ${POSTGRES_OWNER}`,
    );
  }
  return reasons;
}

export interface EnableExtensionInput {
  plan: DeployPlan;
  environment: string;
  change: RebuildChange;
  added: readonly PostgresExtension[];
  planned: readonly PostgresExtension[];
  facts: EnableProbeFacts;
}

function formatPgMajor(serverVersionNum: number): string {
  return String(Math.floor(serverVersionNum / 10000));
}

function enablePlanLines(input: EnableExtensionInput): string[] {
  const { plan, change, added, facts } = input;
  const db = change.service.name;
  const byName = new Map(facts.available.map((row) => [row.name, row]));
  const versionList = added
    .map((name) => {
      const row = byName.get(name);
      const version = row?.defaultVersion ? ` (${row.defaultVersion})` : "";
      const installed =
        facts.extensions.includes(name) || (row?.installedVersion ?? "").length > 0
          ? " [already installed]"
          : " [trusted]";
      return `${name}${version}${installed}`;
    })
    .join(", ");
  return [
    `Enable trusted PostgreSQL extension${added.length === 1 ? "" : "s"} in place on ${db} of ${plan.app.name}: ${versionList}.`,
    `Target container: ${facts.container.slice(0, 12)} (PostgreSQL ${formatPgMajor(facts.serverVersionNum)}, ${facts.arch}, image ${facts.image.slice(0, 19)}…); no image switch and no container restart.`,
    `Execution: inside one transaction, re-verify ${POSTGRES_OWNER} owns database app and schema public, verify no event triggers exist, re-verify pg_available_extension_versions.trusted = true, then run SET LOCAL ROLE ${POSTGRES_OWNER}; CREATE EXTENSION IF NOT EXISTS "<name>" CASCADE; for each extension.`,
    `Verification: confirm every planned extension (${input.planned.join(", ")}) appears in pg_extension, then record the updated extension list in local generated_values.json.`,
    "Downtime and cost: no downtime, no image switch, no new server or paid resource.",
    "Rollback: OpsCrew never runs DROP EXTENSION automatically; removing an extension later is a manual SQL decision once no app objects depend on it.",
  ];
}

/** Builds the deterministic SHA-256 hash-bound plan for in-place trusted extension enablement. */
export function enableExtensionPlan(input: EnableExtensionInput): PostgresRebuild {
  const lines = enablePlanLines(input);
  const hashInput = {
    kind: "postgres-enable-trusted-extensions",
    version: ENABLE_PLAN_VERSION,
    app: input.plan.app.name,
    environment: input.environment,
    server: APP_SERVER,
    target: input.plan.target.provider,
    service: input.change.service.name,
    container: input.facts.container,
    image: input.facts.image,
    arch: input.facts.arch,
    serverVersionNum: input.facts.serverVersionNum,
    recorded: [...input.change.recorded].sort(),
    added: [...input.added].sort(),
    planned: [...input.planned].sort(),
    available: input.facts.available.map((row) => ({
      name: row.name,
      trusted: row.trusted,
      defaultVersion: row.defaultVersion,
    })),
    lines,
  };
  const file = planFile(input.plan);
  const recordedText =
    input.change.recorded.length === 0 ? "none" : input.change.recorded.join(", ");
  return {
    service: input.change.service.name,
    hash: sha256Hex(canonicalJson(hashInput)),
    lines,
    estimates: [
      `Database ${input.change.service.name} stays online throughout; no container restart or image switch.`,
    ],
    alternatives: [
      `Keep ${input.change.service.name} as it is: put its \`extensions\` back to ${recordedText} in ${file}. Nothing changes.`,
    ],
    summary: {
      phase: "enable",
      text: `Enable trusted PostgreSQL extension${input.added.length === 1 ? "" : "s"} (${input.added.join(", ")}) in place as ${POSTGRES_OWNER}. No restart or downtime.`,
    },
  };
}

/** Renders the in-place enablement plan for terminal display. */
export function enableExtensionText(plan: PostgresRebuild): string {
  return [
    `Enable trusted PostgreSQL extensions in place for ${plan.service}:`,
    ...plan.lines,
    "Alternatives:",
    ...plan.alternatives.map((line) => `  ${line}`),
    `Extension enable hash: ${plan.hash}`,
  ].join("\n");
}

/**
 * Generates the remote shell script that verifies container identity, verifies catalog invariants
 * (no event triggers, `app_owner` owns database and `public` and is not superuser, every missing
 * extension still has `pg_available_extension_versions.trusted = true`, and none of PostgreSQL's own
 * names in `public`, since a trusted extension's script runs as the superuser), runs
 * `SET LOCAL ROLE app_owner; CREATE EXTENSION IF NOT EXISTS "<name>" CASCADE;` in one transaction,
 * and verifies with {@link extensionsCheck}.
 */
export function enableExtensionScript(input: EnableExtensionInput): string {
  const { plan, change, added, planned, facts } = input;
  const service = change.service.name;
  if (
    !AppNameSchema.safeParse(plan.app.name).success ||
    !NAME.test(service) ||
    !HEX.test(facts.container) ||
    !/^sha256:[0-9a-f]{64}$/.test(facts.image)
  ) {
    throw new Error("Invalid PostgreSQL extension enablement identity.");
  }
  const toInstall = validatedExtensions(added);
  const allPlanned = validatedExtensions(planned);
  if (toInstall.length === 0) throw new Error("No extensions to enable.");

  const list = toInstall.map(sqlString).join(", ");
  const sql = [
    POSTGRES_NO_TRANSACTION_LIMIT,
    READ_COMMITTED,
    "SET LOCAL search_path = pg_catalog;",
    "DO $$",
    "DECLARE untrusted_count int;",
    "BEGIN",
    "  IF EXISTS (SELECT FROM pg_catalog.pg_event_trigger) THEN",
    "    RAISE EXCEPTION 'Refused: event triggers exist on database app.';",
    "  END IF;",
    `  IF (SELECT d.datdba FROM pg_catalog.pg_database d WHERE d.datname = 'app') <> '${POSTGRES_OWNER}'::pg_catalog.regrole`,
    `    OR (SELECT n.nspowner FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public') <> '${POSTGRES_OWNER}'::pg_catalog.regrole THEN`,
    `    RAISE EXCEPTION 'Refused: database app or schema public is not owned by ${POSTGRES_OWNER}.';`,
    "  END IF;",
    `  IF COALESCE((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = '${POSTGRES_OWNER}'), TRUE) THEN`,
    `    RAISE EXCEPTION 'Refused: ${POSTGRES_OWNER} must not be a superuser.';`,
    "  END IF;",
    "  SELECT count(*) INTO untrusted_count",
    `    FROM unnest(ARRAY[${list}]::text[]) AS req(name)`,
    "    LEFT JOIN pg_catalog.pg_extension installed ON installed.extname = req.name",
    "    LEFT JOIN pg_catalog.pg_available_extensions e ON e.name = req.name",
    "    LEFT JOIN pg_catalog.pg_available_extension_versions v ON v.name = e.name AND v.version = e.default_version",
    "    WHERE installed.extname IS NULL AND COALESCE(v.trusted, FALSE) IS NOT TRUE;",
    "  IF untrusted_count > 0 THEN",
    "    RAISE EXCEPTION 'Refused: one or more requested extensions are missing or not marked trusted in pg_available_extension_versions.';",
    "  END IF;",
    "END $$;",
    ...ownNamesInPublic(service),
    `SET LOCAL ROLE ${POSTGRES_OWNER};`,
    "SET LOCAL search_path = public, pg_catalog;",
    ...toInstall.map((name) => `CREATE EXTENSION IF NOT EXISTS ${sqlIdent(name)} CASCADE;`),
    "COMMIT;",
  ].join("\n");

  const check = extensionsCheck(allPlanned);
  return [
    "set -eu",
    `ids="$(docker ps --no-trunc -q --filter label=com.docker.compose.project=${plan.app.name} --filter label=com.docker.compose.service=${service})" || exit 1`,
    `[ "$ids" = ${shellQuote(facts.container)} ] || { echo 'The PostgreSQL container changed after approval. Generate a fresh plan.' >&2; exit 1; }`,
    `[ "$(docker inspect -f '{{.Image}}' ${shellQuote(facts.container)})" = ${shellQuote(facts.image)} ] || { echo 'The PostgreSQL image changed after approval. Generate a fresh plan.' >&2; exit 1; }`,
    `printf '%s\\n' ${shellQuote(sql)} | docker exec -i -e ${shellQuote(`PGOPTIONS=${POSTGRES_SESSION} -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0`)} ${shellQuote(facts.container)} psql -X -q -v ON_ERROR_STOP=1 -U app -d app`,
    `docker exec ${shellQuote(facts.container)} sh -c ${shellQuote(check)}`,
    `printf 'enabled %s\\n' ${shellQuote(allPlanned.join(","))}`,
  ].join("\n");
}

/**
 * Orchestrates same-image trusted extension enablement:
 * 1. Read-only probe checking `pg_available_extension_versions.trusted`.
 * 2. Refuses untrusted / missing extensions or broken invariants before any change.
 * 3. Displays the SHA-256 hash-bound plan; returns immediately on `--plan-only`.
 * 4. Requests `remote-exec` approval bound to the plan hash, re-probes to confirm nothing drifted,
 *    runs `SET LOCAL ROLE app_owner; CREATE EXTENSION IF NOT EXISTS … CASCADE;` + `extensionsCheck`,
 *    and records the updated extension set via `onApplied`.
 */
export async function postgresEnableExtensionStep(
  plan: DeployPlan,
  change: RebuildChange,
  context: RebuildContext,
  onApplied?: (serviceName: string, extensions: readonly PostgresExtension[]) => Promise<void>,
): Promise<PostgresRebuild> {
  const name = change.service.name;
  const added = validatedExtensions(change.planned.filter((ext) => !change.recorded.includes(ext)));
  const planned = validatedExtensions(change.planned);
  context.reporter.step(
    `Reading ${name} on the app's server (read-only) to check whether ${listText(added)} can be enabled in place`,
  );

  const read = async () => {
    const remote = await context.remote();
    const look = await probeTrustedExtensions(remote, plan.app.name, name, added, context.redact);
    const refusals = enableFactRefusals(look, name, added);
    if (refusals.length > 0 || look.facts === undefined) {
      const file = planFile(plan);
      const recordedText = change.recorded.length === 0 ? "none" : change.recorded.join(", ");
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${name} already has data, and OpsCrew cannot enable ${listText(added)} in place: ${refusals.join("; ")}. Nothing was changed.`,
        {
          hint: `Keep ${name}'s \`extensions\` as it was (${recordedText}) in ${file}, or create a new PostgreSQL service with the extensions you need, then run \`${context.command}\` again.`,
        },
      );
    }
    const input: EnableExtensionInput = {
      plan,
      environment: context.environment,
      change,
      added,
      planned,
      facts: look.facts,
    };
    return { remote, input, enablePlan: enableExtensionPlan(input) };
  };

  const { enablePlan } = await read();
  context.reporter.info(enableExtensionText(enablePlan));
  if (context.planOnly) return enablePlan;
  if (!context.approvals) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Enabling PostgreSQL extensions in place requires approval of the displayed plan hash. Nothing was changed.",
    );
  }
  await requestApproval(
    { approvals: context.approvals },
    {
      kind: "remote-exec",
      title: `${ENABLE_TITLE}${name}`,
      details: [...enablePlan.lines, ...enablePlan.estimates].join("\n"),
      hash: enablePlan.hash,
      refused: {
        plan: "PostgreSQL trusted extension enablement",
        again: context.command,
        unchanged: "No extensions were installed and the database was not changed.",
      },
    },
  );
  await context.approvals.assertApprovedRemoteExec(enablePlan.hash);

  const fresh = await read();
  if (fresh.enablePlan.hash !== enablePlan.hash) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The running PostgreSQL container or its available extensions changed after approval. Generate a fresh plan.",
    );
  }
  const result = await fresh.remote.run("sh -s", {
    input: `${enableExtensionScript(fresh.input)}\n`,
    timeoutMs: APPLY_MS,
  });
  if (
    result.timedOut === true ||
    result.exitCode !== 0 ||
    result.stdout.trim() !== `enabled ${planned.join(",")}`
  ) {
    const detail = context.redact(withoutData(result.stderr).trim()).slice(0, STDERR_LIMIT);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Enabling ${listText(added)} in place on ${name} failed${detail ? `: ${detail}` : ""}.`,
      {
        hint: `Inspect ${name} on the app's server (\`docker compose ps ${name}\`) and run \`${context.command} --plan-only\` to check its current extensions.`,
      },
    );
  }
  if (onApplied !== undefined) {
    await onApplied(name, planned);
  }
  context.reporter.info(
    `Enabled ${listText(added)} in place on ${name} as ${POSTGRES_OWNER} and verified pg_extension.`,
  );
  return { ...enablePlan, extensionsEnabled: true };
}
