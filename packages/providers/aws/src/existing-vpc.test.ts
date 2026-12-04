// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

/**
 * In a VPC the user pins (`pins.existingVpcId`), OpsCrew sorts the subnets into public and private
 * by their route tables, and takes one of each per availability zone (#87): an Application Load
 * Balancer refuses two subnets in one zone.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

function files(sets: string[] = []): Map<string, string> {
  const { target } = designAwsTarget({
    facts: {
      appKind: "fullstack",
      languages: ["python"],
      services: [{ kind: "postgres", evidence: ["pg"] }],
      cronJobs: [],
    },
    requirements,
    preset: "balanced",
  });
  const pinned = applyAwsOverrides(target, [
    "pins.existingVpcId=vpc-0123456789abcdef0",
    "pins.noNat=true",
    ...sets,
  ]).target;
  return new Map(
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: pinned,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
    }).map((f) => [f.path, f.content]),
  );
}

/** The one-line expression of a local (or attribute), whitespace collapsed. */
function value(hcl: string, name: string): string {
  const m = new RegExp(`^\\s*${name}\\s*=\\s*([\\s\\S]*?)\\n\\s*(?=\\w+\\s*=[^>]|#|\\})`, "m").exec(
    hcl,
  );
  return (m?.[1] ?? "").replace(/\s+/g, " ").trim();
}

describe("034 existing-VPC subnets are public or private by their route tables (#87)", () => {
  const vpc = files().get("infra/vpc.tf") ?? "";

  it("reads every subnet and every route table of the VPC, by id, at plan time", () => {
    expect(vpc).toContain('data "aws_subnets" "vpc"');
    expect(vpc).toMatch(
      /data "aws_subnet" "vpc" \{\n\s+for_each = toset\(data\.aws_subnets\.vpc\.ids\)/,
    );
    expect(vpc).toContain('data "aws_route_tables" "vpc"');
    expect(vpc).toMatch(
      /data "aws_route_table" "vpc" \{\n\s+for_each\s+= toset\(data\.aws_route_tables\.vpc\.ids\)\n\s+route_table_id = each\.value/,
    );
    // Not aws_route_table's subnet_id lookup: it misses subnets on the main route table.
    expect(vpc).not.toMatch(/^\s*subnet_id\s*=/m);
    // The old lookups that returned every subnet for both lists.
    expect(vpc).not.toContain('data "aws_subnets" "public"');
    expect(vpc).not.toContain('data "aws_subnets" "private"');
  });

  it("a subnet uses its explicit route table, or the main one; public means 0.0.0.0/0 to an internet gateway", () => {
    expect(value(vpc, "main_route_table_id")).toContain(
      "if anytrue([for a in rt.associations : a.main])",
    );
    expect(value(vpc, "subnet_route_table_ids")).toContain("a.subnet_id => id");
    expect(value(vpc, "internet_route_table_ids")).toContain(
      'r.cidr_block == "0.0.0.0/0" && startswith(coalesce(r.gateway_id, "-"), "igw-")',
    );
    expect(value(vpc, "subnet_public")).toContain(
      "contains(local.internet_route_table_ids, lookup(local.subnet_route_table_ids, id, local.main_route_table_id))",
    );
  });

  it("takes one subnet per availability zone for each list, the lowest id", () => {
    expect(value(vpc, "public_subnets_by_az")).toContain(
      "s.availability_zone => id... if local.subnet_in_zone[id] && local.subnet_public[id]",
    );
    expect(value(vpc, "private_subnets_by_az")).toContain(
      "s.availability_zone => id... if local.subnet_in_zone[id] && !local.subnet_public[id]",
    );
    expect(value(vpc, "public_subnet_ids")).toBe(
      "[for az in sort(keys(local.public_subnets_by_az)) : sort(local.public_subnets_by_az[az])[0]]",
    );
    expect(value(vpc, "private_subnet_ids")).toBe(
      "[for az in sort(keys(local.private_subnets_by_az)) : sort(local.private_subnets_by_az[az])[0]]",
    );
  });

  it("counts only the region's own availability zones: no Local Zone, Wavelength or Outposts subnet", () => {
    expect(vpc).toMatch(
      /data "aws_availability_zones" "standard" \{\n\s+all_availability_zones = true\n\n\s+filter \{\n\s+name\s+= "zone-type"\n\s+values = \["availability-zone"\]/,
    );
    expect(value(vpc, "subnet_in_zone")).toBe(
      '{ for id, s in data.aws_subnet.vpc : id => contains(data.aws_availability_zones.standard.names, s.availability_zone) && coalesce(s.outpost_arn, "") == ""',
    );
    expect(value(vpc, "public_subnets_by_az")).toContain(
      "if local.subnet_in_zone[id] && local.subnet_public[id]",
    );
    expect(value(vpc, "private_subnets_by_az")).toContain(
      "if local.subnet_in_zone[id] && !local.subnet_public[id]",
    );
  });

  it("lets the load balancer reach targets in every CIDR block of the VPC, not only its first", () => {
    expect(value(vpc, "vpc_cidr_blocks")).toBe(
      'distinct(concat([data.aws_vpc.main.cidr_block], [ for a in data.aws_vpc.main.cidr_block_associations : a.cidr_block if a.state == "associated" ]))',
    );
    const compute = files().get("infra/compute.tf") ?? "";
    const alb = compute.slice(compute.indexOf('resource "aws_security_group" "alb"'));
    expect(alb.slice(alb.indexOf("egress {"))).toMatch(/cidr_blocks = local\.vpc_cidr_blocks\n/);
    expect(compute).not.toContain("local.vpc_cidr_block]");
  });

  it("stops the plan in plain words when the load balancer would get fewer than two zones", () => {
    const compute = files().get("infra/compute.tf") ?? "";
    const lb = compute.slice(compute.indexOf('resource "aws_lb" "app"'));
    expect(lb).toMatch(/precondition \{\n\s+condition\s+= length\(local\.public_subnet_ids\) >= 2/);
    expect(lb).toContain(
      "The VPC vpc-0123456789abcdef0 has public subnets (a 0.0.0.0/0 route to an internet gateway) in fewer than two availability zones",
    );
    const db = files().get("infra/database.tf") ?? "";
    expect(db).toMatch(
      /precondition \{\n\s+condition\s+= length\(local\.private_subnet_ids\) >= 2/,
    );
  });

  it("stops the plan when ECS on EC2's instances would get no subnet, even with no load balancer", () => {
    const { target } = designAwsTarget({
      facts: { appKind: "worker", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      preset: "balanced",
    });
    const render = (sets: string[]) =>
      renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: "infra",
        target: applyAwsOverrides(target, [
          "compute.service=ecs-ec2",
          "pins.existingVpcId=vpc-0123456789abcdef0",
          ...sets,
        ]).target,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
      }).find((f) => f.path === "infra/compute.tf")?.content ?? "";
    const asgOf = (hcl: string) => hcl.slice(hcl.indexOf('resource "aws_autoscaling_group" "ecs"'));

    // No NAT Gateway: the instances reach ECS and ECR through a public IP, so a public subnet.
    const noNat = render(["pins.noNat=true"]);
    expect(noNat).not.toContain("aws_lb");
    expect(asgOf(noNat)).toMatch(
      /precondition \{\n\s+condition\s+= length\(local\.public_subnet_ids\) >= 1/,
    );
    expect(asgOf(noNat)).toContain(
      "The VPC vpc-0123456789abcdef0 has no public subnets (a 0.0.0.0/0 route to an internet gateway), and the ECS instances need one",
    );
    // Behind the VPC's NAT Gateway: a private subnet.
    const nat = render(["network.natGateway=true"]);
    expect(asgOf(nat)).toMatch(
      /precondition \{\n\s+condition\s+= length\(local\.private_subnet_ids\) >= 1/,
    );
  });

  it("stops the plan when a Fargate worker app's tasks would get no subnet", () => {
    const { target } = designAwsTarget({
      facts: { appKind: "worker", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      preset: "balanced",
    });
    const render = (sets: string[]) =>
      renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: "infra",
        target: applyAwsOverrides(target, ["pins.existingVpcId=vpc-0123456789abcdef0", ...sets])
          .target,
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
      }).find((f) => f.path === "infra/compute.tf")?.content ?? "";
    const serviceOf = (hcl: string) => hcl.slice(hcl.indexOf('resource "aws_ecs_service" "app"'));

    const noNat = render(["pins.noNat=true"]);
    expect(noNat).not.toContain("aws_lb");
    expect(serviceOf(noNat)).toMatch(
      /precondition \{\n\s+condition\s+= length\(local\.public_subnet_ids\) >= 1/,
    );
    expect(serviceOf(noNat)).toContain(
      "The VPC vpc-0123456789abcdef0 has no public subnets (a 0.0.0.0/0 route to an internet gateway), and the ECS tasks need one",
    );
    // The deploy still keeps the release it registered.
    expect(serviceOf(noNat)).toContain("ignore_changes = [task_definition]");
    expect(serviceOf(render(["network.natGateway=true"]))).toMatch(
      /precondition \{\n\s+condition\s+= length\(local\.private_subnet_ids\) >= 1/,
    );
  });

  it("the VPC OpsCrew creates needs no such check", () => {
    const { target } = designAwsTarget({
      facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      preset: "balanced",
    });
    const all = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
    })
      .map((f) => f.content)
      .join("\n");
    expect(all).not.toContain("precondition");
    // Its one CIDR block is the list the load balancer's egress allows.
    expect(all).toMatch(/vpc_cidr_blocks\s+= \[aws_vpc\.main\.cidr_block\]/);
  });
});
