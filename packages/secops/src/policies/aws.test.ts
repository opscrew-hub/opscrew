import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { evaluateAwsPlanPolicies, evaluateAwsRenderedFilesPolicies } from "./aws";
import { blockingPolicyFailures } from "./plan";

function awsPlan(overrides: { privateDatabase?: boolean } = {}): DeployPlan {
  return {
    target: {
      provider: "aws",
      mode: "aws-managed",
      region: "us-east-1",
      preset: "balanced",
      compute: "ecs-fargate",
      components: {},
      pins: {},
      guardrails: {
        privateDatabase: overrides.privateDatabase ?? true,
        encryptionAtRest: true,
        automatedBackups: true,
        s3BlockPublicAccess: true,
        leastPrivilegeIam: true,
        logRetention: true,
        noPrivateCa: true,
      },
      exceptions: [],
      observability: {
        logsRetentionDays: 30,
        containerInsights: false,
        alarms: true,
        managedGrafana: false,
        openSearch: false,
        tracing: "none",
        otelCollector: false,
      },
    },
  } as unknown as DeployPlan;
}

function makePlanJson(
  resources: Array<{
    address: string;
    type: string;
    values: Record<string, unknown>;
    afterUnknown?: Record<string, unknown>;
  }>,
) {
  return {
    planned_values: {
      root_module: {
        resources: resources.map((r) => ({
          address: r.address,
          type: r.type,
          name: r.address,
          mode: "managed",
          values: r.values,
        })),
      },
    },
    resource_changes: resources
      .filter((r) => r.afterUnknown !== undefined)
      .map((r) => ({
        address: r.address,
        type: r.type,
        change: { actions: ["create"], after_unknown: r.afterUnknown },
      })),
  };
}

describe("034 AWS SecOps static policies (T3406)", () => {
  it("takes GitHub's subject with numeric ids, and nothing with a wildcard in it", () => {
    const passes = (sub: unknown) => {
      const trust = {
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: "sts:AssumeRoleWithWebIdentity",
            Condition: {
              StringEquals: {
                "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                "token.actions.githubusercontent.com:sub": sub,
              },
            },
          },
        ],
      };
      const role = {
        address: "aws_iam_role.github_deploy",
        type: "aws_iam_role",
        values: { assume_role_policy: JSON.stringify(trust) },
      };
      const results = evaluateAwsPlanPolicies(makePlanJson([role]), awsPlan());
      return results.find((one) => one.policyId === "aws-oidc-strict-sub")?.passed;
    };
    expect(passes("repo:acme@12/shop@34:environment:prod")).toBe(true);
    for (const sub of [
      "repo:acme@*/shop@34:environment:prod",
      "repo:acme@12/*",
      "repo:acme@12/shop@34:environment:*",
      // Two forms at once.
      ["repo:acme/shop:environment:prod", "repo:acme@12/shop@34:environment:prod"],
    ]) {
      expect(passes(sub), String(sub)).toBe(false);
    }
  });

  it("passes a clean least-privilege AWS plan with strict OIDC, private RDS, per-bucket S3 BPA + SSE, and log retention", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_role.github_deploy",
        type: "aws_iam_role",
        values: {
          assume_role_policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Action: "sts:AssumeRoleWithWebIdentity",
                Condition: {
                  StringEquals: {
                    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                    "token.actions.githubusercontent.com:sub": "repo:acme/shop:environment:prod",
                  },
                },
              },
            ],
          }),
        },
      },
      {
        address: "aws_iam_role_policy.deploy",
        type: "aws_iam_role_policy",
        values: {
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "EcrAuth",
                Effect: "Allow",
                Action: ["ecr:GetAuthorizationToken"],
                Resource: "*",
              },
              {
                Sid: "Push",
                Effect: "Allow",
                Action: ["ecr:PutImage"],
                Resource: "arn:aws:ecr:us-east-1:123:repository/app",
              },
            ],
          }),
        },
      },
      {
        address: "aws_db_instance.app",
        type: "aws_db_instance",
        values: { publicly_accessible: false, storage_encrypted: true },
      },
      {
        address: "aws_s3_bucket.uploads",
        type: "aws_s3_bucket",
        values: { bucket: "opscrew-shop-uploads" },
      },
      {
        address: "aws_s3_bucket_public_access_block.uploads",
        type: "aws_s3_bucket_public_access_block",
        values: {
          bucket: "opscrew-shop-uploads",
          block_public_acls: true,
          block_public_policy: true,
          ignore_public_acls: true,
          restrict_public_buckets: true,
        },
      },
      {
        address: "aws_s3_bucket_server_side_encryption_configuration.uploads",
        type: "aws_s3_bucket_server_side_encryption_configuration",
        values: { bucket: "opscrew-shop-uploads" },
      },
      {
        address: "aws_cloudwatch_log_group.app",
        type: "aws_cloudwatch_log_group",
        values: { retention_in_days: 30 },
      },
    ]);

    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    expect(results.length).toBeGreaterThanOrEqual(7);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("blocks wildcard IAM/OIDC, AdministratorAccess attachments, public RDS/Aurora, per-bucket missing S3 BPA/SSE, open DB SG ports, secrets in state, unbounded logs (blocking), and Private CA", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_role.bad_oidc",
        type: "aws_iam_role",
        values: {
          assume_role_policy: JSON.stringify({
            Statement: [
              {
                Effect: "Allow",
                Action: "sts:AssumeRoleWithWebIdentity",
                Condition: {
                  StringLike: {
                    "token.actions.githubusercontent.com:sub": "repo:acme/*",
                  },
                },
              },
            ],
          }),
        },
      },
      {
        address: "aws_iam_role_policy.admin",
        type: "aws_iam_role_policy",
        values: {
          policy: JSON.stringify({
            Statement: [{ Sid: "TooWide", Effect: "Allow", Action: "*", Resource: "*" }],
          }),
        },
      },
      {
        address: "aws_iam_role_policy_attachment.admin_attach",
        type: "aws_iam_role_policy_attachment",
        values: { policy_arn: "arn:aws:iam::aws:policy/AdministratorAccess" },
      },
      {
        address: "aws_db_instance.public",
        type: "aws_db_instance",
        values: { publicly_accessible: true, storage_encrypted: false },
      },
      {
        address: "aws_rds_cluster_instance.public_aurora",
        type: "aws_rds_cluster_instance",
        values: { publicly_accessible: true },
      },
      {
        address: "aws_s3_bucket.safe",
        type: "aws_s3_bucket",
        values: { bucket: "safe-bucket" },
      },
      {
        address: "aws_s3_bucket_public_access_block.safe",
        type: "aws_s3_bucket_public_access_block",
        values: {
          bucket: "safe-bucket",
          block_public_acls: true,
          block_public_policy: true,
          ignore_public_acls: true,
          restrict_public_buckets: true,
        },
      },
      {
        address: "aws_s3_bucket.exposed",
        type: "aws_s3_bucket",
        values: { bucket: "exposed-bucket" },
      },
      {
        address: "aws_security_group.db_open",
        type: "aws_security_group",
        values: {
          ingress: [
            { from_port: 5432, to_port: 5432, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] },
          ],
        },
      },
      {
        address: "aws_secretsmanager_secret_version.leaked",
        type: "aws_secretsmanager_secret_version",
        values: { secret_id: "x" },
      },
      {
        address: "aws_cloudwatch_log_group.unbounded",
        type: "aws_cloudwatch_log_group",
        values: {},
      },
      {
        address: "aws_acmpca_certificate_authority.expensive",
        type: "aws_acmpca_certificate_authority",
        values: {},
      },
    ]);

    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    const blockingIds = blockingPolicyFailures(results).map((r) => r.policyId);
    expect(blockingIds).toEqual(
      expect.arrayContaining([
        "aws-oidc-strict-sub",
        "aws-iam-least-privilege",
        "aws-rds-private",
        "aws-storage-encrypted-private",
        "aws-sg-no-open-sensitive-ports",
        "aws-no-secret-in-state",
        "aws-cloudwatch-retention",
        "aws-no-private-ca",
      ]),
    );
    // Bucket `exposed` must fail BPA even though `safe` has BPA enabled!
    expect(
      results.some(
        (r) =>
          !r.passed &&
          r.resource === "aws_s3_bucket.exposed" &&
          r.policyId === "aws-storage-encrypted-private",
      ),
    ).toBe(true);
  });

  it("fails closed when IAM policy or OIDC assume_role_policy is in after_unknown (Blocker #4)", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_role.unknown_oidc",
        type: "aws_iam_role",
        values: {},
        afterUnknown: { assume_role_policy: true },
      },
      {
        address: "aws_iam_role_policy.unknown_policy",
        type: "aws_iam_role_policy",
        values: {},
        afterUnknown: { policy: true },
      },
    ]);

    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    const blocking = blockingPolicyFailures(results);
    expect(blocking.map((b) => b.policyId)).toEqual(
      expect.arrayContaining(["aws-oidc-strict-sub", "aws-iam-least-privilege"]),
    );
  });

  it("lets a role at the files of one bucket, never at those of several (109)", () => {
    const passed = (...resources: string[]) =>
      evaluateAwsPlanPolicies(
        makePlanJson([
          {
            address: "aws_iam_role_policy.app_files",
            type: "aws_iam_role_policy",
            values: {
              policy: JSON.stringify({
                Statement: [
                  { Sid: "Files", Effect: "Allow", Action: ["s3:GetObject"], Resource: resources },
                ],
              }),
            },
          },
        ]),
        awsPlan(),
      ).every((result) => result.passed);
    expect(passed("arn:aws:s3:::opscrew-files-1", "arn:aws:s3:::opscrew-files-1/*")).toBe(true);
    for (const wide of ["arn:aws:s3:::*", "arn:aws:s3:::*/*", "arn:aws-cn:s3:::opscrew-*/*"]) {
      expect(passed("arn:aws:s3:::opscrew-files-1", wide)).toBe(false);
    }
  });

  it("passes bounded ECS Application Auto Scaling when deploy role holds no autoscaling permissions (058, ADR 0042 D11)", () => {
    const planJson = makePlanJson([
      {
        address: "aws_appautoscaling_target.app",
        type: "aws_appautoscaling_target",
        values: {
          service_namespace: "ecs",
          scalable_dimension: "ecs:service:DesiredCount",
          min_capacity: 1,
          max_capacity: 4,
        },
      },
      {
        address: "aws_appautoscaling_policy.app_cpu",
        type: "aws_appautoscaling_policy",
        values: {
          policy_type: "TargetTrackingScaling",
          target_tracking_scaling_policy_configuration: [
            {
              target_value: 70,
              scale_in_cooldown: 300,
              scale_out_cooldown: 60,
              disable_scale_in: true,
            },
          ],
        },
      },
      {
        address: "aws_iam_role_policy.github_deploy_least_privilege",
        type: "aws_iam_role_policy",
        values: {
          role: "opscrew-shop-prod-deploy",
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "DeployRollout",
                Effect: "Allow",
                Action: ["ecs:DescribeServices", "ecs:RegisterTaskDefinition", "ecs:UpdateService"],
                Resource: ["arn:aws:ecs:us-east-1:123:service/opscrew-shop-prod/*"],
              },
            ],
          }),
        },
      },
    ]);

    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(
      results.some((r) => r.policyId === "aws-autoscale-deploy-role-isolated" && r.passed),
    ).toBe(true);
    const updateServiceNote = results.find(
      (r) => r.policyId === "aws-autoscale-deploy-role-updateservice-note",
    );
    expect(updateServiceNote?.severity).toBe("info");
    expect(updateServiceNote?.passed).toBe(true);
    expect(updateServiceNote?.message).toContain("deploy branch");
    expect(updateServiceNote?.message).toContain("deploy workflow");
    expect(updateServiceNote?.message).toContain("GitHub environment");
    expect(updateServiceNote?.message).toContain("max_capacity");
    expect(updateServiceNote?.message).toContain("scale-in alarm");
    expect(updateServiceNote?.message).not.toMatch(/reconcil|enforces min\/max/i);
  });

  it("blocks ECS Application Auto Scaling when deploy role grants application-autoscaling/autoscaling permissions, bounds are invalid/unknown, or scale-in is enabled without plan authorization", () => {
    const planJson = makePlanJson([
      {
        address: "aws_appautoscaling_target.bad_bounds",
        type: "aws_appautoscaling_target",
        values: {
          service_namespace: "ecs",
          scalable_dimension: "ecs:service:DesiredCount",
          min_capacity: 2,
          max_capacity: 2,
        },
      },
      {
        address: "aws_appautoscaling_policy.unauthorized_scale_in",
        type: "aws_appautoscaling_policy",
        values: {
          policy_type: "TargetTrackingScaling",
          target_tracking_scaling_policy_configuration: [
            {
              target_value: 70,
              scale_in_cooldown: 300,
              scale_out_cooldown: 60,
              disable_scale_in: false,
            },
          ],
        },
      },
      {
        address: "aws_iam_role_policy.github_deploy_least_privilege",
        type: "aws_iam_role_policy",
        values: {
          role: "opscrew-shop-prod-deploy",
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "ForbiddenScaling",
                Effect: "Allow",
                Action: [
                  "application-autoscaling:RegisterScalableTarget",
                  "autoscaling:UpdateAutoScalingGroup",
                ],
                Resource: "arn:aws:application-autoscaling:us-east-1:123:scalable-target/*",
              },
            ],
          }),
        },
      },
    ]);

    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    const blockingIds = blockingPolicyFailures(results).map((r) => r.policyId);
    expect(blockingIds).toEqual(
      expect.arrayContaining(["aws-autoscale-bounds", "aws-autoscale-deploy-role-isolated"]),
    );
    expect(
      results.some(
        (r) =>
          !r.passed &&
          r.resource === "aws_appautoscaling_policy.unauthorized_scale_in" &&
          r.message.includes("allowScaleInRemoval"),
      ),
    ).toBe(true);
  });
});

describe("034 ec2-compose SSH open only as the plan allows (#87)", () => {
  const OPEN = ["0.0.0.0/0", "::/0"];

  function ec2Plan(sshAllowedCidrs: readonly string[], compute = "ec2-compose"): DeployPlan {
    const plan = awsPlan();
    return {
      ...plan,
      target: { ...plan.target, compute },
      security: { sshAllowedCidrs: [...sshAllowedCidrs] },
    } as unknown as DeployPlan;
  }

  function groupWith(ingress: Record<string, unknown>) {
    return makePlanJson([
      {
        address: "aws_security_group.app",
        type: "aws_security_group",
        values: { ingress: [ingress] },
      },
    ]);
  }

  const ssh = (cidrs: Record<string, unknown> = { cidr_blocks: ["0.0.0.0/0"] }) =>
    groupWith({ from_port: 22, to_port: 22, protocol: "tcp", ...cidrs });

  const sensitive = (planJson: unknown, plan: DeployPlan) =>
    evaluateAwsPlanPolicies(planJson, plan).filter(
      (r) => r.policyId === "aws-sg-no-open-sensitive-ports",
    );

  it("passes TCP 22 open to the internet on ec2-compose when the plan allows it, as on servers", () => {
    for (const cidrs of [
      { cidr_blocks: ["0.0.0.0/0"] },
      { ipv6_cidr_blocks: ["::/0"] },
      { cidr_blocks: ["0.0.0.0/0"], ipv6_cidr_blocks: ["::/0"] },
    ]) {
      const results = evaluateAwsPlanPolicies(ssh(cidrs), ec2Plan(OPEN));
      expect(sensitive(ssh(cidrs), ec2Plan(OPEN))).toEqual([]);
      const planned = results.find((r) => r.policyId === "ssh-not-public");
      expect(planned).toMatchObject({ passed: true, severity: "high" });
      expect(planned?.message).toContain(
        "open to the internet as the plan allows; only key logins are accepted",
      );
      expect(blockingPolicyFailures(results)).toEqual([]);
    }
  });

  it("refuses it when the plan narrows sshAllowedCidrs, or allows only the other family", () => {
    expect(sensitive(ssh(), ec2Plan(["203.0.113.0/24"]))).toHaveLength(1);
    expect(
      sensitive(ssh({ cidr_blocks: ["0.0.0.0/0"], ipv6_cidr_blocks: ["::/0"] }), ec2Plan(["::/0"])),
    ).toHaveLength(1);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(ssh(), ec2Plan(["203.0.113.0/24"]))),
    ).not.toEqual([]);
  });

  it("refuses port 22 open to the internet on every other AWS compute", () => {
    for (const compute of ["ecs-fargate", "ecs-ec2", "lightsail-containers", "lambda-web"]) {
      expect(sensitive(ssh(), ec2Plan(OPEN, compute))).toHaveLength(1);
    }
  });

  it("refuses wider ranges, all protocols, UDP and database ports even on ec2-compose", () => {
    for (const ingress of [
      { from_port: 0, to_port: 65535, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] },
      { from_port: 20, to_port: 22, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] },
      { from_port: 0, to_port: 0, protocol: "-1", cidr_blocks: ["0.0.0.0/0"] },
      { from_port: 22, to_port: 22, protocol: "udp", cidr_blocks: ["0.0.0.0/0"] },
      { from_port: 5432, to_port: 5432, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] },
      { from_port: 3306, to_port: 3306, protocol: "tcp", ipv6_cidr_blocks: ["::/0"] },
    ]) {
      expect(sensitive(groupWith(ingress), ec2Plan(OPEN))).toHaveLength(1);
    }
  });

  it("applies the same to standalone ingress rule resources", () => {
    const rule = (values: Record<string, unknown>) =>
      makePlanJson([
        {
          address: "aws_vpc_security_group_ingress_rule.ssh",
          type: "aws_vpc_security_group_ingress_rule",
          values,
        },
      ]);
    const tcp22 = { from_port: 22, to_port: 22, ip_protocol: "tcp", cidr_ipv4: "0.0.0.0/0" };
    expect(sensitive(rule(tcp22), ec2Plan(OPEN))).toEqual([]);
    expect(sensitive(rule(tcp22), ec2Plan(["203.0.113.0/24"]))).toHaveLength(1);
    expect(sensitive(rule(tcp22), ec2Plan(OPEN, "ecs-fargate"))).toHaveLength(1);
    expect(sensitive(rule({ ...tcp22, ip_protocol: "-1" }), ec2Plan(OPEN))).toHaveLength(1);
  });
});

describe("CloudFront in front of an AWS app fails closed (T3413)", () => {
  const LIST = "com.amazonaws.global.cloudfront.origin-facing";
  /** The internet-facing load balancer's rules, as the state holds them before the switch. */
  const INTERNET = [80, 443].map((port) => ({
    from_port: port,
    to_port: port,
    protocol: "tcp",
    cidr_blocks: ["0.0.0.0/0"],
    ipv6_cidr_blocks: [],
    prefix_list_ids: [],
    security_groups: [],
    self: false,
  }));

  function cloudFrontPlan(): DeployPlan {
    const plan = awsPlan();
    return {
      ...plan,
      target: {
        ...plan.target,
        compute: "ecs-fargate",
        pins: { cloudFront: true },
        components: {
          edge: {
            service: "cloudfront-acm",
            why: "CloudFront.",
            alternatives: [],
            monthlyCostUsd: 0,
            config: {},
          },
        },
      },
    } as unknown as DeployPlan;
  }

  type Resource = { address: string; type: string; values: Record<string, unknown> };
  type Options = {
    /** The state is refreshed: every id is known, as on every provision after the first. */
    refreshed?: boolean;
    internal?: boolean;
    listName?: string;
    /** Inline ingress of the load balancer's own group. */
    albIngress?: Record<string, unknown>[];
    extra?: Resource[];
    distribution?: boolean;
  };

  /**
   * The plan JSON OpsCrew's HCL gives with CloudFront live: the internal load balancer in its own
   * group and CloudFront's group, whose one rule admits the prefix list on 443. A refreshed plan
   * carries the ids (security groups, rules) and the refreshed groups' inline view of their rules.
   */
  function planJson(options: Options = {}) {
    const refreshed = options.refreshed === true;
    const ids = refreshed ? { alb: "sg-0a1b2c3d4e5f60001", cf: "sg-0a1b2c3d4e5f60002" } : undefined;
    const resources: Resource[] = [
      {
        address: "aws_lb.app",
        type: "aws_lb",
        values: {
          internal: options.internal ?? true,
          load_balancer_type: "application",
          ...(ids === undefined ? {} : { security_groups: [ids.alb, ids.cf] }),
        },
      },
      {
        address: "aws_security_group.alb",
        type: "aws_security_group",
        values: {
          ...(ids === undefined ? {} : { id: ids.alb }),
          ingress: options.albIngress ?? [],
          egress: [
            { from_port: 3000, to_port: 3000, protocol: "tcp", cidr_blocks: ["10.0.0.0/16"] },
          ],
        },
      },
      {
        address: "aws_security_group.cloudfront_origin",
        type: "aws_security_group",
        values: {
          ...(ids === undefined ? {} : { id: ids.cf }),
          ingress: refreshed
            ? [
                {
                  from_port: 443,
                  to_port: 443,
                  protocol: "tcp",
                  prefix_list_ids: ["pl-3b927c52"],
                  cidr_blocks: [],
                },
              ]
            : [],
        },
      },
      {
        address: "aws_vpc_security_group_ingress_rule.cloudfront_origin",
        type: "aws_vpc_security_group_ingress_rule",
        values: {
          from_port: 443,
          to_port: 443,
          ip_protocol: "tcp",
          ...(ids === undefined
            ? {}
            : { security_group_id: ids.cf, prefix_list_id: "pl-3b927c52" }),
        },
      },
      ...(options.distribution === false
        ? []
        : [
            {
              address: "aws_cloudfront_distribution.app",
              type: "aws_cloudfront_distribution",
              values: {},
            },
          ]),
      ...(options.extra ?? []),
    ];
    // The state before the switch: the load balancer's group still admits the internet. The HCL's
    // `ingress = []` plans those rules away; without it they'd stay in the planned values too.
    const prior = resources.map((resource) =>
      resource.address === "aws_security_group.alb"
        ? { ...resource, values: { ...resource.values, ingress: INTERNET } }
        : resource,
    );
    return {
      ...makePlanJson(resources),
      ...(refreshed ? { prior_state: { values: { root_module: { resources: prior } } } } : {}),
      configuration: {
        root_module: {
          resources: [
            {
              address: "data.aws_ec2_managed_prefix_list.cloudfront",
              mode: "data",
              type: "aws_ec2_managed_prefix_list",
              expressions: { name: { constant_value: options.listName ?? LIST } },
            },
            {
              address: "aws_lb.app",
              mode: "managed",
              type: "aws_lb",
              expressions: {
                security_groups: {
                  references: [
                    "aws_security_group.alb.id",
                    "aws_security_group.alb",
                    "aws_security_group.cloudfront_origin.id",
                    "aws_security_group.cloudfront_origin",
                  ],
                },
              },
            },
            {
              address: "aws_vpc_security_group_ingress_rule.cloudfront_origin",
              mode: "managed",
              type: "aws_vpc_security_group_ingress_rule",
              expressions: {
                security_group_id: {
                  references: [
                    "aws_security_group.cloudfront_origin.id",
                    "aws_security_group.cloudfront_origin",
                  ],
                },
                prefix_list_id: {
                  references: [
                    "data.aws_ec2_managed_prefix_list.cloudfront.id",
                    "data.aws_ec2_managed_prefix_list.cloudfront",
                  ],
                },
              },
            },
          ],
        },
      },
    };
  }

  const results = (json: unknown, plan = cloudFrontPlan()) =>
    evaluateAwsPlanPolicies(json, plan).filter((r) => r.policyId.startsWith("aws-cloudfront-"));
  const failed = (json: unknown) =>
    results(json)
      .filter((r) => !r.passed)
      .map((r) => r.policyId);

  it("passes the internal load balancer that admits only CloudFront, before and after a refresh", () => {
    for (const refreshed of [false, true]) {
      const json = planJson({ refreshed });
      expect(results(json).map((r) => r.policyId)).toEqual([
        "aws-cloudfront-origin-internal",
        "aws-cloudfront-origin-security-group",
      ]);
      expect(failed(json)).toEqual([]);
      expect(blockingPolicyFailures(evaluateAwsPlanPolicies(json, cloudFrontPlan()))).toEqual([]);
    }
  });

  it("blocks an internet-facing load balancer behind CloudFront", () => {
    for (const refreshed of [false, true]) {
      expect(failed(planJson({ refreshed, internal: false }))).toEqual([
        "aws-cloudfront-origin-internal",
      ]);
    }
  });

  it("blocks the load balancer's groups open to 0.0.0.0/0 or ::/0, found by reference or by id", () => {
    const open = [{ from_port: 80, to_port: 80, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] }];
    // A rule found only by its group's id, as in a refreshed state.
    const ipv6Rule: Resource = {
      address: "aws_vpc_security_group_ingress_rule.extra",
      type: "aws_vpc_security_group_ingress_rule",
      values: {
        security_group_id: "sg-0a1b2c3d4e5f60001",
        from_port: 8080,
        to_port: 8080,
        ip_protocol: "tcp",
        cidr_ipv6: "::/0",
      },
    };
    for (const json of [
      planJson({ albIngress: open }),
      planJson({ refreshed: true, albIngress: open }),
      planJson({ refreshed: true, extra: [ipv6Rule] }),
    ]) {
      expect(failed(json)).toEqual(["aws-cloudfront-origin-security-group"]);
      expect(results(json).find((r) => !r.passed)?.message).toContain("0.0.0.0/0 or ::/0");
    }
  });

  it("blocks the internet rules a refreshed state keeps when the plan doesn't remove them", () => {
    // ingress = [] in the HCL: the planned group admits nothing, whatever the state held.
    expect(failed(planJson({ refreshed: true }))).toEqual([]);
    // Without it, the rules in the state stay in the planned values.
    expect(failed(planJson({ refreshed: true, albIngress: INTERNET }))).toEqual([
      "aws-cloudfront-origin-security-group",
    ]);
  });

  it("blocks a load balancer that doesn't admit CloudFront's prefix list", () => {
    expect(failed(planJson({ listName: "com.amazonaws.us-east-1.s3" }))).toEqual([
      "aws-cloudfront-origin-security-group",
    ]);
  });

  it("checks nothing before the distribution exists, when the load balancer is still public", () => {
    const open = [{ from_port: 443, to_port: 443, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] }];
    expect(results(planJson({ distribution: false, internal: false, albIngress: open }))).toEqual(
      [],
    );
  });

  it("checks nothing for an AWS app without CloudFront", () => {
    expect(results(planJson(), awsPlan())).toEqual([]);
  });

  it("validates ec2-compose behind CloudFront (passes with prefix-list SG + KVS function, fails closed on gaps, T3415)", () => {
    const base = awsPlan();
    const ec2CfPlan = {
      ...base,
      target: {
        provider: "aws" as const,
        mode: "aws-managed" as const,
        region: "us-east-1",
        preset: "lean" as const,
        compute: "ec2-compose" as const,
        pins: { cloudFront: true },
        components: {
          compute: {
            service: "ec2-compose",
            why: "Single EC2 host",
            alternatives: [],
            monthlyCostUsd: 8,
            config: { instanceType: "t4g.micro", volumeGb: 20 },
          },
          edge: {
            service: "cloudfront-acm",
            why: "CloudFront in front of EC2 host",
            alternatives: [],
            monthlyCostUsd: 1,
            config: { cloudFront: true, validatedNames: "shop.example.com" },
          },
        },
        guardrails: {
          privateDatabase: true,
          encryptionAtRest: true,
          automatedBackups: true,
          s3BlockPublicAccess: true,
          leastPrivilegeIam: true,
          logRetention: true,
          noPrivateCa: true,
        },
        exceptions: [],
        observability: {
          logsRetentionDays: 30,
          containerInsights: false,
          alarms: true,
          managedGrafana: false,
          openSearch: false,
          tracing: "none" as const,
          otelCollector: false,
        },
      },
      security: {
        ...base.security,
        sshAllowedCidrs: ["0.0.0.0/0"],
        httpAllowedFrom: "edge" as const,
      },
    };

    const ec2PlanJson = (
      opts: {
        openWeb?: boolean;
        missingPrefixRule?: boolean;
        missingKvs?: boolean;
        unattachedFunction?: boolean;
        missingCustomOrigin?: boolean;
        inlineCustomHeader?: boolean;
        originProtocol?: string;
        sslProtocols?: string[];
      } = {},
    ) => ({
      planned_values: {
        root_module: {
          resources: [
            {
              address: "aws_cloudfront_distribution.app",
              type: "aws_cloudfront_distribution",
              values: {
                origin: [
                  {
                    ...(opts.missingCustomOrigin
                      ? {}
                      : {
                          custom_origin_config: [
                            {
                              origin_protocol_policy: opts.originProtocol ?? "https-only",
                              origin_ssl_protocols: opts.sslProtocols ?? ["TLSv1.2"],
                            },
                          ],
                        }),
                    ...(opts.inlineCustomHeader
                      ? { custom_header: [{ name: "X-Origin", value: "leaked" }] }
                      : {}),
                  },
                ],
                default_cache_behavior: [
                  {
                    function_association: opts.unattachedFunction
                      ? []
                      : [
                          {
                            event_type: "viewer-request",
                            function_arn: "arn:aws:cloudfront::123456789012:function/probes",
                          },
                        ],
                  },
                ],
              },
            },
            ...(opts.missingKvs
              ? []
              : [
                  {
                    address: "aws_cloudfront_key_value_store.origin_verify",
                    type: "aws_cloudfront_key_value_store",
                    values: { arn: "arn:aws:cloudfront::123456789012:key-value-store/origin" },
                  },
                  {
                    address: "aws_cloudfront_function.block_probes",
                    type: "aws_cloudfront_function",
                    values: {
                      arn: "arn:aws:cloudfront::123456789012:function/probes",
                      key_value_store_associations: [
                        "arn:aws:cloudfront::123456789012:key-value-store/origin",
                      ],
                    },
                  },
                ]),
            {
              address: "aws_instance.app",
              type: "aws_instance",
              values: { vpc_security_group_ids: ["sg-app", "sg-cf"] },
            },
            {
              address: "aws_security_group.app",
              type: "aws_security_group",
              values: {
                id: "sg-app",
                ingress: [
                  { from_port: 22, to_port: 22, protocol: "tcp", cidr_blocks: ["0.0.0.0/0"] },
                  ...(opts.openWeb
                    ? [
                        {
                          from_port: 443,
                          to_port: 443,
                          protocol: "tcp",
                          cidr_blocks: ["0.0.0.0/0"],
                        },
                      ]
                    : []),
                ],
              },
            },
            {
              address: "aws_security_group.cloudfront_origin",
              type: "aws_security_group",
              values: { id: "sg-cf", ingress: [] },
            },
            ...(opts.missingPrefixRule
              ? []
              : [
                  {
                    address: "aws_vpc_security_group_ingress_rule.cloudfront_origin",
                    type: "aws_vpc_security_group_ingress_rule",
                    values: {
                      security_group_id: "sg-cf",
                      from_port: 443,
                      to_port: 443,
                      ip_protocol: "tcp",
                    },
                  },
                ]),
          ],
        },
      },
      configuration: {
        root_module: {
          resources: [
            {
              address: "data.aws_ec2_managed_prefix_list.cloudfront",
              expressions: { name: { constant_value: LIST } },
            },
            {
              address: "aws_instance.app",
              expressions: {
                vpc_security_group_ids: {
                  references: [
                    "aws_security_group.app.id",
                    "aws_security_group.cloudfront_origin.id",
                  ],
                },
              },
            },
            {
              address: "aws_vpc_security_group_ingress_rule.cloudfront_origin",
              expressions: {
                security_group_id: { references: ["aws_security_group.cloudfront_origin.id"] },
                prefix_list_id: { references: ["data.aws_ec2_managed_prefix_list.cloudfront.id"] },
              },
            },
          ],
        },
      },
    });

    const failedEc2 = (json: unknown) =>
      results(json, ec2CfPlan)
        .filter((r) => !r.passed)
        .map((r) => r.policyId);

    expect(failedEc2(ec2PlanJson())).toEqual([]);
    expect(failedEc2(ec2PlanJson({ openWeb: true }))).toEqual([
      "aws-cloudfront-origin-security-group",
    ]);
    expect(failedEc2(ec2PlanJson({ missingPrefixRule: true }))).toEqual([
      "aws-cloudfront-origin-security-group",
    ]);
    expect(failedEc2(ec2PlanJson({ missingKvs: true }))).toEqual(["aws-cloudfront-origin-header"]);
    expect(failedEc2(ec2PlanJson({ inlineCustomHeader: true }))).toEqual([
      "aws-cloudfront-origin-header",
    ]);
    expect(failedEc2(ec2PlanJson({ originProtocol: "http-only" }))).toEqual([
      "aws-cloudfront-origin-header",
    ]);
    expect(failedEc2(ec2PlanJson({ missingCustomOrigin: true }))).toEqual([
      "aws-cloudfront-origin-header",
    ]);
    expect(failedEc2(ec2PlanJson({ sslProtocols: ["TLSv1", "TLSv1.2"] }))).toEqual([
      "aws-cloudfront-origin-header",
    ]);
    expect(failedEc2(ec2PlanJson({ unattachedFunction: true }))).toEqual([
      "aws-cloudfront-origin-header",
    ]);
  });
});

describe("114 Wave 1 EC2 + EBS container database SecOps policies (T11401)", () => {
  function cleanEc2DbPlanJson() {
    return {
      planned_values: {
        root_module: {
          resources: [
            {
              address: "aws_instance.db",
              type: "aws_instance",
              name: "db",
              mode: "managed",
              values: {
                associate_public_ip_address: false,
                user_data:
                  '#!/usr/bin/env bash\nset -euo pipefail\nPOSTGRES_PASSWORD="$(cat /var/lib/opscrew-db/.bootstrap)"\n',
                tags: { OpsCrewRole: "database", OpsCrewDbHost: "true" },
              },
            },
            {
              address: "aws_ebs_volume.db",
              type: "aws_ebs_volume",
              name: "db",
              mode: "managed",
              values: {
                encrypted: true,
                type: "gp3",
                size: 20,
                tags: { OpsCrewDbVolume: "true" },
              },
            },
            {
              address: "aws_security_group.db",
              type: "aws_security_group",
              name: "db",
              mode: "managed",
              values: {
                ingress: [
                  {
                    from_port: 5432,
                    to_port: 5432,
                    protocol: "tcp",
                    security_groups: ["sg-app"],
                  },
                ],
              },
            },
          ],
        },
      },
      resource_changes: [
        {
          address: "aws_instance.db",
          type: "aws_instance",
          change: {
            actions: ["create"],
            before: null as Record<string, unknown> | null,
            after: { tags: { OpsCrewRole: "database" } } as Record<string, unknown> | null,
          },
        },
        {
          address: "aws_ebs_volume.db",
          type: "aws_ebs_volume",
          change: {
            actions: ["create"],
            before: null as Record<string, unknown> | null,
            after: { tags: { OpsCrewDbVolume: "true" } } as Record<string, unknown> | null,
          },
        },
      ],
      configuration: {
        root_module: {
          resources: [
            {
              address: "aws_instance.db",
              expressions: {
                subnet_id: { references: ["local.private_subnet_ids"] },
              },
            },
          ],
        },
      },
    };
  }

  it("passes a clean private encrypted EC2+EBS database plan with zero secrets in user_data", () => {
    const results = evaluateAwsPlanPolicies(cleanEc2DbPlanJson(), awsPlan());
    expect(blockingPolicyFailures(results)).toEqual([]);
  });

  it("fails closed when an aws_ebs_volume has encrypted != true (false, omitted, or unknown)", () => {
    for (const [values, afterUnknown] of [
      [{ encrypted: false, type: "gp3", size: 20 }, undefined],
      [{ type: "gp3", size: 20 }, undefined],
      [{ type: "gp3", size: 20 }, { encrypted: true }],
    ] as const) {
      const planJson = makePlanJson([
        {
          address: "aws_ebs_volume.db",
          type: "aws_ebs_volume",
          values: { ...values },
          ...(afterUnknown === undefined ? {} : { afterUnknown: { ...afterUnknown } }),
        },
      ]);
      const failed = blockingPolicyFailures(evaluateAwsPlanPolicies(planJson, awsPlan()));
      expect(failed.some((f) => f.policyId === "aws-ebs-encrypted")).toBe(true);
    }
  });

  it("fails closed when aws_security_group.db opens any DB or SSH port to 0.0.0.0/0 or ::/0 (even on ec2-compose)", () => {
    const ec2ComposePlan = {
      ...awsPlan(),
      security: { sshAllowedCidrs: ["0.0.0.0/0", "::/0"] },
      target: { ...(awsPlan().target as Record<string, unknown>), compute: "ec2-compose" },
    } as unknown as DeployPlan;

    for (const [port, cidr] of [
      [5432, "0.0.0.0/0"],
      [3306, "::/0"],
      [22, "0.0.0.0/0"],
    ] as const) {
      const planJson = makePlanJson([
        {
          address: "aws_security_group.db",
          type: "aws_security_group",
          values: {
            ingress: [
              {
                from_port: port,
                to_port: port,
                protocol: "tcp",
                ...(cidr === "::/0" ? { ipv6_cidr_blocks: [cidr] } : { cidr_blocks: [cidr] }),
              },
            ],
          },
        },
      ]);
      const failed = blockingPolicyFailures(evaluateAwsPlanPolicies(planJson, ec2ComposePlan));
      expect(failed.some((f) => f.policyId === "aws-sg-no-open-sensitive-ports")).toBe(true);
    }
  });

  it("fails closed when a database EC2 machine has a public address, public subnet, or Elastic IP", () => {
    // associate_public_ip_address = true
    const pubIp = cleanEc2DbPlanJson();
    pubIp.planned_values.root_module.resources[0]!.values.associate_public_ip_address = true;
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(pubIp, awsPlan())).some(
        (f) => f.policyId === "aws-ec2-db-private",
      ),
    ).toBe(true);

    // Public subnet reference
    const pubSubnet = cleanEc2DbPlanJson();
    pubSubnet.configuration.root_module.resources[0]!.expressions.subnet_id.references = [
      "local.public_subnet_ids",
    ];
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(pubSubnet, awsPlan())).some(
        (f) => f.policyId === "aws-ec2-db-private",
      ),
    ).toBe(true);

    // Elastic IP attached to aws_instance.db
    const withEip = cleanEc2DbPlanJson();
    withEip.planned_values.root_module.resources.push({
      address: "aws_eip.db",
      type: "aws_eip",
      name: "db",
      mode: "managed",
      values: { domain: "vpc" },
    } as never);
    withEip.configuration.root_module.resources.push({
      address: "aws_eip.db",
      expressions: { instance: { references: ["aws_instance.db.id"] } },
    } as never);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(withEip, awsPlan())).some(
        (f) => f.policyId === "aws-ec2-db-private",
      ),
    ).toBe(true);
  });

  it("fails closed when a plan outside destroy would replace or delete the DB machine or EBS volume, and allows destroy", () => {
    const replacing = cleanEc2DbPlanJson();
    replacing.resource_changes = [
      {
        address: "aws_instance.db",
        type: "aws_instance",
        change: {
          actions: ["delete", "create"],
          before: { tags: { OpsCrewRole: "database" } },
          after: { tags: { OpsCrewRole: "database" } },
        },
      },
      {
        address: "aws_ebs_volume.db",
        type: "aws_ebs_volume",
        change: {
          actions: ["delete"],
          before: { tags: { OpsCrewDbVolume: "true" } },
          after: null,
        },
      },
    ];
    const outsideDestroy = blockingPolicyFailures(evaluateAwsPlanPolicies(replacing, awsPlan()));
    expect(
      outsideDestroy.filter((f) => f.policyId === "aws-ec2-db-no-unintended-replace").length,
    ).toBe(2);

    // During destroy (`planKind: "removal"`), deletion is allowed
    const duringDestroy = blockingPolicyFailures(
      evaluateAwsPlanPolicies(replacing, awsPlan(), { planKind: "removal" }),
    );
    expect(duringDestroy.some((f) => f.policyId === "aws-ec2-db-no-unintended-replace")).toBe(
      false,
    );
  });

  it("fails closed when EC2 user_data or user_data_base64 contains password or secret literals", () => {
    const literalPw = ["not", "a", "real", "pw", "123"].join("_");
    const withLiteral = cleanEc2DbPlanJson();
    withLiteral.planned_values.root_module.resources[0]!.values.user_data =
      `#!/bin/sh\nPOSTGRES_PASSWORD=${literalPw}\n`;
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(withLiteral, awsPlan())).some(
        (f) => f.policyId === "aws-ec2-user-data-no-secrets",
      ),
    ).toBe(true);

    const withBase64 = cleanEc2DbPlanJson();
    withBase64.planned_values.root_module.resources[0]!.values.user_data = "";
    (
      withBase64.planned_values.root_module.resources[0]!.values as Record<string, unknown>
    ).user_data_base64 = Buffer.from(
      `DATABASE_URL=postgres://app:${literalPw}@10.0.1.5:5432/app`,
    ).toString("base64");
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(withBase64, awsPlan())).some(
        (f) => f.policyId === "aws-ec2-user-data-no-secrets",
      ),
    ).toBe(true);

    // L3: even when planned_values only carries a SHA-1 hash of user_data, configuration expression
    // and rendered HCL file checks still catch plaintext password literals.
    const hashedValueWithExpr = cleanEc2DbPlanJson();
    hashedValueWithExpr.planned_values.root_module.resources[0]!.values.user_data =
      "da39a3ee5e6b4b0d3255bfef95601890afd80709";
    (
      hashedValueWithExpr.configuration.root_module.resources[0]!.expressions as Record<
        string,
        unknown
      >
    ).user_data = {
      constant_value: `#!/usr/bin/env bash\nMYSQL_ROOT_PASSWORD=${literalPw}\n`,
    };
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(hashedValueWithExpr, awsPlan())).some(
        (f) => f.policyId === "aws-ec2-user-data-no-secrets",
      ),
    ).toBe(true);

    const renderedBad = evaluateAwsRenderedFilesPolicies([
      {
        path: "infra/database.tf",
        content: `resource "aws_instance" "db" {\n  user_data = <<-EOF\nPOSTGRES_PASSWORD=${literalPw}\nEOF\n}\n`,
      },
      {
        path: "infra/compute.tf",
        content: `locals {\n  app_secret_arns = {\n    APP_SECRET = "arn:\${local.partition}:ssm:us-east-1:123456789012:parameter/opscrew/app/prod/APP_SECRET"\n  }\n}\n`,
      },
    ]);
    expect(blockingPolicyFailures(renderedBad).map((f) => [f.policyId, f.resource])).toEqual([
      ["aws-ec2-user-data-no-secrets", "infra/database.tf"],
    ]);

    const renderedB64Bad = evaluateAwsRenderedFilesPolicies([
      {
        path: "infra/database.tf",
        content: `resource "aws_instance" "db" {\n  user_data_base64 = "${Buffer.from(`MYSQL_ROOT_PASSWORD=${literalPw}\n`).toString("base64")}"\n}\n`,
      },
    ]);
    expect(
      blockingPolicyFailures(renderedB64Bad).some(
        (f) => f.policyId === "aws-ec2-user-data-no-secrets",
      ),
    ).toBe(true);
  });

  it("B9: forbids AmazonSSMManagedInstanceCore on DB role while allowing minimal SSM agent channel inline policy + single-ARN GetParameter", () => {
    const broadSsm = cleanEc2DbPlanJson();
    broadSsm.planned_values.root_module.resources.push({
      address: "aws_iam_role_policy_attachment.db_ssm",
      type: "aws_iam_role_policy_attachment",
      name: "db_ssm",
      mode: "managed",
      values: {
        role: "opscrew-shop-prod-db-host",
        policy_arn: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
      },
    } as never);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(broadSsm, awsPlan())).some(
        (f) => f.policyId === "aws-iam-least-privilege",
      ),
    ).toBe(true);

    const scopedSsm = cleanEc2DbPlanJson();
    scopedSsm.planned_values.root_module.resources.push({
      address: "aws_iam_role_policy.db_admin",
      type: "aws_iam_role_policy",
      name: "db_admin",
      mode: "managed",
      values: {
        role: "opscrew-shop-prod-db-host",
        policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "SsmAgentChannel",
              Effect: "Allow",
              Action: [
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
                "ec2messages:SendReply",
              ],
              Resource: "*",
            },
            {
              Sid: "ReadEphemeralDbPassword",
              Effect: "Allow",
              Action: ["ssm:GetParameter"],
              Resource:
                "arn:aws:ssm:us-east-1:123456789012:parameter/opscrew-db/shop/prod/password",
            },
          ],
        }),
      },
    } as never);
    expect(blockingPolicyFailures(evaluateAwsPlanPolicies(scopedSsm, awsPlan()))).toEqual([]);
  });
});

describe("114 Wave 2 Amazon SES SecOps static policies (T11405)", () => {
  const validSesPolicyDoc = (actions: readonly string[]) =>
    JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "SesSendScopedToIdentity",
          Effect: "Allow",
          Action: actions,
          Resource: "arn:aws:ses:us-east-1:123456789012:identity/example.com",
        },
      ],
    });

  it("passes least-privilege SES SMTP user policy and SES API role policy scoped to the domain identity ARN", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_user_policy.ses_smtp",
        type: "aws_iam_user_policy",
        values: {
          name: "opscrew-shop-prod-ses-smtp",
          policy: validSesPolicyDoc(["ses:SendRawEmail"]),
        },
      },
      {
        address: "aws_iam_role_policy.app_ses",
        type: "aws_iam_role_policy",
        values: {
          name: "opscrew-shop-prod-ses-api",
          policy: validSesPolicyDoc(["ses:SendEmail", "ses:SendRawEmail"]),
        },
      },
    ]);
    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(results.filter((r) => r.policyId === "aws-ses-least-privilege").length).toBe(2);
  });

  it("does not block unrelated AWS plans whose app name contains 'ses' (e.g. courses, sessions) (B1)", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_role_policy.github_deploy_least_privilege",
        type: "aws_iam_role_policy",
        values: {
          name: "opscrew-courses-prod-deploy-policy",
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "EcsDeploy",
                Effect: "Allow",
                Action: ["ecs:UpdateService"],
                Resource: "arn:aws:ecs:us-east-1:123456789012:service/courses/courses",
              },
            ],
          }),
        },
      },
      {
        address: "aws_iam_role_policy.app_secrets",
        type: "aws_iam_role_policy",
        values: {
          name: "opscrew-sessions-prod-secrets",
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "ReadParams",
                Effect: "Allow",
                Action: ["ssm:GetParameters"],
                Resource: "arn:aws:ssm:us-east-1:123456789012:parameter/opscrew/sessions/prod/*",
              },
            ],
          }),
        },
      },
    ]);
    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    expect(results.filter((r) => r.policyId === "aws-ses-least-privilege")).toEqual([]);
    expect(blockingPolicyFailures(results)).toEqual([]);
  });

  it("allows SES IAM policies scoped to both domain identity and configuration-set ARNs (L4)", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_user_policy.ses_smtp",
        type: "aws_iam_user_policy",
        values: {
          name: "opscrew-shop-prod-ses-smtp",
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "SesSendRawEmail",
                Effect: "Allow",
                Action: ["ses:SendRawEmail"],
                Resource: [
                  "arn:aws:ses:us-east-1:123456789012:identity/example.com",
                  "arn:aws:ses:us-east-1:123456789012:configuration-set/opscrew-shop-prod",
                ],
              },
            ],
          }),
        },
      },
    ]);
    const results = evaluateAwsPlanPolicies(planJson, awsPlan());
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(results.filter((r) => r.policyId === "aws-ses-least-privilege")).toHaveLength(1);
  });

  it("fails closed when aws_iam_access_key appears in plan JSON or rendered HCL", () => {
    const planJson = makePlanJson([
      {
        address: "aws_iam_access_key.ses_smtp",
        type: "aws_iam_access_key",
        values: { user: "opscrew-shop-prod-ses-smtp" },
      },
    ]);
    const failures = blockingPolicyFailures(evaluateAwsPlanPolicies(planJson, awsPlan()));
    expect(failures.some((f) => f.policyId === "aws-no-iam-access-key-in-state")).toBe(true);

    const renderedFailures = blockingPolicyFailures(
      evaluateAwsRenderedFilesPolicies([
        {
          path: "infra/ses.tf",
          content:
            'resource "aws_iam_access_key" "ses_smtp" {\n  user = aws_iam_user.ses_smtp.name\n}\n',
        },
      ]),
    );
    expect(renderedFailures.some((f) => f.policyId === "aws-no-iam-access-key-in-state")).toBe(
      true,
    );
  });

  it("fails closed on wildcard SES actions, wildcard identity ARNs, Resource: *, and unknown SES policies", () => {
    const wildcardActionPlan = makePlanJson([
      {
        address: "aws_iam_user_policy.ses_smtp",
        type: "aws_iam_user_policy",
        values: {
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "Bad",
                Effect: "Allow",
                Action: ["ses:*"],
                Resource: "arn:aws:ses:us-east-1:123456789012:identity/example.com",
              },
            ],
          }),
        },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(wildcardActionPlan, awsPlan())).some(
        (f) => f.policyId === "aws-ses-least-privilege",
      ),
    ).toBe(true);

    const wildcardResourcePlan = makePlanJson([
      {
        address: "aws_iam_role_policy.app_ses",
        type: "aws_iam_role_policy",
        values: {
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "BadRes",
                Effect: "Allow",
                Action: ["ses:SendRawEmail"],
                Resource: "arn:aws:ses:us-east-1:123456789012:identity/*",
              },
            ],
          }),
        },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(wildcardResourcePlan, awsPlan())).some(
        (f) => f.policyId === "aws-ses-least-privilege",
      ),
    ).toBe(true);

    const starResourcePlan = makePlanJson([
      {
        address: "aws_iam_user_policy.ses_smtp",
        type: "aws_iam_user_policy",
        values: {
          policy: JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "StarRes",
                Effect: "Allow",
                Action: ["ses:SendRawEmail"],
                Resource: "*",
              },
            ],
          }),
        },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(starResourcePlan, awsPlan())).some(
        (f) => f.policyId === "aws-ses-least-privilege",
      ),
    ).toBe(true);

    const unknownPolicyPlan = makePlanJson([
      {
        address: "aws_iam_user_policy.ses_smtp",
        type: "aws_iam_user_policy",
        values: { name: "opscrew-shop-prod-ses-smtp" },
        afterUnknown: { policy: true },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(unknownPolicyPlan, awsPlan())).some(
        (f) => f.policyId === "aws-ses-least-privilege",
      ),
    ).toBe(true);
  });
});

describe("114 Wave 3 Aurora Serverless v2 SecOps policies (T11409)", () => {
  function cleanAuroraPlanJson(engine: "aurora-postgresql" | "aurora-mysql" = "aurora-postgresql") {
    const isPg = engine === "aurora-postgresql";
    return {
      planned_values: {
        root_module: {
          resources: [
            {
              address: "aws_rds_cluster_parameter_group.app",
              type: "aws_rds_cluster_parameter_group",
              name: "app",
              mode: "managed",
              values: {
                name: "opscrew-shop-prod-aurora",
                family: isPg ? "aurora-postgresql16" : "aurora-mysql8.0",
                parameter: [
                  {
                    name: isPg ? "rds.force_ssl" : "require_secure_transport",
                    value: isPg ? "1" : "ON",
                  },
                ],
              },
            },
            {
              address: "aws_rds_cluster.app",
              type: "aws_rds_cluster",
              name: "app",
              mode: "managed",
              values: {
                cluster_identifier: "opscrew-shop-prod",
                engine,
                storage_encrypted: true,
                manage_master_user_password: true,
                db_cluster_parameter_group_name: "opscrew-shop-prod-aurora",
              },
            },
            {
              address: "aws_rds_cluster_instance.writer",
              type: "aws_rds_cluster_instance",
              name: "writer",
              mode: "managed",
              values: {
                identifier: "opscrew-shop-prod-writer",
                instance_class: "db.serverless",
                publicly_accessible: false,
              },
            },
          ],
        },
      },
      configuration: {
        root_module: {
          resources: [
            {
              address: "aws_rds_cluster.app",
              expressions: {
                db_cluster_parameter_group_name: {
                  references: ["aws_rds_cluster_parameter_group.app.name"],
                },
              },
            },
          ],
        },
      },
    };
  }

  it("passes clean encrypted private TLS-enforced Aurora PostgreSQL and MySQL plans", () => {
    expect(
      blockingPolicyFailures(
        evaluateAwsPlanPolicies(cleanAuroraPlanJson("aurora-postgresql"), awsPlan()),
      ),
    ).toEqual([]);
    expect(
      blockingPolicyFailures(
        evaluateAwsPlanPolicies(cleanAuroraPlanJson("aurora-mysql"), awsPlan()),
      ),
    ).toEqual([]);
  });

  it("fails closed when aws_rds_cluster has storage_encrypted != true (false, omitted, or unknown)", () => {
    for (const [val, unknown] of [
      [false, false],
      [undefined, false],
      [undefined, true],
    ] as const) {
      const plan = cleanAuroraPlanJson();
      const cluster = plan.planned_values.root_module.resources[1]!;
      if (val === undefined) {
        delete (cluster.values as Record<string, unknown>).storage_encrypted;
      } else {
        (cluster.values as Record<string, unknown>).storage_encrypted = val;
      }
      if (unknown) {
        (plan as Record<string, unknown>).resource_changes = [
          {
            address: "aws_rds_cluster.app",
            type: "aws_rds_cluster",
            change: {
              actions: ["create"],
              after: cluster.values,
              after_unknown: { storage_encrypted: true },
            },
          },
        ];
      }
      const failed = blockingPolicyFailures(evaluateAwsPlanPolicies(plan, awsPlan()));
      expect(failed.some((f) => f.policyId === "aws-storage-encrypted-private")).toBe(true);
    }
  });

  it("fails closed when aws_rds_cluster_instance has publicly_accessible != false (true, omitted, or unknown)", () => {
    for (const [val, unknown] of [
      [true, false],
      [undefined, false],
      [undefined, true],
    ] as const) {
      const plan = cleanAuroraPlanJson();
      const inst = plan.planned_values.root_module.resources[2]!;
      if (val === undefined) {
        delete (inst.values as Record<string, unknown>).publicly_accessible;
      } else {
        (inst.values as Record<string, unknown>).publicly_accessible = val;
      }
      if (unknown) {
        (plan as Record<string, unknown>).resource_changes = [
          {
            address: "aws_rds_cluster_instance.writer",
            type: "aws_rds_cluster_instance",
            change: {
              actions: ["create"],
              after: inst.values,
              after_unknown: { publicly_accessible: true },
            },
          },
        ];
      }
      const failed = blockingPolicyFailures(evaluateAwsPlanPolicies(plan, awsPlan()));
      expect(failed.some((f) => f.policyId === "aws-rds-private")).toBe(true);
    }
  });

  it("fails closed when cluster parameter group is missing or does not enforce TLS", () => {
    const missingPg = cleanAuroraPlanJson("aurora-postgresql");
    missingPg.planned_values.root_module.resources.shift();
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(missingPg, awsPlan())).some(
        (f) => f.policyId === "aws-aurora-tls-enforced",
      ),
    ).toBe(true);

    const disabledPgTls = cleanAuroraPlanJson("aurora-postgresql");
    disabledPgTls.planned_values.root_module.resources[0]!.values.parameter = [
      { name: "rds.force_ssl", value: "0" },
    ];
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(disabledPgTls, awsPlan())).some(
        (f) => f.policyId === "aws-aurora-tls-enforced",
      ),
    ).toBe(true);

    const disabledMysqlTls = cleanAuroraPlanJson("aurora-mysql");
    disabledMysqlTls.planned_values.root_module.resources[0]!.values.parameter = [
      { name: "require_secure_transport", value: "OFF" },
    ];
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(disabledMysqlTls, awsPlan())).some(
        (f) => f.policyId === "aws-aurora-tls-enforced",
      ),
    ).toBe(true);
  });

  it("fails closed when aws_rds_cluster sets plaintext master_password in plan JSON or rendered HCL", () => {
    const withMasterPw = cleanAuroraPlanJson("aurora-postgresql");
    (
      withMasterPw.planned_values.root_module.resources[1]!.values as Record<string, unknown>
    ).master_password = fakeSecret("aws-secret-access-key");
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(withMasterPw, awsPlan())).some(
        (f) => f.policyId === "aws-no-secret-in-state",
      ),
    ).toBe(true);

    const hclWithPw = evaluateAwsRenderedFilesPolicies([
      {
        path: "database.tf",
        content: `resource "aws_rds_cluster" "app" {\n  master_password = "${fakeSecret("aws-secret-access-key")}"\n}\n`,
      },
    ]);
    expect(
      blockingPolicyFailures(hclWithPw).some((f) => f.policyId === "aws-no-secret-in-state"),
    ).toBe(true);

    // ignore_changes = [manage_master_user_password, master_password] must NOT false-positive.
    const cleanHcl = evaluateAwsRenderedFilesPolicies([
      {
        path: "database.tf",
        content: `resource "aws_rds_cluster" "app" {\n  manage_master_user_password = true\n  lifecycle {\n    ignore_changes = [manage_master_user_password, master_password]\n  }\n}\n`,
      },
    ]);
    expect(blockingPolicyFailures(cleanHcl)).toEqual([]);
  });
});

describe("114 Wave 4 MongoDB Atlas SecOps policies (T11413)", () => {
  function cleanAtlasPlanJson() {
    return makePlanJson([
      {
        address: "mongodbatlas_project.app",
        type: "mongodbatlas_project",
        values: { name: "opscrew-shop-prod", org_id: "650000000000000000000001" },
      },
      {
        address: "mongodbatlas_advanced_cluster.app",
        type: "mongodbatlas_advanced_cluster",
        values: {
          name: "opscrew-shop-prod",
          cluster_type: "REPLICASET",
          backup_enabled: true,
          pit_enabled: true,
          replication_specs: [
            {
              region_configs: [
                {
                  provider_name: "AWS",
                  region_name: "US_EAST_1",
                  electable_specs: { instance_size: "M10", node_count: 3 },
                },
              ],
            },
          ],
        },
      },
    ]);
  }

  it("passes clean dedicated M10+ Atlas cluster with backup_enabled + pit_enabled and zero DB users in state", () => {
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(cleanAtlasPlanJson(), awsPlan())),
    ).toEqual([]);
  });

  it("fails closed if mongodbatlas_database_user sets password in plan JSON, unknown, config expressions, or rendered HCL", () => {
    const withVal = makePlanJson([
      {
        address: "mongodbatlas_database_user.app",
        type: "mongodbatlas_database_user",
        values: {
          username: "opscrew_a",
          password: fakeSecret("aws-secret-access-key"),
        },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(withVal, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-no-db-user-in-state",
      ),
    ).toBe(true);

    const withUnknown = makePlanJson([
      {
        address: "mongodbatlas_database_user.app",
        type: "mongodbatlas_database_user",
        values: { username: "opscrew_a" },
        afterUnknown: { password: true },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(withUnknown, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-no-db-user-in-state",
      ),
    ).toBe(true);

    const hclWithDbUser = evaluateAwsRenderedFilesPolicies([
      {
        path: "database.tf",
        content:
          'resource "mongodbatlas_database_user" "app" {\n  username = "opscrew"\n  password = var.db_password\n}\n',
      },
    ]);
    expect(
      blockingPolicyFailures(hclWithDbUser).some(
        (f) => f.policyId === "aws-atlas-no-db-user-in-state",
      ),
    ).toBe(true);
  });

  it("fails closed on Atlas 0.0.0.0/0 IP access list, public-only Flex/M0 tiers, or disabled backups/PITR", () => {
    const openIp = makePlanJson([
      {
        address: "mongodbatlas_project_ip_access_list.open",
        type: "mongodbatlas_project_ip_access_list",
        values: { cidr_block: "0.0.0.0/0" },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(openIp, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-private-network",
      ),
    ).toBe(true);

    const unknownIp = makePlanJson([
      {
        address: "mongodbatlas_project_ip_access_list.unknown",
        type: "mongodbatlas_project_ip_access_list",
        values: {},
        afterUnknown: { cidr_block: true },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(unknownIp, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-private-network",
      ),
    ).toBe(true);

    const flexCluster = makePlanJson([
      {
        address: "mongodbatlas_flex_cluster.app",
        type: "mongodbatlas_flex_cluster",
        values: { name: "opscrew-shop-prod" },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(flexCluster, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-private-network",
      ),
    ).toBe(true);

    const m0Cluster = makePlanJson([
      {
        address: "mongodbatlas_advanced_cluster.app",
        type: "mongodbatlas_advanced_cluster",
        values: {
          name: "opscrew-shop-prod",
          backup_enabled: true,
          pit_enabled: true,
          replication_specs: [
            {
              region_configs: [
                {
                  provider_name: "TENANT",
                  electable_specs: { instance_size: "M0" },
                },
              ],
            },
          ],
        },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(m0Cluster, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-private-network",
      ),
    ).toBe(true);

    const noPit = makePlanJson([
      {
        address: "mongodbatlas_advanced_cluster.app",
        type: "mongodbatlas_advanced_cluster",
        values: {
          name: "opscrew-shop-prod",
          backup_enabled: true,
          pit_enabled: false,
          replication_specs: [
            {
              region_configs: [
                {
                  provider_name: "AWS",
                  electable_specs: { instance_size: "M10", node_count: 3 },
                },
              ],
            },
          ],
        },
      },
    ]);
    expect(
      blockingPolicyFailures(evaluateAwsPlanPolicies(noPit, awsPlan())).some(
        (f) => f.policyId === "aws-atlas-backup-enabled",
      ),
    ).toBe(true);

    const hclOpenIp = evaluateAwsRenderedFilesPolicies([
      {
        path: "database.tf",
        content:
          'resource "mongodbatlas_project_ip_access_list" "all" {\n  cidr_block = "0.0.0.0/0"\n}\n',
      },
    ]);
    expect(
      blockingPolicyFailures(hclOpenIp).some((f) => f.policyId === "aws-atlas-private-network"),
    ).toBe(true);

    // L5: bounded resource block check does NOT false-positive when a separate resource later has 0.0.0.0/0
    const hclPrivateThenOther = evaluateAwsRenderedFilesPolicies([
      {
        path: "database.tf",
        content: [
          'resource "mongodbatlas_project_ip_access_list" "vpc" {',
          "  cidr_block = local.vpc_cidr_blocks[0]",
          "}",
          'resource "aws_security_group_rule" "alb_https" {',
          '  cidr_blocks = ["0.0.0.0/0"]',
          "}",
        ].join("\n"),
      },
    ]);
    expect(
      blockingPolicyFailures(hclPrivateThenOther).some(
        (f) => f.policyId === "aws-atlas-private-network",
      ),
    ).toBe(false);
  });
});
