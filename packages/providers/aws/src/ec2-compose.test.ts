// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 80, currency: "USD" as const },
};

function ec2Target(pins: string[] = []) {
  const { target } = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
    requirements,
    preset: "lean",
  });
  return applyAwsOverrides(target, ["compute.service=ec2-compose", ...pins]).target;
}

function render(target = ec2Target()): Map<string, string> {
  return new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    }).map((f) => [f.path, f.content]),
  );
}

/** The text of one HCL block, from its header to the next top-level block. */
function block(hcl: string, header: string): string {
  const start = hcl.indexOf(header);
  expect(start, `${header} is rendered`).toBeGreaterThanOrEqual(0);
  const next = hcl.slice(start + header.length).search(/\n(resource|data|locals|output) /);
  return next < 0 ? hcl.slice(start) : hcl.slice(start, start + header.length + next);
}

describe("034 AWS ec2-compose host: reachable, bootstrapped, deployable (issue #87)", () => {
  it("admits HTTP and HTTPS from the internet and nothing else (no public SSH)", () => {
    const compute = render().get("infra/compute.tf") ?? "";
    const sg = block(compute, 'resource "aws_security_group" "app"');
    const ingress = sg.split("ingress {").slice(1);
    expect(ingress).toHaveLength(3);
    expect(sg).toMatch(/from_port\s+= 80\n\s+to_port\s+= 80\n\s+protocol\s+= "tcp"/);
    expect(sg).toMatch(/from_port\s+= 443\n\s+to_port\s+= 443\n\s+protocol\s+= "tcp"/);
    expect(sg).toMatch(/from_port\s+= 443\n\s+to_port\s+= 443\n\s+protocol\s+= "udp"/);
    expect(sg).not.toMatch(/from_port\s+= 22\b/);
  });

  it("boots Ubuntu 24.04 (arm64) with OpsCrew's cloud-init and an instance profile, and a later apply keeps the host", () => {
    const compute = render().get("infra/compute.tf") ?? "";
    expect(compute).toContain(
      'name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id"',
    );
    expect(compute).not.toContain("al2023");
    const instance = block(compute, 'resource "aws_instance" "app"');
    expect(instance).toContain(
      'user_data                   = file("${path.module}/cloud-init.yaml")',
    );
    expect(instance).toContain("iam_instance_profile        = aws_iam_instance_profile.app.name");
    // A new AMI release or a changed first-boot file must never replace the host and lose the deploy.
    expect(instance).toContain("ignore_changes = [ami, user_data]");
  });

  it("lets the host register with Systems Manager and pull only the app's ECR repository", () => {
    const compute = render().get("infra/compute.tf") ?? "";
    expect(block(compute, 'resource "aws_iam_role" "instance"')).toContain(
      'Service = "ec2.amazonaws.com"',
    );
    expect(block(compute, 'resource "aws_iam_role_policy_attachment" "instance_ssm"')).toContain(
      'policy_arn = "arn:${local.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"',
    );
    const pull = block(compute, 'resource "aws_iam_role_policy" "instance_ecr_pull"');
    expect(pull).toContain('"ecr:BatchGetImage"');
    expect(pull).toContain('"ecr:GetDownloadUrlForLayer"');
    // Known at plan time, so the policy gate can read it before the first apply.
    expect(pull).toContain(
      'Resource = "arn:${local.partition}:ecr:${var.aws_region}:${local.account_id}:repository/${local.resource_name}"',
    );
    expect(pull).not.toContain("aws_ecr_repository.app.arn");
    expect(block(compute, 'resource "aws_iam_instance_profile" "app"')).toContain(
      "role = aws_iam_role.instance.name",
    );
  });

  it("gives the deploy role Run Command on the app's tagged host only, with plan-time-known resources", () => {
    const iam = render().get("infra/iam-oidc.tf") ?? "";
    const policy = block(iam, 'resource "aws_iam_role_policy" "github_deploy_least_privilege"');
    expect(policy).toContain(
      'Resource = "arn:${local.partition}:ec2:${var.aws_region}:${local.account_id}:instance/*"',
    );
    expect(policy).toContain('"ssm:resourceTag/Name" = local.resource_name');
    expect(policy).toContain(
      'Resource = "arn:${local.partition}:ssm:${var.aws_region}::document/AWS-RunShellScript"',
    );
    // Reading a command's result can't be scoped to one app, so the role can't read any.
    expect(policy).not.toContain("ssm:ListCommandInvocations");
    expect(policy).not.toContain("ssm:GetCommandInvocation");
    expect(policy).not.toContain("ec2:DescribeInstances");
    expect(policy).not.toContain("aws_instance.app.arn");
  });

  it("outputs the host's address for DNS and the rest of OpsCrew, from its Elastic IP", () => {
    const outputs = render().get("infra/outputs.tf") ?? "";
    expect(block(outputs, 'output "app_endpoint"')).toContain(
      "value       = aws_eip.app.public_dns",
    );
    expect(block(outputs, 'output "instance_public_ip"')).toContain(
      "value       = aws_eip.app.public_ip",
    );
    expect(block(outputs, 'output "instance_id"')).toContain("value       = aws_instance.app.id");
  });

  it("keeps the host's address across a stop and start with an Elastic IP", () => {
    const compute = render().get("infra/compute.tf") ?? "";
    const eip = block(compute, 'resource "aws_eip" "app"');
    expect(eip).toContain('domain   = "vpc"');
    expect(eip).toContain("instance = aws_instance.app.id");
  });

  it("sizes the root volume as the design priced it (20 GB unless set), not the image's 8 GiB", () => {
    const disk = (target = ec2Target()) =>
      block(render(target).get("infra/compute.tf") ?? "", 'resource "aws_instance" "app"');
    expect(disk()).toMatch(/root_block_device \{[^}]*volume_size\s+= 20\n/);
    expect(disk(ec2Target(["compute.volumeGb=50"]))).toMatch(
      /root_block_device \{[^}]*volume_size\s+= 50\n/,
    );
  });

  it("renders the same host on a pinned existing VPC", () => {
    const compute =
      render(ec2Target(["pins.existingVpcId=vpc-0123456789abcdef0"])).get("infra/compute.tf") ?? "";
    expect(compute).toContain("subnet_id                   = local.public_subnet_ids[0]");
    expect(compute).toContain('resource "aws_iam_instance_profile" "app"');
  });
});

describe("034 AWS ec2-compose deploy workflow (issue #87)", () => {
  const workflow = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: ec2Target(),
  }).content;

  it("sends the rollout to the app's tagged host through Run Command with JSON-encoded parameters", () => {
    expect(workflow).toContain('--targets "Key=tag:Name,Values=$SERVICE_NAME"');
    expect(workflow).toContain('--document-name "AWS-RunShellScript"');
    expect(workflow).toContain("--parameters file://ssm-params.json");
    expect(workflow).toContain("jq -n --arg script \"$SCRIPT\" '{commands: [$script]}'");
    expect(workflow).not.toContain("describe-instances");
    expect(workflow).not.toContain('commands="[');
  });

  it("rolls out the pushed image in the app's folder as deploy, pulling from ECR with the host's own role", () => {
    expect(workflow).toContain("APP_DIR=/srv/apps/shop");
    expect(workflow).toContain("test -f /var/lib/opscrew-ready");
    expect(workflow).toContain("amazon-ecr-credential-helper");
    expect(workflow).toContain('"credHelpers"');
    expect(workflow).toContain("runuser -u deploy --");
    expect(workflow).toContain("docker compose pull app");
    expect(workflow).toContain("docker compose up -d --wait");
    expect(workflow).toContain("APP_IMAGE=");
  });

  it("sends the command without reading its result (no unscoped read on the deploy role)", () => {
    expect(workflow).toContain("--query 'Command.CommandId' --output text)");
    expect(workflow).toContain(
      "::notice::Sent the rollout to the EC2 host as Run Command $COMMAND_ID",
    );
    expect(workflow).not.toContain("list-command-invocations");
    expect(workflow).not.toContain("get-command-invocation");
  });
});
