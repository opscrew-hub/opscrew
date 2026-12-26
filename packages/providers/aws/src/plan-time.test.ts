import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

/**
 * OpsCrew's policy gate reads every IAM document from the plan before the first apply and refuses
 * one OpenTofu only knows after it (`after_unknown`): `jsonencode` of anything that refers to a
 * resource's attribute (an ARN, an id) is unknown while that resource is still to be created. So
 * every IAM document may refer only to variables, data sources and locals built from them (#87).
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

const VARIANTS: ReadonlyArray<{
  name: string;
  preset: "lean" | "balanced" | "production-ha";
  sets: string[];
  appKind?: "fullstack" | "worker";
  /** With a bucket for the app's files (feature 109). */
  files?: true;
}> = [
  { name: "ecs-fargate with a bucket", preset: "balanced", sets: [], files: true },
  {
    name: "ecs-ec2 with a bucket",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2"],
    files: true,
  },
  {
    name: "ec2-compose with a bucket",
    preset: "lean",
    sets: ["compute.service=ec2-compose"],
    files: true,
  },
  {
    name: "lambda-web with a bucket",
    preset: "lean",
    sets: ["compute.service=lambda-web"],
    files: true,
  },
  { name: "lambda-web", preset: "lean", sets: ["compute.service=lambda-web"] },
  {
    name: "lambda-web, Secrets Manager",
    preset: "lean",
    sets: ["compute.service=lambda-web", "secrets.service=secrets-manager-bundle"],
  },
  { name: "lightsail-containers", preset: "lean", sets: ["compute.service=lightsail-containers"] },
  {
    name: "lightsail-containers, Secrets Manager",
    preset: "lean",
    sets: ["compute.service=lightsail-containers", "secrets.service=secrets-manager-bundle"],
  },
  {
    name: "ecs-fargate lean, no NAT",
    preset: "lean",
    sets: ["compute.service=ecs-fargate", "pins.noNat=true"],
  },
  { name: "ecs-fargate production-ha", preset: "production-ha", sets: [] },
  { name: "ecs-fargate worker", preset: "balanced", sets: [], appKind: "worker" },
  { name: "ecs-ec2", preset: "balanced", sets: ["compute.service=ecs-ec2"] },
  {
    name: "ecs-fargate with Application Auto Scaling",
    preset: "balanced",
    sets: [
      "compute.minCopies=1",
      "compute.maxCopies=4",
      "compute.cpuTargetPercent=70",
      "compute.requestsPerTarget=500",
      "pins.budgetCapUsd=200",
    ],
  },
  // Not ec2-compose without a bucket: it has no IAM documents at all, as it deploys over SSH like OpsCrew's servers.
];

function renderVariant(variant: (typeof VARIANTS)[number], createOidcProvider: boolean): string {
  const { target } = designAwsTarget({
    facts: {
      appKind: variant.appKind ?? "fullstack",
      languages: ["typescript"],
      // Lambda and Lightsail can't reach a database in the app's network.
      services: variant.sets.some((set) => /=(lambda|lightsail)-/.test(set))
        ? []
        : [{ kind: "postgres", evidence: ["pg"] }],
      cronJobs: [],
    },
    requirements,
    preset: variant.preset,
    ...(variant.files === true
      ? { appBucket: { browserUploads: true, storageGb: 10, egressGbPerMonth: 50 } }
      : {}),
  });
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: ".",
    target: applyAwsOverrides(target, variant.sets).target,
    domain: "shop.example.com",
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    // The app's secrets add the reads of them to the roles (#87).
    secretNames: ["DATABASE_URL", "API_KEY"],
    createOidcProvider,
    dataTask: DATA_TASK,
  });
  return files.map((f) => f.content).join("\n");
}

/** The `jsonencode(...)` argument of each IAM document attribute, by its owner's header. */
function iamDocuments(hcl: string): Array<{ where: string; body: string }> {
  const out: Array<{ where: string; body: string }> = [];
  const pattern = /^\s*(policy|assume_role_policy)\s*=\s*jsonencode\(/gm;
  for (let m = pattern.exec(hcl); m !== null; m = pattern.exec(hcl)) {
    let depth = 1;
    let i = pattern.lastIndex;
    while (depth > 0 && i < hcl.length) {
      if (hcl[i] === "(") depth += 1;
      if (hcl[i] === ")") depth -= 1;
      i += 1;
    }
    const header =
      hcl
        .slice(0, m.index)
        .match(/(resource|data) "[^"]+" "[^"]+"/g)
        ?.pop() ?? "?";
    out.push({ where: `${header} ${m[1]}`, body: hcl.slice(pattern.lastIndex, i - 1) });
  }
  return out;
}

/** The expressions OpenTofu evaluates in `text`: outside strings, and in `${...}` inside them. */
function expressions(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) =>
    [...literal.matchAll(/\$\{([^}]*)\}/g)].map((x) => ` ${x[1]} `).join(""),
  );
}

/** Each local's expression, from the `locals` blocks. */
function locals(hcl: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of hcl.matchAll(/^locals \{\n([\s\S]*?)^\}/gm)) {
    for (const line of (block[1] ?? "").matchAll(/^\s+(\w+)\s*=\s*(.+)$/gm)) {
      map.set(line[1] ?? "", line[2] ?? "");
    }
  }
  return map;
}

/** The managed-resource attributes `text` depends on, through locals too. */
function resourceRefs(text: string, defs: Map<string, string>, seen = new Set<string>()): string[] {
  const code = expressions(text);
  const refs = [...code.matchAll(/(?<![\w.])aws_[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+/g)].map(
    (x) => x[0],
  );
  for (const [, name] of code.matchAll(/(?<![\w.])local\.(\w+)/g)) {
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    refs.push(...resourceRefs(defs.get(name) ?? "", defs, seen));
  }
  return refs;
}

describe("034 AWS IAM documents are known at plan time, so the first provision passes the gate (#87)", () => {
  for (const variant of VARIANTS) {
    for (const createOidcProvider of [false, true]) {
      it(`${variant.name}${createOidcProvider ? " (creating the GitHub OIDC provider)" : ""}`, () => {
        const hcl = renderVariant(variant, createOidcProvider);
        // The gate reads identity policies. The ECR repository policy is a resource policy whose
        // principal, Lightsail's image puller role, exists only once the container service does.
        const docs = iamDocuments(hcl).filter(
          (doc) => !doc.where.startsWith('resource "aws_ecr_repository_policy"'),
        );
        expect(docs.length).toBeGreaterThan(1);
        const defs = locals(hcl);
        const unknown = docs
          .map((doc) => ({ where: doc.where, refs: resourceRefs(doc.body, defs) }))
          .filter((doc) => doc.refs.length > 0);
        expect(unknown).toEqual([]);
      });
    }
  }
});

/** The top-level `{ ... }` objects of the document's `Statement = [ ... ]` list. */
function statements(body: string): string[] {
  const start = body.indexOf("Statement = [");
  if (start < 0) return [];
  const out: string[] = [];
  let depth = 0;
  let open = -1;
  for (let i = start + "Statement = [".length; i < body.length; i += 1) {
    const char = body[i];
    if (char === "{") {
      if (depth === 0) open = i;
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) out.push(body.slice(open, i + 1));
    } else if (char === "]" && depth === 0) {
      break;
    }
  }
  return out;
}

/** The quoted strings of a statement's `key = "…"` or `key = [ "…", … ]`. */
function strings(statement: string, key: string): string[] {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*(\\[[\\s\\S]*?\\]|"[^"\\n]*")`, "m").exec(statement);
  return [...(m?.[1] ?? "").matchAll(/"([^"]*)"/g)].map((x) => x[1] ?? "");
}

/**
 * IAM actions AWS documents with no resource types, which the AWS renderer could reach for: they
 * work only with `Resource = "*"`, so a statement scoped to an ARN never grants them. From AWS's
 * Service Authorization Reference (the programmatic copies at
 * https://servicereference.us-east-1.amazonaws.com/v1/<service>/<service>.json), read 2026-12-02
 * for every service the renderer's policies use: ecs, lambda, logs, iam, sts, lightsail, ssm, ec2
 * and ecr; secretsmanager's GetSecretValue and DescribeSecret take its secret resource type.
 * Every action the renderer emits was checked there: all others take a resource type.
 */
const NO_RESOURCE_TYPE_ACTIONS = new Set([
  "ecs:DescribeTaskDefinition",
  "ecs:ListTaskDefinitions",
  "ecs:ListServices",
  "lightsail:GetContainerServices",
  "lightsail:GetContainerServiceDeployments",
  "lightsail:GetContainerImages",
  "lightsail:GetContainerLog",
  "lightsail:CreateContainerServiceRegistryLogin",
  "ssm:ListCommandInvocations",
  "ssm:GetCommandInvocation",
  "ec2:DescribeInstances",
  "ec2:DescribeImages",
  "ec2:DescribeSecurityGroups",
  "ec2:DescribeSubnets",
  "ec2:DescribeVpcs",
  "ec2:DescribeAvailabilityZones",
  "ecr:GetAuthorizationToken",
]);

/** Names that look like IAM actions but aren't any (the same reference lists no such action). */
const NOT_IAM_ACTIONS = new Set(["lightsail:PushContainerImage"]);

describe("034 AWS IAM statements grant only what their resources allow (#87)", () => {
  for (const variant of VARIANTS) {
    it(variant.name, () => {
      const scopedNoResource = iamDocuments(renderVariant(variant, false)).flatMap((doc) =>
        statements(doc.body).flatMap((statement) => {
          const resources = strings(statement, "Resource");
          return strings(statement, "Action")
            .filter(
              (action) =>
                NOT_IAM_ACTIONS.has(action) ||
                (NO_RESOURCE_TYPE_ACTIONS.has(action) && !resources.includes("*")),
            )
            .map((action) => `${doc.where}: ${action} on ${resources.join(", ") || "no Resource"}`);
        }),
      );
      expect(scopedNoResource).toEqual([]);
    });
  }
});

describe("034 AWS IAM statements pass the policy gate's wildcard rule (#87)", () => {
  for (const variant of VARIANTS) {
    it(variant.name, () => {
      const all = iamDocuments(renderVariant(variant, false)).flatMap((doc) =>
        // A Deny, such as the bucket's for connections without TLS, grants nothing.
        statements(doc.body)
          .filter((statement) => !/Effect\s*=\s*"Deny"/.test(statement))
          .map((statement) => ({
            where: doc.where,
            actions: strings(statement, "Action"),
            resources: strings(statement, "Resource"),
          })),
      );
      expect(all.length).toBeGreaterThan(2);
      expect(all.filter((s) => s.actions.length === 0)).toEqual([]);
      // As `@opscrew/secops` (aws-iam-least-privilege): no `*` action, and `Resource = "*"` only
      // for `ecr:GetAuthorizationToken` alone, which AWS scopes to no resource.
      const broad = all.filter(({ actions, resources }) => {
        const starAction = actions.some((a) => a === "*" || a.endsWith(":*"));
        const onlyEcrAuth = actions.length === 1 && actions[0] === "ecr:GetAuthorizationToken";
        return starAction || (resources.includes("*") && !onlyEcrAuth);
      });
      expect(broad).toEqual([]);
    });
  }
});
