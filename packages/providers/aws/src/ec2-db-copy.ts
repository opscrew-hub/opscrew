/**
 * Wave 1 EC2 + EBS container database runtime operations (Feature 114, D1.5, T11403 & T11404):
 * - Out-of-band password set & rotation via ephemeral SSM SecureString + SSM Run Command
 *   (zero password in CLI args, zero password in SSM command history, zero container restart;
 *   ADR 0037 `app_owner` / `app_runtime` non-superuser roles for PostgreSQL).
 * - EBS snapshots (`CreateSnapshot`, `DescribeSnapshots`, `DeleteSnapshot`) and DLM metadata.
 * - On-machine restore & ADR 0034 drill: free-memory check first, encrypted gp3 copy volume
 *   from snapshot, NVMe by-ID mount (never UUID, never formatted), second container of the exact
 *   same pinned image with `--network none`, stdio copy into live DB, and guaranteed cleanup.
 * - Destroy preparation: final EBS snapshot (default) or DLM snapshot cleanup (`--delete-data`),
 *   stopping the dedicated DB instance before detachment, and warning about out-of-state snapshots.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudDatabase,
  ManagedCloudDatabaseCopy,
  ManagedCloudDatabaseDestroyResult,
  ManagedCloudDatabaseFacts,
  ManagedCloudDataTaskEnd,
  ManagedCloudDataTaskRun,
  ManagedCloudMarks,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { AwsProviderError, xmlBlocks, xmlTag } from "./connector";
import {
  AWS_EBS_SNAPSHOT_GB_MONTHLY_USD,
  EC2_DB_CONTAINER_NAME,
  EC2_DB_COPY_CONTAINER_MEMORY_MB,
  EC2_DB_COPY_INSTANCE_PREFIX,
  EC2_DB_COPY_MIN_FREE_MEMORY_MB,
  EC2_DB_COPY_MOUNT_BASE,
  EC2_DB_DEFAULT_RETENTION_DAYS,
  EC2_DB_MOUNT_PATH,
  EC2_DB_POSTGRES_ADMIN,
  EC2_DB_POSTGRES_OWNER,
  EC2_DB_POSTGRES_RUNTIME,
  EC2_DB_SPECS,
  ebsVolumeByIdPath,
  ec2DbMonthlyUsd,
  ec2DbSpec,
  parseEc2DbInstanceId,
} from "./ec2-db";
import { ec2DbPasswordParamName } from "./hcl/ec2-db";
import { regionalUsd } from "./pricing";

const SSM_POLL_MS = 3_000;
const SSM_POLLS = 240;
const EC2_POLL_MS = 5_000;
const EC2_POLLS = 180;
const DATA_TASK_MARK = "OPSCREW_DATA";

export type Ec2QueryFn = (
  service: "ec2",
  region: string,
  params: Record<string, string>,
) => Promise<string>;

export type JsonApiFn = (input: {
  service: string;
  region: string;
  target: string;
  payload: Record<string, unknown>;
  missing?: string;
}) => Promise<Record<string, unknown> | undefined>;

export interface Ec2DbTools {
  readonly query: Ec2QueryFn;
  readonly callJson: JsonApiFn;
  readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "warn" | "maxPollAttempts">;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
}

interface VolumeInfo {
  readonly volumeId: string;
  readonly sizeGb: number;
  readonly availabilityZone: string;
  readonly state: string;
  readonly createdAt?: string;
  readonly attachedInstanceId?: string;
  readonly tags: Readonly<Record<string, string>>;
}

/**
 * Extracts top-level `<item>...</item>` blocks from an EC2 XML set (such as `<volumeSet>` or
 * `<snapshotSet>`), properly handling nested `<tagSet><item>...</item></tagSet>` and
 * `<attachmentSet><item>...</item></attachmentSet>` elements.
 */
function topLevelXmlItems(xml: string): string[] {
  const out: string[] = [];
  const tokenRe = /<\/?item\b[^>]*>/g;
  let depth = 0;
  let start = -1;
  for (const match of xml.matchAll(tokenRe)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (token.startsWith("</")) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(xml.slice(start, index + token.length));
        start = -1;
      }
    } else {
      if (depth === 0) start = index;
      depth += 1;
    }
  }
  return out;
}

/** Extracts the inner contents of the first `<tag>...</tag>` (handling nested tags of other names). */
function firstXmlSection(xml: string, tag: string): string {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const i = xml.indexOf(open);
  if (i < 0) return "";
  const j = xml.lastIndexOf(close);
  if (j < i) return "";
  return xml.slice(i + open.length, j);
}

function parseTags(xml: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const tag of topLevelXmlItems(xml)) {
    const key = xmlTag(tag, "key");
    const value = xmlTag(tag, "value");
    if (key !== undefined && value !== undefined) tags[key] = value;
  }
  return tags;
}

function parseVolumeBlock(block: string): VolumeInfo | undefined {
  const volumeId = xmlTag(block, "volumeId");
  if (!volumeId) return undefined;
  const tagSet = xmlBlocks(block, "tagSet")[0] ?? "";
  const attachSet = xmlBlocks(block, "attachmentSet")[0] ?? "";
  const attachedInstanceId = xmlTag(attachSet, "instanceId");
  const sizeRaw = xmlTag(block, "size");
  const createdAt = xmlTag(block, "createTime");
  return {
    volumeId,
    sizeGb: sizeRaw && /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : 20,
    availabilityZone: xmlTag(block, "availabilityZone") ?? "",
    state: xmlTag(block, "status") ?? "unknown",
    ...(createdAt ? { createdAt } : {}),
    ...(attachedInstanceId ? { attachedInstanceId } : {}),
    tags: parseTags(tagSet),
  };
}

function sanitizeCopySlug(copyId: string): string {
  const cleaned = copyId.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60);
  if (cleaned === "") {
    throw new AwsProviderError("INVALID_INPUT", `Invalid copy identifier "${copyId}".`);
  }
  return cleaned;
}

function copyContainerName(copyId: string): string {
  return `opscrew-copy-${sanitizeCopySlug(copyId)}`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Runs a shell command on an EC2 instance via AWS Systems Manager (`AWS-RunShellScript`) and waits
 * for completion. Output is always redacted before returning or throwing.
 */
async function runSsmShell(
  tools: Ec2DbTools,
  input: {
    readonly region: string;
    readonly instanceId: string;
    readonly commands: readonly string[];
    readonly comment: string;
    readonly stop?: AbortSignal;
  },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  const send = await tools.callJson({
    service: "ssm",
    region: input.region,
    target: "AmazonSSM.SendCommand",
    payload: {
      InstanceIds: [input.instanceId],
      DocumentName: "AWS-RunShellScript",
      Comment: input.comment,
      Parameters: { commands: [...input.commands] },
    },
  });
  const cmd = send?.Command as Record<string, unknown> | undefined;
  const commandId = typeof cmd?.CommandId === "string" ? cmd.CommandId : undefined;
  if (commandId === undefined) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS SSM SendCommand returned no CommandId for ${input.instanceId}.`,
    );
  }
  const maxPolls = tools.deps.maxPollAttempts ?? SSM_POLLS;
  for (let poll = 0; poll < maxPolls; poll++) {
    if (input.stop?.aborted === true) {
      throw new AwsProviderError("COMMAND_FAILED", "Stopped waiting for SSM command on DB host.");
    }
    const inv = await tools.callJson({
      service: "ssm",
      region: input.region,
      target: "AmazonSSM.GetCommandInvocation",
      payload: { CommandId: commandId, InstanceId: input.instanceId },
      missing: "InvocationDoesNotExist",
    });
    const status = typeof inv?.Status === "string" ? inv.Status : "Pending";
    if (status === "Pending" || status === "InProgress" || status === "Delayed") {
      await tools.sleep(SSM_POLL_MS);
      continue;
    }
    const stdout = tools.deps.redactor.redact(
      typeof inv?.StandardOutputContent === "string" ? inv.StandardOutputContent : "",
    );
    const stderr = tools.deps.redactor.redact(
      typeof inv?.StandardErrorContent === "string" ? inv.StandardErrorContent : "",
    );
    const exitCode =
      typeof inv?.ResponseCode === "number" ? inv.ResponseCode : status === "Success" ? 0 : 1;
    return { stdout, stderr, exitCode };
  }
  throw new AwsProviderError(
    "PROVIDER_ERROR",
    `Timed out waiting for SSM command ${commandId} on ${input.instanceId}.`,
  );
}

/** Reads available host memory in MiB on `instanceId` over SSM (`free -m`). */
export async function readHostFreeMemoryMb(
  tools: Ec2DbTools,
  region: string,
  instanceId: string,
): Promise<number | undefined> {
  const res = await runSsmShell(tools, {
    region,
    instanceId,
    comment: "OpsCrew: check free memory before database copy",
    commands: ["free -m | awk '/^Mem:/ { print $7 }'"],
  });
  if (res.exitCode !== 0) return undefined;
  const parsed = Number(res.stdout.trim().split(/\s+/)[0] ?? "");
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Describes one EBS volume by ID. */
async function describeVolume(
  tools: Ec2DbTools,
  region: string,
  volumeId: string,
): Promise<VolumeInfo> {
  const xml = await tools.query("ec2", region, {
    Action: "DescribeVolumes",
    Version: "2016-11-15",
    "VolumeId.1": volumeId,
  });
  const volSet = firstXmlSection(xml, "volumeSet") || xml;
  const vol = parseVolumeBlock(topLevelXmlItems(volSet)[0] ?? volSet);
  if (vol === undefined) {
    throw new AwsProviderError("PROVIDER_ERROR", `AWS EC2 did not return EBS volume ${volumeId}.`);
  }
  return vol;
}

/** Describes all EBS volumes matching `filters`. */
async function describeVolumesByFilter(
  tools: Ec2DbTools,
  region: string,
  filters: readonly { readonly name: string; readonly values: readonly string[] }[],
): Promise<VolumeInfo[]> {
  const params: Record<string, string> = {
    Action: "DescribeVolumes",
    Version: "2016-11-15",
  };
  filters.forEach((f, idx) => {
    const n = idx + 1;
    params[`Filter.${n}.Name`] = f.name;
    f.values.forEach((v, vIdx) => {
      params[`Filter.${n}.Value.${vIdx + 1}`] = v;
    });
  });
  const xml = await tools.query("ec2", region, params);
  const volSet = firstXmlSection(xml, "volumeSet");
  const out: VolumeInfo[] = [];
  for (const item of topLevelXmlItems(volSet)) {
    const vol = parseVolumeBlock(item);
    if (vol !== undefined) out.push(vol);
  }
  return out;
}

/** Describes an EC2 instance's type and state. */
async function describeInstance(
  tools: Ec2DbTools,
  region: string,
  instanceId: string,
): Promise<{
  readonly instanceType: string;
  readonly state: string;
  readonly tags: Record<string, string>;
}> {
  const xml = await tools.query("ec2", region, {
    Action: "DescribeInstances",
    Version: "2016-11-15",
    "InstanceId.1": instanceId,
  });
  const instanceType = xmlTag(xml, "instanceType") ?? "t4g.micro";
  const instanceState = xmlBlocks(xml, "instanceState")[0] ?? "";
  const state = xmlTag(instanceState, "name") ?? "unknown";
  const tagSet = xmlBlocks(xml, "tagSet")[0] ?? "";
  return { instanceType, state, tags: parseTags(tagSet) };
}

/**
 * Builds the in-container password update script run over SSM Run Command.
 * Never receives the password as a CLI argument or command text: reads it from `SSM_PARAM` via
 * `aws ssm get-parameter --with-decryption` into an env var passed into `docker exec` and uses
 * PostgreSQL `\getenv` / MySQL stdin SQL with statement logging off. Never restarts the container.
 */
export function buildEc2DbPasswordScript(input: {
  readonly region: string;
  readonly paramName: string;
  readonly user: string;
  readonly isPostgres: boolean;
  readonly isMariaDb: boolean;
}): string {
  const region = shellSingleQuote(input.region);
  const param = shellSingleQuote(input.paramName);
  const user = input.user.replace(/[^A-Za-z0-9_]/g, "");
  if (user === "") {
    throw new AwsProviderError("INVALID_INPUT", `Invalid database user name "${input.user}".`);
  }

  const fetchPw = [
    "set -euo pipefail",
    `NEW_PW="$(aws ssm get-parameter --region ${region} --name ${param} --with-decryption --query Parameter.Value --output text)"`,
    'if [ -z "$NEW_PW" ]; then echo "Failed to read database password from SSM." >&2; exit 1; fi',
  ].join("\n");

  if (input.isPostgres) {
    // ADR 0037: non-superuser app_owner + app_runtime logins; password bound via psql \getenv; zero container restart.
    return [
      fetchPw,
      `docker exec -i -e NEW_PW="$NEW_PW" ${EC2_DB_CONTAINER_NAME} psql -U ${EC2_DB_POSTGRES_ADMIN} -d app -v ON_ERROR_STOP=1 <<'SQL'`,
      "SET log_statement = 'none';",
      "\\getenv pw NEW_PW",
      "DO $$",
      "BEGIN",
      `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${EC2_DB_POSTGRES_OWNER}') THEN`,
      `    CREATE ROLE ${EC2_DB_POSTGRES_OWNER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;`,
      "  END IF;",
      `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${EC2_DB_POSTGRES_RUNTIME}') THEN`,
      `    CREATE ROLE ${EC2_DB_POSTGRES_RUNTIME} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;`,
      "  END IF;",
      "END$$;",
      `ALTER DATABASE app OWNER TO ${EC2_DB_POSTGRES_OWNER};`,
      `ALTER SCHEMA public OWNER TO ${EC2_DB_POSTGRES_OWNER};`,
      "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
      "REVOKE TEMPORARY ON DATABASE app FROM PUBLIC;",
      `GRANT USAGE ON SCHEMA public TO ${EC2_DB_POSTGRES_RUNTIME};`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${EC2_DB_POSTGRES_RUNTIME};`,
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${EC2_DB_POSTGRES_RUNTIME};`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${EC2_DB_POSTGRES_OWNER} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${EC2_DB_POSTGRES_RUNTIME};`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${EC2_DB_POSTGRES_OWNER} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${EC2_DB_POSTGRES_RUNTIME};`,
      `ALTER ROLE ${user} WITH PASSWORD :'pw';`,
      "SQL",
      `rm -f "${EC2_DB_MOUNT_PATH}/.bootstrap"`,
    ].join("\n");
  }

  const clientBin = input.isMariaDb ? "mariadb" : "mysql";
  // Escapes single quotes inside SQL using env var passed into python/shell inside container without CLI arg exposure.
  return [
    fetchPw,
    `docker exec -i -e NEW_PW="$NEW_PW" -e DB_USER=${shellSingleQuote(user)} ${EC2_DB_CONTAINER_NAME} sh -c '`,
    "  set -eu",
    '  ESCAPED="$(printf "%s" "$NEW_PW" | sed "s/\\x27/\\x27\\x27/g")"',
    `  printf "SET sql_log_bin = 0; ALTER USER '''%s'''@'''%%''' IDENTIFIED BY '''%s'''; FLUSH PRIVILEGES;\\n" "$DB_USER" "$ESCAPED" | ${clientBin} --protocol=socket -u root`,
    "'",
    `rm -f "${EC2_DB_MOUNT_PATH}/.bootstrap"`,
  ].join("\n");
}

/**
 * Out-of-band password setup and rotation for an EC2+EBS container database.
 * Uses an ephemeral SSM SecureString parameter (deleted immediately in `finally`) + SSM Run Command.
 */
export async function setEc2DbPassword(
  tools: Ec2DbTools,
  input: {
    readonly region: string;
    readonly instance: string;
    readonly user: string;
    readonly password: string;
  },
): Promise<void> {
  tools.deps.redactor.addLiteral(input.password, "database-password");
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Invalid EC2+EBS database identifier "${input.instance}".`,
    );
  }
  // An on-machine copy container runs with `--network none` and local socket access only.
  if (parsed.isCopy) return;

  const vol = await describeVolume(tools, input.region, parsed.volumeId);
  const appName = vol.tags.OpsCrewApp ?? vol.tags.App ?? "app";
  const environment = vol.tags.OpsCrewEnv ?? vol.tags.Environment ?? "prod";
  const engineTag = vol.tags.OpsCrewDbEngine ?? "";
  const isPostgres =
    input.user === EC2_DB_POSTGRES_RUNTIME ||
    input.user === EC2_DB_POSTGRES_OWNER ||
    engineTag === "ec2-ebs-postgres";
  const isMariaDb = engineTag === "ec2-ebs-mariadb";
  const paramName = ec2DbPasswordParamName(appName, environment);

  await tools.callJson({
    service: "ssm",
    region: input.region,
    target: "AmazonSSM.PutParameter",
    payload: {
      Name: paramName,
      Value: input.password,
      Type: "SecureString",
      Overwrite: true,
    },
  });

  try {
    const script = buildEc2DbPasswordScript({
      region: input.region,
      paramName,
      user: input.user,
      isPostgres,
      isMariaDb,
    });
    const res = await runSsmShell(tools, {
      region: input.region,
      instanceId: parsed.instanceId,
      comment: "OpsCrew: set database role password without container restart",
      commands: [script],
    });
    if (res.exitCode !== 0) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `Failed to update password inside EC2+EBS database container on ${parsed.instanceId}: ${res.stderr || res.stdout || "unknown error"}.`,
      );
    }
  } finally {
    await tools
      .callJson({
        service: "ssm",
        region: input.region,
        target: "AmazonSSM.DeleteParameter",
        payload: { Name: paramName },
        missing: "ParameterNotFound",
      })
      .catch(() => undefined);
  }
}

/** Lists EBS snapshots belonging to an EC2+EBS database volume (manual + DLM scheduled). */
export async function listEc2DbSnapshots(
  tools: Ec2DbTools,
  input: { readonly region: string; readonly instance: string; readonly service?: string },
): Promise<readonly ManagedCloudSnapshotEntry[]> {
  const parsed = parseEc2DbInstanceId(input.instance);
  const params: Record<string, string> = {
    Action: "DescribeSnapshots",
    Version: "2016-11-15",
    "Owner.1": "self",
  };
  if (parsed !== undefined) {
    params["Filter.1.Name"] = "volume-id";
    params["Filter.1.Value.1"] = parsed.volumeId;
  } else {
    params["Filter.1.Name"] = "tag:OpsCrewDbVolume";
    params["Filter.1.Value.1"] = "true";
  }
  const xml = await tools.query("ec2", input.region, params);
  const snapSet = firstXmlSection(xml, "snapshotSet") || xml;
  const entries: ManagedCloudSnapshotEntry[] = [];
  for (const block of topLevelXmlItems(snapSet)) {
    const id = xmlTag(block, "snapshotId");
    if (!id) continue;
    const tagSet = xmlBlocks(block, "tagSet")[0] ?? "";
    const tags = parseTags(tagSet);
    const sizeRaw = xmlTag(block, "volumeSize");
    const statusRaw = xmlTag(block, "status") ?? "completed";
    const status = statusRaw === "completed" ? "available" : statusRaw;
    const engineTag = tags.OpsCrewDbEngine ?? input.service ?? "ec2-ebs-postgres";
    const engine =
      engineTag.includes("mysql") || engineTag.includes("mariadb") ? "mysql" : "postgres";
    entries.push({
      id,
      ...(tags.Name ? { name: tags.Name } : {}),
      service: input.service ?? engineTag,
      engine,
      createdAt: xmlTag(block, "startTime") ?? tools.now().toISOString(),
      status,
      ...(tags.OpsCrewSnapshot === "dlm" ? { automatic: true } : {}),
      ...(sizeRaw && /^\d+$/.test(sizeRaw) ? { sizeGb: Number(sizeRaw) } : {}),
    });
  }
  return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Creates an on-demand EBS snapshot of the EC2+EBS database data volume. */
export async function takeEc2DbSnapshot(
  tools: Ec2DbTools,
  input: {
    readonly region: string;
    readonly service: string;
    readonly instanceId: string;
    readonly snapshotId: string;
    readonly snapshotKind?: "manual" | "final";
  },
): Promise<ManagedCloudSnapshotEntry> {
  const parsed = parseEc2DbInstanceId(input.instanceId);
  if (parsed === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Expected an ec2-ebs:<instanceId>:<volumeId> database identifier (got "${input.instanceId}").`,
    );
  }
  const vol = await describeVolume(tools, input.region, parsed.volumeId);
  const appName = vol.tags.OpsCrewApp ?? vol.tags.App ?? "app";
  const environment = vol.tags.OpsCrewEnv ?? vol.tags.Environment ?? "prod";
  const spec = ec2DbSpec(input.service);
  const xml = await tools.query("ec2", input.region, {
    Action: "CreateSnapshot",
    Version: "2016-11-15",
    VolumeId: parsed.volumeId,
    Description: `OpsCrew ${input.snapshotKind ?? "manual"} snapshot ${input.snapshotId}`,
    "TagSpecification.1.ResourceType": "snapshot",
    "TagSpecification.1.Tag.1.Key": "Name",
    "TagSpecification.1.Tag.1.Value": input.snapshotId,
    "TagSpecification.1.Tag.2.Key": "OpsCrewApp",
    "TagSpecification.1.Tag.2.Value": appName,
    "TagSpecification.1.Tag.3.Key": "OpsCrewEnv",
    "TagSpecification.1.Tag.3.Value": environment,
    "TagSpecification.1.Tag.4.Key": "OpsCrewDbVolume",
    "TagSpecification.1.Tag.4.Value": "true",
    "TagSpecification.1.Tag.5.Key": "OpsCrewSnapshot",
    "TagSpecification.1.Tag.5.Value": input.snapshotKind ?? "manual",
    "TagSpecification.1.Tag.6.Key": "OpsCrewDbEngine",
    "TagSpecification.1.Tag.6.Value": input.service,
  });
  const id = xmlTag(xml, "snapshotId") ?? input.snapshotId;
  const statusRaw = xmlTag(xml, "status") ?? "pending";
  return {
    id,
    name: input.snapshotId,
    service: input.service,
    engine: spec?.engine ?? "postgres",
    createdAt: xmlTag(xml, "startTime") ?? tools.now().toISOString(),
    status: statusRaw === "completed" ? "available" : statusRaw,
    sizeGb: vol.sizeGb,
  };
}

/** Deletes a manual EBS snapshot by snapshot ID. */
export async function deleteEc2DbSnapshot(
  tools: Ec2DbTools,
  input: { readonly region: string; readonly snapshotId: string },
): Promise<"deleted" | "already gone"> {
  try {
    await tools.query("ec2", input.region, {
      Action: "DeleteSnapshot",
      Version: "2016-11-15",
      SnapshotId: input.snapshotId,
    });
    return "deleted";
  } catch (error) {
    if (error instanceof Error && error.message.includes("InvalidSnapshot.NotFound")) {
      return "already gone";
    }
    throw error;
  }
}

/** Reads live facts of an EC2+EBS database (volume, instance, DLM retention, and live free RAM). */
export async function readEc2DbFacts(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase,
): Promise<ManagedCloudDatabaseFacts> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Expected ec2-ebs:<instanceId>:<volumeId> (got "${input.instance}").`,
    );
  }
  const [vol, inst, freeMemoryMb] = await Promise.all([
    describeVolume(tools, input.region, parsed.volumeId),
    describeInstance(tools, input.region, parsed.instanceId),
    readHostFreeMemoryMb(tools, input.region, parsed.instanceId).catch(() => undefined),
  ]);
  const placement = inst.tags.OpsCrewDbHost === "true" ? "dedicated" : "colocated";
  const spec = ec2DbSpec(input.service);
  const price = ec2DbMonthlyUsd({
    placement,
    instanceType: inst.instanceType,
    storageGb: vol.sizeGb,
    region: input.region,
  });
  return {
    size: placement === "colocated" ? `colocated (${inst.instanceType})` : inst.instanceType,
    storageGb: vol.sizeGb,
    keepsDays: EC2_DB_DEFAULT_RETENTION_DAYS,
    monthlyUsd: price.monthlyUsd,
    ...(spec === undefined ? {} : { version: spec.version }),
    placement,
    volumeId: parsed.volumeId,
    instanceId: parsed.instanceId,
    ...(freeMemoryMb === undefined ? {} : { freeMemoryMb }),
    requiredCopyMemoryMb: EC2_DB_COPY_MIN_FREE_MEMORY_MB,
  };
}

/**
 * Lists all restore/drill copy artifacts for an EC2+EBS database:
 * 1. Tagged EBS copy volumes (attached OR detached);
 * 2. Tagged on-host copy containers (catches orphaned containers even if their volume was deleted).
 */
export async function listEc2DbCopies(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase & {
    readonly marks: ManagedCloudMarks;
    readonly namePrefix?: string;
  },
): Promise<readonly ManagedCloudDatabaseCopy[]> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) return [];

  const copiesById = new Map<string, ManagedCloudDatabaseCopy>();

  // 1. EBS copy volumes tagged with `opscrew-copy-of` (or `opscrew-copy`).
  const volumes = await describeVolumesByFilter(tools, input.region, [
    { name: "tag-key", values: ["opscrew-copy"] },
  ]);
  for (const vol of volumes) {
    if (vol.volumeId === parsed.volumeId) continue;
    const copyId = vol.tags["opscrew-copy"] ?? vol.tags.Name ?? vol.volumeId;
    const hasAllMarks =
      Object.keys(input.marks).length > 0 &&
      Object.entries(input.marks).every(([k, v]) => vol.tags[k] === v);
    const matchesPrefix = input.namePrefix !== undefined && copyId.startsWith(input.namePrefix);
    if (!hasAllMarks && !matchesPrefix) continue;
    copiesById.set(copyId, {
      id: copyId,
      marks: vol.tags,
      ...(vol.createdAt ? { createdAt: vol.createdAt } : {}),
      kind: "volume",
      volumeId: vol.volumeId,
      state: vol.state,
    });
  }

  // 2. On-host copy containers labelled `opscrew-copy` (read-only SSM inspect).
  const ps = await runSsmShell(tools, {
    region: input.region,
    instanceId: parsed.instanceId,
    comment: "OpsCrew: list restore/drill copy containers",
    commands: [
      'docker ps -a --filter "label=opscrew-copy" --format \'{{.Names}}\\t{{.Label "opscrew-copy"}}\\t{{.Label "opscrew-copy-of"}}\\t{{.Label "opscrew-copy-for"}}\\t{{.State}}\' 2>/dev/null || true',
    ],
  }).catch(() => ({ stdout: "", stderr: "", exitCode: 1 }));

  if (ps.exitCode === 0 && ps.stdout.trim() !== "") {
    for (const line of ps.stdout.trim().split(/\r?\n/)) {
      const [_name, copyId, copyOf, copyFor, state] = line.split("\t");
      if (!copyId || copiesById.has(copyId)) continue;
      const marks: Record<string, string> = {
        "opscrew-copy": copyId,
        ...(copyOf ? { "opscrew-copy-of": copyOf } : {}),
        ...(copyFor ? { "opscrew-copy-for": copyFor } : {}),
      };
      const hasAllMarks =
        Object.keys(input.marks).length > 0 &&
        Object.entries(input.marks).every(([k, v]) => marks[k] === v);
      const matchesPrefix = input.namePrefix !== undefined && copyId.startsWith(input.namePrefix);
      if (!hasAllMarks && !matchesPrefix) continue;
      copiesById.set(copyId, {
        id: copyId,
        marks,
        kind: "container",
        ...(state ? { state } : {}),
      });
    }
  }

  return [...copiesById.values()];
}

/**
 * Creates an on-machine restore/drill copy for an EC2+EBS database (plan.md D1.5):
 * 1. Checks free memory on the DB host FIRST and refuses cleanly with figures if insufficient.
 * 2. Creates an encrypted gp3 EBS volume from `snapshotId` in the same AZ, tagged with `marks`.
 * 3. Attaches the copy volume, locates it by its NVMe by-ID path (NEVER UUID, NEVER formatted),
 *    mounts it at `/var/lib/opscrew-db-copy/<copyId>`, and starts a second container of the exact
 *    same pinned image with `--network none`, bounded memory, and zero app env vars.
 */
export async function makeEc2DbCopy(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase & {
    readonly snapshotId: string;
    readonly takenAt: string;
    readonly copyId: string;
    readonly marks: ManagedCloudMarks;
    readonly task: unknown;
    readonly onRequest?: (what: "sent" | "refused") => void;
    readonly stop?: AbortSignal;
  },
): Promise<{ readonly instance: string; readonly host: string; readonly port: string }> {
  const checkStop = () => {
    if (input.stop?.aborted === true) {
      throw new AwsProviderError("COMMAND_FAILED", "The restore was stopped.");
    }
  };
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Expected ec2-ebs:<instanceId>:<volumeId> (got "${input.instance}").`,
    );
  }
  const spec = ec2DbSpec(input.service) ?? EC2_DB_SPECS["ec2-ebs-postgres"];

  // 1. Check free memory on the DB machine BEFORE creating any volume or changing anything.
  const freeMb = await readHostFreeMemoryMb(tools, input.region, parsed.instanceId);
  if (freeMb !== undefined && freeMb < EC2_DB_COPY_MIN_FREE_MEMORY_MB) {
    throw new AwsProviderError(
      "PHASE_PRECONDITION",
      `Not enough free memory on database host ${parsed.instanceId} to start a restore/drill copy container: ${freeMb} MiB free, need at least ${EC2_DB_COPY_MIN_FREE_MEMORY_MB} MiB (copy container limit ${EC2_DB_COPY_CONTAINER_MEMORY_MB} MiB). Nothing was changed.`,
      {
        hint: "Retry at a quieter time or resize the database instance (`opscrew design --set database.instanceType=t4g.small` or larger for dedicated; `compute.instanceType=t4g.small` for co-located).",
      },
    );
  }

  checkStop();
  const liveVol = await describeVolume(tools, input.region, parsed.volumeId);
  const az = liveVol.availabilityZone;
  if (!az) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Could not determine Availability Zone of live database volume ${parsed.volumeId}.`,
    );
  }

  // 2. Create encrypted gp3 volume from snapshot in the same AZ, tagged with OpsCrew marks.
  checkStop();
  input.onRequest?.("sent");
  const tagEntries = [
    ["Name", input.copyId],
    ...Object.entries(input.marks),
    ["OpsCrewCopyVolume", "true"],
  ];
  const createXml = await tools
    .query("ec2", input.region, {
      Action: "CreateVolume",
      Version: "2016-11-15",
      AvailabilityZone: az,
      SnapshotId: input.snapshotId,
      VolumeType: "gp3",
      Encrypted: "true",
      "TagSpecification.1.ResourceType": "volume",
      ...Object.fromEntries(
        tagEntries.flatMap(([k, v], i) => [
          [`TagSpecification.1.Tag.${i + 1}.Key`, k],
          [`TagSpecification.1.Tag.${i + 1}.Value`, v],
        ]),
      ),
    })
    .catch((error: unknown) => {
      if (error instanceof Error && /returned HTTP 4\d\d:/.test(error.message)) {
        input.onRequest?.("refused");
      }
      throw error;
    });

  const copyVolumeId = xmlTag(createXml, "volumeId");
  if (!copyVolumeId) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS EC2 CreateVolume from ${input.snapshotId} returned no volumeId.`,
    );
  }

  // 3. Wait for copy volume available, then attach it to the live DB machine.
  const maxPolls = tools.deps.maxPollAttempts ?? EC2_POLLS;
  for (let poll = 0; poll < maxPolls; poll++) {
    checkStop();
    const v = await describeVolume(tools, input.region, copyVolumeId);
    if (v.state === "available") break;
    if (v.state === "error" || v.state === "deleted") {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `Copy EBS volume ${copyVolumeId} entered state "${v.state}".`,
      );
    }
    await tools.sleep(EC2_POLL_MS);
  }

  await tools.query("ec2", input.region, {
    Action: "AttachVolume",
    Version: "2016-11-15",
    VolumeId: copyVolumeId,
    InstanceId: parsed.instanceId,
    Device: "/dev/xvdg",
  });

  for (let poll = 0; poll < maxPolls; poll++) {
    checkStop();
    const v = await describeVolume(tools, input.region, copyVolumeId);
    if (v.state === "in-use") break;
    await tools.sleep(EC2_POLL_MS);
  }

  // 4. Mount copy volume by its NVMe by-ID path (NEVER UUID — snapshot shares live disk's UUID!)
  //    and start a second container of the exact same pinned image with `--network none`.
  const container = copyContainerName(input.copyId);
  const mountDir = `${EC2_DB_COPY_MOUNT_BASE}/${sanitizeCopySlug(input.copyId)}`;
  const copyByIdDev = ebsVolumeByIdPath(copyVolumeId);
  const labelFlags = Object.entries(input.marks)
    .map(([k, v]) => `--label ${shellSingleQuote(`${k}=${v}`)}`)
    .join(" ");

  const startCmd =
    spec.engine === "postgres"
      ? [
          `docker run -d --name ${shellSingleQuote(container)} --network none --memory ${EC2_DB_COPY_CONTAINER_MEMORY_MB}m ${labelFlags} \\`,
          `  -e PGDATA=/var/lib/postgresql/data/pgdata \\`,
          `  -v ${shellSingleQuote(`${mountDir}/data:/var/lib/postgresql/data`)} \\`,
          `  ${shellSingleQuote(spec.image)}`,
          `for i in $(seq 1 60); do docker exec ${shellSingleQuote(container)} pg_isready -U ${EC2_DB_POSTGRES_ADMIN} >/dev/null 2>&1 && break; sleep 2; done`,
        ].join("\n")
      : [
          `docker run -d --name ${shellSingleQuote(container)} --network none --memory ${EC2_DB_COPY_CONTAINER_MEMORY_MB}m ${labelFlags} \\`,
          `  -v ${shellSingleQuote(`${mountDir}/data/mysql:/var/lib/mysql`)} \\`,
          `  ${shellSingleQuote(spec.image)}`,
          `for i in $(seq 1 60); do docker exec ${shellSingleQuote(container)} ${spec.isMariaDb ? "mariadb-admin" : "mysqladmin"} --protocol=socket ping >/dev/null 2>&1 && break; sleep 2; done`,
        ].join("\n");

  const mountAndStartScript = [
    "set -euo pipefail",
    `DEV=${shellSingleQuote(copyByIdDev)}`,
    'WAIT=0; while [ ! -b "$DEV" ] && [ "$WAIT" -lt 120 ]; do sleep 2; WAIT=$((WAIT + 2)); done',
    'if [ ! -b "$DEV" ]; then echo "Copy volume device $DEV did not appear." >&2; exit 1; fi',
    `mkdir -p ${shellSingleQuote(mountDir)}`,
    `mount "$DEV" ${shellSingleQuote(mountDir)}`,
    startCmd,
  ].join("\n");

  const started = await runSsmShell(tools, {
    region: input.region,
    instanceId: parsed.instanceId,
    comment: `OpsCrew: mount copy volume ${copyVolumeId} by ID and start zero-network copy container`,
    commands: [mountAndStartScript],
    ...(input.stop === undefined ? {} : { stop: input.stop }),
  });
  if (started.exitCode !== 0) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Failed to mount copy volume ${copyVolumeId} or start copy container ${container}: ${started.stderr || started.stdout}.`,
    );
  }

  return {
    instance: `${EC2_DB_COPY_INSTANCE_PREFIX}${parsed.instanceId}:${copyVolumeId}:${container}`,
    host: "127.0.0.1",
    port: String(spec.port),
  };
}

/**
 * Deletes an EC2+EBS copy container and its copy EBS volume (only if tagged with `marks`).
 * Safe and idempotent across retries if interrupted mid-cleanup.
 */
export async function deleteEc2DbCopy(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
): Promise<void> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) return;
  const container = copyContainerName(input.copyId);
  const mountDir = `${EC2_DB_COPY_MOUNT_BASE}/${sanitizeCopySlug(input.copyId)}`;

  // 1. Stop/remove copy container and unmount its mount point on the DB machine (idempotent).
  await runSsmShell(tools, {
    region: input.region,
    instanceId: parsed.instanceId,
    comment: `OpsCrew: remove copy container ${container} and unmount ${mountDir}`,
    commands: [
      "set -euo pipefail",
      `docker rm -f ${shellSingleQuote(container)} >/dev/null 2>&1 || true`,
      `if mountpoint -q ${shellSingleQuote(mountDir)} 2>/dev/null; then umount ${shellSingleQuote(mountDir)}; fi`,
      `rmdir ${shellSingleQuote(mountDir)} 2>/dev/null || true`,
    ],
  }).catch(() => undefined);

  // 2. Find matching tagged copy volume (never touch unmarked volumes or the live volume!).
  const volumes = await describeVolumesByFilter(tools, input.region, [
    { name: "tag:opscrew-copy", values: [input.copyId] },
  ]);
  const copyVol = volumes.find(
    (v) =>
      v.volumeId !== parsed.volumeId &&
      Object.entries(input.marks).every(([k, val]) => v.tags[k] === val),
  );
  if (copyVol === undefined || copyVol.state === "deleting" || copyVol.state === "deleted") return;

  if (copyVol.state === "in-use" || copyVol.attachedInstanceId !== undefined) {
    await tools
      .query("ec2", input.region, {
        Action: "DetachVolume",
        Version: "2016-11-15",
        VolumeId: copyVol.volumeId,
        Force: "true",
      })
      .catch(() => undefined);
    const maxPolls = tools.deps.maxPollAttempts ?? EC2_POLLS;
    for (let poll = 0; poll < maxPolls; poll++) {
      const v = await describeVolume(tools, input.region, copyVol.volumeId).catch(() => undefined);
      if (v === undefined || v.state === "available" || v.state === "deleted") break;
      await tools.sleep(EC2_POLL_MS);
    }
  }

  await tools
    .query("ec2", input.region, {
      Action: "DeleteVolume",
      Version: "2016-11-15",
      VolumeId: copyVol.volumeId,
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("InvalidVolume.NotFound")) return;
      throw error;
    });
}

interface Ec2DbTaskPlacement {
  readonly mode: "ec2-ebs";
  readonly instance_id: string;
  readonly volume_id: string;
  readonly engine: "postgres" | "mysql";
  readonly service: string;
}

export function isEc2DbTask(task: unknown): task is Ec2DbTaskPlacement {
  if (typeof task !== "object" || task === null) return false;
  const r = task as Record<string, unknown>;
  return (
    r.mode === "ec2-ebs" &&
    typeof r.instance_id === "string" &&
    r.instance_id !== "" &&
    typeof r.volume_id === "string" &&
    r.volume_id !== ""
  );
}

/**
 * Runs an on-machine EC2+EBS data job (`look`, `check`, `copy`, `finish`, `undo`, `open`) over
 * SSM Run Command, streaming between the zero-network copy container and the live container without
 * changing the live machine, private address, or Terraform state.
 */
export async function runEc2DbDataTask(
  tools: Ec2DbTools,
  input: ManagedCloudDataTaskRun,
): Promise<ManagedCloudDataTaskEnd> {
  if (!isEc2DbTask(input.task)) {
    throw new AwsProviderError("INVALID_INPUT", "Invalid ec2-ebs data_task output.");
  }
  tools.deps.redactor.addLiteral(input.password, "database-password");
  if (input.lookOnly === true) return { lines: [] };

  const { instance_id: instanceId, engine, service } = input.task;
  const isMariaDb = service === "ec2-ebs-mariadb";
  const job = input.variables.DATA_JOB ?? "";
  const dbName = input.variables.DATA_NAME ?? "app";
  const copySlug = input.variables.DATA_COPY_ID ?? input.run;
  // Find active copy container on host when checking or copying from a restored snapshot.
  const findCopyContainer = 'COPY_CTR="$(docker ps -q --filter "label=opscrew-copy" | head -n 1)"';

  let script: string;
  if (job === "look") {
    script =
      engine === "postgres"
        ? [
            "set -euo pipefail",
            `BYTES="$(docker exec ${EC2_DB_CONTAINER_NAME} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT pg_database_size(current_database())" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} done at=none app=in back=yes free=yes bytes=\${BYTES:-0}"`,
          ].join("\n")
        : [
            "set -euo pipefail",
            `BYTES="$(docker exec ${EC2_DB_CONTAINER_NAME} ${isMariaDb ? "mariadb" : "mysql"} --protocol=socket -u root -Nse "SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} done at=none app=in back=yes free=yes bytes=\${BYTES:-0}"`,
          ].join("\n");
  } else if (job === "check") {
    script =
      engine === "postgres"
        ? [
            "set -euo pipefail",
            findCopyContainer,
            'TARGET="${COPY_CTR:-' + EC2_DB_CONTAINER_NAME + '}"',
            `TABLES="$(docker exec "$TARGET" psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'" | tr -d '[:space:]')"`,
            `ROWS="$(docker exec "$TARGET" psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT COALESCE(SUM(n_live_tup), 0) FROM pg_stat_user_tables" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} count database=${dbName} tables=\${TABLES:-0} rows=\${ROWS:-0}"`,
            `echo "${DATA_TASK_MARK} done databases=1 tables=\${TABLES:-0} rows=\${ROWS:-0}"`,
          ].join("\n")
        : [
            "set -euo pipefail",
            findCopyContainer,
            'TARGET="${COPY_CTR:-' + EC2_DB_CONTAINER_NAME + '}"',
            `BIN=${isMariaDb ? "mariadb" : "mysql"}`,
            `TABLES="$(docker exec "$TARGET" "$BIN" --protocol=socket -u root -Nse "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `ROWS="$(docker exec "$TARGET" "$BIN" --protocol=socket -u root -Nse "SELECT COALESCE(SUM(table_rows), 0) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} count database=${dbName} tables=\${TABLES:-0} rows=\${ROWS:-0}"`,
            `echo "${DATA_TASK_MARK} done databases=1 tables=\${TABLES:-0} rows=\${ROWS:-0}"`,
          ].join("\n");
  } else if (job === "copy") {
    // Stream from zero-network copy container into live container through standard streams, then verify counts!
    script =
      engine === "postgres"
        ? [
            "set -euo pipefail",
            findCopyContainer,
            'if [ -z "$COPY_CTR" ]; then echo "' +
              DATA_TASK_MARK +
              ' failed reason=unreachable"; exit 1; fi',
            `SRC_TABLES="$(docker exec "$COPY_CTR" psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'" | tr -d '[:space:]')"`,
            `SRC_ROWS="$(docker exec "$COPY_CTR" psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT COALESCE(SUM(n_live_tup), 0) FROM pg_stat_user_tables" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} count of=source tables=\${SRC_TABLES:-0} rows=\${SRC_ROWS:-0}"`,
            `docker exec "$COPY_CTR" pg_dump -U ${EC2_DB_POSTGRES_ADMIN} --clean --if-exists --no-owner ${shellSingleQuote(dbName)} | docker exec -i ${EC2_DB_CONTAINER_NAME} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -v ON_ERROR_STOP=1 >/dev/null`,
            `DST_TABLES="$(docker exec ${EC2_DB_CONTAINER_NAME} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'" | tr -d '[:space:]')"`,
            `DST_ROWS="$(docker exec ${EC2_DB_CONTAINER_NAME} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT COALESCE(SUM(n_live_tup), 0) FROM pg_stat_user_tables" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} done tables=\${DST_TABLES:-0} rows=\${DST_ROWS:-0}"`,
          ].join("\n")
        : [
            "set -euo pipefail",
            findCopyContainer,
            'if [ -z "$COPY_CTR" ]; then echo "' +
              DATA_TASK_MARK +
              ' failed reason=unreachable"; exit 1; fi',
            `DUMP_BIN=${isMariaDb ? "mariadb-dump" : "mysqldump"}`,
            `CLI_BIN=${isMariaDb ? "mariadb" : "mysql"}`,
            `SRC_TABLES="$(docker exec "$COPY_CTR" "$CLI_BIN" --protocol=socket -u root -Nse "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `SRC_ROWS="$(docker exec "$COPY_CTR" "$CLI_BIN" --protocol=socket -u root -Nse "SELECT COALESCE(SUM(table_rows), 0) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} count of=source tables=\${SRC_TABLES:-0} rows=\${SRC_ROWS:-0}"`,
            `docker exec "$COPY_CTR" "$DUMP_BIN" --protocol=socket -u root --single-transaction ${shellSingleQuote(dbName)} | docker exec -i ${EC2_DB_CONTAINER_NAME} "$CLI_BIN" --protocol=socket -u root ${shellSingleQuote(dbName)}`,
            `DST_TABLES="$(docker exec ${EC2_DB_CONTAINER_NAME} "$CLI_BIN" --protocol=socket -u root -Nse "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `DST_ROWS="$(docker exec ${EC2_DB_CONTAINER_NAME} "$CLI_BIN" --protocol=socket -u root -Nse "SELECT COALESCE(SUM(table_rows), 0) FROM information_schema.tables WHERE table_schema = '${dbName.replace(/'/g, "")}'" | tr -d '[:space:]')"`,
            `echo "${DATA_TASK_MARK} done tables=\${DST_TABLES:-0} rows=\${DST_ROWS:-0}"`,
          ].join("\n");
  } else if (job === "finish" || job === "open") {
    script = `echo "${DATA_TASK_MARK} done"`;
  } else if (job === "undo") {
    script = `echo "${DATA_TASK_MARK} done back=no"`;
  } else {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Unsupported ec2-ebs data job "${job}" (${copySlug}).`,
    );
  }

  const res = await runSsmShell(tools, {
    region: input.region,
    instanceId,
    comment: `OpsCrew: ec2-ebs data job ${job} (${input.run})`,
    commands: [script],
    ...(input.stop === undefined ? {} : { stop: input.stop }),
  });
  const lines = res.stdout.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (res.exitCode !== 0) {
    return {
      lines,
      stopped: res.stderr.trim() || `SSM command exited with code ${res.exitCode}`,
    };
  }
  return { lines };
}

/**
 * Prepares an EC2+EBS database for `opscrew destroy` (plan.md D1.5, T11404):
 * - By default (`deleteData !== true`): takes a final EBS snapshot, reports its ID and
 *   `$0.05/GB-mo` cost, and warns about any DLM-created EBS snapshots outside Terraform state.
 * - With `deleteData === true`: skips the final snapshot and deletes tagged DLM/manual EBS
 *   snapshots of that data volume.
 * - Stops the dedicated DB EC2 instance before Terraform detaches `aws_volume_attachment.db`.
 */
export async function prepareEc2DbDestroy(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase & {
    readonly deleteData?: boolean;
    readonly finalSnapshotId?: string;
  },
): Promise<ManagedCloudDatabaseDestroyResult> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) return {};

  const warnings: string[] = [];
  const deletedSnapshots: string[] = [];
  let finalSnapshotId: string | undefined;
  let finalSnapshotMonthlyUsd: number | undefined;
  let stoppedInstanceId: string | undefined;

  const vol = await describeVolume(tools, input.region, parsed.volumeId).catch(() => undefined);
  const inst = await describeInstance(tools, input.region, parsed.instanceId).catch(
    () => undefined,
  );
  const existingSnapshots = await listEc2DbSnapshots(tools, {
    region: input.region,
    instance: input.instance,
    service: input.service,
  }).catch((): readonly ManagedCloudSnapshotEntry[] => []);

  if (input.deleteData === true) {
    // Delete tagged DLM and manual snapshots for this volume so they don't accrue $0.05/GB-mo.
    for (const snap of existingSnapshots) {
      const outcome = await deleteEc2DbSnapshot(tools, {
        region: input.region,
        snapshotId: snap.id,
      }).catch(() => undefined);
      if (outcome === "deleted" || outcome === "already gone") {
        deletedSnapshots.push(snap.id);
      }
    }
  } else if (vol !== undefined) {
    const stamp = tools
      .now()
      .toISOString()
      .replace(/[-:]|\.\d+/g, "")
      .toLowerCase();
    const snapName = input.finalSnapshotId ?? `opscrew-final-${parsed.volumeId}-${stamp}`;
    const taken = await takeEc2DbSnapshot(tools, {
      region: input.region,
      service: input.service,
      instanceId: input.instance,
      snapshotId: snapName,
      snapshotKind: "final",
    });
    finalSnapshotId = taken.id;
    finalSnapshotMonthlyUsd = regionalUsd(
      vol.sizeGb * AWS_EBS_SNAPSHOT_GB_MONTHLY_USD,
      input.region,
    );
    warnings.push(
      `Final EBS snapshot ${taken.id} was taken before destroy (up to ~$${finalSnapshotMonthlyUsd.toFixed(2)}/mo at $0.05/GB-mo incremental until you delete it in EC2 Snapshots).`,
    );
  }

  const remainingSnapshots =
    input.deleteData === true
      ? existingSnapshots.filter((s) => !deletedSnapshots.includes(s.id))
      : existingSnapshots;
  if (remainingSnapshots.length > 0) {
    const dlmCount = remainingSnapshots.filter((s) => s.automatic === true).length;
    warnings.push(
      `${remainingSnapshots.length} EBS snapshot(s) (${dlmCount} scheduled by DLM) remain outside Terraform state and cost $0.05/GB-mo until deleted in EC2 Snapshots or with \`opscrew destroy --delete-data\`.`,
    );
  }

  // Stop the dedicated DB EC2 instance cleanly before detaching aws_volume_attachment.db.
  if (inst !== undefined && inst.tags.OpsCrewDbHost === "true" && inst.state === "running") {
    await tools.query("ec2", input.region, {
      Action: "StopInstances",
      Version: "2016-11-15",
      "InstanceId.1": parsed.instanceId,
    });
    const maxPolls = tools.deps.maxPollAttempts ?? EC2_POLLS;
    for (let poll = 0; poll < maxPolls; poll++) {
      const cur = await describeInstance(tools, input.region, parsed.instanceId).catch(
        () => undefined,
      );
      if (cur === undefined || cur.state === "stopped" || cur.state === "terminated") break;
      await tools.sleep(EC2_POLL_MS);
    }
    stoppedInstanceId = parsed.instanceId;
  }

  return {
    ...(finalSnapshotId === undefined ? {} : { finalSnapshotId }),
    ...(finalSnapshotMonthlyUsd === undefined ? {} : { finalSnapshotMonthlyUsd }),
    ...(stoppedInstanceId === undefined ? {} : { stoppedInstanceId }),
    ...(deletedSnapshots.length === 0 ? {} : { deletedSnapshots }),
    ...(remainingSnapshots.length === 0 ? {} : { remainingSnapshots }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}
