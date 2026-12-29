/**
 * The data task on AWS (feature 104, plan.md decision 1): one Fargate task that OpsCrew starts to
 * check, copy, dump or load the app's RDS database, and that ends by itself. It is the same for
 * every compute whose database OpsCrew makes, a server with Compose included: a server has no
 * identity of its own to read the login with, and its only way in is SSH.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { isAwsMongoDbAtlasService } from "@opscrew/plan-schema";
import { awsDatabaseDiskGb, awsDatabaseEngine } from "../app-services";
import { atlasConfig } from "../atlas";
import { awsBehindNat } from "../ecs-task";
import { hclString, type RenderAwsHclContext } from "./index";

/** The one prefix of the task's bucket that it may read and write. */
export const AWS_DATA_PREFIX = "dumps";

/** The task's three containers, in the order they run. */
export const AWS_DATA_CONTAINERS = ["fetch", "data", "store"] as const;

/** The parameter with the database's login, which is there only while a task runs. */
export const awsDataLoginName = (appName: string, environment: string) =>
  `/opscrew-data/${appName}/${environment}/password`;

/** Its name in HCL, from the root's variables. */
const LOGIN = awsDataLoginName("$" + "{var.app_name}", "$" + "{var.environment}");

/** Fargate's disk, in GiB: room for a dump, which is smaller than the database's own disk. */
const diskGib = (databaseGb: number) => Math.min(200, Math.max(21, databaseGb + 10));

/** The data task's files; none for an app whose database OpsCrew doesn't make. */
export function renderDataTask(ctx: RenderAwsHclContext, dir: string): ManagedCloudRenderedFile[] {
  const engine = awsDatabaseEngine(ctx.target);
  const task = ctx.dataTask;
  if (engine === undefined || task === undefined) return [];
  const isAtlas = isAwsMongoDbAtlasService(ctx.target.components.database?.service ?? "");
  const atlas = isAtlas ? atlasConfig(ctx.target) : undefined;
  const port = engine === "mysql" ? 3306 : engine === "mongodb" ? 27017 : 5432;
  const behindNat = awsBehindNat(ctx.target);
  const dbEgressBlock =
    atlas !== undefined && atlas.privateLink
      ? `  egress {
    description = "MongoDB Atlas PrivateLink endpoints inside the VPC"
    from_port   = 1024
    to_port     = 65535
    protocol    = "tcp"
    cidr_blocks = local.vpc_cidr_blocks
  }`
      : atlas !== undefined
        ? `  egress {
    description = "MongoDB Atlas private VPC peering CIDR (port 27017)"
    from_port   = 27017
    to_port     = 27017
    protocol    = "tcp"
    cidr_blocks = concat(local.vpc_cidr_blocks, ["${hclString(atlas.atlasCidrBlock)}"])
  }`
        : `  egress {
    description = "The database of the app, and a restored copy of it"
    from_port   = ${port}
    to_port     = ${port}
    protocol    = "tcp"
    cidr_blocks = local.vpc_cidr_blocks
  }`;
  const logs = (name: string) => `{
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.data_task.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "${name}"
        }
      }`;
  /** `fetch` or `store`: what goes between the bucket and the task's disk. */
  const transfer = (name: "fetch" | "store", rest: string) => `{
      name       = "${name}"
      image      = "${hclString(task.transferImage)}"
      entryPoint = ["sh", "-c", "${hclString(task.transferScript)}", "-"]
      command    = ["${name}"]
${rest}
      environment = [
        { name = "DATA_DIR", value = "/data" },
        { name = "DATA_REMOTE", value = "data:\${local.data_task_bucket}/${AWS_DATA_PREFIX}" },
        { name = "RCLONE_CONFIG_DATA_TYPE", value = "s3" },
        { name = "RCLONE_CONFIG_DATA_PROVIDER", value = "AWS" },
        { name = "RCLONE_CONFIG_DATA_ENV_AUTH", value = "true" },
        { name = "RCLONE_CONFIG_DATA_REGION", value = var.aws_region },
        { name = "RCLONE_CONFIG_DATA_NO_CHECK_BUCKET", value = "true" },
        { name = "RCLONE_NO_CHECK_DEST", value = "true" }
      ]
      mountPoints      = [{ sourceVolume = "data", containerPath = "/data" }]
      logConfiguration = ${logs(name)}
    }`;
  const tf = `# The data task: what checks a restored copy of the app's database, and puts one in its place. It
# runs only when OpsCrew starts it, for a check, a restore or a move you asked for, and ends by
# itself: between runs nothing of it runs or costs. Nothing can connect to it.
locals {
  data_task_name   = "\${local.resource_name}-data"
  data_task_bucket = "opscrew-data-\${substr(sha256("\${local.account_id}/\${var.aws_region}/\${local.resource_name}"), 0, 40)}"
  # IAM takes 64 characters, with "-exec" at the end.
  data_task_role   = length(local.data_task_name) <= 59 ? local.data_task_name : "\${substr(local.data_task_name, 0, 48)}-\${substr(sha256(local.data_task_name), 0, 10)}"
  data_task_script = replace(file("\${path.module}/data-task.sh"), "\\r\\n", "\\n")
}

resource "aws_ecs_cluster" "data_task" {
  name = local.data_task_name
}

resource "aws_cloudwatch_log_group" "data_task" {
  name              = "/opscrew/\${var.app_name}/\${var.environment}/data-task"
  retention_in_days = ${ctx.target.observability.logsRetentionDays}
}

# Dumps on their way into the database or out of it, for a week at most.
resource "aws_s3_bucket" "data_task" {
  bucket        = local.data_task_bucket
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "data_task" {
  bucket                  = aws_s3_bucket.data_task.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "data_task" {
  bucket = aws_s3_bucket.data_task.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data_task" {
  bucket = aws_s3_bucket.data_task.id

  rule {
    id     = "expire"
    status = "Enabled"

    filter {}

    expiration {
      days = 7
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# What starts the task reads one login, which OpsCrew writes for a run and deletes after it.
resource "aws_iam_role" "data_task_execution" {
  name = "\${local.data_task_role}-exec"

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

resource "aws_iam_role_policy" "data_task_execution" {
  name = "\${local.data_task_name}-exec"
  role = aws_iam_role.data_task_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadDatabaseLogin"
        Effect   = "Allow"
        Action   = ["ssm:GetParameters"]
        Resource = "arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter${LOGIN}"
      },
      {
        Sid      = "WriteItsLog"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:\${local.partition}:logs:\${var.aws_region}:\${local.account_id}:log-group:/opscrew/\${var.app_name}/\${var.environment}/data-task:*"
      }
    ]
  })
}

# What runs in it reads and writes the dumps, and nothing else in the account.
resource "aws_iam_role" "data_task" {
  name = local.data_task_role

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

resource "aws_iam_role_policy" "data_task" {
  name = local.data_task_name
  role = aws_iam_role.data_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadAndWriteDumps"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"]
        Resource = "arn:\${local.partition}:s3:::\${local.data_task_bucket}/${AWS_DATA_PREFIX}/*"
      }
    ]
  })
}

resource "aws_security_group" "data_task" {
  name        = local.data_task_name
  description = "The data task: nothing comes in; out to the databases of the app and over HTTPS."
  vpc_id      = local.vpc_id

${dbEgressBlock}

  egress {
    description = "HTTPS: its images, the login, its log and the dumps"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# For a restored copy of the database while a run reads it: only the data task reaches it, never
# the app.
resource "aws_security_group" "data_copy" {
  name        = "\${local.data_task_name}-copy"
  description = "A restored copy of the database: access from the data task only."
  vpc_id      = local.vpc_id

  ingress {
    description     = "Database access from the data task only"
    from_port       = ${port}
    to_port         = ${port}
    protocol        = "tcp"
    security_groups = [aws_security_group.data_task.id]
  }
}

# fetch brings the file of a load, data does the job, store takes the file of a dump; each starts
# only once the one before it ended well, and fetch and store do nothing in another job.
resource "aws_ecs_task_definition" "data_task" {
  family                   = local.data_task_name
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "1024"
  memory                   = "2048"
  execution_role_arn       = aws_iam_role.data_task_execution.arn
  task_role_arn            = aws_iam_role.data_task.arn

  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }

  ephemeral_storage {
    size_in_gib = ${diskGib(awsDatabaseDiskGb(ctx.target))}
  }

  volume {
    name = "data"
  }

  container_definitions = jsonencode([
    ${transfer("fetch", "      essential  = false")},
    {
      name       = "data"
      image      = "${hclString(task.image)}"
      entryPoint = ["sh", "-c", local.data_task_script]
      essential  = false
      dependsOn  = [{ containerName = "fetch", condition = "SUCCESS" }]
      environment = [
        { name = "DATA_DIR", value = "/data" }
      ]
      secrets = [
        { name = "DATA_PASSWORD", valueFrom = "arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter${LOGIN}" }
      ]
      mountPoints      = [{ sourceVolume = "data", containerPath = "/data" }]
      logConfiguration = ${logs("data")}
    },
    ${transfer("store", '      essential  = true\n      dependsOn  = [{ containerName = "data", condition = "SUCCESS" }]')}
  ])
}

# What OpsCrew starts a run with; nothing here is secret.
output "data_task" {
  value = {
    cluster             = aws_ecs_cluster.data_task.name
    task_definition     = aws_ecs_task_definition.data_task.arn
    log_group           = aws_cloudwatch_log_group.data_task.name
    subnets             = local.${behindNat ? "private" : "public"}_subnet_ids
    security_group      = aws_security_group.data_task.id
    public_ip           = ${behindNat ? "false" : "true"}
    bucket              = aws_s3_bucket.data_task.bucket
    prefix              = "${AWS_DATA_PREFIX}"
    copy_security_group = aws_security_group.data_copy.id${
      isAtlas
        ? ""
        : `
    copy_subnet_group   = aws_db_subnet_group.app.name`
    }
  }
}
`;
  return [
    { path: `${dir}/data-task.tf`, content: tf, kind: "iac" },
    { path: `${dir}/data-task.sh`, content: task.script, kind: "iac" },
  ];
}
