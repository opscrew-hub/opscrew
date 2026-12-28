/**
 * Vendored Terraform/OpenTofu HCL renderer for Wave 1 EC2 + EBS container databases
 * (`ec2-ebs-postgres`, `ec2-ebs-mysql`, `ec2-ebs-mariadb`, Feature 114, D1).
 *
 * Non-negotiable invariants enforced here:
 * 1. Dedicated database machine has NO public IPv4 (`associate_public_ip_address = false`,
 *    `subnet_id = local.private_subnet_ids[0]`, zero `0.0.0.0/0` or `::/0` ingress rules).
 * 2. Data EBS volume is ALWAYS located and mounted by its EBS volume ID
 *    (`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<volIdWithoutDash>`) — NEVER `/dev/xvdf`,
 *    NEVER `UUID=`, NEVER `LABEL=` (a restore copy volume carries the live disk's UUID).
 * 3. A volume with an existing filesystem or signature is NEVER formatted again (`blkid` AND
 *    `wipefs --no-act` must both report empty before `mkfs.ext4`).
 * 4. A newer AMI or changed `user_data` NEVER replaces the database machine unasked
 *    (`lifecycle { ignore_changes = [ami, user_data] }`).
 * 5. Zero passwords or secrets appear in `user_data` or `.tfstate` (Constitution IV).
 */
import {
  type AwsEc2EbsDatabasePlacement,
  type AwsEc2EbsDatabaseService,
  isAwsGravitonInstanceType,
} from "@opscrew/plan-schema";
import { AWS_DATABASE_NAME, awsDatabaseDiskGb } from "../app-services";
import {
  EC2_DB_CONTAINER_NAME,
  EC2_DB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_DEFAULT_RETENTION_DAYS,
  EC2_DB_MOUNT_PATH,
  EC2_DB_POSTGRES_ADMIN,
  EC2_DB_ROOT_VOLUME_GB,
  EC2_DB_SPECS,
  ec2DbPlacementFor,
  ec2DbSpec,
} from "../ec2-db";
import { ec2Profile } from "./files";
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
 * formats it as ext4 ONLY when BOTH `blkid` and `wipefs --no-act` report no existing data,
 * persists the mount in `/etc/fstab` by that exact by-ID path (NEVER `UUID=` or `LABEL=`),
 * and mounts it at `mountPath`.
 */
export function renderEc2DbMountScript(input: {
  readonly volumeIdExpr: string;
  readonly mountPath?: string;
}): string {
  const mountPath = input.mountPath ?? EC2_DB_MOUNT_PATH;
  return [
    `VOLUME_ID=${input.volumeIdExpr}`,
    "VOL_ID_CLEAN=\"$(printf '%s' \"$VOLUME_ID\" | tr -d '-')\"",
    'DEV="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${VOL_ID_CLEAN}"',
    "WAIT_SECS=0",
    'while [ ! -b "$DEV" ] && [ "$WAIT_SECS" -lt 120 ]; do',
    "  sleep 2",
    "  WAIT_SECS=$((WAIT_SECS + 2))",
    "done",
    'if [ ! -b "$DEV" ]; then',
    '  echo "OpsCrew DB volume $VOLUME_ID did not appear at $DEV after 120s; stopping without formatting." >&2',
    "  exit 1",
    "fi",
    'BLKID_TYPE="$(blkid -o value -s TYPE "$DEV" 2>/dev/null || true)"',
    'WIPEFS_SIG="$(wipefs --no-act --output TYPE --noheadings "$DEV" 2>/dev/null | tr -d \'[:space:]\' || true)"',
    'if [ -z "$BLKID_TYPE" ] && [ -z "$WIPEFS_SIG" ]; then',
    '  mkfs.ext4 -F "$DEV"',
    'elif [ "$BLKID_TYPE" != "ext4" ]; then',
    '  echo "Refusing to format $DEV ($VOLUME_ID): existing filesystem or signature found (blkid=${BLKID_TYPE:-none}, wipefs=${WIPEFS_SIG:-none})." >&2',
    "  exit 1",
    "fi",
    `mkdir -p "${mountPath}"`,
    `FSTAB_LINE="$DEV ${mountPath} ext4 defaults,nofail 0 2"`,
    `if ! grep -Fqx "$FSTAB_LINE" /etc/fstab; then`,
    `  grep -Fv " ${mountPath} " /etc/fstab > /etc/fstab.opscrew || true`,
    "  printf '%s\\n' \"$FSTAB_LINE\" >> /etc/fstab.opscrew",
    "  mv /etc/fstab.opscrew /etc/fstab",
    "fi",
    `mountpoint -q "${mountPath}" || mount "${mountPath}"`,
  ].join("\n");
}

/**
 * Pure first-boot script for an EC2+EBS database machine (zero secrets or passwords anywhere).
 * Both database data files and WAL/redo logs live under `/var/lib/opscrew-db/data` on the single
 * dedicated EBS volume so EBS snapshots remain crash-consistent.
 */
export function renderEc2DbUserData(input: {
  readonly service: AwsEc2EbsDatabaseService;
  readonly volumeIdExpr: string;
  readonly requireTls: boolean;
}): string {
  const spec = EC2_DB_SPECS[input.service];
  const mountScript = renderEc2DbMountScript({
    volumeIdExpr: input.volumeIdExpr,
    mountPath: EC2_DB_MOUNT_PATH,
  });

  const tlsSetup = [
    `mkdir -p "${EC2_DB_MOUNT_PATH}/data" "${EC2_DB_MOUNT_PATH}/tls"`,
    `if [ ! -f "${EC2_DB_MOUNT_PATH}/tls/server.crt" ] || [ ! -f "${EC2_DB_MOUNT_PATH}/tls/server.key" ]; then`,
    `  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=opscrew-db" -keyout "${EC2_DB_MOUNT_PATH}/tls/server.key" -out "${EC2_DB_MOUNT_PATH}/tls/server.crt"`,
    `  chmod 600 "${EC2_DB_MOUNT_PATH}/tls/server.key"`,
    `  chmod 644 "${EC2_DB_MOUNT_PATH}/tls/server.crt"`,
    "fi",
  ].join("\n");

  const bootstrapSecret = [
    `BOOTSTRAP_FILE="${EC2_DB_MOUNT_PATH}/.bootstrap"`,
    'if [ ! -f "$BOOTSTRAP_FILE" ] && [ ! -f "' + EC2_DB_MOUNT_PATH + '/.initialized" ]; then',
    "  umask 077",
    '  openssl rand -hex 24 > "$BOOTSTRAP_FILE"',
    '  chmod 600 "$BOOTSTRAP_FILE"',
    "fi",
  ].join("\n");

  const runContainer =
    spec.engine === "postgres"
      ? [
          `mkdir -p "${EC2_DB_MOUNT_PATH}/data/pgdata"`,
          `chown -R 70:70 "${EC2_DB_MOUNT_PATH}/data" "${EC2_DB_MOUNT_PATH}/tls"`,
          `if ! docker inspect "${EC2_DB_CONTAINER_NAME}" >/dev/null 2>&1; then`,
          `  docker run -d --name "${EC2_DB_CONTAINER_NAME}" --restart unless-stopped \\`,
          `    -p "${spec.port}:${spec.port}" \\`,
          `    -e "POSTGRES_USER=${EC2_DB_POSTGRES_ADMIN}" \\`,
          `    -e "POSTGRES_DB=${AWS_DATABASE_NAME}" \\`,
          `    -e "PGDATA=/var/lib/postgresql/data/pgdata" \\`,
          `    -e "POSTGRES_PASSWORD_FILE=/run/opscrew-bootstrap" \\`,
          `    -v "${EC2_DB_MOUNT_PATH}/data:/var/lib/postgresql/data" \\`,
          `    -v "${EC2_DB_MOUNT_PATH}/tls:/etc/opscrew-tls:ro" \\`,
          `    -v "${EC2_DB_MOUNT_PATH}/.bootstrap:/run/opscrew-bootstrap:ro" \\`,
          `    "${spec.image}" \\`,
          `    -c ssl=on \\`,
          `    -c ssl_cert_file=/etc/opscrew-tls/server.crt \\`,
          `    -c ssl_key_file=/etc/opscrew-tls/server.key`,
          "fi",
        ].join("\n")
      : spec.isMariaDb
        ? [
            `mkdir -p "${EC2_DB_MOUNT_PATH}/data/mysql"`,
            `if ! docker inspect "${EC2_DB_CONTAINER_NAME}" >/dev/null 2>&1; then`,
            `  docker run -d --name "${EC2_DB_CONTAINER_NAME}" --restart unless-stopped \\`,
            `    -p "${spec.port}:${spec.port}" \\`,
            `    -e "MARIADB_DATABASE=${AWS_DATABASE_NAME}" \\`,
            `    -e "MARIADB_USER=opscrew" \\`,
            `    -e "MARIADB_ROOT_PASSWORD_FILE=/run/opscrew-bootstrap" \\`,
            `    -e "MARIADB_PASSWORD_FILE=/run/opscrew-bootstrap" \\`,
            `    -v "${EC2_DB_MOUNT_PATH}/data/mysql:/var/lib/mysql" \\`,
            `    -v "${EC2_DB_MOUNT_PATH}/tls:/etc/opscrew-tls:ro" \\`,
            `    -v "${EC2_DB_MOUNT_PATH}/.bootstrap:/run/opscrew-bootstrap:ro" \\`,
            `    "${spec.image}" \\`,
            `    --ssl-cert=/etc/opscrew-tls/server.crt \\`,
            `    --ssl-key=/etc/opscrew-tls/server.key${input.requireTls ? " \\\n    --require-secure-transport=ON" : ""}`,
            "fi",
          ].join("\n")
        : [
            `mkdir -p "${EC2_DB_MOUNT_PATH}/data/mysql"`,
            `if ! docker inspect "${EC2_DB_CONTAINER_NAME}" >/dev/null 2>&1; then`,
            `  docker run -d --name "${EC2_DB_CONTAINER_NAME}" --restart unless-stopped \\`,
            `    -p "${spec.port}:${spec.port}" \\`,
            `    -e "MYSQL_DATABASE=${AWS_DATABASE_NAME}" \\`,
            `    -e "MYSQL_USER=opscrew" \\`,
            `    -e "MYSQL_ROOT_PASSWORD_FILE=/run/opscrew-bootstrap" \\`,
            `    -e "MYSQL_PASSWORD_FILE=/run/opscrew-bootstrap" \\`,
            `    -v "${EC2_DB_MOUNT_PATH}/data/mysql:/var/lib/mysql" \\`,
            `    -v "${EC2_DB_MOUNT_PATH}/tls:/etc/opscrew-tls:ro" \\`,
            `    -v "${EC2_DB_MOUNT_PATH}/.bootstrap:/run/opscrew-bootstrap:ro" \\`,
            `    "${spec.image}" \\`,
            `    --ssl-cert=/etc/opscrew-tls/server.crt \\`,
            `    --ssl-key=/etc/opscrew-tls/server.key${input.requireTls ? " \\\n    --require-secure-transport=ON" : ""}`,
            "fi",
          ].join("\n");

  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    "# Ensure Docker and OpenSSL are installed (Ubuntu 24.04).",
    "if ! command -v docker >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -y",
    "  apt-get install -y docker.io openssl",
    "  systemctl enable --now docker",
    "fi",
    "",
    "# Mount the dedicated encrypted EBS data volume by its NVMe by-ID path (never UUID or /dev/xvdf).",
    mountScript,
    "",
    "# Single-volume data + WAL/redo layout with generated TLS certificate and zero-secret bootstrap.",
    tlsSetup,
    bootstrapSecret,
    runContainer,
    `touch "${EC2_DB_MOUNT_PATH}/.initialized"`,
  ].join("\n");
}

/** Whether `target` uses a co-located EC2+EBS database on `ec2-compose` that needs an IAM profile on `aws_instance.app`. */
export function ec2ComposeNeedsDbProfile(target: RenderAwsHclContext["target"]): boolean {
  const spec = ec2DbSpec(target.components.database?.service);
  if (spec === undefined) return false;
  return ec2DbPlacementFor(target) === "colocated" && ec2Profile(target) === undefined;
}

/** Renders `database.tf` for a Wave 1 EC2+EBS container database (`colocated` or `dedicated`). */
export function renderEc2DbTf(ctx: RenderAwsHclContext): string | undefined {
  const db = ctx.target.components.database;
  const spec = ec2DbSpec(db?.service);
  if (db === undefined || spec === undefined) return undefined;

  const placement: AwsEc2EbsDatabasePlacement =
    (db.config.placement === "colocated" || db.config.placement === "dedicated"
      ? db.config.placement
      : ec2DbPlacementFor(ctx.target)) ?? "dedicated";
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

    target_tags = {
      OpsCrewApp      = var.app_name
      OpsCrewEnv      = var.environment
      OpsCrewDbVolume = "true"
    }
  }
}
`
    : "";

  const dbAdminPolicyFor = (roleResourceName: string) => `
resource "aws_iam_role_policy_attachment" "db_ssm" {
  role       = aws_iam_role.${roleResourceName}.name
  policy_arn = "arn:\${local.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "db_admin" {
  name = "opscrew-\${var.app_name}-\${var.environment}-db-admin"
  role = aws_iam_role.${roleResourceName}.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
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

  if (placement === "colocated") {
    const existingProfile = ec2Profile(ctx.target);
    const roleResourceName = existingProfile ?? "db";
    const ownRoleTf =
      existingProfile !== undefined
        ? ""
        : `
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
`;

    return `# Co-located EC2 + EBS container database (${spec.engineLabel}): separate encrypted gp3 data volume
# attached to the ec2-compose host ($0 extra EC2, $0 VPC endpoints, $0 extra public IPv4).
# Both data files and WAL/redo logs reside on this volume, mounted by NVMe by-ID path (never UUID).
${ownRoleTf}${dbAdminPolicyFor(roleResourceName)}
resource "aws_ebs_volume" "db" {
  availability_zone = aws_instance.app.availability_zone
  size              = ${storageGb}
  type              = "gp3"
  encrypted         = ${encrypted}

  tags = {
    Name            = "opscrew-\${var.app_name}-\${var.environment}-db-data"
    OpsCrewApp      = var.app_name
    OpsCrewEnv      = var.environment
    OpsCrewRole     = "database"
    OpsCrewDbVolume = "true"
  }

  lifecycle {
    ignore_changes = [size]
  }
}

resource "aws_volume_attachment" "db" {
  device_name                    = "/dev/xvdf"
  volume_id                      = aws_ebs_volume.db.id
  instance_id                    = aws_instance.app.id
  stop_instance_before_detaching = true
}
${dlmTf}`;
  }

  // Dedicated private EC2 + EBS database host behind existing NAT Gateway (no public IPv4!).
  const instanceType = hclString(
    typeof db.config.instanceType === "string"
      ? db.config.instanceType
      : EC2_DB_DEFAULT_INSTANCE_TYPE,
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
# - Separate encrypted gp3 EBS data volume mounted by NVMe by-ID path (never UUID), never reformatted if data exists.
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
${dbAdminPolicyFor("db")}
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
  }

  lifecycle {
    ignore_changes = [size]
  }
}

resource "aws_instance" "db" {
  ami                         = data.aws_ssm_parameter.ubuntu_db.value
  instance_type               = "${instanceType}"
  subnet_id                   = local.private_subnet_ids[0]
  vpc_security_group_ids      = [aws_security_group.db.id]
  associate_public_ip_address = false
  iam_instance_profile        = aws_iam_instance_profile.db.name

  # Zero secrets in user_data (Constitution IV); ephemeral local bootstrap replaced out-of-band after apply.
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
    Name          = "opscrew-\${var.app_name}-\${var.environment}-db"
    OpsCrewApp    = var.app_name
    OpsCrewEnv    = var.environment
    OpsCrewRole   = "database"
    OpsCrewDbHost = "true"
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
${dlmTf}`;
}
