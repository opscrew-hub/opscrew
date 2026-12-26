// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
import type { ManagedCloudWorker } from "@opscrew/contracts";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ecsWorkerCommand } from "./ecs-task";
import {
  AWS_MANAGED_PROVIDER,
  applyAwsOverrides,
  designAwsTarget,
  renderAwsDeployWorkflow,
  renderAwsHcl,
} from "./index";

/**
 * The app's workers run on ECS (#87): each its own service of the app's image with the worker's
 * command, with no load balancer and no port, on Fargate or on the EC2 capacity. The HCL creates
 * each with the placeholder; each deploy registers the release's image with the worker's command.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

const WORKERS: readonly ManagedCloudWorker[] = [
  { name: "queue", command: "celery -A shop worker", count: 2, single: false },
  { name: "beat", command: "celery -A shop beat --pidfile=", count: 1, single: true },
];

function target(sets: string[] = [], preset: "balanced" | "production-ha" = "balanced") {
  const { target } = designAwsTarget({
    facts: {
      appKind: "fullstack",
      languages: ["python"],
      services: [],
      cronJobs: [],
      workers: [{ name: "queue" }, { name: "beat" }],
    },
    requirements,
    preset,
  });
  return applyAwsOverrides(target, sets).target;
}

function rendered(
  t: ReturnType<typeof target>,
  workers: readonly ManagedCloudWorker[] = WORKERS,
  secretNames: readonly string[] = [],
) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: t,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    secretNames,
    workers,
  });
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const workflow = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: t,
    containerPort: 3000,
    secretNames,
    workers,
  }).content;
  return {
    compute: byPath.get("infra/compute.tf") ?? "",
    iam: byPath.get("infra/iam-oidc.tf") ?? "",
    workflow,
  };
}

/** The text of one HCL block, from its header to the next top-level block. */
function block(hcl: string, header: string): string {
  const start = hcl.indexOf(header);
  expect(start, `${header} is rendered`).toBeGreaterThanOrEqual(0);
  const next = hcl.slice(start + header.length).search(/\n(resource|data|locals|output) /);
  return next < 0 ? hcl.slice(start) : hcl.slice(start, start + header.length + next);
}

/** The `name = value` of an attribute in an HCL block (first match). */
function attr(hcl: string, name: string): string | undefined {
  return new RegExp(`^\\s*${name}\\s*=\\s*(.+)$`, "m").exec(hcl)?.[1]?.trim();
}

/** The worker task definitions the workflow carries, by worker name. */
function workerTaskDefinitions(workflow: string): Record<string, Record<string, unknown>> {
  const line = workflow.match(/^\s+WORKER_TASK_DEFINITIONS: (.+)$/m)?.[1];
  expect(line).toBeDefined();
  return JSON.parse(JSON.parse(line ?? '""')) as Record<string, Record<string, unknown>>;
}

describe("034 each worker is an ECS service of its own (#87)", () => {
  for (const [name, sets] of [
    ["Fargate", []],
    ["ECS on EC2", ["compute.service=ecs-ec2", "compute.desiredCount=2"]],
  ] as const) {
    it(`${name}: one service per worker, no load balancer, no port, its copies`, () => {
      const { compute } = rendered(target([...sets]));
      const workers = block(compute, "locals {\n  workers = {");
      // Without a size of their own, the web task's; ECS's default stop timeout.
      expect(workers).toMatch(
        /queue = \{\n\s+count\s+= 2\n\s+single\s+= false\n\s+cpu\s+= "256"\n\s+memory\s+= "512"\n\s+stop_timeout = 30\n\s+\}/,
      );
      expect(workers).toMatch(/beat = \{\n\s+count\s+= 1\n\s+single\s+= true\n/);

      const service = block(compute, 'resource "aws_ecs_service" "worker"');
      expect(attr(service, "for_each")).toBe("local.workers");
      expect(attr(service, "name")).toBe(
        '"opscrew-${var.app_name}-${var.environment}-${each.key}"',
      );
      expect(attr(service, "task_definition")).toBe("aws_ecs_task_definition.worker[each.key].arn");
      expect(attr(service, "desired_count")).toBe("var.stopped ? 0 : each.value.count");
      expect(service).not.toContain("load_balancer");
      expect(service).not.toContain("health_check_grace_period_seconds");
      // A deploy keeps the release the workflow registered.
      expect(service).toMatch(/ignore_changes = \[task_definition\]/);

      const td = block(compute, 'resource "aws_ecs_task_definition" "worker"');
      expect(attr(td, "for_each")).toBe("local.workers");
      expect(attr(td, "family")).toBe('"opscrew-${var.app_name}-${var.environment}-${each.key}"');
      expect(attr(td, "cpu")).toBe("each.value.cpu");
      expect(attr(td, "memory")).toBe("each.value.memory");
      expect(attr(td, "stopTimeout")).toBe("each.value.stop_timeout");
      expect(td).not.toContain("portMappings");
      expect(td).toMatch(/name\s+= each\.key/);
      expect(td).toContain('"awslogs-stream-prefix" = each.key');
      // Until the first deploy the placeholder only stays up: busybox has no worker command.
      expect(td).toContain('"exec sleep 2147483647"');
      expect(td).toContain("image     = var.app_image");
    });
  }

  it("Fargate: the web tasks' launch type and network", () => {
    const service = block(rendered(target()).compute, 'resource "aws_ecs_service" "worker"');
    expect(attr(service, "launch_type")).toBe('"FARGATE"');
    expect(attr(service, "subnets")).toBe("local.public_subnet_ids");
    expect(attr(service, "assign_public_ip")).toBe("true");
    expect(attr(service, "security_groups")).toBe("[aws_security_group.app.id]");
    const td = block(rendered(target()).compute, 'resource "aws_ecs_task_definition" "worker"');
    expect(attr(td, "network_mode")).toBe('"awsvpc"');
    expect(attr(td, "requires_compatibilities")).toBe('["FARGATE"]');
  });

  it("Fargate behind a NAT Gateway: private subnets, no public IP", () => {
    const service = block(
      rendered(target([], "production-ha")).compute,
      'resource "aws_ecs_service" "worker"',
    );
    expect(attr(service, "subnets")).toBe("local.private_subnet_ids");
    expect(attr(service, "assign_public_ip")).toBe("false");
  });

  it("ECS on EC2: the capacity provider, bridge mode, after the cluster's capacity", () => {
    const { compute } = rendered(target(["compute.service=ecs-ec2", "compute.desiredCount=2"]));
    const service = block(compute, 'resource "aws_ecs_service" "worker"');
    expect(attr(service, "capacity_provider")).toBe("aws_ecs_capacity_provider.ec2.name");
    expect(service).not.toContain("launch_type");
    expect(service).not.toContain("network_configuration");
    expect(service).toContain("depends_on = [aws_ecs_cluster_capacity_providers.app]");
    const td = block(compute, 'resource "aws_ecs_task_definition" "worker"');
    expect(attr(td, "network_mode")).toBe('"bridge"');
    expect(attr(td, "requires_compatibilities")).toBe('["EC2"]');
  });

  it("a scheduler never runs twice: its deploy stops the old copy before it starts the new", () => {
    const service = block(rendered(target()).compute, 'resource "aws_ecs_service" "worker"');
    expect(attr(service, "deployment_minimum_healthy_percent")).toBe("each.value.single ? 0 : 100");
    expect(attr(service, "deployment_maximum_percent")).toBe("each.value.single ? 100 : 200");
  });

  it("each worker reads the app's secrets, as the web tasks do", () => {
    const { compute } = rendered(target(), WORKERS, ["API_KEY"]);
    const td = block(compute, 'resource "aws_ecs_task_definition" "worker"');
    expect(td).toContain('name      = "API_KEY"');
    expect(td).toContain("execution_role_arn       = aws_iam_role.ecs_task_execution.arn");
  });

  it("no workers: nothing of them in the HCL, the IAM policy or the workflow", () => {
    const { compute, iam, workflow } = rendered(target(), []);
    expect(compute).not.toContain("worker");
    expect(iam).not.toContain("task-definition/${local.resource_name}-");
    expect(workflow).not.toContain("WORKER");
    const without = renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: target(),
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
    }).find((f) => f.path === "infra/compute.tf")?.content;
    expect(without).toBe(compute);
  });

  it("a worker app's own service stays as it was beside the workers", () => {
    const { target: worker } = designAwsTarget({
      facts: { appKind: "worker", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      preset: "balanced",
    });
    const { compute } = rendered(worker);
    expect(compute).toContain('resource "aws_ecs_service" "app"');
    expect(compute).toContain('resource "aws_ecs_service" "worker"');
    expect(compute).not.toContain("aws_lb");
  });
});

describe("034 the deploy rolls the release out to every worker (#87)", () => {
  it("registers each worker's task definition: the release's image with the worker's command", () => {
    const { workflow } = rendered(target());
    const tds = workerTaskDefinitions(workflow);
    expect(Object.keys(tds).sort()).toEqual(["beat", "queue"]);
    expect(tds.queue).toMatchObject({
      family: "opscrew-shop-prod-queue",
      networkMode: "awsvpc",
      requiresCompatibilities: ["FARGATE"],
      cpu: "256",
      memory: "512",
    });
    const [container] = (tds.queue?.containerDefinitions ?? []) as Array<Record<string, unknown>>;
    expect(container).toMatchObject({
      name: "queue",
      image: "",
      essential: true,
      command: ["celery", "-A", "shop", "worker"],
    });
    expect(container).not.toHaveProperty("portMappings");
    expect(container?.logConfiguration).toMatchObject({
      options: { "awslogs-group": "/opscrew/shop/prod/app", "awslogs-stream-prefix": "queue" },
    });
  });

  it("points each worker's service at its new revision and waits until every service is stable", () => {
    const { workflow } = rendered(target());
    expect(workflow).toContain(
      "for WORKER in $(jq -r 'keys[]' <<< \"$WORKER_TASK_DEFINITIONS\"); do",
    );
    expect(workflow).toContain(
      `jq -c --arg w "$WORKER" '.[$w]' <<< "$WORKER_TASK_DEFINITIONS" | jq --arg img "$IMAGE_URI"`,
    );
    expect(workflow).toContain('--service "$SERVICE_NAME-$WORKER"');
    expect(workflow).toContain('--task-definition "$WORKER_TD_ARN"');
    // Every service is updated before the job waits, so the rollouts run side by side.
    const update = workflow.indexOf('--service "$SERVICE_NAME-$WORKER"');
    const wait = workflow.indexOf("aws ecs wait services-stable");
    expect(update).toBeGreaterThan(0);
    expect(wait).toBeGreaterThan(update);
    // One wait for the web service and every worker, 10 services a call (the CLI's limit).
    expect(workflow.split("aws ecs wait services-stable")).toHaveLength(2);
    expect(workflow).toContain('SERVICES=("$SERVICE_NAME")');
    expect(workflow).toContain('SERVICES+=("$SERVICE_NAME-$WORKER")');
    expect(workflow).toContain("for ((i = 0; i < ${#SERVICES[@]}; i += 10)); do");
    expect(workflow).toContain('--services "${SERVICES[@]:i:10}"');
  });

  it("a worker named as an HCL keyword is a quoted key", () => {
    const { compute } = rendered(target(), [
      { name: "for", command: "run", count: 1, single: false },
      { name: "queue", command: "run", count: 1, single: false },
    ]);
    const workers = block(compute, "locals {\n  workers = {");
    expect(workers).toContain('"for" = {');
    expect(workers).toContain("queue = {");
  });

  it("a worker's secrets get the account's ARN start, as the web task's", () => {
    const { workflow } = rendered(target(), WORKERS, ["API_KEY"]);
    expect(workflow).toContain(
      "| .containerDefinitions[0].secrets |= map(.valueFrom = $secret + .valueFrom)",
    );
    const tds = workerTaskDefinitions(workflow);
    const [container] = (tds.queue?.containerDefinitions ?? []) as Array<Record<string, unknown>>;
    expect(container?.secrets).toEqual([
      { name: "API_KEY", valueFrom: "parameter/opscrew/shop/prod/API_KEY" },
    ]);
  });

  it("the deploy role registers each worker's own task definition family, and no other", () => {
    const { iam } = rendered(target());
    expect(iam).toContain(
      '"arn:${local.partition}:ecs:${var.aws_region}:${local.account_id}:task-definition/${local.resource_name}-queue:*"',
    );
    expect(iam).toContain(
      '"arn:${local.partition}:ecs:${var.aws_region}:${local.account_id}:task-definition/${local.resource_name}-beat:*"',
    );
    expect(iam).not.toContain("task-definition/${local.resource_name}-*");
    // The worker services are in the app's cluster, which the service ARN already covers.
    expect(iam).toContain(
      '"arn:${local.partition}:ecs:${var.aws_region}:${local.account_id}:service/${local.resource_name}/*"',
    );
  });

  it("refuses a worker command GitHub Actions would evaluate", () => {
    expect(() =>
      rendered(target(), [
        { name: "queue", command: "run ${{ secrets.X }}", count: 1, single: false },
      ]),
    ).toThrow(/worker queue's command[\s\S]*GitHub Actions would evaluate/);
  });
});

describe("034 a worker runs at its own memory and stop grace (#87)", () => {
  const sized: readonly ManagedCloudWorker[] = [
    { name: "queue", command: "run queue", count: 1, single: false, memoryMb: 256 },
    {
      name: "horizon",
      command: "php artisan horizon",
      count: 1,
      single: false,
      memoryMb: 768,
      stopGraceSeconds: 90,
    },
    { name: "export", command: "run export", count: 1, single: false, memoryMb: 3000 },
    { name: "drain", command: "run drain", count: 1, single: false, stopGraceSeconds: 600 },
  ];
  const sizes = (workflow: string) =>
    Object.fromEntries(
      Object.entries(workerTaskDefinitions(workflow)).map(([name, td]) => {
        const [container] = (td.containerDefinitions ?? []) as Array<Record<string, unknown>>;
        return [name, [td.cpu, td.memory, container?.stopTimeout]];
      }),
    );

  it("Fargate: the smallest size AWS allows that holds the worker's memory, at the web task's CPU or more", () => {
    const { workflow, compute } = rendered(target(), sized);
    expect(sizes(workflow)).toEqual({
      // 0.25 vCPU takes 512 MiB at least.
      queue: ["256", "512", 30],
      horizon: ["256", "1024", 90],
      // 0.25 vCPU takes 2 GB at most, so 0.5 vCPU with 3 GB.
      export: ["512", "3072", 30],
      // On Fargate ECS waits at most 120 seconds before it kills a container.
      drain: ["256", "512", 120],
    });
    // The HCL's task definitions have the same sizes.
    expect(block(compute, "locals {\n  workers = {")).toMatch(
      /export = \{\n[^}]*cpu\s+= "512"\n\s+memory\s+= "3072"\n\s+stop_timeout = 30\n/,
    );
  });

  it("ECS on EC2: the worker's own memory, at the web task's CPU", () => {
    const { workflow } = rendered(
      target([
        "compute.service=ecs-ec2",
        "compute.desiredCount=4",
        "compute.instanceType=t4g.large",
      ]),
      sized,
    );
    expect(sizes(workflow)).toEqual({
      queue: ["256", "256", 30],
      horizon: ["256", "768", 90],
      export: ["256", "3000", 30],
      // On EC2 AWS documents no such limit: the plan's 600 seconds.
      drain: ["256", "512", 600],
    });
  });

  it("the fit check counts each worker's own memory", () => {
    const ec2 = target(["compute.service=ecs-ec2", "compute.desiredCount=2"]);
    // Six small workers: 1 web (512) + 3 × 256 per instance, twice over, is 2560 MB.
    expect(() =>
      rendered(ec2, [{ name: "small", command: "run", count: 6, single: false, memoryMb: 256 }]),
    ).not.toThrow();
    // Two large ones: 1 web + 1 × 1536 per instance, twice over, is 4096 MB of about 3686.
    expect(() =>
      rendered(ec2, [{ name: "large", command: "run", count: 2, single: false, memoryMb: 1536 }]),
    ).toThrow(/Two copies of the ECS tasks[\s\S]*4096 MB[\s\S]*the workers' memoryMb/);
  });

  it("refuses a worker memory Fargate can't run", () => {
    expect(() =>
      rendered(target(), [
        { name: "huge", command: "run", count: 1, single: false, memoryMb: 200_000 },
      ]),
    ).toThrow(/worker huge[\s\S]*Fargate/);
  });
});

describe("034 a worker starts as on OpsCrew's servers (#87)", () => {
  it("plain words run in exec form, so the image's ENTRYPOINT gets them", () => {
    expect(ecsWorkerCommand("celery -A shop worker --loglevel=info")).toEqual([
      "celery",
      "-A",
      "shop",
      "worker",
      "--loglevel=info",
    ]);
    expect(ecsWorkerCommand("./bin/server jobs")).toEqual(["./bin/server", "jobs"]);
  });

  it("anything a shell must read goes through sh -c, with exec where exec can run it", () => {
    for (const [command, script] of SHELL_STARTS) {
      expect(ecsWorkerCommand(command), command).toEqual(["sh", "-c", script]);
    }
  });
});

/**
 * How a worker's command that a shell must read starts: its script, with `exec` where exec can
 * run it. The same table as iac-templates' worker tests (OpsCrew's servers), which must give the
 * same results (#87).
 */
const SHELL_STARTS: ReadonlyArray<readonly [command: string, script: string]> = [
  ["node a.js > out", "exec node a.js > out"],
  ["node worker.js 2>&1", "exec node worker.js 2>&1"],
  ["node a.js < in", "exec node a.js < in"],
  ["node `which a`", "exec node `which a`"],
  ["node 'a b.js'", "exec node 'a b.js'"],
  ['node "a b.js"', 'exec node "a b.js"'],
  ["node *.js", "exec node *.js"],
  ["node ~/a.js", "exec node ~/a.js"],
  ["rq worker $QUEUES", "exec rq worker $QUEUES"],
  // Leading assignments go before exec, which passes them to the command.
  ["NODE_ENV=production node a.js", "NODE_ENV=production exec node a.js"],
  ["FOO=1 BAR=x celery -A shop worker", "FOO=1 BAR=x exec celery -A shop worker"],
  // A chain or a pipeline: exec would end it at its first command.
  ["node a.js && node b.js", "node a.js && node b.js"],
  ["cd app && node worker.js", "cd app && node worker.js"],
  ["node a.js || true", "node a.js || true"],
  ["node a.js; node b.js", "node a.js; node b.js"],
  ["node a.js | tee out", "node a.js | tee out"],
  // A shell's own builtins and keywords, which exec can't run.
  ["exec node a.js", "exec node a.js"],
  ["cd app", "cd app"],
  [". ./env.sh", ". ./env.sh"],
  ["source env.sh", "source env.sh"],
  ["export A=1", "export A=1"],
  ["ulimit -n 4096", "ulimit -n 4096"],
  ["set -e", "set -e"],
  ["trap exit TERM", "trap exit TERM"],
  ["eval node", "eval node"],
  ["if", "if"],
  ["for", "for"],
  ["while", "while"],
  ["case", "case"],
  ["A=1 cd app", "A=1 cd app"],
  // A subshell: `exec (` is a syntax error in dash, bash and ash.
  ["(node cmd)", "(node cmd)"],
  ["( node cmd )", "( node cmd )"],
  ["A=1 (node cmd)", "A=1 (node cmd)"],
  // An assignment whose value a shell must read: left as it is.
  ['A="x y" node a.js', 'A="x y" node a.js'],
];

describe("034 running workers steers the compute; only detected job libraries add a queue cache (#87)", () => {
  const lean = (o: {
    runsWorkers?: boolean;
    workers?: { name: string }[];
    services?: ProjectFacts["services"];
  }) =>
    designAwsTarget({
      facts: {
        appKind: "api",
        languages: ["typescript"],
        services: o.services ?? [],
        cronJobs: [],
        ...(o.workers === undefined ? {} : { workers: o.workers }),
      },
      requirements: { ...requirements, expectedMonthlyUsers: "<1k" as const },
      preset: "lean",
      ...(o.runsWorkers === undefined ? {} : { runsWorkers: o.runsWorkers }),
    }).target;

  it("a plan that runs workers (the user's own) gets ec2-compose, and no cache", () => {
    expect(lean({}).compute).toBe("lambda-web");
    const user = lean({ runsWorkers: true });
    expect(user.compute).toBe("ec2-compose");
    expect(user.components.cache).toBeUndefined();
  });

  it("a detected job library still gets the noeviction Valkey node", () => {
    const services = [{ kind: "queue" as const, evidence: ["dependency:bullmq"] }];
    const detected = lean({ workers: [{ name: "bullmq" }], services });
    expect(detected.compute).toBe("ec2-compose");
    expect(detected.components.cache?.service).toBe("elasticache-valkey-node");
    expect(detected.components.cache?.config.maxmemoryPolicy).toBe("noeviction");
  });

  it("the provider's designTarget reads runsWorkers", () => {
    const designed = AWS_MANAGED_PROVIDER.designTarget?.({
      facts: { appKind: "api", languages: ["typescript"], services: [], cronJobs: [] },
      requirements: { ...requirements, expectedMonthlyUsers: "<1k" },
      preset: "lean",
      runsWorkers: true,
    });
    expect((designed?.target as { compute?: string } | undefined)?.compute).toBe("ec2-compose");
  });
});

describe("034 workers are checked before anything renders (#87)", () => {
  it("refuses workers on a compute that runs only the web process", () => {
    for (const sets of [["compute.service=lambda-web"], ["compute.service=lightsail-containers"]]) {
      // Without the workers' cache, which these computes can't reach either.
      const { cache: _queue, ...components } = target().components;
      const t = applyAwsOverrides({ ...target(), components }, sets).target;
      expect(() => rendered(t)).toThrow(
        new RegExp(`runs only the web process[\\s\\S]*${t.compute}`),
      );
    }
  });

  it("refuses a worker name or count ECS can't take", () => {
    for (const bad of [
      { name: "Queue", command: "run", count: 1, single: false },
      { name: "queue", command: "run", count: 0, single: false },
      { name: "queue", command: "run", count: 11, single: false },
      { name: "queue", command: "", count: 1, single: false },
      { name: "queue", command: "run\nmore", count: 1, single: false },
    ]) {
      expect(() => rendered(target(), [bad]), JSON.stringify(bad)).toThrow(/worker/);
    }
    expect(() => rendered(target(), [WORKERS[0], WORKERS[0]] as ManagedCloudWorker[])).toThrow(
      /more than once/,
    );
  });

  it("refuses a worker command that ends by sending itself to the background", () => {
    for (const command of ["node worker.js &", "node worker.js&", "cd app && node worker.js & "]) {
      expect(
        () => rendered(target(), [{ name: "queue", command, count: 1, single: false }]),
        command,
      ).toThrow(/worker queue's command ends in &[\s\S]*background[\s\S]*Remove the &/);
    }
    // A redirect or a chain is no background start.
    expect(() =>
      rendered(target(), [
        { name: "queue", command: "node worker.js 2>&1", count: 1, single: false },
      ]),
    ).not.toThrow();
  });

  it("the provider's renderHcl and renderWorkflow pass the plan's workers through", () => {
    const t = target();
    const files =
      AWS_MANAGED_PROVIDER.renderHcl?.({
        appName: "shop",
        environment: "prod",
        target: t,
        githubRepo: "acme/shop",
        containerPort: 3000,
        workers: WORKERS,
      }) ?? [];
    expect(files.find((f) => f.path.endsWith("compute.tf"))?.content).toContain(
      'resource "aws_ecs_service" "worker"',
    );
    const workflow = AWS_MANAGED_PROVIDER.renderWorkflow?.({
      appName: "shop",
      environment: "prod",
      target: t,
      containerPort: 3000,
      workers: WORKERS,
    });
    expect(workflow?.content).toContain("WORKER_TASK_DEFINITIONS");
  });
});
