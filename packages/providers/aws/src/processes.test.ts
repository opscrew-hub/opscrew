// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolations, not JS templates.
/** The app's scheduled jobs on AWS (feature 110, T11004): their files, rights, size and price. */
import { spawnSync } from "node:child_process";
import type { ManagedCloudJob } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  AWS_MANAGED_PROVIDER,
  applyAwsOverrides,
  designAwsTarget,
  renderAwsDeployWorkflow,
  renderAwsHcl,
} from "./index";

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};
const facts = {
  appKind: "fullstack" as const,
  languages: ["python" as const],
  services: [],
  cronJobs: [],
};

const target = (sets: string[] = []) =>
  applyAwsOverrides(designAwsTarget({ facts, requirements, preset: "balanced" }).target, sets)
    .target;

const REPORT: ManagedCloudJob = {
  name: "report",
  schedule: "0 0 * * ? *",
  start: ["node", "r.js"],
  memoryMb: 900,
  timeoutSeconds: 86_400,
  callsApp: false,
};
const TICK: ManagedCloudJob = {
  ...REPORT,
  name: "tick",
  schedule: "0/5 * * * ? *",
  start: ["node", "-e", "call()"],
  memoryMb: 512,
  timeoutSeconds: 300,
  callsApp: true,
};
const CALL: ManagedCloudJob = { ...TICK, start: [], route: "/api/tick" };
const IMAGE = `123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:${"a".repeat(64)}`;

function rendered(
  jobs: readonly ManagedCloudJob[],
  sets: string[] = [],
  extra: Record<string, unknown> = {},
) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: target(sets),
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    secretNames: ["API_KEY", "CRON_SECRET"],
    jobs,
    ...extra,
  });
  const byPath = new Map(files.map((file) => [file.path.replace("infra/", ""), file.content]));
  return (name: string) => byPath.get(name) ?? "";
}

describe("the schedules of an app's jobs on ECS", () => {
  it("each start one revision, which the deploy moves and an apply keeps", () => {
    const processes = rendered([REPORT, TICK])("processes.tf");
    expect(processes).toContain('schedule_expression          = "cron(${each.value.schedule})"');
    expect(processes).toContain('schedule_expression_timezone = "UTC"');
    expect(processes).toContain("task_definition_arn = aws_ecs_task_definition.job[each.key].arn");
    expect(processes).toContain(
      "ignore_changes = [target[0].ecs_parameters[0].task_definition_arn]",
    );
    // An older revision may be what a schedule has: none goes away.
    expect(processes).toContain("skip_destroy = true");
    expect(processes).toContain("maximum_retry_attempts = 0");
    // Fargate's smallest size that holds it.
    expect(processes).toMatch(/report = \{[^}]*memory\s+= "1024"/);
  });

  it("have a role that starts only the app's own jobs, and only for this app", () => {
    const processes = rendered([REPORT, TICK])("processes.tf");
    const at = processes.indexOf('resource "aws_iam_role_policy" "cron"');
    const policy = processes.slice(at, processes.indexOf("\n}\n", at));
    expect(policy.match(/Action +=.*/g)).toEqual([
      'Action   = ["ecs:RunTask"]',
      'Action   = ["iam:PassRole"]',
    ]);
    for (const name of ["report", "tick"]) {
      expect(policy).toContain(`:task-definition/\${local.resource_name}_job_${name}:*"`);
    }
    expect(policy).toContain('"iam:PassedToService" = "ecs-tasks.amazonaws.com"');
    expect(policy).toContain(":role/${local.resource_name}-ecs-exec");
    expect(policy).not.toMatch(/Resource +=\s*"\*"/);
    expect(processes).toContain(":schedule-group/${local.resource_name}");
    expect(processes).toContain('"aws:SourceAccount" = local.account_id');
  });

  it("are all that the deploy role may change, and the only role that it gives to a schedule", () => {
    const iam = rendered([REPORT])("iam-oidc.tf");
    const statement = (sid: string) => {
      const at = iam.indexOf(`"${sid}"`);
      return iam.slice(at, iam.indexOf("\n      }", at));
    };
    expect(statement("MoveSchedules")).toContain(
      'Action   = ["scheduler:GetSchedule", "scheduler:UpdateSchedule"]',
    );
    expect(statement("MoveSchedules")).toContain(":schedule/${local.resource_name}/*");
    expect(statement("PassScheduleRole")).toContain(":role/${local.resource_name}-cron");
    expect(statement("PassScheduleRole")).toContain(
      '"iam:PassedToService" = "scheduler.amazonaws.com"',
    );
    expect(iam).toContain(":task-definition/${local.resource_name}_job_report:*");
    // The calls of a function need no deploy.
    expect(rendered([])("iam-oidc.tf")).not.toMatch(/scheduler|_job_/);
    const lambda = ["compute.service=lambda-web"];
    expect(rendered([CALL], lambda, { appImage: IMAGE })("iam-oidc.tf")).not.toMatch(/scheduler/);
  });

  it("give the app's address only to a job that calls it", () => {
    const plain = rendered([REPORT])("processes.tf");
    expect(plain).not.toMatch(/OPSCREW_APP_URL|calls_app/);
    const both = rendered([REPORT, TICK])("processes.tf");
    expect(both).toContain('value = "http://${aws_lb.app.dns_name}"');
    const https = ["edge.httpsListener=true"];
    expect(rendered([TICK], https, { domain: "shop.example.com" })("processes.tf")).toContain(
      'value = "https://shop.example.com"',
    );
  });

  it("need room for a run on ECS's own instances", () => {
    const small = ["compute.service=ecs-ec2", "compute.instanceType=t4g.small"];
    expect(rendered([], small)("compute.tf")).not.toBe("");
    const large = { ...REPORT, memoryMb: 1800 };
    expect(() => rendered([large], small)).toThrow(/one run of a scheduled job \(1800 MB\)/);
  });

  it("are in Fargate's price by their size and the time they run", () => {
    const usd = (sets: string[]) => target(sets).components.compute?.monthlyCostUsd ?? 0;
    const month = 730 * 3600;
    // One that always runs costs as much as a worker, which has an address of its own too.
    const always = usd(["compute.jobMemoryMb=1024", `compute.jobSeconds=${month}`]);
    const worker = usd(["compute.workerTasks=1", "compute.workerMemoryMb=1024"]);
    expect(always).toBeCloseTo(worker, 1);
    expect(usd(["compute.jobMemoryMb=1024", "compute.jobSeconds=60"]) - usd([])).toBeLessThan(0.02);
    expect(() => usd(["compute.jobMemoryMb=1024,512", "compute.jobSeconds=60"])).toThrow(
      /for every scheduled job/,
    );
  });
});

describe("the calls of an app's routes on Lambda and Lightsail", () => {
  const LAMBDA = ["compute.service=lambda-web"];
  const LIGHTSAIL = ["compute.service=lightsail-containers"];

  it("come from a function of OpsCrew's, which reads the secret from the store each time", () => {
    const file = rendered([CALL], LAMBDA, { appImage: IMAGE });
    const processes = file("processes.tf");
    expect(processes).toMatch(/route\s+= "\/api\/tick"/);
    expect(processes).toContain("trimsuffix(aws_lambda_function_url.app.function_url");
    // Only where the secret is, never the secret.
    expect(processes).toMatch(/CRON_SECRET_PARAMETER += "\/opscrew\/|APP_SECRET_ID += "opscrew\//);
    expect(processes.match(/maximum_retry_attempts = 0/g)).toHaveLength(2);
    expect(file("providers.tf")).toContain('source  = "hashicorp/archive"');
    expect(file("cron.py")).toContain("def handler(event, context)");
    expect(rendered([CALL], LIGHTSAIL)("processes.tf")).toContain(
      "aws_lightsail_container_service.app.url",
    );
  });

  it("wait for the app's first image on Lambda, which has no address before", () => {
    const file = rendered([CALL], LAMBDA);
    expect(file("processes.tf")).toBe("");
    expect(file("providers.tf")).not.toContain("archive");
  });

  it("add that provider to no other app's files", () => {
    for (const sets of [[], LAMBDA, LIGHTSAIL]) {
      expect(rendered([], sets, { appImage: IMAGE })("providers.tf")).not.toMatch(
        /archive|scheduler/,
      );
    }
    expect(rendered([REPORT])("providers.tf")).not.toContain("archive");
  });

  it("take no job that runs a command", () => {
    expect(() => rendered([REPORT], LIGHTSAIL)).toThrow(/report runs a command.*ecs-fargate/);
  });

  const python = ["python3", "python"].find((name) => spawnSync(name, ["--version"]).status === 0);
  it.skipIf(python === undefined)("fail on any answer but a good one, and keep the secret", () => {
    const program = rendered([CALL], LIGHTSAIL)("cron.py");
    // The app answers by the route; it sends one of them on to another host.
    const test = `import http.server, os, sys, threading, types
seen = []
class App(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append((self.path, self.headers.get("Host").split(":")[0], self.headers.get("Authorization")))
        code = {"/bad": 500, "/away": 302, "/near": 302}.get(self.path, 200)
        self.send_response(code)
        if code == 302:
            host = "localhost" if self.path == "/away" else "127.0.0.1"
            self.send_header("Location", f"http://{host}:{server.server_port}/end")
        self.end_headers()
    def log_message(self, *words):
        pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), App)
threading.Thread(target=server.serve_forever, daemon=True).start()
class Store:
    def get_parameter(self, Name, WithDecryption):
        assert WithDecryption and Name == "/opscrew/shop/prod/CRON_SECRET"
        return {"Parameter": {"Value": "synthetic"}}
sys.modules["boto3"] = types.SimpleNamespace(client=lambda name: Store())
os.environ.update(APP_URL=f"http://127.0.0.1:{server.server_port}", CRON_SECRET_PARAMETER="/opscrew/shop/prod/CRON_SECRET", NO_PROXY="*")
os.environ.pop("APP_SECRET_ID", None)
${program}
def call(route):
    try:
        handler({"job": "tick", "route": route, "seconds": 5}, None)
    except RuntimeError as error:
        print("failed", error)
for route in ("/good", "/bad", "/away", "/near"):
    call(route)
os.environ["APP_URL"] = "http://127.0.0.1:9"
call("/none")
for one in seen:
    print(*one)
`;
    const ran = spawnSync(python ?? "", ["-"], { input: test, encoding: "utf8" });
    const said = ran.stdout.trim().split(/\r?\n/);
    expect(said, ran.stderr).toEqual([
      "tick: /good answered 200.",
      "failed tick: /bad answered 500.",
      "tick: /away answered 200.",
      "tick: /near answered 200.",
      expect.stringMatching(/^failed tick: \/none gave no answer/),
      "/good 127.0.0.1 Bearer synthetic",
      "/bad 127.0.0.1 Bearer synthetic",
      "/away 127.0.0.1 Bearer synthetic",
      // The job's secret doesn't go to another host.
      "/end localhost None",
      "/near 127.0.0.1 Bearer synthetic",
      "/end 127.0.0.1 Bearer synthetic",
    ]);
  });
});

describe("the deploy workflow of an app with jobs on ECS", () => {
  const workflow = (jobs: readonly ManagedCloudJob[], sets: string[] = []) =>
    renderAwsDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target: target(sets),
      containerPort: 3000,
      secretNames: [],
      jobs,
    }).content;

  it("changes nothing for an app without one, or whose jobs a function calls", () => {
    const lambda = ["compute.service=lambda-web"];
    expect(workflow([])).not.toMatch(/scheduler|PROCESSES|RUNNER_TEMP/);
    expect(workflow([CALL], lambda)).toBe(workflow([], lambda));
  });

  it("has its own part of the provider's contract", () => {
    const files = AWS_MANAGED_PROVIDER.renderHcl?.({
      appName: "shop",
      environment: "prod",
      target: target(),
      dnsProvider: "none",
      githubRepo: "acme/shop",
      jobs: [REPORT],
    });
    expect(files?.some((file) => file.path.endsWith("processes.tf"))).toBe(true);
  });
});
