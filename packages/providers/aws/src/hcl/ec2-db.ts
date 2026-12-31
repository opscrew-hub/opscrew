/**
 * Vendored Terraform/OpenTofu HCL renderer for Wave 1 dedicated private EC2 + EBS container
 * databases (`ec2-ebs-postgres`, `ec2-ebs-mysql`, `ec2-ebs-mariadb`, Feature 114, D1).
 *
 * Non-negotiable invariants enforced here:
 * 1. Dedicated database machine has NO public IPv4 (`associate_public_ip_address = false`,
 *    `subnet_id = local.private_subnet_ids[0]`, zero `0.0.0.0/0` or `::/0` ingress rules).
 * 2. Data EBS volume is ALWAYS located and mounted by its EBS volume ID
 *    (`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<volIdWithoutDash>`) — NEVER `/dev/xvdf`,
 *    NEVER `UUID=`, NEVER `LABEL=` (a restore copy volume carries the live disk's UUID).
 * 3. A volume with an existing filesystem or signature is NEVER formatted again: `mkfs.ext4`
 *    runs ONLY when `blkid -p` exits with code 2 (unambiguously empty) AND `wipefs --no-act`
 *    exits 0 with empty output (L1). Any read/probe error stops without formatting.
 * 4. A newer AMI or changed `user_data` NEVER replaces the database machine unasked
 *    (`lifecycle { ignore_changes = [ami, user_data] }`).
 * 5. Zero passwords or secrets appear in `user_data` or `.tfstate` (Constitution IV).
 * 6. Least-privilege inline IAM policy for SSM agent channel + exact single-ARN `ssm:GetParameter`
 *    (never `AmazonSSMManagedInstanceCore`, B9).
 * 7. Separate release execution role + release DB owner secret for `ec2-ebs-postgres` when
 *    `app.releaseCommand` is configured (ADR 0037, B8).
 */
import { type AwsEc2EbsDatabaseService, isAwsGravitonInstanceType } from "@opscrew/plan-schema";
import {
  awsAppSecrets,
  hclReleaseSecretsReadStatement,
  isAwsDatabaseSecretName,
} from "../app-secrets";
import { AWS_DATABASE_NAME, awsDatabaseDiskGb } from "../app-services";
import { AwsProviderError } from "../connector";
import {
  EC2_DB_BACKUP_TAG,
  EC2_DB_CONTAINER_NAME,
  EC2_DB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_DEFAULT_RETENTION_DAYS,
  EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_MOUNT_PATH,
  EC2_DB_POSTGRES_ADMIN,
  EC2_DB_ROOT_VOLUME_GB,
  EC2_DB_SESSION,
  EC2_DB_SPECS,
  ec2DbPlacementFor,
  ec2DbSpec,
} from "../ec2-db";
import {
  MONGO_KERNEL_CHECK_SH,
  MONGO_NOT_READY,
  MONGO_RUN_OPTIONS,
  MONGO_SERVER_OPTIONS,
  MONGO_SETUP_FILE,
  MONGO_SETUP_JS,
  mongoFinishSetup,
  mongoReadyCheck,
} from "../ec2-mongo";
import { hclString, type RenderAwsHclContext } from "./index";

/** Escapes bash `${...}` and `%{...}` sequences for an HCL template heredoc. */
function escapeHclTemplate(raw: string): string {
  return raw.replace(/\$\{/g, () => "$${").replace(/%\{/g, () => "%%{");
}

/** Ephemeral SSM Parameter Store name used strictly during out-of-band password set/rotate. */
export function ec2DbPasswordParamName(appName: string, environment: string): string {
  return `/opscrew-db/${appName}/${environment}/password`;
}

/**
 * Pure bash snippet that locates an attached EBS volume strictly by its NVMe by-ID path,
 * formats it as ext4 ONLY when `blkid -p` exits with status 2 (empty) AND `wipefs --no-act`
 * exits with status 0 and prints nothing (L1 — any probe/read error stops without formatting),
 * persists the mount in `/etc/fstab` by that exact by-ID path (NEVER `UUID=` or `LABEL=`),
 * mounts it at `mountPath`, and grows an enlarged ext4 filesystem online (`resize2fs`, L4).
 */
export function renderEc2DbMountScript(input: {
  readonly volumeIdExpr: string;
  readonly mountPath?: string;
}): string {
  const mountPath = input.mountPath ?? EC2_DB_MOUNT_PATH;
  return [
    `VOLUME_ID=${input.volumeIdExpr}`,
    "VOL_ID_CLEAN=\"$(printf '%s' \"$VOLUME_ID\" | tr -d '-')\"",
    'BY_ID_DIR="${EC2_DB_BY_ID_DIR:-/dev/disk/by-id}"',
    'FSTAB_FILE="${EC2_DB_FSTAB_FILE:-/etc/fstab}"',
    'WAIT_MAX_SECS="${EC2_DB_WAIT_MAX_SECS:-120}"',
    'DEV="${BY_ID_DIR}/nvme-Amazon_Elastic_Block_Store_${VOL_ID_CLEAN}"',
    "WAIT_SECS=0",
    'while [ ! -e "$DEV" ] && [ "$WAIT_SECS" -lt "$WAIT_MAX_SECS" ]; do',
    "  sleep 2",
    "  WAIT_SECS=$((WAIT_SECS + 2))",
    "done",
    'if [ ! -e "$DEV" ]; then',
    '  echo "OpsCrew DB volume $VOLUME_ID did not appear at $DEV after ${WAIT_MAX_SECS}s; stopping without formatting." >&2',
    "  exit 1",
    "fi",
    "BLKID_RC=0",
    'BLKID_TYPE="$(blkid -p -o value -s TYPE "$DEV" 2>/dev/null)" || BLKID_RC=$?',
    'if [ "$BLKID_RC" -eq 2 ]; then',
    "  WIPEFS_RC=0",
    '  WIPEFS_SIG="$(wipefs --no-act --output TYPE --noheadings "$DEV" 2>/dev/null | tr -d \'[:space:]\')" || WIPEFS_RC=$?',
    '  if [ "$WIPEFS_RC" -ne 0 ]; then',
    '    echo "Refusing to format $DEV ($VOLUME_ID): wipefs failed with exit code $WIPEFS_RC." >&2',
    "    exit 1",
    "  fi",
    '  if [ -z "$WIPEFS_SIG" ]; then',
    '    mkfs.ext4 -F "$DEV"',
    "  else",
    '    echo "Refusing to format $DEV ($VOLUME_ID): existing disk signature found (${WIPEFS_SIG})." >&2',
    "    exit 1",
    "  fi",
    'elif [ "$BLKID_RC" -eq 0 ] && [ "$BLKID_TYPE" = "ext4" ]; then',
    "  :",
    "else",
    '  echo "Refusing to format $DEV ($VOLUME_ID): existing filesystem or probe error (blkid rc=${BLKID_RC}, type=${BLKID_TYPE:-none})." >&2',
    "  exit 1",
    "fi",
    `mkdir -p "${mountPath}"`,
    `FSTAB_LINE="$DEV ${mountPath} ext4 defaults,nofail 0 2"`,
    'if ! grep -Fqx "$FSTAB_LINE" "$FSTAB_FILE" 2>/dev/null; then',
    `  grep -Fv " ${mountPath} " "$FSTAB_FILE" > "${"${FSTAB_FILE}"}.opscrew" 2>/dev/null || true`,
    '  printf \'%s\\n\' "$FSTAB_LINE" >> "${FSTAB_FILE}.opscrew"',
    '  mv "${FSTAB_FILE}.opscrew" "$FSTAB_FILE"',
    "fi",
    `mountpoint -q "${mountPath}" || mount "${mountPath}"`,
    'if command -v resize2fs >/dev/null 2>&1; then resize2fs "$DEV" >/dev/null 2>&1 || true; fi',
  ].join("\n");
}

/**
 * Pure bash snippet that prepares TLS certificates, the ephemeral `.bootstrap` file (truncated to
 * empty once initialized so container restarts keep a valid bind mount with zero secrets on disk,
 * B5), MySQL/MariaDB local socket root auth init SQL (B3), and starts the pinned DB container.
 */
export function renderEc2DbContainerStartScript(input: {
  readonly service: AwsEc2EbsDatabaseService;
  readonly requireTls: boolean;
  readonly mountPath?: string;
  readonly containerName?: string;
  readonly hostPort?: number;
  readonly bindHost?: string;
}): string {
  const spec = EC2_DB_SPECS[input.service];
  const mountPath = input.mountPath ?? EC2_DB_MOUNT_PATH;
  const containerName = input.containerName ?? EC2_DB_CONTAINER_NAME;
  const hostPort = input.hostPort ?? spec.port;
  const portBind =
    input.bindHost === undefined
      ? `${hostPort}:${spec.port}`
      : `${input.bindHost}:${hostPort}:${spec.port}`;

  const tlsSetup = [
    `mkdir -p "${mountPath}/data" "${mountPath}/tls" "${mountPath}/init"`,
    `if [ ! -f "${mountPath}/tls/server.crt" ] || [ ! -f "${mountPath}/tls/server.key" ]; then`,
    `  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=opscrew-db" -keyout "${mountPath}/tls/server.key" -out "${mountPath}/tls/server.crt"`,
    `  chmod 600 "${mountPath}/tls/server.key"`,
    `  chmod 644 "${mountPath}/tls/server.crt"`,
    "fi",
  ].join("\n");

  const bootstrapSecret =
    spec.engine === "mongodb"
      ? ""
      : [
          `BOOTSTRAP_FILE="${mountPath}/.bootstrap"`,
          `if [ ! -f "$BOOTSTRAP_FILE" ] && [ ! -f "${mountPath}/.initialized" ]; then`,
          "  umask 077",
          '  openssl rand -hex 24 > "$BOOTSTRAP_FILE"',
          '  chmod 600 "$BOOTSTRAP_FILE"',
          'elif [ ! -f "$BOOTSTRAP_FILE" ]; then',
          "  umask 077",
          '  : > "$BOOTSTRAP_FILE"',
          '  chmod 600 "$BOOTSTRAP_FILE"',
          "fi",
        ].join("\n");

  const initSqlSetup =
    spec.engine === "postgres" || spec.engine === "mongodb"
      ? ""
      : spec.isMariaDb
        ? [
            `cat > "${mountPath}/init/01-opscrew-socket.sql" <<'EOSQL'`,
            "ALTER USER 'root'@'localhost' IDENTIFIED VIA unix_socket;",
            "DROP USER IF EXISTS 'root'@'%';",
            "FLUSH PRIVILEGES;",
            "EOSQL",
            `chmod 644 "${mountPath}/init/01-opscrew-socket.sql"`,
          ].join("\n")
        : [
            `cat > "${mountPath}/init/01-opscrew-socket.sql" <<'EOSQL'`,
            "INSTALL PLUGIN auth_socket SONAME 'auth_socket.so';",
            "ALTER USER 'root'@'localhost' IDENTIFIED WITH auth_socket;",
            "DROP USER IF EXISTS 'root'@'%';",
            "FLUSH PRIVILEGES;",
            "EOSQL",
            `chmod 644 "${mountPath}/init/01-opscrew-socket.sql"`,
          ].join("\n");

  // The servers of MySQL, MariaDB and MongoDB read their certificates as the images' own user.
  const ownCertificates = `chown -R 999:999 "${mountPath}/tls"`;

  const runContainer =
    spec.engine === "mongodb"
      ? [
          `mkdir -p "${mountPath}/data/db"`,
          `if [ ! -f "${mountPath}/tls/ca.crt" ] || [ ! -f "${mountPath}/tls/admin.pem" ]; then`,
          `  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=opscrew-db-ca" -keyout "${mountPath}/tls/ca.key" -out "${mountPath}/tls/ca.crt"`,
          `  openssl req -newkey rsa:2048 -nodes -subj "/CN=opscrew-db" -keyout "${mountPath}/tls/srv.key" -out "${mountPath}/tls/srv.csr"`,
          `  openssl x509 -req -in "${mountPath}/tls/srv.csr" -CA "${mountPath}/tls/ca.crt" -CAkey "${mountPath}/tls/ca.key" -CAcreateserial -days 3650 -out "${mountPath}/tls/srv.crt"`,
          `  cat "${mountPath}/tls/srv.crt" "${mountPath}/tls/srv.key" > "${mountPath}/tls/server.pem"`,
          `  openssl req -newkey rsa:2048 -nodes -subj "/CN=opscrew-local-admin" -keyout "${mountPath}/tls/adm.key" -out "${mountPath}/tls/adm.csr"`,
          `  openssl x509 -req -in "${mountPath}/tls/adm.csr" -CA "${mountPath}/tls/ca.crt" -CAkey "${mountPath}/tls/ca.key" -CAcreateserial -days 3650 -out "${mountPath}/tls/adm.crt"`,
          `  cat "${mountPath}/tls/adm.crt" "${mountPath}/tls/adm.key" > "${mountPath}/tls/admin.pem"`,
          `  rm -f "${mountPath}/tls/srv.csr" "${mountPath}/tls/adm.csr" "${mountPath}/tls/ca.key" "${mountPath}/tls/srv.key" "${mountPath}/tls/adm.key"`,
          `  chmod 600 "${mountPath}/tls/server.pem" "${mountPath}/tls/admin.pem"`,
          `  chmod 644 "${mountPath}/tls/ca.crt"`,
          "fi",
          `if [ ! -s "${mountPath}/tls/keyfile" ]; then (umask 077 && openssl rand -base64 756 > "${mountPath}/tls/keyfile"); fi`,
          `chmod 400 "${mountPath}/tls/keyfile"`,
          `cat > "${mountPath}/init/01-local-admin.js" <<'EOJS'`,
          MONGO_SETUP_JS,
          "EOJS",
          `chmod 644 "${mountPath}/init/01-local-admin.js"`,
          ownCertificates,
          `chown -R 999:999 "${mountPath}/data"`,
          `if ! docker inspect "${containerName}" >/dev/null 2>&1; then`,
          `  docker run -d --name "${containerName}" --restart unless-stopped \\`,
          `    -p "${portBind}" \\`,
          `    ${MONGO_RUN_OPTIONS} \\`,
          `    -e "MONGO_INITDB_DATABASE=${AWS_DATABASE_NAME}" \\`,
          `    -v "${mountPath}/data/db:/data/db" \\`,
          `    -v "${mountPath}/tls:/etc/opscrew-tls:ro" \\`,
          `    -v "${mountPath}/init/01-local-admin.js:${MONGO_SETUP_FILE}:ro" \\`,
          `    "${spec.image}" \\`,
          `    --auth --bind_ip_all --tlsMode ${input.requireTls ? "requireTLS" : "preferTLS"} \\`,
          "    --tlsCertificateKeyFile /etc/opscrew-tls/server.pem \\",
          "    --tlsCAFile /etc/opscrew-tls/ca.crt \\",
          "    --tlsAllowConnectionsWithoutCertificates \\",
          `    ${MONGO_SERVER_OPTIONS}`,
          `else docker start "${containerName}" >/dev/null; fi`,
          "READY=0",
          "for _i in $(seq 1 90); do",
          `  if ${mongoReadyCheck(`"${containerName}"`)}; then READY=1; break; fi`,
          `  ${mongoFinishSetup(`"${containerName}"`)} || sleep 2`,
          "done",
          `if [ "$READY" -ne 1 ]; then echo "The database did not become ready. ${MONGO_NOT_READY}" >&2; exit 1; fi`,
        ].join("\n")
      : spec.engine === "postgres"
        ? [
            `mkdir -p "${mountPath}/data/pgdata"`,
            `chown -R 70:70 "${mountPath}/data" "${mountPath}/tls" 2>/dev/null || true`,
            `if ! docker inspect "${containerName}" >/dev/null 2>&1; then`,
            `  docker run -d --name "${containerName}" --restart unless-stopped \\`,
            `    -p "${portBind}" \\`,
            `    -e "POSTGRES_USER=${EC2_DB_POSTGRES_ADMIN}" \\`,
            `    -e "POSTGRES_DB=${AWS_DATABASE_NAME}" \\`,
            `    -e "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust" \\`,
            `    -e "PGDATA=/var/lib/postgresql/data/pgdata" \\`,
            `    -e "POSTGRES_PASSWORD_FILE=/run/opscrew-bootstrap" \\`,
            `    -v "${mountPath}/data:/var/lib/postgresql/data" \\`,
            `    -v "${mountPath}/tls:/etc/opscrew-tls:ro" \\`,
            `    -v "${mountPath}/.bootstrap:/run/opscrew-bootstrap:ro" \\`,
            `    --entrypoint sh \\`,
            `    "${spec.image}" \\`,
            `    -c 'mkdir -p /tmp/opscrew-tls && cp /etc/opscrew-tls/server.crt /etc/opscrew-tls/server.key /tmp/opscrew-tls/ && chown postgres:postgres /tmp/opscrew-tls/server.crt /tmp/opscrew-tls/server.key && chmod 600 /tmp/opscrew-tls/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/opscrew-tls/server.crt -c ssl_key_file=/tmp/opscrew-tls/server.key'`,
            "fi",
            "READY=0",
            "for _i in $(seq 1 90); do",
            `  if docker exec "${containerName}" pg_isready -h 127.0.0.1 -p 5432 -U "${EC2_DB_POSTGRES_ADMIN}" -d "${AWS_DATABASE_NAME}" >/dev/null 2>&1 && docker exec ${EC2_DB_SESSION} "${containerName}" psql -U "${EC2_DB_POSTGRES_ADMIN}" -d "${AWS_DATABASE_NAME}" -tAc "SELECT 1" >/dev/null 2>&1; then READY=1; break; fi`,
            "  sleep 2",
            "done",
            'if [ "$READY" -ne 1 ]; then echo "Database container did not become ready." >&2; exit 1; fi',
          ].join("\n")
        : spec.isMariaDb
          ? [
              `mkdir -p "${mountPath}/data/mysql"`,
              ownCertificates,
              `if ! docker inspect "${containerName}" >/dev/null 2>&1; then`,
              `  docker run -d --name "${containerName}" --restart unless-stopped \\`,
              `    -p "${portBind}" \\`,
              `    -e "MARIADB_DATABASE=${AWS_DATABASE_NAME}" \\`,
              '    -e "MARIADB_USER=opscrew" \\',
              '    -e "MARIADB_ROOT_PASSWORD_FILE=/run/opscrew-bootstrap" \\',
              '    -e "MARIADB_PASSWORD_FILE=/run/opscrew-bootstrap" \\',
              `    -v "${mountPath}/data/mysql:/var/lib/mysql" \\`,
              `    -v "${mountPath}/tls:/etc/opscrew-tls:ro" \\`,
              `    -v "${mountPath}/init/01-opscrew-socket.sql:/docker-entrypoint-initdb.d/01-opscrew-socket.sql:ro" \\`,
              `    -v "${mountPath}/.bootstrap:/run/opscrew-bootstrap:ro" \\`,
              `    "${spec.image}" \\`,
              "    --ssl-cert=/etc/opscrew-tls/server.crt \\",
              `    --ssl-key=/etc/opscrew-tls/server.key${input.requireTls ? " \\\n    --require-secure-transport=ON" : ""}`,
              "fi",
              "READY=0",
              "for _i in $(seq 1 90); do",
              `  if [ "$(docker exec "${containerName}" mariadb --protocol=socket -u root -Nse "SELECT @@skip_networking" 2>/dev/null | tr -d '[:space:]')" = "0" ]; then READY=1; break; fi`,
              "  sleep 2",
              "done",
              'if [ "$READY" -ne 1 ]; then echo "Database container did not become ready." >&2; exit 1; fi',
            ].join("\n")
          : [
              `mkdir -p "${mountPath}/data/mysql"`,
              ownCertificates,
              `if ! docker inspect "${containerName}" >/dev/null 2>&1; then`,
              `  docker run -d --name "${containerName}" --restart unless-stopped \\`,
              `    -p "${portBind}" \\`,
              `    -e "MYSQL_DATABASE=${AWS_DATABASE_NAME}" \\`,
              '    -e "MYSQL_USER=opscrew" \\',
              '    -e "MYSQL_ROOT_PASSWORD_FILE=/run/opscrew-bootstrap" \\',
              '    -e "MYSQL_PASSWORD_FILE=/run/opscrew-bootstrap" \\',
              `    -v "${mountPath}/data/mysql:/var/lib/mysql" \\`,
              `    -v "${mountPath}/tls:/etc/opscrew-tls:ro" \\`,
              `    -v "${mountPath}/init/01-opscrew-socket.sql:/docker-entrypoint-initdb.d/01-opscrew-socket.sql:ro" \\`,
              `    -v "${mountPath}/.bootstrap:/run/opscrew-bootstrap:ro" \\`,
              `    "${spec.image}" \\`,
              "    --ssl-cert=/etc/opscrew-tls/server.crt \\",
              `    --ssl-key=/etc/opscrew-tls/server.key${input.requireTls ? " \\\n    --require-secure-transport=ON" : ""}`,
              "fi",
              "READY=0",
              "for _i in $(seq 1 90); do",
              `  if [ "$(docker exec "${containerName}" mysql --protocol=socket -u root -Nse "SELECT @@skip_networking" 2>/dev/null | tr -d '[:space:]')" = "0" ]; then READY=1; break; fi`,
              "  sleep 2",
              "done",
              'if [ "$READY" -ne 1 ]; then echo "Database container did not become ready." >&2; exit 1; fi',
            ].join("\n");

  return [
    ...(spec.engine === "mongodb" ? [MONGO_KERNEL_CHECK_SH] : []),
    tlsSetup,
    ...(initSqlSetup === "" ? [] : [initSqlSetup]),
    ...(bootstrapSecret === "" ? [] : [bootstrapSecret]),
    runContainer,
    ...(spec.engine === "mongodb"
      ? []
      : [`umask 077 && : > "${mountPath}/.bootstrap" && chmod 600 "${mountPath}/.bootstrap"`]),
    `touch "${mountPath}/.initialized"`,
  ].join("\n");
}

/**
 * Pure first-boot script for a dedicated private EC2+EBS database machine (zero secrets anywhere).
 * Both database data files and WAL/redo logs live under `/var/lib/opscrew-db/data` on the single
 * dedicated EBS volume so EBS snapshots stay consistent.
 */
export function renderEc2DbUserData(input: {
  readonly service: AwsEc2EbsDatabaseService;
  readonly volumeIdExpr: string;
  readonly requireTls: boolean;
}): string {
  const mountScript = renderEc2DbMountScript({
    volumeIdExpr: input.volumeIdExpr,
    mountPath: EC2_DB_MOUNT_PATH,
  });
  const startScript = renderEc2DbContainerStartScript({
    service: input.service,
    requireTls: input.requireTls,
    mountPath: EC2_DB_MOUNT_PATH,
    containerName: EC2_DB_CONTAINER_NAME,
  });

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    "# Ensure Docker, OpenSSL, and Python 3 are installed (Ubuntu 24.04).",
    "if ! command -v docker >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -y",
    "  apt-get install -y docker.io openssl python3",
    "  systemctl enable --now docker",
    "fi",
    "",
    "# Mount the dedicated encrypted EBS data volume by its volume ID path (never UUID or /dev/xvdf).",
    mountScript,
    "",
    "# Single-volume data + WAL/redo layout with generated TLS certificate and zero-secret bootstrap.",
    startScript,
  ].join("\n");
}

/** Renders `database.tf` for a Wave 1 dedicated private EC2+EBS container database. */
export function renderEc2DbTf(ctx: RenderAwsHclContext): string | undefined {
  const db = ctx.target.components.database;
  const spec = ec2DbSpec(db?.service);
  if (db === undefined || spec === undefined) return undefined;

  const placement = ec2DbPlacementFor(ctx.target);
  if (placement !== "dedicated" || db.config.placement === "colocated") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `${spec.service} requires dedicated placement behind an existing NAT Gateway (co-located placement on ec2-compose is not supported yet).`,
    );
  }

  const storageGb = awsDatabaseDiskGb(ctx.target);
  const encrypted = ctx.target.guardrails.encryptionAtRest ? "true" : "false";
  const retentionRaw = db.config.backupRetentionDays;
  const retentionDays =
    typeof retentionRaw === "number" &&
    Number.isInteger(retentionRaw) &&
    retentionRaw >= 1 &&
    retentionRaw <= 1000
      ? retentionRaw
      : EC2_DB_DEFAULT_RETENTION_DAYS;
  const requireTls = db.config.requireTls !== false;
  const passwordParam = ec2DbPasswordParamName("$" + "{var.app_name}", "$" + "{var.environment}");

  const dlmTf = ctx.target.guardrails.automatedBackups
    ? `
# Automated daily EBS snapshots via Amazon Data Lifecycle Manager ($0 DLM fee; $0.05/GB-mo incremental).
resource "aws_iam_role" "dlm_db" {
  name = "opscrew-\${var.app_name}-\${var.environment}-dlm-db"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "dlm.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "dlm_db" {
  role       = aws_iam_role.dlm_db.name
  policy_arn = "arn:\${local.partition}:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "db" {
  description        = "Daily EBS snapshots for opscrew-\${var.app_name}-\${var.environment} database volume"
  execution_role_arn = aws_iam_role.dlm_db.arn
  state              = "ENABLED"

  policy_details {
    resource_types = ["VOLUME"]

    schedule {
      name = "Daily database snapshots"

      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["03:00"]
      }

      retain_rule {
        count = ${retentionDays}
      }

      tags_to_add = {
        OpsCrewSnapshot = "dlm"
        OpsCrewApp      = var.app_name
        OpsCrewEnv      = var.environment
        OpsCrewDbEngine = "${spec.service}"
      }

      copy_tags = true
    }

    # Every volume with any one of these tags is backed up, so only this database's own tag is here.
    target_tags = {
      ${EC2_DB_BACKUP_TAG} = "\${var.app_name}/\${var.environment}"
    }
  }
}
`
    : "";

  const dbAdminPolicyTf = `
resource "aws_iam_role_policy" "db_admin" {
  name = "opscrew-\${var.app_name}-\${var.environment}-db-admin"
  role = aws_iam_role.db.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "SsmAgentChannel"
        Effect = "Allow"
        Action = [
          "ssm:UpdateInstanceInformation",
          "ssmmessages:CreateControlChannel",
          "ssmmessages:CreateDataChannel",
          "ssmmessages:OpenControlChannel",
          "ssmmessages:OpenDataChannel",
          "ec2messages:AcknowledgeMessage",
          "ec2messages:DeleteMessage",
          "ec2messages:FailMessage",
          "ec2messages:GetEndpoint",
          "ec2messages:GetMessages",
          "ec2messages:SendReply"
        ]
        Resource = "*"
      },
      {
        Sid      = "ReadEphemeralDbPassword"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter${passwordParam}"
      }
    ]
  })
}
`;

  const secrets = awsAppSecrets(ctx.target, ctx.appName, ctx.environment, ctx.secretNames);
  const releaseDbNames = secrets.names.filter(isAwsDatabaseSecretName);
  const needsReleaseOwnerRole =
    spec.service === "ec2-ebs-postgres" && ctx.release !== undefined && releaseDbNames.length > 0;
  const releaseOwnerTf = !needsReleaseOwnerRole
    ? ""
    : `
${
  secrets.store === "secrets-manager"
    ? `# Separate Secrets Manager secret holding the database owner login for release migrations (never readable by web/worker tasks).
resource "aws_secretsmanager_secret" "release_db" {
  name        = "opscrew/\${var.app_name}/\${var.environment}/release-db"
  description = "Release command database owner login for opscrew-\${var.app_name}-\${var.environment} (populated out-of-band)."
}
`
    : ""
}# Dedicated ECS execution role for app.releaseCommand so only migrations can read the database owner login.
resource "aws_iam_role" "ecs_release_execution" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-release-exec"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ecs-tasks.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_release_execution" {
  role       = aws_iam_role.ecs_release_execution.name
  policy_arn = "arn:\${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "ecs_release_secrets" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-release-secrets"
  role = aws_iam_role.ecs_release_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
${hclReleaseSecretsReadStatement(secrets, releaseDbNames, "ReadReleaseAndAppSecrets")}
    ]
  })
}
`;

  const defaultInstanceType =
    spec.engine === "mongodb" ? EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE : EC2_DB_DEFAULT_INSTANCE_TYPE;
  const instanceType = hclString(
    typeof db.config.instanceType === "string" ? db.config.instanceType : defaultInstanceType,
  );
  const amiArch = isAwsGravitonInstanceType(instanceType) ? "arm64" : "amd64";
  const volumeIdPlaceholder = "__OPSCREW_AWS_EBS_VOLUME_DB_ID__";
  const userData = escapeHclTemplate(
    renderEc2DbUserData({
      service: spec.service,
      volumeIdExpr: `"${volumeIdPlaceholder}"`,
      requireTls,
    }),
  ).replace(volumeIdPlaceholder, "${aws_ebs_volume.db.id}");

  return `# Dedicated private EC2 + EBS container database (${spec.engineLabel}).
# - Private subnet only, associate_public_ip_address = false (never a public address).
# - Reached privately over the VPC from aws_security_group.app on port ${spec.port} only.
# - Administered via SSM Run Command over the existing NAT Gateway ($0 extra VPC endpoints).
# - Separate encrypted gp3 EBS data volume mounted by volume ID path (never UUID), never reformatted if data exists.
resource "aws_security_group" "db" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-db"
  description = "Private EC2+EBS database access from app security group only (zero public ingress)."
  vpc_id      = local.vpc_id

  ingress {
    description     = "Database port ${spec.port} from app compute security group only"
    from_port       = ${spec.port}
    to_port         = ${spec.port}
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }

  egress {
    description = "HTTP egress via existing NAT Gateway for regional Ubuntu EC2 package mirrors during first boot"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "HTTPS egress via existing NAT Gateway for SSM agent and pinned container image pull"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "db" {
  name = "opscrew-\${var.app_name}-\${var.environment}-db-host"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ec2.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "db" {
  name = "opscrew-\${var.app_name}-\${var.environment}-db-host"
  role = aws_iam_role.db.name
}
${dbAdminPolicyTf}
data "aws_ssm_parameter" "ubuntu_db" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/${amiArch}/hvm/ebs-gp3/ami-id"
}

data "aws_subnet" "db_private" {
  id = local.private_subnet_ids[0]
}

resource "aws_ebs_volume" "db" {
  availability_zone = data.aws_subnet.db_private.availability_zone
  size              = ${storageGb}
  type              = "gp3"
  encrypted         = ${encrypted}

  tags = {
    Name            = "opscrew-\${var.app_name}-\${var.environment}-db-data"
    OpsCrewApp      = var.app_name
    OpsCrewEnv      = var.environment
    OpsCrewRole     = "database"
    OpsCrewDbVolume = "true"
    ${EC2_DB_BACKUP_TAG}   = "\${var.app_name}/\${var.environment}"
    OpsCrewDbEngine = "${spec.service}"
  }
}

resource "aws_instance" "db" {
  ami                         = data.aws_ssm_parameter.ubuntu_db.value
  instance_type               = "${instanceType}"
  subnet_id                   = local.private_subnet_ids[0]
  vpc_security_group_ids      = [aws_security_group.db.id]
  associate_public_ip_address = false
  iam_instance_profile        = aws_iam_instance_profile.db.name

  # Zero secrets in user_data (Constitution IV); ephemeral local bootstrap truncated after first boot.
  user_data = <<-EOF
${userData}
EOF

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    encrypted   = true
    volume_type = "gp3"
    volume_size = ${EC2_DB_ROOT_VOLUME_GB}
  }

  tags = {
    Name            = "opscrew-\${var.app_name}-\${var.environment}-db"
    OpsCrewApp      = var.app_name
    OpsCrewEnv      = var.environment
    OpsCrewRole     = "database"
    OpsCrewDbHost   = "true"
    OpsCrewDbEngine = "${spec.service}"
  }

  lifecycle {
    # A newer Ubuntu AMI or changed user_data must never replace the database machine unasked.
    ignore_changes = [ami, user_data]
  }
}

resource "aws_volume_attachment" "db" {
  device_name                    = "/dev/xvdf"
  volume_id                      = aws_ebs_volume.db.id
  instance_id                    = aws_instance.db.id
  stop_instance_before_detaching = true
}
${dlmTf}${releaseOwnerTf}`;
}
