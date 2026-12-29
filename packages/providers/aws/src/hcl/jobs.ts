// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL's syntax, not JavaScript templates.
/**
 * The app's scheduled jobs on AWS (feature 110, T11004): EventBridge Scheduler starts each at its
 * times. On ECS a run is a task of the app's image. Lambda and Lightsail run the image only to answer
 * requests, so there a small function of OpsCrew's calls the job's route.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { hclSecretsReadStatement } from "../app-secrets";
import { AwsProviderError } from "../connector";
import {
  AWS_JOB_FAMILY,
  awsBehindNat,
  type EcsContainerRefs,
  ecsAppContainer,
  ecsJobTaskSettings,
  ecsTaskSettings,
  ecsWeb,
} from "../ecs-task";
import { ECS_APP_ROLE_SUFFIX } from "../file-access";
import { cloudFrontLive } from "./cloudfront";
import { needsAppRole } from "./files";
import {
  contextSecrets,
  ecsHttps,
  ecsTaskDefinitionBody,
  HclExpr,
  hclValue,
  type RenderAwsHclContext,
} from "./index";

/** The variable with the app's address, for a job that calls one of its routes. */
const APP_URL_VARIABLE = "OPSCREW_APP_URL";

const isEcs = ({ target }: RenderAwsHclContext) =>
  target.compute === "ecs-fargate" || target.compute === "ecs-ec2";

/** Whether a function of OpsCrew's calls the jobs' routes: no other app's files name its packer. */
export const callsRoutes = (ctx: RenderAwsHclContext): boolean =>
  (ctx.jobs ?? []).length > 0 &&
  // The app has no address on Lambda before its first image.
  (ctx.target.compute === "lightsail-containers" ||
    (ctx.target.compute === "lambda-web" && ctx.appImage !== undefined));

/** What packs the function, in the files of an app that has it. */
export const ARCHIVE_PROVIDER = `
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8"
    }`;

const arn = (service: string, rest: string) =>
  `arn:\${local.partition}:${service}:\${var.aws_region}:\${local.account_id}:${rest}`;
const familyArn = (name: string) =>
  arn("ecs", `task-definition/\${local.resource_name}${AWS_JOB_FAMILY}${name}:*`);

/** What the deploy role may do for the jobs: read and change the app's own schedules. */
export const hclMoveJobsStatements = (): string => `,
      {
        Sid      = "MoveSchedules"
        Effect   = "Allow"
        Action   = ["scheduler:GetSchedule", "scheduler:UpdateSchedule"]
        Resource = "${arn("scheduler", "schedule/${local.resource_name}/*")}"
      },
      {
        Sid      = "PassScheduleRole"
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = "arn:\${local.partition}:iam::\${local.account_id}:role/\${local.resource_name}-cron"
        Condition = {
          StringEquals = { "iam:PassedToService" = "scheduler.amazonaws.com" }
        }
      }`;

/** The app's schedules' group, and the role with which they start `what`. */
const scheduleRole = (what: string, statements: string) => `
resource "aws_scheduler_schedule_group" "app" {
  name = local.resource_name
}

# The schedules of this app, and no others, start ${what} with this role, which can do nothing else.
resource "aws_iam_role" "cron" {
  name = "\${local.resource_name}-cron"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "scheduler.amazonaws.com" }
        Action    = "sts:AssumeRole"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = local.account_id
            "aws:SourceArn"     = "${arn("scheduler", "schedule-group/${local.resource_name}")}"
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "cron" {
  name = "\${local.resource_name}-cron"
  role = aws_iam_role.cron.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
${statements}
    ]
  })
}
`;

const SCHEDULE = `
resource "aws_scheduler_schedule" "job" {
  for_each = local.jobs

  name                         = each.key
  group_name                   = aws_scheduler_schedule_group.app.name
  schedule_expression          = "cron(\${each.value.schedule})"
  schedule_expression_timezone = "UTC"
  state                        = var.stopped ? "DISABLED" : "ENABLED"

  flexible_time_window {
    mode = "OFF"
  }
`;

/** The app's address as its load balancer or CloudFront has it. */
function ecsAppUrl(ctx: RenderAwsHclContext): string {
  if (!ecsWeb(ctx.target)) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "A scheduled job calls a route of the app, but this app has no load balancer, so it has no address. Give the job a command instead (processes.cron in opscrew/plan.yaml), or turn the load balancer on (--set compute.alb=true).",
    );
  }
  if (cloudFrontLive(ctx)) return "https://${aws_cloudfront_distribution.app.domain_name}";
  return ecsHttps(ctx)
    ? `https://${ctx.domain?.trim().replace(/[^A-Za-z0-9.-]/g, "")}`
    : "http://${aws_lb.app.dns_name}";
}

function ecsJobs(ctx: RenderAwsHclContext): string {
  const jobs = ctx.jobs ?? [];
  const task = ecsTaskSettings(ctx.target, ctx.containerPort);
  const calls = jobs.some(({ callsApp }) => callsApp);
  const byName = Object.fromEntries(
    jobs.map((job) => {
      const size = ecsJobTaskSettings(task, job);
      return [
        job.name,
        {
          schedule: job.schedule,
          cpu: String(size.cpu),
          memory: String(size.memoryMb),
          ...(calls ? { calls_app: job.callsApp } : {}),
        },
      ];
    }),
  );
  const refs: EcsContainerRefs<HclExpr> = {
    image: new HclExpr("var.app_image"),
    logGroup: new HclExpr("aws_cloudwatch_log_group.app.name"),
    region: new HclExpr("var.aws_region"),
    secretValueFrom: () => new HclExpr('""'),
  };
  const placeholder = ecsAppContainer({ ...task, port: undefined }, refs, [], {
    command: ["true"],
    name: new HclExpr("each.key"),
  });
  const ec2 = ctx.target.compute === "ecs-ec2";
  const behindNat = awsBehindNat(ctx.target);
  const place = ec2
    ? `
      capacity_provider_strategy {
        capacity_provider = aws_ecs_capacity_provider.ec2.name
        weight            = 1
      }`
    : `      launch_type         = "FARGATE"

      network_configuration {
        subnets          = ${behindNat ? "local.private_subnet_ids" : "local.public_subnet_ids"}
        security_groups  = [aws_security_group.app.id]
        assign_public_ip = ${!behindNat}
      }`;
  const input = calls
    ? `
    # The app's address, for a job that calls one of its routes.
    input = each.value.calls_app ? jsonencode({
      containerOverrides = [{
        name        = each.key
        environment = [{ name = "${APP_URL_VARIABLE}", value = "${ecsAppUrl(ctx)}" }]
      }]
    }) : null
`
    : "";
  const role = (suffix: string) =>
    `"arn:\${local.partition}:iam::\${local.account_id}:role/\${local.resource_name}${suffix}"`;
  // With a bucket or SES API the tasks also run as the app's own role.
  const passed = !needsAppRole(ctx.target)
    ? role("-ecs-exec")
    : `[
          ${role("-ecs-exec")},
          ${role(ECS_APP_ROLE_SUFFIX)}
        ]`;
  return `# The app's scheduled jobs, at their times in UTC: each run is a task of the app's image, and one that
# failed isn't repeated.
locals {
  jobs = ${hclValue(byName, "  ")}
}

# Until the first deploy a run ends at once. Every deploy registers a revision with the app's image
# and moves the schedule to it. No revision goes away, so a schedule always has one that exists.
resource "aws_ecs_task_definition" "job" {
  for_each = local.jobs

${ecsTaskDefinitionBody(`"\${local.resource_name}${AWS_JOB_FAMILY}\${each.key}"`, task, placeholder, { cpu: "each.value.cpu", memory: "each.value.memory" }, needsAppRole(ctx.target))}
  skip_destroy = true
}
${scheduleRole(
  "its jobs",
  `      {
        Sid      = "StartJobs"
        Effect   = "Allow"
        Action   = ["ecs:RunTask"]
        Resource = [
${jobs.map(({ name }) => `          "${familyArn(name)}"`).join(",\n")}
        ]
        Condition = {
          ArnEquals = { "ecs:cluster" = "${arn("ecs", "cluster/${local.resource_name}")}" }
        }
      },
      {
        Sid      = "PassEcsExecutionRole"
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = ${passed}
        Condition = {
          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }
        }
      }`,
)}${SCHEDULE}
  target {
    arn      = aws_ecs_cluster.app.arn
    role_arn = aws_iam_role.cron.arn
${input}
    ecs_parameters {
      task_definition_arn = aws_ecs_task_definition.job[each.key].arn
${place}
    }

    retry_policy {
      maximum_retry_attempts = 0
    }
  }

  # The deploy moves it to each release's revision; a later apply keeps that.
  lifecycle {
    ignore_changes = [target[0].ecs_parameters[0].task_definition_arn]
  }

  depends_on = [aws_iam_role_policy.cron${ec2 ? ", aws_ecs_cluster_capacity_providers.app" : ""}]
}
`;
}

/** The most a Lambda function may take, in seconds. */
const FUNCTION_SECONDS = 900;

/** The function's program. A run fails on any answer but 2xx, as on a server. */
const CALLER = `"""Calls a route of the app when a schedule of OpsCrew's starts this function."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request

import boto3


class SameHost(urllib.request.HTTPRedirectHandler):
    """The job's secret is for the app alone, not for where the app may send the call."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        was, now = urllib.parse.urlsplit(req.full_url), urllib.parse.urlsplit(newurl)
        if new is not None and (was.scheme, was.netloc) != (now.scheme, now.netloc):
            new.remove_header("Authorization")
        return new


def secret():
    bundle = os.environ.get("APP_SECRET_ID")
    if bundle:
        found = boto3.client("secretsmanager").get_secret_value(SecretId=bundle)["SecretString"]
        return json.loads(found)["CRON_SECRET"]
    parameter = os.environ["CRON_SECRET_PARAMETER"]
    return boto3.client("ssm").get_parameter(Name=parameter, WithDecryption=True)["Parameter"]["Value"]


def handler(event, context):
    job, route = event["job"], event["route"]
    request = urllib.request.Request(os.environ["APP_URL"] + route, headers={"Authorization": f"Bearer {secret()}"})
    try:
        with urllib.request.build_opener(SameHost).open(request, timeout=event["seconds"]) as answer:
            print(f"{job}: {route} answered {answer.status}.")
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{job}: {route} answered {error.code}.") from None
    except OSError as error:
        raise RuntimeError(f"{job}: {route} gave no answer ({type(error).__name__}).") from None
`;

function routeJobs(ctx: RenderAwsHclContext): string {
  const jobs = ctx.jobs ?? [];
  const seconds = (timeoutSeconds: number) => Math.min(timeoutSeconds, FUNCTION_SECONDS) - 5;
  const byName = Object.fromEntries(
    jobs.map(({ name, schedule, route, timeoutSeconds }) => {
      if (route === undefined) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `The scheduled job ${name} runs a command, and OpsCrew runs only jobs that call a route on ${ctx.target.compute}. Pick a compute that runs it (--set compute.service=ecs-fargate), or turn it off with enabled: false in processes.cron of opscrew/plan.yaml.`,
        );
      }
      return [name, { schedule, route, seconds: seconds(timeoutSeconds) }];
    }),
  );
  const lambda = ctx.target.compute === "lambda-web";
  const secrets = { ...contextSecrets(ctx), names: ["CRON_SECRET"] };
  const where =
    secrets.store === "secrets-manager"
      ? `APP_SECRET_ID = "opscrew/\${var.app_name}/\${var.environment}/app-env"`
      : `CRON_SECRET_PARAMETER = "/opscrew/\${var.app_name}/\${var.environment}/CRON_SECRET"`;
  const url = lambda
    ? "aws_lambda_function_url.app.function_url"
    : "aws_lightsail_container_service.app.url";
  const logs = lambda ? "lambda" : "app";
  const variables = [
    ["APP_URL", `trimsuffix(${url}, "/")`],
    where.split(" = ") as [string, string],
  ] as const;
  const width = Math.max(...variables.map(([name]) => name.length));
  return `# The app's scheduled jobs, at their times in UTC. This compute runs the app's image only to answer
# requests, so a small function (cron.py) calls each job's route, with the job's secret, which it
# reads from the app's store for each call. A call that failed isn't repeated.
locals {
  jobs = ${hclValue(byName, "  ")}
}

data "archive_file" "cron" {
  type        = "zip"
  output_path = "\${path.module}/.terraform/opscrew-cron.zip"

  source {
    content  = replace(file("\${path.module}/cron.py"), "\\r\\n", "\\n")
    filename = "cron.py"
  }
}

resource "aws_iam_role" "cron_caller" {
  name = "\${local.resource_name}-cron-caller"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "cron_caller" {
  name = "\${local.resource_name}-cron-caller"
  role = aws_iam_role.cron_caller.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "WriteLog"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${arn("logs", `log-group:${lambda ? "/aws/lambda/${local.resource_name}" : "/opscrew/${var.app_name}/${var.environment}/app"}:*`)}"
      },
${hclSecretsReadStatement(secrets, "ReadCronSecret")}
    ]
  })
}

resource "aws_lambda_function" "cron" {
  function_name    = "\${local.resource_name}-cron"
  role             = aws_iam_role.cron_caller.arn
  runtime          = "python3.13"
  architectures    = ["arm64"]
  handler          = "cron.handler"
  filename         = data.archive_file.cron.output_path
  source_code_hash = data.archive_file.cron.output_base64sha256
  timeout          = ${Math.max(...jobs.map((job) => seconds(job.timeoutSeconds))) + 5}
  memory_size      = 128

  environment {
    variables = {
${variables.map(([name, value]) => `      ${name.padEnd(width)} = ${value}`).join("\n")}
    }
  }

  # Beside the app's own lines.
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.${logs}.name
  }

  depends_on = [aws_iam_role_policy.cron_caller]
}

resource "aws_lambda_function_event_invoke_config" "cron" {
  function_name          = aws_lambda_function.cron.function_name
  maximum_retry_attempts = 0
}
${scheduleRole(
  "that function",
  `      {
        Sid      = "CallRoutes"
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = "${arn("lambda", "function:${local.resource_name}-cron")}"
      }`,
)}${SCHEDULE}
  target {
    arn      = aws_lambda_function.cron.arn
    role_arn = aws_iam_role.cron.arn
    input    = jsonencode({ job = each.key, route = each.value.route, seconds = each.value.seconds })

    retry_policy {
      maximum_retry_attempts = 0
    }
  }

  depends_on = [aws_iam_role_policy.cron, aws_lambda_function_event_invoke_config.cron]
}
`;
}

/** `processes.tf`, and the function's program where it has one; none for an app without a job. */
export function renderJobs(ctx: RenderAwsHclContext, dir: string): ManagedCloudRenderedFile[] {
  if ((ctx.jobs ?? []).length === 0) return [];
  const file = (name: string, content: string): ManagedCloudRenderedFile => ({
    path: `${dir}/${name}`,
    content,
    kind: "iac",
  });
  if (isEcs(ctx)) return [file("processes.tf", ecsJobs(ctx))];
  if (!callsRoutes(ctx)) return [];
  return [file("processes.tf", routeJobs(ctx)), file("cron.py", CALLER)];
}
