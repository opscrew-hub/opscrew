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

const SSH_SOURCES = ["203.0.113.0/24", "2001:db8::/32"];

function render(
  target = ec2Target(),
  /** `null`: no `sshAllowedCidrs` in the input. */
  sshAllowedCidrs: readonly string[] | null = SSH_SOURCES,
): Map<string, string> {
  return new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target,
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      ...(sshAllowedCidrs === null ? {} : { sshAllowedCidrs }),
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

describe("034 AWS ec2-compose host deploys like OpsCrew's servers (issue #87)", () => {
  it("admits HTTP and HTTPS from the internet, and SSH only from the plan's networks", () => {
    const compute = render().get("infra/compute.tf") ?? "";
    const sg = block(compute, 'resource "aws_security_group" "app"');
    const ingress = sg.split("ingress {").slice(1);
    expect(ingress).toHaveLength(4);
    expect(sg).toMatch(/from_port\s+= 80\n\s+to_port\s+= 80\n\s+protocol\s+= "tcp"/);
    expect(sg).toMatch(/from_port\s+= 443\n\s+to_port\s+= 443\n\s+protocol\s+= "tcp"/);
    expect(sg).toMatch(/from_port\s+= 443\n\s+to_port\s+= 443\n\s+protocol\s+= "udp"/);
    const ssh = ingress.find((rule) => /from_port\s+= 22\b/.test(rule)) ?? "";
    expect(ssh).toMatch(/to_port\s+= 22\n\s+protocol\s+= "tcp"/);
    expect(ssh).toContain('cidr_blocks      = ["203.0.113.0/24"]');
    expect(ssh).toContain('ipv6_cidr_blocks = ["2001:db8::/32"]');
  });

  it("puts only the families given into the SSH rule", () => {
    const ssh = (cidrs: readonly string[]) =>
      block(
        render(ec2Target(), cidrs).get("infra/compute.tf") ?? "",
        'resource "aws_security_group" "app"',
      )
        .split("ingress {")
        .map((rule) => rule.slice(0, rule.indexOf("}")))
        .find((rule) => /from_port\s+= 22\b/.test(rule)) ?? "";
    expect(ssh(["0.0.0.0/0"])).toContain('cidr_blocks = ["0.0.0.0/0"]');
    expect(ssh(["0.0.0.0/0"])).not.toContain("ipv6_cidr_blocks");
    expect(ssh(["::/0"])).toContain('ipv6_cidr_blocks = ["::/0"]');
    expect(ssh(["::/0"])).not.toMatch(/^\s*cidr_blocks/m);
  });

  it("admits no SSH without networks", () => {
    for (const cidrs of [null, []]) {
      const sg = block(
        render(ec2Target(), cidrs).get("infra/compute.tf") ?? "",
        'resource "aws_security_group" "app"',
      );
      expect(sg.split("ingress {").slice(1)).toHaveLength(3);
      expect(sg).not.toMatch(/from_port\s+= 22\b/);
    }
  });
});

/** Cloudflare's published ranges (15 IPv4, 7 IPv6), as `https://api.cloudflare.com/client/v4/ips` lists them. */
const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];
const CLOUDFLARE_V6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

/** The security group's web rules (80, 443, 443/udp), in the given input. */
function webRules(webAllowedCidrs: readonly string[] | undefined): string[] {
  const hcl = new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: ec2Target(),
      domain: "shop.example.com",
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      sshAllowedCidrs: ["0.0.0.0/0", "::/0"],
      ...(webAllowedCidrs === undefined ? {} : { webAllowedCidrs }),
    }).map((f) => [f.path, f.content]),
  );
  const sg = block(hcl.get("infra/compute.tf") ?? "", 'resource "aws_security_group" "app"');
  return sg
    .split("ingress {")
    .slice(1)
    .filter((rule) => !/from_port\s+= 22\b/.test(rule));
}

/** The CIDRs of one ingress rule, IPv4 and IPv6 together. */
const cidrsOf = (rule: string): string[] =>
  [...rule.matchAll(/"([0-9a-f.:]+\/\d+)"/g)].map((match) => match[1] ?? "");

describe("034 AWS ec2-compose behind Cloudflare's proxy admits only Cloudflare (issue #87)", () => {
  it("keeps 80, 443 and HTTP/3 open to the internet without webAllowedCidrs", () => {
    const rules = webRules(undefined);
    expect(rules).toHaveLength(3);
    for (const rule of rules) expect(cidrsOf(rule)).toEqual(["0.0.0.0/0"]);
  });

  it("admits HTTP and HTTPS (TCP) only from Cloudflare's IPv4 ranges: the host has no IPv6 address", () => {
    const rules = webRules([...CLOUDFLARE_V4, ...CLOUDFLARE_V6]);
    expect(rules).toHaveLength(2);
    for (const rule of rules) {
      expect(rule).toContain("from the proxy of Cloudflare");
      expect(cidrsOf(rule)).toEqual(CLOUDFLARE_V4);
      expect(rule).not.toContain("ipv6_cidr_blocks");
    }
  });

  it("stays within AWS's 60 inbound rules a security group takes, SSH included, omitting unused UDP 443 behind Cloudflare", () => {
    const rules = webRules([...CLOUDFLARE_V4, ...CLOUDFLARE_V6]);
    expect(rules.every((rule) => !rule.includes('protocol    = "udp"'))).toBe(true);
    // Each CIDR of each TCP 80/443 rule is one of the security group's rules; SSH adds 0.0.0.0/0 and ::/0.
    const count = rules.reduce((sum, rule) => sum + cidrsOf(rule).length, 0) + 2;
    expect(count).toBe(32);
    expect(count).toBeLessThanOrEqual(60);
  });

  it("refuses an empty or IPv6-only webAllowedCidrs list instead of opening web ports to the internet", () => {
    expect(() => webRules([])).toThrow(/no IPv4 ranges/i);
    expect(() => webRules(CLOUDFLARE_V6)).toThrow(/no IPv4 ranges/i);
  });

  it("refuses a list that would pass AWS's 60 inbound rules, in plain words", () => {
    const many = Array.from({ length: 30 }, (_, i) => `198.51.${i}.0/24`);
    expect(() => webRules(many)).toThrow(/at most 60 inbound rules/);
  });

  it("boots Ubuntu 24.04 (arm64) with OpsCrew's cloud-init and no role, and a later apply keeps the host", () => {
    const compute = render().get("infra/compute.tf") ?? "";
    expect(compute).toContain(
      'name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id"',
    );
    const instance = block(compute, 'resource "aws_instance" "app"');
    expect(instance).toContain(
      'user_data                   = file("${path.module}/cloud-init.yaml")',
    );
    // A new AMI release or a changed first-boot file must never replace the host and lose the deploy.
    expect(instance).toContain("[ami, user_data, subnet_id, associate_public_ip_address]");
    // The host pulls from GHCR with its deploy login and is reached over SSH: no AWS role at all.
    expect(instance).not.toContain("iam_instance_profile");
    expect(compute).not.toContain('resource "aws_iam_role" "instance"');
    expect(compute).not.toContain("AmazonSSMManagedInstanceCore");
    expect(compute).not.toContain("instance_ecr_pull");
    expect(compute).not.toContain('resource "aws_iam_instance_profile"');
  });

  it("keeps its subnets, and the database in them, when AWS lists other zones (#540)", () => {
    const vpc = render().get("infra/vpc.tf") ?? "";
    expect(vpc.match(/resource "aws_subnet"/g)).toHaveLength(4);
    expect(vpc.match(/ignore_changes = \[availability_zone\]/g)).toHaveLength(4);
    // Never a Local Zone the account opted in to, which sorts before the region's own.
    expect(vpc).toMatch(/"available" \{[^}]+values = \["availability-zone"\]/);
  });

  it("has no ECR repository, GitHub OIDC deploy role or Run Command permission", () => {
    const files = render();
    const iam = files.get("infra/iam-oidc.tf") ?? "";
    expect(iam).not.toContain("aws_iam_openid_connect_provider");
    expect(iam).not.toContain('resource "aws_iam_role" "github_deploy"');
    expect(iam).not.toContain('resource "aws_ecr_repository" "app"');
    expect(iam).not.toContain("ssm:SendCommand");
    // The account and resource name the other files build ARNs from stay.
    expect(iam).toContain("account_id    = data.aws_caller_identity.current.account_id");
    expect(iam).toContain('resource_name = "opscrew-${var.app_name}-${var.environment}"');
    const outputs = files.get("infra/outputs.tf") ?? "";
    expect(outputs).not.toContain('output "deploy_role_arn"');
    expect(outputs).not.toContain('output "ecr_repository_url"');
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
    expect(compute).toMatch(/from_port\s+= 22\b/);
  });

  it("other computes keep their ECR repository and deploy role", () => {
    const { target } = designAwsTarget({
      facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      preset: "lean",
    });
    const iam = render(target).get("infra/iam-oidc.tf") ?? "";
    expect(iam).toContain('resource "aws_iam_role" "github_deploy"');
    expect(iam).toContain('resource "aws_ecr_repository" "app"');
  });
});

describe("034 AWS ec2-compose has no AWS deploy workflow (issue #87)", () => {
  it("refuses to render one: OpsCrew's server deploy workflow deploys it", () => {
    expect(() =>
      renderAwsDeployWorkflow({
        appName: "shop",
        environment: "prod",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
        branch: "main",
        target: ec2Target(),
      }),
    ).toThrow(/OpsCrew's server deploy workflow/);
  });
});
