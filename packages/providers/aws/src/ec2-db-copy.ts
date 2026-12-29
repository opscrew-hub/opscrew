/**
 * Wave 1 EC2 + EBS container database runtime operations (Feature 114, D1.5, T11403 & T11404):
 * - Out-of-band password set & rotation via ephemeral SSM SecureString + SSM Run Command using
 *   pure Python 3 stdlib SigV4 + IMDSv2 (no AWS CLI required on the DB host, B2), exported env
 *   vars passed by name only (`-e NEW_PW`, B4), stdin SQL for MySQL/MariaDB (B3), `.bootstrap`
 *   truncated rather than deleted (B5), and ADR 0037 `app_owner` / `app_runtime` roles for
 *   PostgreSQL (B8).
 * - EBS snapshots (`CreateSnapshot`, `DescribeSnapshots`, `DeleteSnapshot`) strictly scoped to
 *   the app's volume + app/env tags (L5).
 * - On-machine restore & ADR 0034 drill: fails closed if host free memory is unreadable or too low
 *   (L2), mounts encrypted copy volume by volume ID (never UUID), starts an isolated `--network none`
 *   copy container, targets ONLY `label=opscrew-copy=<id>` with no fallback to live (B7), restores
 *   PostgreSQL logging in as `app_owner` (B8), counts exact rows via `COUNT(*)` (L9), and cleans up
 *   reliably on every outcome (L7).
 * - Destroy preparation: fails closed if volume cannot be read or final snapshot does not reach
 *   `completed` before `apply` (B6), or cleans up tagged snapshots under `--delete-data`.
 */
import { createHash } from "node:crypto";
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
  MONGO_KERNEL_CHECK_SH,
  parseEc2DbInstanceId,
} from "./ec2-db";
import { ec2DbPasswordParamName } from "./hcl/ec2-db";
import { regionalUsd } from "./pricing";

const SSM_POLL_MS = 3_000;
const SSM_POLLS = 240;
const EC2_POLL_MS = 5_000;
const EC2_POLLS = 180;
const DATA_TASK_MARK = "opscrew-data";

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

/**
 * Collision-safe Docker container / mount slug for `copyId` (L7): short IDs stay readable, and
 * long IDs carry a deterministic SHA-256 suffix so two distinct IDs with the same prefix never
 * map to the same container or mount path.
 */
export function sanitizeCopySlug(copyId: string): string {
  const cleaned = copyId.replace(/[^A-Za-z0-9_.-]/g, "-");
  if (cleaned === "") {
    throw new AwsProviderError("INVALID_INPUT", `Invalid copy identifier "${copyId}".`);
  }
  if (cleaned.length <= 48 && cleaned === copyId) return cleaned;
  const hash = createHash("sha256").update(copyId).digest("hex").slice(0, 12);
  return `${cleaned.slice(0, 35)}-${hash}`;
}

function copyContainerName(copyId: string): string {
  return `opscrew-copy-${sanitizeCopySlug(copyId)}`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function runSsmShell(
  tools: Ec2DbTools,
  input: {
    readonly region: string;
    readonly instanceId: string;
    readonly commands: readonly string[];
    readonly comment: string;
    readonly waitForInstanceOnline?: boolean;
    readonly stop?: AbortSignal;
  },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }> {
  const maxPolls = tools.deps.maxPollAttempts ?? SSM_POLLS;
  let send: Record<string, unknown> | undefined;
  const sendAttempts = input.waitForInstanceOnline === true ? maxPolls : 1;
  for (let attempt = 0; attempt < sendAttempts; attempt++) {
    if (input.stop?.aborted === true) {
      throw new AwsProviderError("COMMAND_FAILED", "Stopped waiting for SSM command on DB host.");
    }
    try {
      send = await tools.callJson({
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
      break;
    } catch (error) {
      const retryable =
        input.waitForInstanceOnline === true &&
        attempt + 1 < sendAttempts &&
        error instanceof Error &&
        /InvalidInstanceId|not in a valid state/i.test(error.message);
      if (!retryable) throw error;
      await tools.sleep(SSM_POLL_MS);
    }
  }
  const cmd = send?.Command as Record<string, unknown> | undefined;
  const commandId = typeof cmd?.CommandId === "string" ? cmd.CommandId : undefined;
  if (commandId === undefined) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS SSM SendCommand returned no CommandId for ${input.instanceId}.`,
    );
  }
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
 * Self-contained Python 3 stdlib snippet that fetches an SSM SecureString parameter over SigV4
 * using the EC2 instance's IMDSv2 role credentials — zero AWS CLI required (B2).
 */
const PYTHON_SSM_GET_PARAMETER = `python3 - "$SSM_REGION" "$SSM_PARAM" <<'PY'
import datetime, hashlib, hmac, json, os, sys, urllib.parse, urllib.request

region, param = sys.argv[1], sys.argv[2]
imds = os.environ.get("EC2_DB_IMDS_URL", "http://169.254.169.254").rstrip("/")
ssm_url = os.environ.get("EC2_DB_SSM_URL", f"https://ssm.{region}.amazonaws.com/")

tok_req = urllib.request.Request(f"{imds}/latest/api/token", method="PUT", headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"})
token = urllib.request.urlopen(tok_req, timeout=10).read().decode()
role = urllib.request.urlopen(urllib.request.Request(f"{imds}/latest/meta-data/iam/security-credentials/", headers={"X-aws-ec2-metadata-token": token}), timeout=10).read().decode().strip().splitlines()[0]
creds = json.loads(urllib.request.urlopen(urllib.request.Request(f"{imds}/latest/meta-data/iam/security-credentials/{role}", headers={"X-aws-ec2-metadata-token": token}), timeout=10).read().decode())

body = json.dumps({"Name": param, "WithDecryption": True}).encode()
now = datetime.datetime.now(datetime.timezone.utc)
amz_date = now.strftime("%Y%m%dT%H%M%SZ")
date_stamp = now.strftime("%Y%m%d")
host = urllib.parse.urlparse(ssm_url).netloc
payload_hash = hashlib.sha256(body).hexdigest()
target = "AmazonSSM.GetParameter"
ctype = "application/x-amz-json-1.1"
canon_headers = f"content-type:{ctype}\\nhost:{host}\\nx-amz-date:{amz_date}\\nx-amz-security-token:{creds['Token']}\\nx-amz-target:{target}\\n"
signed_headers = "content-type;host;x-amz-date;x-amz-security-token;x-amz-target"
canon_req = f"POST\\n/\\n\\n{canon_headers}\\n{signed_headers}\\n{payload_hash}"
scope = f"{date_stamp}/{region}/ssm/aws4_request"
sts = f"AWS4-HMAC-SHA256\\n{amz_date}\\n{scope}\\n{hashlib.sha256(canon_req.encode()).hexdigest()}"
def sign(key, msg): return hmac.new(key, msg.encode(), hashlib.sha256).digest()
k = sign(sign(sign(sign(("AWS4" + creds["SecretAccessKey"]).encode(), date_stamp), region), "ssm"), "aws4_request")
sig = hmac.new(k, sts.encode(), hashlib.sha256).hexdigest()
auth = f"AWS4-HMAC-SHA256 Credential={creds['AccessKeyId']}/{scope}, SignedHeaders={signed_headers}, Signature={sig}"

req = urllib.request.Request(ssm_url, data=body, method="POST", headers={
    "Content-Type": ctype, "X-Amz-Date": amz_date, "X-Amz-Target": target,
    "X-Amz-Security-Token": creds["Token"], "Authorization": auth,
})
resp = json.loads(urllib.request.urlopen(req, timeout=15).read().decode())
sys.stdout.write(resp["Parameter"]["Value"])
PY`;

/**
 * Builds the in-container password update script run over SSM Run Command:
 * - Waits for first-boot initialization (`.initialized` + container ready, L6).
 * - Reads the password via pure Python 3 stdlib SigV4 + IMDSv2 (no AWS CLI needed, B2).
 * - Exports `NEW_PW` and passes ONLY `-e NEW_PW` to `docker exec` (never in argv, B4).
 * - Uses PostgreSQL `\getenv` (ADR 0037 `app_owner`/`app_runtime` roles, B8) or MySQL/MariaDB
 *   stdin `sh -s` over `auth_socket`/`unix_socket` (no nested quoting bug, no root password, B3).
 * - Truncates `.bootstrap` in place (never unlinks it) so restarts keep a valid bind mount (B5).
 * - Never restarts the container.
 */
export function buildEc2DbPasswordScript(input: {
  readonly region: string;
  readonly paramName: string;
  readonly user: string;
  readonly isPostgres: boolean;
  readonly isMariaDb: boolean;
  readonly isMongoDb?: boolean;
  readonly mountPath?: string;
  readonly containerName?: string;
  readonly passwordFetchCmd?: string;
}): string {
  const user = input.user.replace(/[^A-Za-z0-9_]/g, "");
  if (user === "") {
    throw new AwsProviderError("INVALID_INPUT", `Invalid database user name "${input.user}".`);
  }
  const mountPath = input.mountPath ?? EC2_DB_MOUNT_PATH;
  const containerName = input.containerName ?? EC2_DB_CONTAINER_NAME;
  const clientBin = input.isMariaDb ? "mariadb" : "mysql";
  const readyCheck = input.isMongoDb
    ? `[ "$(docker exec ${shellSingleQuote(containerName)} mongosh --quiet --tls --tlsAllowInvalidCertificates --eval 'db.runCommand({ ping: 1 }).ok' 2>/dev/null | tr -d '[:space:]')" = "1" ]`
    : input.isPostgres
      ? `docker exec ${shellSingleQuote(containerName)} pg_isready -h 127.0.0.1 -p 5432 -U ${EC2_DB_POSTGRES_ADMIN} -d app >/dev/null 2>&1 && docker exec ${shellSingleQuote(containerName)} psql -U ${EC2_DB_POSTGRES_ADMIN} -d app -tAc "SELECT 1" >/dev/null 2>&1`
      : `[ "$(docker exec ${shellSingleQuote(containerName)} ${clientBin} --protocol=socket -u root -Nse "SELECT @@skip_networking" 2>/dev/null | tr -d '[:space:]')" = "0" ]`;

  const waitInit = [
    "set -euo pipefail",
    'INIT_WAIT_MAX="${EC2_DB_INIT_WAIT_SECS:-180}"',
    "INIT_SECS=0",
    `while [ ! -f ${shellSingleQuote(`${mountPath}/.initialized`)} ] && [ "$INIT_SECS" -lt "$INIT_WAIT_MAX" ]; do`,
    "  sleep 2",
    "  INIT_SECS=$((INIT_SECS + 2))",
    "done",
    `if [ ! -f ${shellSingleQuote(`${mountPath}/.initialized`)} ]; then echo "Database first boot did not finish within \${INIT_WAIT_MAX}s." >&2; exit 1; fi`,
    "READY=0",
    "for _i in $(seq 1 60); do",
    `  if ${readyCheck}; then READY=1; break; fi`,
    "  sleep 2",
    "done",
    'if [ "$READY" -ne 1 ]; then echo "Database container is not ready." >&2; exit 1; fi',
  ].join("\n");

  const fetchPw =
    input.passwordFetchCmd !== undefined
      ? [
          `NEW_PW="$(${input.passwordFetchCmd})"`,
          "export NEW_PW",
          'if [ -z "$NEW_PW" ]; then echo "Failed to read database password." >&2; exit 1; fi',
        ].join("\n")
      : [
          `SSM_REGION=${shellSingleQuote(input.region)}`,
          `SSM_PARAM=${shellSingleQuote(input.paramName)}`,
          `NEW_PW="$(${PYTHON_SSM_GET_PARAMETER}\n)"`,
          "export NEW_PW",
          'if [ -z "$NEW_PW" ]; then echo "Failed to read database password from SSM." >&2; exit 1; fi',
        ].join("\n");

  const truncateBootstrap = `if [ -f ${shellSingleQuote(`${mountPath}/.bootstrap`)} ]; then umask 077 && : > ${shellSingleQuote(`${mountPath}/.bootstrap`)} && chmod 600 ${shellSingleQuote(`${mountPath}/.bootstrap`)}; fi`;

  if (input.isMongoDb) {
    return [
      MONGO_KERNEL_CHECK_SH,
      waitInit,
      fetchPw,
      `DB_USER=${shellSingleQuote(user)}`,
      "export DB_USER",
      `docker exec -i -e NEW_PW -e DB_USER ${shellSingleQuote(containerName)} mongosh --quiet --tls --tlsCAFile /etc/opscrew-tls/ca.crt --tlsCertificateKeyFile /etc/opscrew-tls/admin.pem --tlsAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509 --eval '`,
      "const u = process.env.DB_USER;",
      "const p = process.env.NEW_PW;",
      'const roles = [{ role: "readWrite", db: "app" }, { role: "dbAdmin", db: "app" }];',
      'const admin = db.getSiblingDB("admin");',
      "if (admin.getUser(u)) { admin.updateUser(u, { pwd: p, roles }); } else { admin.createUser({ user: u, pwd: p, roles }); }",
      "'",
      truncateBootstrap,
    ].join("\n");
  }

  if (input.isPostgres) {
    return [
      waitInit,
      fetchPw,
      `docker exec -i -e NEW_PW ${shellSingleQuote(containerName)} psql -U ${EC2_DB_POSTGRES_ADMIN} -d app -v ON_ERROR_STOP=1 <<'SQL'`,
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
      truncateBootstrap,
    ].join("\n");
  }

  return [
    waitInit,
    fetchPw,
    `DB_USER=${shellSingleQuote(user)}`,
    "export DB_USER",
    `docker exec -i -e NEW_PW -e DB_USER ${shellSingleQuote(containerName)} sh -s <<'EOSH'`,
    "set -eu",
    `ESCAPED="$(printf '%s' "$NEW_PW" | sed "s/'/''/g")"`,
    `printf "SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES'); SET sql_log_bin = 0; CREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY '%s'; ALTER USER '%s'@'%%' IDENTIFIED BY '%s'; GRANT ALL PRIVILEGES ON \\\`app\\\`.* TO '%s'@'%%'; FLUSH PRIVILEGES;\\n" "$DB_USER" "$ESCAPED" "$DB_USER" "$ESCAPED" "$DB_USER" | ${clientBin} --protocol=socket -u root`,
    "EOSH",
    truncateBootstrap,
  ].join("\n");
}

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
  if (parsed.isCopy) return;

  const vol = await describeVolume(tools, input.region, parsed.volumeId);
  const appName = vol.tags.OpsCrewApp ?? vol.tags.App;
  const environment = vol.tags.OpsCrewEnv ?? vol.tags.Environment;
  if (!appName || !environment) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `EBS volume ${parsed.volumeId} is missing OpsCrewApp/OpsCrewEnv tags; refusing to set database password.`,
    );
  }
  const engineTag = vol.tags.OpsCrewDbEngine;
  const spec = ec2DbSpec(engineTag);
  if (spec === undefined) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `EBS volume ${parsed.volumeId} has missing or unrecognized OpsCrewDbEngine tag (${String(engineTag ?? "unset")}); cannot determine whether the container is PostgreSQL, MySQL, MariaDB, or MongoDB.`,
    );
  }
  const isPostgres = spec.engine === "postgres";
  const isMariaDb = spec.isMariaDb;
  const isMongoDb = spec.engine === "mongodb";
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
      isMongoDb,
    });
    const res = await runSsmShell(tools, {
      region: input.region,
      instanceId: parsed.instanceId,
      comment: "OpsCrew: set database role password without container restart",
      commands: [script],
      waitForInstanceOnline: true,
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

export async function listEc2DbSnapshots(
  tools: Ec2DbTools,
  input: { readonly region: string; readonly instance: string; readonly service?: string },
): Promise<readonly ManagedCloudSnapshotEntry[]> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) {
    throw new AwsProviderError(
      "PHASE_PRECONDITION",
      `Could not identify this app's EC2+EBS database volume from "${input.instance}"; refusing to list snapshots across the AWS account.`,
      {
        hint: "Run `opscrew provision` from the computer that holds this environment's state so the database volume ID is known.",
      },
    );
  }
  const vol = await describeVolume(tools, input.region, parsed.volumeId);
  const appName = vol.tags.OpsCrewApp ?? vol.tags.App;
  const environment = vol.tags.OpsCrewEnv ?? vol.tags.Environment;
  if (!appName || !environment) {
    throw new AwsProviderError(
      "PHASE_PRECONDITION",
      `EBS volume ${parsed.volumeId} is missing OpsCrewApp/OpsCrewEnv tags; refusing to list snapshots without app and environment scope.`,
    );
  }
  const xml = await tools.query("ec2", input.region, {
    Action: "DescribeSnapshots",
    Version: "2016-11-15",
    "Owner.1": "self",
    "Filter.1.Name": "volume-id",
    "Filter.1.Value.1": parsed.volumeId,
    "Filter.2.Name": "tag:OpsCrewApp",
    "Filter.2.Value.1": appName,
    "Filter.3.Name": "tag:OpsCrewEnv",
    "Filter.3.Value.1": environment,
  });
  const snapSet = firstXmlSection(xml, "snapshotSet") || xml;
  const entries: ManagedCloudSnapshotEntry[] = [];
  for (const block of topLevelXmlItems(snapSet)) {
    const id = xmlTag(block, "snapshotId");
    if (!id) continue;
    const tagSet = xmlBlocks(block, "tagSet")[0] ?? "";
    const tags = parseTags(tagSet);
    if (tags.OpsCrewApp !== appName || tags.OpsCrewEnv !== environment) continue;
    const sizeRaw = xmlTag(block, "volumeSize");
    const statusRaw = xmlTag(block, "status") ?? "completed";
    const status = statusRaw === "completed" ? "available" : statusRaw;
    const engineTag =
      tags.OpsCrewDbEngine ?? input.service ?? vol.tags.OpsCrewDbEngine ?? "ec2-ebs-postgres";
    const engine = engineTag.includes("mongodb")
      ? "mongodb"
      : engineTag.includes("mysql") || engineTag.includes("mariadb")
        ? "mysql"
        : "postgres";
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
  const appName = vol.tags.OpsCrewApp ?? vol.tags.App;
  const environment = vol.tags.OpsCrewEnv ?? vol.tags.Environment;
  if (!appName || !environment) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `EBS volume ${parsed.volumeId} is missing OpsCrewApp/OpsCrewEnv tags; cannot tag snapshot safely.`,
    );
  }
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

async function waitForSnapshotCompleted(
  tools: Ec2DbTools,
  region: string,
  snapshotId: string,
): Promise<void> {
  const maxPolls = tools.deps.maxPollAttempts ?? EC2_POLLS;
  for (let poll = 0; poll < maxPolls; poll++) {
    const xml = await tools.query("ec2", region, {
      Action: "DescribeSnapshots",
      Version: "2016-11-15",
      "SnapshotId.1": snapshotId,
    });
    const snapSet = firstXmlSection(xml, "snapshotSet") || xml;
    const item = topLevelXmlItems(snapSet)[0] ?? snapSet;
    const status = xmlTag(item, "status");
    if (status === "completed") return;
    if (status === "error") {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `Final EBS snapshot ${snapshotId} failed in AWS (status: error). Stopping destroy before deleting the volume.`,
      );
    }
    await tools.sleep(EC2_POLL_MS);
  }
  throw new AwsProviderError(
    "PROVIDER_ERROR",
    `Timed out waiting for final EBS snapshot ${snapshotId} to reach completed status. Stopping destroy before deleting the volume.`,
  );
}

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
  const spec = ec2DbSpec(input.service);
  const price = ec2DbMonthlyUsd({
    placement: "dedicated",
    instanceType: inst.instanceType,
    storageGb: vol.sizeGb,
    region: input.region,
  });
  return {
    size: inst.instanceType,
    storageGb: vol.sizeGb,
    keepsDays: EC2_DB_DEFAULT_RETENTION_DAYS,
    monthlyUsd: price.monthlyUsd,
    ...(spec === undefined ? {} : { version: spec.version }),
    placement: "dedicated",
    volumeId: parsed.volumeId,
    instanceId: parsed.instanceId,
    ...(freeMemoryMb === undefined ? {} : { freeMemoryMb }),
    requiredCopyMemoryMb: EC2_DB_COPY_MIN_FREE_MEMORY_MB,
  };
}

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

  const ps = await runSsmShell(tools, {
    region: input.region,
    instanceId: parsed.instanceId,
    comment: "OpsCrew: list restore/drill copy containers",
    commands: [
      'docker ps -a --filter "label=opscrew-copy" --format \'{{.Names}}\\t{{.Label "opscrew-copy"}}\\t{{.Label "opscrew-copy-of"}}\\t{{.Label "opscrew-copy-for"}}\\t{{.State}}\'',
    ],
  });
  if (ps.exitCode !== 0) {
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Could not list copy containers on database host ${parsed.instanceId}: ${ps.stderr || ps.stdout || `exit code ${ps.exitCode}`}.`,
    );
  }

  if (ps.stdout.trim() !== "") {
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

export function buildEc2DbCopyStartScript(input: {
  readonly service: string;
  readonly containerName: string;
  readonly mountDir: string;
  readonly marks: ManagedCloudMarks;
}): string {
  const spec = ec2DbSpec(input.service) ?? EC2_DB_SPECS["ec2-ebs-postgres"];
  const labelFlags = Object.entries(input.marks)
    .map(([k, v]) => `--label ${shellSingleQuote(`${k}=${v}`)}`)
    .join(" ");

  if (spec.engine === "mongodb") {
    return [
      MONGO_KERNEL_CHECK_SH,
      `docker run -d --name ${shellSingleQuote(input.containerName)} --network none --memory ${EC2_DB_COPY_CONTAINER_MEMORY_MB}m ${labelFlags} \\`,
      `  -v ${shellSingleQuote(`${input.mountDir}/data/db:/data/db`)} \\`,
      `  ${shellSingleQuote(spec.image)} --noauth`,
      "READY=0",
      "for _i in $(seq 1 60); do",
      `  if [ "$(docker exec ${shellSingleQuote(input.containerName)} mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok' 2>/dev/null | tr -d '[:space:]')" = "1" ]; then READY=1; break; fi`,
      "  sleep 2",
      "done",
      'if [ "$READY" -ne 1 ]; then echo "Copy database container did not become ready." >&2; exit 1; fi',
    ].join("\n");
  }

  if (spec.engine === "postgres") {
    return [
      `docker run -d --name ${shellSingleQuote(input.containerName)} --network none --memory ${EC2_DB_COPY_CONTAINER_MEMORY_MB}m ${labelFlags} \\`,
      `  -e PGDATA=/var/lib/postgresql/data/pgdata \\`,
      `  -v ${shellSingleQuote(`${input.mountDir}/data:/var/lib/postgresql/data`)} \\`,
      `  ${shellSingleQuote(spec.image)}`,
      "READY=0",
      "for _i in $(seq 1 60); do",
      `  if docker exec ${shellSingleQuote(input.containerName)} psql -U ${EC2_DB_POSTGRES_ADMIN} -d app -tAc "SELECT 1" >/dev/null 2>&1; then READY=1; break; fi`,
      "  sleep 2",
      "done",
      'if [ "$READY" -ne 1 ]; then echo "Copy database container did not become ready." >&2; exit 1; fi',
    ].join("\n");
  }

  const cliBin = spec.isMariaDb ? "mariadb" : "mysql";
  return [
    `docker run -d --name ${shellSingleQuote(input.containerName)} --network none --memory ${EC2_DB_COPY_CONTAINER_MEMORY_MB}m ${labelFlags} \\`,
    `  -v ${shellSingleQuote(`${input.mountDir}/data/mysql:/var/lib/mysql`)} \\`,
    `  ${shellSingleQuote(spec.image)}`,
    "READY=0",
    "for _i in $(seq 1 60); do",
    `  if docker exec ${shellSingleQuote(input.containerName)} ${cliBin} --protocol=socket -u root -Nse "SELECT 1" >/dev/null 2>&1; then READY=1; break; fi`,
    "  sleep 2",
    "done",
    'if [ "$READY" -ne 1 ]; then echo "Copy database container did not become ready." >&2; exit 1; fi',
  ].join("\n");
}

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

  const freeMb = await readHostFreeMemoryMb(tools, input.region, parsed.instanceId);
  if (freeMb === undefined) {
    throw new AwsProviderError(
      "PHASE_PRECONDITION",
      `Could not read free memory on database host ${parsed.instanceId}; refusing to start a restore/drill copy container without verifying at least ${EC2_DB_COPY_MIN_FREE_MEMORY_MB} MiB is free. Nothing was changed.`,
      {
        hint: "Check that the database EC2 instance is running and reachable over SSM, then try again.",
      },
    );
  }
  if (freeMb < EC2_DB_COPY_MIN_FREE_MEMORY_MB) {
    throw new AwsProviderError(
      "PHASE_PRECONDITION",
      `Not enough free memory on database host ${parsed.instanceId} to start a restore/drill copy container: ${freeMb} MiB free, need at least ${EC2_DB_COPY_MIN_FREE_MEMORY_MB} MiB (copy container limit ${EC2_DB_COPY_CONTAINER_MEMORY_MB} MiB). Nothing was changed.`,
      {
        hint: "Retry at a quieter time or resize the database instance (`opscrew design --set database.instanceType=t4g.small` or larger).",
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

  const container = copyContainerName(input.copyId);
  const mountDir = `${EC2_DB_COPY_MOUNT_BASE}/${sanitizeCopySlug(input.copyId)}`;
  const copyByIdDev = ebsVolumeByIdPath(copyVolumeId);
  const startCmd = buildEc2DbCopyStartScript({
    service: input.service,
    containerName: container,
    mountDir,
    marks: input.marks,
  });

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

export async function deleteEc2DbCopy(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
): Promise<void> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) return;
  const container = copyContainerName(input.copyId);
  const mountDir = `${EC2_DB_COPY_MOUNT_BASE}/${sanitizeCopySlug(input.copyId)}`;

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
  readonly engine: "postgres" | "mysql" | "mongodb";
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

function pgExactCountSnippet(containerExpr: string, dbName: string, outPrefix: string): string {
  const dbQ = shellSingleQuote(dbName);
  return [
    `${outPrefix}_COUNTS="$(docker exec -i ${containerExpr} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${dbQ} -v ON_ERROR_STOP=1 -tAc "`,
    "DO \\$\\$ DECLARE r record; t int := 0; rows bigint := 0; c bigint; BEGIN",
    "  FOR r IN SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' LOOP",
    "    t := t + 1;",
    "    EXECUTE format('SELECT count(*) FROM %I.%I', r.table_schema, r.table_name) INTO c;",
    "    rows := rows + c;",
    "  END LOOP;",
    "  PERFORM set_config('opscrew.t', t::text, true);",
    "  PERFORM set_config('opscrew.r', rows::text, true);",
    "END \\$\\$;",
    `SELECT current_setting('opscrew.t') || ' ' || current_setting('opscrew.r');" | tail -n 1 | tr -s ' ')"`,
    `${outPrefix}_TABLES="$(printf '%s' "$${outPrefix}_COUNTS" | awk '{print $1}')"`,
    `${outPrefix}_ROWS="$(printf '%s' "$${outPrefix}_COUNTS" | awk '{print $2}')"`,
  ].join("\n");
}

function mysqlExactCountSnippet(
  containerExpr: string,
  cliBin: "mysql" | "mariadb",
  dbName: string,
  outPrefix: string,
): string {
  const safeDb = dbName.replace(/[^A-Za-z0-9_]/g, "");
  return [
    `${outPrefix}_TABLES=0`,
    `${outPrefix}_ROWS=0`,
    `while IFS= read -r _tbl; do`,
    `  [ -z "$_tbl" ] && continue`,
    `  ${outPrefix}_TABLES=$((${outPrefix}_TABLES + 1))`,
    `  _c="$(docker exec ${containerExpr} ${cliBin} --protocol=socket -u root -Nse "SELECT COUNT(*) FROM \\\`${safeDb}\\\`.\\\`$_tbl\\\`" | tr -d '[:space:]')"`,
    `  ${outPrefix}_ROWS=$((${outPrefix}_ROWS + \${_c:-0}))`,
    `done <<EOF_TBLS`,
    `$(docker exec ${containerExpr} ${cliBin} --protocol=socket -u root -Nse "SELECT table_name FROM information_schema.tables WHERE table_schema = '${safeDb}' AND table_type = 'BASE TABLE'")`,
    `EOF_TBLS`,
  ].join("\n");
}

function mongoExactCountSnippet(
  containerExpr: string,
  dbName: string,
  outPrefix: string,
  x509Auth: boolean,
): string {
  const authFlags = x509Auth
    ? "--tls --tlsCAFile /etc/opscrew-tls/ca.crt --tlsCertificateKeyFile /etc/opscrew-tls/admin.pem --tlsAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509"
    : "";
  const safeDb = dbName.replace(/[^A-Za-z0-9_]/g, "");
  return [
    `${outPrefix}_COUNTS="$(docker exec ${containerExpr} mongosh --quiet ${authFlags} --eval 'const d = db.getSiblingDB("${safeDb}"); const cols = d.getCollectionInfos({ type: "collection" }).map((c) => c.name).filter((n) => !n.startsWith("system.")); let rows = 0; for (const c of cols) rows += d.getCollection(c).countDocuments({}); print(cols.length + " " + rows);' | tail -n 1 | tr -s ' ')"`,
    `${outPrefix}_TABLES="$(printf '%s' "$${outPrefix}_COUNTS" | awk '{print $1}')"`,
    `${outPrefix}_ROWS="$(printf '%s' "$${outPrefix}_COUNTS" | awk '{print $2}')"`,
  ].join("\n");
}

export function buildEc2DbDataTaskScript(input: {
  readonly engine: "postgres" | "mysql" | "mongodb";
  readonly isMariaDb: boolean;
  readonly job: string;
  readonly dbName: string;
  readonly liveContainer?: string;
  readonly copyId?: string;
  readonly copyContainer?: string;
  readonly targetIsCopy?: boolean;
}): string {
  const { engine, isMariaDb, job, dbName } = input;
  const liveContainer = input.liveContainer ?? EC2_DB_CONTAINER_NAME;
  const liveQ = shellSingleQuote(liveContainer);
  const safeDb = dbName.replace(/[^A-Za-z0-9_]/g, "");
  const cliBin: "mysql" | "mariadb" = isMariaDb ? "mariadb" : "mysql";
  const dumpBin = isMariaDb ? "mariadb-dump" : "mysqldump";

  const resolveExactCopy = (): string => {
    const filter =
      input.copyId !== undefined && input.copyId !== ""
        ? `docker ps -q --filter ${shellSingleQuote(`label=opscrew-copy=${input.copyId}`)}`
        : input.copyContainer !== undefined && input.copyContainer !== ""
          ? `docker ps -q --filter ${shellSingleQuote(`name=^/${input.copyContainer}$`)}`
          : undefined;
    if (filter === undefined) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `Refusing to run ${job} against a copy without an exact copy identifier (DATA_COPY_ID or DATA_COPY_INSTANCE).`,
      );
    }
    return [
      `COPY_CTR="$(${filter} | head -n 1)"`,
      `if [ -z "$COPY_CTR" ]; then echo "${DATA_TASK_MARK} failed reason=unreachable text=copy-container-missing"; exit 1; fi`,
    ].join("\n");
  };

  if (job === "look") {
    if (engine === "mongodb") {
      return [
        "set -euo pipefail",
        `BYTES="$(docker exec ${liveQ} mongosh --quiet --tls --tlsCAFile /etc/opscrew-tls/ca.crt --tlsCertificateKeyFile /etc/opscrew-tls/admin.pem --tlsAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509 --eval 'const s = db.getSiblingDB("${safeDb}").stats(1); print(Math.round((s.dataSize || 0) + (s.indexSize || 0)));' | tail -n 1 | tr -d '[:space:]')"`,
        `APP_STATE="$(docker exec ${liveQ} mongosh --quiet --tls --tlsCAFile /etc/opscrew-tls/ca.crt --tlsCertificateKeyFile /etc/opscrew-tls/admin.pem --tlsAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509 --eval 'const u = db.getSiblingDB("admin").getUser("opscrew"); print(u && Array.isArray(u.roles) && u.roles.length === 0 ? "out" : "in");' | tail -n 1 | tr -d '[:space:]')"`,
        `echo "${DATA_TASK_MARK} done at=none app=\${APP_STATE:-in} back=no free=yes bytes=\${BYTES:-0}"`,
      ].join("\n");
    }
    return engine === "postgres"
      ? [
          "set -euo pipefail",
          `BYTES="$(docker exec ${liveQ} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -tAc "SELECT pg_database_size(current_database())" | tr -d '[:space:]')"`,
          `echo "${DATA_TASK_MARK} done at=none app=in back=yes free=yes bytes=\${BYTES:-0}"`,
        ].join("\n")
      : [
          "set -euo pipefail",
          `BYTES="$(docker exec ${liveQ} ${cliBin} --protocol=socket -u root -Nse "SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema = '${safeDb}'" | tr -d '[:space:]')"`,
          `echo "${DATA_TASK_MARK} done at=none app=in back=yes free=yes bytes=\${BYTES:-0}"`,
        ].join("\n");
  }

  if (job === "check") {
    const isCopyCheck =
      input.targetIsCopy === true ||
      (input.copyId !== undefined && input.copyId !== "") ||
      (input.copyContainer !== undefined && input.copyContainer !== "");
    const targetSetup = isCopyCheck
      ? `${resolveExactCopy()}\nTARGET="$COPY_CTR"`
      : `TARGET=${liveQ}`;
    const countSnippet =
      engine === "mongodb"
        ? mongoExactCountSnippet('"$TARGET"', dbName, "CHK", !isCopyCheck)
        : engine === "postgres"
          ? pgExactCountSnippet('"$TARGET"', dbName, "CHK")
          : mysqlExactCountSnippet('"$TARGET"', cliBin, dbName, "CHK");
    return [
      "set -euo pipefail",
      targetSetup,
      countSnippet,
      `echo "${DATA_TASK_MARK} count database=${dbName} tables=\${CHK_TABLES:-0} rows=\${CHK_ROWS:-0}"`,
      `echo "${DATA_TASK_MARK} done databases=1 tables=\${CHK_TABLES:-0} rows=\${CHK_ROWS:-0}"`,
    ].join("\n");
  }

  if (job === "copy") {
    const copySetup = resolveExactCopy();
    if (engine === "mongodb") {
      const unlockApp = `docker exec ${liveQ} mongosh --quiet --tls --tlsCAFile /etc/opscrew-tls/ca.crt --tlsCertificateKeyFile /etc/opscrew-tls/admin.pem --tlsAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509 --eval 'const a = db.getSiblingDB("admin"); if (a.getUser("opscrew")) { a.updateUser("opscrew", { roles: [{ role: "readWrite", db: "${safeDb}" }, { role: "dbAdmin", db: "${safeDb}" }] }); }' >/dev/null 2>&1 || true`;
      const lockApp = `docker exec ${liveQ} mongosh --quiet --tls --tlsCAFile /etc/opscrew-tls/ca.crt --tlsCertificateKeyFile /etc/opscrew-tls/admin.pem --tlsAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509 --eval 'const a = db.getSiblingDB("admin"); if (a.getUser("opscrew")) { a.updateUser("opscrew", { roles: [] }); }' >/dev/null 2>&1 || true`;
      return [
        "set -euo pipefail",
        copySetup,
        mongoExactCountSnippet('"$COPY_CTR"', dbName, "SRC", false),
        `echo "${DATA_TASK_MARK} count of=source tables=\${SRC_TABLES:-0} rows=\${SRC_ROWS:-0}"`,
        `trap '${unlockApp.replaceAll("'", `'\\''`)}' EXIT`,
        lockApp,
        `docker exec "$COPY_CTR" mongodump --db=${shellSingleQuote(safeDb)} --archive --quiet | docker exec -i ${liveQ} mongorestore --ssl --sslCAFile /etc/opscrew-tls/ca.crt --sslPEMKeyFile /etc/opscrew-tls/admin.pem --sslAllowInvalidHostnames --authenticationDatabase '$external' --authenticationMechanism MONGODB-X509 --drop --archive --quiet --nsInclude=${shellSingleQuote(`${safeDb}.*`)}`,
        unlockApp,
        "trap - EXIT",
        mongoExactCountSnippet(liveQ, dbName, "DST", true),
        `echo "${DATA_TASK_MARK} done tables=\${DST_TABLES:-0} rows=\${DST_ROWS:-0}"`,
      ].join("\n");
    }
    if (engine === "postgres") {
      return [
        "set -euo pipefail",
        copySetup,
        pgExactCountSnippet('"$COPY_CTR"', dbName, "SRC"),
        `echo "${DATA_TASK_MARK} count of=source tables=\${SRC_TABLES:-0} rows=\${SRC_ROWS:-0}"`,
        `docker exec -i ${liveQ} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -v ON_ERROR_STOP=1 <<'SQL'`,
        "DO $$",
        "BEGIN",
        `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${EC2_DB_POSTGRES_OWNER}') THEN`,
        `    CREATE ROLE ${EC2_DB_POSTGRES_OWNER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;`,
        "  END IF;",
        `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${EC2_DB_POSTGRES_RUNTIME}') THEN`,
        `    CREATE ROLE ${EC2_DB_POSTGRES_RUNTIME} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;`,
        "  END IF;",
        "END$$;",
        `ALTER DATABASE ${safeDb} OWNER TO ${EC2_DB_POSTGRES_OWNER};`,
        "DROP SCHEMA IF EXISTS public CASCADE;",
        "SQL",
        `docker exec "$COPY_CTR" pg_dump -U ${EC2_DB_POSTGRES_ADMIN} --no-owner --no-privileges --schema=public ${shellSingleQuote(dbName)} | docker exec -i ${liveQ} psql -U ${EC2_DB_POSTGRES_OWNER} -d ${shellSingleQuote(dbName)} -v ON_ERROR_STOP=1 >/dev/null`,
        `docker exec -i ${liveQ} psql -U ${EC2_DB_POSTGRES_ADMIN} -d ${shellSingleQuote(dbName)} -v ON_ERROR_STOP=1 <<'SQL'`,
        `CREATE SCHEMA IF NOT EXISTS public AUTHORIZATION ${EC2_DB_POSTGRES_OWNER};`,
        "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
        `GRANT USAGE ON SCHEMA public TO ${EC2_DB_POSTGRES_RUNTIME};`,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${EC2_DB_POSTGRES_RUNTIME};`,
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${EC2_DB_POSTGRES_RUNTIME};`,
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${EC2_DB_POSTGRES_OWNER} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${EC2_DB_POSTGRES_RUNTIME};`,
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${EC2_DB_POSTGRES_OWNER} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${EC2_DB_POSTGRES_RUNTIME};`,
        "SQL",
        pgExactCountSnippet(liveQ, dbName, "DST"),
        `echo "${DATA_TASK_MARK} done tables=\${DST_TABLES:-0} rows=\${DST_ROWS:-0}"`,
      ].join("\n");
    }

    return [
      "set -euo pipefail",
      copySetup,
      mysqlExactCountSnippet('"$COPY_CTR"', cliBin, dbName, "SRC"),
      `echo "${DATA_TASK_MARK} count of=source tables=\${SRC_TABLES:-0} rows=\${SRC_ROWS:-0}"`,
      `docker exec ${liveQ} ${cliBin} --protocol=socket -u root -e "DROP DATABASE IF EXISTS \\\`${safeDb}\\\`; CREATE DATABASE \\\`${safeDb}\\\`;"`,
      `docker exec "$COPY_CTR" ${dumpBin} --protocol=socket -u root --single-transaction ${shellSingleQuote(dbName)} | docker exec -i ${liveQ} ${cliBin} --protocol=socket -u root ${shellSingleQuote(dbName)}`,
      mysqlExactCountSnippet(liveQ, cliBin, dbName, "DST"),
      `echo "${DATA_TASK_MARK} done tables=\${DST_TABLES:-0} rows=\${DST_ROWS:-0}"`,
    ].join("\n");
  }

  if (job === "finish" || job === "open") return `echo "${DATA_TASK_MARK} done"`;
  if (job === "undo") return `echo "${DATA_TASK_MARK} done back=no"`;
  throw new AwsProviderError("INVALID_INPUT", `Unsupported ec2-ebs data job "${job}".`);
}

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
  const copyId = input.variables.DATA_COPY_ID;
  const parsedCopy =
    input.variables.DATA_COPY_INSTANCE !== undefined
      ? parseEc2DbInstanceId(input.variables.DATA_COPY_INSTANCE)
      : undefined;
  const targetIsCopy =
    input.variables.DATA_HOST === "127.0.0.1" ||
    input.variables.DATA_SOURCE_HOST === "127.0.0.1" ||
    copyId !== undefined ||
    parsedCopy?.isCopy === true;

  const script = buildEc2DbDataTaskScript({
    engine,
    isMariaDb,
    job,
    dbName,
    ...(copyId === undefined ? {} : { copyId }),
    ...(parsedCopy?.copyContainer === undefined ? {} : { copyContainer: parsedCopy.copyContainer }),
    targetIsCopy,
  });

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

export async function prepareEc2DbDestroy(
  tools: Ec2DbTools,
  input: ManagedCloudDatabase & {
    readonly deleteData?: boolean;
    readonly finalSnapshotId?: string;
  },
): Promise<ManagedCloudDatabaseDestroyResult> {
  const parsed = parseEc2DbInstanceId(input.instance);
  if (parsed === undefined) {
    if (input.deleteData !== true) {
      throw new AwsProviderError(
        "PHASE_PRECONDITION",
        `Could not determine the EC2+EBS database volume ID from "${input.instance}" to take the final snapshot before destroy. Stopping before deleting any resources.`,
        {
          hint: "Run `opscrew destroy --delete-data` if you intend to delete the database without a final snapshot.",
        },
      );
    }
    return {};
  }

  const warnings: string[] = [];
  const deletedSnapshots: string[] = [];
  let finalSnapshotId: string | undefined;
  let finalSnapshotMonthlyUsd: number | undefined;
  let stoppedInstanceId: string | undefined;

  const vol =
    input.deleteData === true
      ? await describeVolume(tools, input.region, parsed.volumeId).catch(() => undefined)
      : await describeVolume(tools, input.region, parsed.volumeId);
  const inst = await describeInstance(tools, input.region, parsed.instanceId).catch(
    () => undefined,
  );
  const existingSnapshots =
    vol === undefined
      ? []
      : await listEc2DbSnapshots(tools, {
          region: input.region,
          instance: input.instance,
          service: input.service,
        }).catch((): readonly ManagedCloudSnapshotEntry[] => []);

  if (input.deleteData === true) {
    for (const snap of existingSnapshots) {
      const outcome = await deleteEc2DbSnapshot(tools, {
        region: input.region,
        snapshotId: snap.id,
      }).catch(() => undefined);
      if (outcome === "deleted" || outcome === "already gone") {
        deletedSnapshots.push(snap.id);
      }
    }
  } else {
    if (vol === undefined) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `Could not read EBS volume ${parsed.volumeId} before destroy; refusing to continue without taking a final snapshot.`,
      );
    }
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
    await waitForSnapshotCompleted(tools, input.region, taken.id);
    finalSnapshotId = taken.id;
    finalSnapshotMonthlyUsd = regionalUsd(
      vol.sizeGb * AWS_EBS_SNAPSHOT_GB_MONTHLY_USD,
      input.region,
    );
    warnings.push(
      `Final EBS snapshot ${taken.id} completed before destroy (up to ~$${finalSnapshotMonthlyUsd.toFixed(2)}/mo at $0.05/GB-mo incremental until you delete it in EC2 Snapshots).`,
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
