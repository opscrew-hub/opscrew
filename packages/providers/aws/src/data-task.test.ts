import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { createAwsConnector } from "./connector";
import { AWS_MANAGED_PROVIDER, applyAwsOverrides, designAwsTarget } from "./index";

const target = (sets: string[], services = [{ kind: "postgres" as const, evidence: ["pg"] }]) =>
  applyAwsOverrides(
    designAwsTarget({
      facts: { appKind: "fullstack", languages: ["typescript"], services, cronJobs: [] },
      requirements: {
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      },
      preset: "balanced",
    }).target,
    sets,
  ).target;

const render = (design: unknown, dataTask?: typeof DATA_TASK) =>
  new Map(
    AWS_MANAGED_PROVIDER.renderHcl?.({
      appName: "shop",
      environment: "prod",
      target: design,
      githubRepo: "acme/shop",
      ...(dataTask === undefined ? {} : { dataTask }),
    }).map(({ path, content }) => [path.replace(/^\.\//, ""), content]),
  );

/** The resource or output `header` of `hcl`, whole. */
const block = (hcl: string, header: string) => {
  const from = hcl.indexOf(`${header} {`);
  expect(from, header).toBeGreaterThanOrEqual(0);
  return hcl.slice(from, hcl.indexOf("\n}\n", from));
};

describe("the data task's infrastructure on AWS (feature 104)", () => {
  it("changes nothing for an app without a database of OpsCrew's", () => {
    for (const design of [
      target(["compute.service=lambda-web"], []),
      target(["compute.service=ec2-compose"], []),
    ]) {
      expect(render(design, DATA_TASK)).toEqual(render(design));
    }
  });

  it.each(["ecs-fargate", "ecs-ec2", "ec2-compose"])("is one Fargate task on %s", (compute) => {
    const design = target([`compute.service=${compute}`]);
    const [without, files] = [render(design), render(design, DATA_TASK)];
    const added = [...files].filter(([name, content]) => without.get(name) !== content);
    expect(added.map(([name]) => name).sort()).toEqual([
      "data-task.sh",
      "data-task.tf",
      "database.tf",
    ]);
    expect(files.get("data-task.sh")).toBe(DATA_TASK.script);
    const hcl = files.get("data-task.tf") ?? "";
    expect(block(hcl, 'resource "aws_ecs_task_definition" "data_task"')).toContain(
      'requires_compatibilities = ["FARGATE"]',
    );
    expect(hcl).toContain(DATA_TASK.image);
    expect(hcl).toContain(DATA_TASK.transferImage);
    // The script's own braces are not HCL's.
    expect(hcl).toContain('echo \\"$${error}\\"');
    // Only this rule lets it reach the database, and nothing reaches it.
    expect(block(files.get("database.tf") ?? "", 'resource "aws_security_group" "db"')).toContain(
      "security_groups = [aws_security_group.data_task.id]",
    );
    const group = block(hcl, 'resource "aws_security_group" "data_task"');
    expect(group).not.toContain("ingress");
    expect(group.match(/_port\s+= \d+/g)).toEqual([
      "_port   = 5432",
      "_port     = 5432",
      "_port   = 443",
      "_port     = 443",
    ]);
  });

  it("reads one login and one prefix of one bucket, by reference and never as a value", () => {
    const hcl = render(target([]), DATA_TASK).get("data-task.tf") ?? "";
    const login =
      "arn:${local.partition}:ssm:${var.aws_region}:${local.account_id}:parameter/opscrew-data/${var.app_name}/${var.environment}/password";
    expect(hcl).toContain(`{ name = "DATA_PASSWORD", valueFrom = "${login}" }`);
    // IAM takes 64 characters, and the longest name of an app and its environment leaves too few.
    expect(hcl).toContain(
      'data_task_role   = length(local.data_task_name) <= 59 ? local.data_task_name : "${substr(local.data_task_name, 0, 48)}-${substr(sha256(local.data_task_name), 0, 10)}"',
    );
    expect(hcl.match(/^ {2}name = .*role.*$/gm)).toEqual([
      '  name = "${local.data_task_role}-exec"',
      "  name = local.data_task_role",
    ]);
    const execution = block(hcl, 'resource "aws_iam_role_policy" "data_task_execution"');
    expect(execution.match(/Resource = .*/g)).toEqual([
      `Resource = "${login}"`,
      'Resource = "arn:${local.partition}:logs:${var.aws_region}:${local.account_id}:log-group:/opscrew/${var.app_name}/${var.environment}/data-task:*"',
    ]);
    const own = block(hcl, 'resource "aws_iam_role_policy" "data_task"');
    expect(own.match(/Resource = .*/g)).toEqual([
      'Resource = "arn:${local.partition}:s3:::${local.data_task_bucket}/dumps/*"',
    ]);
    // No other file lets anyone start it: the deploy's role can't.
    for (const content of render(target([]), DATA_TASK).values()) {
      expect(content).not.toMatch(/ecs:(RunTask|StartTask|\*)/);
    }
  });

  it("has a public address only where nothing else takes it out of the network", () => {
    const place = (sets: string[]) =>
      block(render(target(sets), DATA_TASK).get("data-task.tf") ?? "", 'output "data_task"');
    const outside = place(["network.natGateway=true"]);
    expect(outside).toContain("local.private_subnet_ids");
    expect(outside).toMatch(/public_ip\s+= false/);
    const none = place(["pins.noNat=true"]);
    expect(none).toContain("local.public_subnet_ids");
    expect(none).toMatch(/public_ip\s+= true/);
  });

  it("has room for a dump of the database's disk, as far as Fargate goes", () => {
    const disk = (gb: number) =>
      /size_in_gib = (\d+)/.exec(
        render(target([`database.storageGb=${gb}`]), DATA_TASK).get("data-task.tf") ?? "",
      )?.[1];
    expect([20, 100, 2000].map(disk)).toEqual(["30", "110", "200"]);
  });
});

const PLACE = {
  cluster: "opscrew-shop-prod-data",
  task_definition: "arn:aws:ecs:us-east-1:123456789012:task-definition/opscrew-shop-prod-data:3",
  log_group: "/opscrew/shop/prod/data-task",
  subnets: ["subnet-1", "subnet-2"],
  security_group: "sg-1",
  public_ip: false,
};
const LOGIN = "/opscrew-data/shop/prod/password";
const TASK = "arn:aws:ecs:us-east-1:123456789012:task/opscrew-shop-prod-data/0123abcd";

/** AWS with one data task, which answers `states` one after another, the last of them for good. */
function cloud(input: {
  states: Record<string, unknown>[];
  logs?: Record<string, string[]>;
  /** Tasks that ran before, as DescribeTasks shows them. */
  there?: Record<string, unknown>[];
  run?: Record<string, unknown>;
  /** Whether AWS refuses this call. */
  refuse?: (name: string) => boolean;
  sleep?: () => void;
}) {
  const password = `made-${Math.random().toString(36).slice(2)}`;
  const calls: { name: string; body: Record<string, unknown> }[] = [];
  const warnings: string[] = [];
  const literals: string[] = [];
  let state = 0;
  const answers: Record<string, (body: Record<string, unknown>) => unknown> = {
    ListTasks: () => ({ taskArns: (input.there ?? []).map((one) => one.taskArn) }),
    DescribeTasks: (body) =>
      (input.there ?? []).length > 0 &&
      calls.filter((one) => one.name === "DescribeTasks").length === 1
        ? { tasks: input.there }
        : {
            tasks: [
              {
                taskArn: (body.tasks as string[])[0],
                ...input.states[Math.min(state++, input.states.length - 1)],
              },
            ],
          },
    PutParameter: () => ({}),
    DeleteParameter: () => ({}),
    RunTask: () => input.run ?? { tasks: [{ taskArn: TASK }], failures: [] },
    GetLogEvents: (body) => {
      const lines = input.logs?.[String(body.logStreamName)] ?? [];
      const from = body.nextToken === undefined ? 0 : Number(body.nextToken);
      return {
        events: lines.slice(from, from + 1).map((message) => ({ message })),
        nextForwardToken: String(Math.min(from + 1, lines.length)),
      };
    },
  };
  const fetch: FetchLike = async (_url, init) => {
    const name = String((init?.headers as Record<string, string> | undefined)?.["x-amz-target"])
      .split(".")
      .at(-1);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ name: name ?? "", body });
    const answer = input.refuse?.(name ?? "") ? undefined : answers[name ?? ""]?.(body);
    return answer === undefined
      ? new Response('{"__type":"AccessDenied"}', { status: 400 })
      : new Response(JSON.stringify(answer));
  };
  const connector = createAwsConnector({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
    redactor: {
      addLiteral: (value) => literals.push(value),
      redact: (text) => literals.reduce((all, one) => all.replaceAll(one, "[hidden]"), text),
      redactDeep: (value) => value,
    },
    sleep: async () => input.sleep?.(),
    warn: (message) => warnings.push(message),
  });
  const run = (extra: Record<string, unknown> = {}) =>
    connector.runDataTask?.({
      region: "us-east-1",
      appName: "shop",
      environment: "prod",
      task: PLACE,
      run: "snap-1",
      variables: { DATA_JOB: "copy", DATA_HOST: "db.internal" },
      password,
      ...extra,
    });
  return { run, calls, names: () => calls.map(({ name }) => name), warnings, password };
}

const DONE = {
  lastStatus: "STOPPED",
  stoppedReason: "Essential container in task exited",
  containers: ["fetch", "data", "store"].map((name) => ({ name, exitCode: 0 })),
};
const SAID = {
  "data/data/0123abcd": ["opscrew-data start job=copy", "opscrew-data done job=copy"],
};

describe("a run of the data task on AWS (feature 104)", () => {
  it("starts it inside the network, waits for it and reads what it printed", async () => {
    const aws = cloud({
      states: [{ lastStatus: "PROVISIONING" }, { lastStatus: "RUNNING" }, DONE],
      logs: SAID,
    });
    expect(await aws.run()).toEqual({ lines: SAID["data/data/0123abcd"] });
    const started = aws.calls.find(({ name }) => name === "RunTask")?.body;
    expect(started).toMatchObject({
      cluster: PLACE.cluster,
      taskDefinition: PLACE.task_definition,
      launchType: "FARGATE",
      startedBy: "opscrew-copy/snap-1",
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: PLACE.subnets,
          securityGroups: ["sg-1"],
          assignPublicIp: "DISABLED",
        },
      },
    });
    expect(JSON.stringify(started)).toContain('{"name":"DATA_RUN","value":"snap-1"}');
  });

  it("has the login in Parameter Store only for the run, and nowhere else", async () => {
    const aws = cloud({ states: [DONE], logs: SAID });
    await aws.run();
    const named = aws.calls.filter(({ body }) => body.Name === LOGIN).map(({ name }) => name);
    expect(named).toEqual(["PutParameter", "DeleteParameter"]);
    const holds = aws.calls.filter(({ body }) => JSON.stringify(body).includes(aws.password));
    expect(holds.map(({ name, body }) => [name, body.Type])).toEqual([
      ["PutParameter", "SecureString"],
    ]);
  });

  it("goes on with the same run, and starts none beside another", async () => {
    const there = (startedBy: string) => [
      { taskArn: "arn:aws:ecs:us-east-1:1:task/c/0123abcd", lastStatus: "RUNNING", startedBy },
    ];
    const same = cloud({ states: [DONE], logs: SAID, there: there("opscrew-copy/snap-1") });
    expect((await same.run())?.lines).toHaveLength(2);
    expect(same.names()).not.toContain("RunTask");
    expect(same.names()).not.toContain("PutParameter");
    const other = cloud({ states: [DONE], there: there("opscrew-copy/snap-2") });
    await expect(other.run()).rejects.toThrow("still runs at AWS, so nothing was started");
    // The other one's login stays for it.
    expect(other.names()).toEqual(["ListTasks", "DescribeTasks"]);
  });

  it("deletes the login as soon as the container that needs it runs", async () => {
    const data = (lastStatus: string) => ({
      lastStatus: "RUNNING",
      containers: [
        { name: "fetch", lastStatus: "STOPPED", exitCode: 0 },
        { name: "data", lastStatus },
      ],
    });
    const aws = cloud({
      states: [{ lastStatus: "PENDING" }, data("PENDING"), data("RUNNING"), data("RUNNING"), DONE],
      logs: SAID,
    });
    await aws.run();
    const names = aws.names();
    expect(names.filter((name) => name === "DeleteParameter")).toHaveLength(1);
    // Two answers before it, two after it.
    const at = names.indexOf("DeleteParameter");
    expect(names.slice(0, at).filter((name) => name === "DescribeTasks")).toHaveLength(3);
    expect(names.slice(at).filter((name) => name === "DescribeTasks")).toHaveLength(2);
    // Refused once, it goes at the end after all.
    let refusals = 1;
    const later = cloud({
      states: [data("RUNNING"), DONE],
      logs: SAID,
      refuse: (name) => name === "DeleteParameter" && refusals-- > 0,
    });
    await later.run();
    expect(later.names().filter((name) => name === "DeleteParameter")).toHaveLength(2);
    expect(later.warnings).toEqual([]);
  });

  it("waits for every database's line of a check", async () => {
    const all = [
      "opscrew-data count of=live database=a tables=1 rows=1",
      "opscrew-data done job=check databases=2 tables=2 rows=2",
    ];
    const logs = { "data/data/0123abcd": all };
    let waits = 0;
    const aws = cloud({
      states: [DONE],
      logs,
      sleep: () => {
        waits += 1;
        all.push("opscrew-data count of=live database=b tables=1 rows=1");
      },
    });
    expect((await aws.run({ variables: { DATA_JOB: "check" } }))?.lines).toHaveLength(3);
    expect(waits).toBe(1);
  });

  it("says why a task failed or never ran, without the password", async () => {
    const failed = cloud({
      states: [
        {
          ...DONE,
          containers: [
            { name: "fetch", exitCode: 0 },
            { name: "data", exitCode: 1 },
            { name: "store", reason: "Dependency failed" },
          ],
        },
      ],
      logs: { "data/data/0123abcd": ["opscrew-data failed job=copy step=load reason=error"] },
    });
    expect(await failed.run()).toEqual({
      lines: ["opscrew-data failed job=copy step=load reason=error"],
      stopped: "Essential container in task exited; Dependency failed",
    });
    const never = cloud({ states: [{ lastStatus: "STOPPED", containers: [{ name: "data" }] }] });
    expect(await never.run()).toEqual({ lines: [], stopped: "AWS stopped it" });
    expect(never.names()).not.toContain("GetLogEvents");
    const refused = cloud({
      states: [],
      run: { tasks: [], failures: [{ reason: "Capacity is unavailable" }] },
    });
    await expect(refused.run()).rejects.toThrow("Capacity is unavailable");
    expect(refused.names().at(-1)).toBe("DeleteParameter");
  });

  it("outlasts a lost answer, and stops waiting while the task goes on", async () => {
    const lost = cloud({ states: [{ lastStatus: "RUNNING" }] });
    await expect(lost.run()).rejects.toThrow("The data task still runs at AWS");
    expect(lost.names().filter((name) => name === "DescribeTasks")).toHaveLength(480);
  });

  it("only looks when it is asked to, and refuses beside another run", async () => {
    const free = cloud({ states: [DONE] });
    expect(await free.run({ lookOnly: true })).toEqual({ lines: [] });
    expect(free.names()).toEqual(["ListTasks"]);
    const there = [{ taskArn: TASK, lastStatus: "RUNNING", startedBy: "opscrew-copy/snap-2" }];
    const busy = cloud({ states: [DONE], there });
    await expect(busy.run({ lookOnly: true })).rejects.toThrow("still runs at AWS");
  });

  it("waits no longer once it is stopped, and takes the login back", async () => {
    const aws = cloud({ states: [{ lastStatus: "RUNNING" }] });
    await expect(aws.run({ stop: AbortSignal.abort() })).rejects.toThrow("stopped waiting");
    expect(aws.names().at(-1)).toBe("DeleteParameter");
  });

  it("asks for a provision when the infrastructure has no data task", async () => {
    const aws = cloud({ states: [DONE] });
    await expect(aws.run({ task: undefined })).rejects.toMatchObject({
      message: expect.stringContaining("has no data task yet"),
      hint: expect.stringContaining("opscrew provision"),
    });
    await expect(aws.run({ run: "a b" })).rejects.toThrow("no valid name");
    expect(aws.calls).toEqual([]);
  });
});
