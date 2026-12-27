/**
 * The release command on AWS, Azure and Google Cloud (feature 104, plan.md decision 12), from the
 * design to the deploy workflow's own programs, which run here with a fake cloud and a fake Docker
 * in front of them. Nothing reaches a cloud, and no wait takes time.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runGcpDesign } from "../gcp/design";
import { deployRights } from "../testing/cloud-run-rights";
import type { ScriptedApprovalHandler } from "../testing/deps";
import {
  MANAGED_CLOUDS,
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
} from "../testing/managed-cloud";
import { releaseTaskText } from "./release-task";

const COMMAND = "npx prisma migrate deploy";
const IMAGE = "registry.example/shop:c0ffee";
/** What the app's variable has; nothing a deploy says or asks may hold it. */
const VALUE = "the-users-own-value";
const SAID = "Error: P3009 migrate found failed migrations";

const python = ["python3", "python"].find(
  (name) => spawnSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0,
);

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}

/** The app with a release command that detection found, designed and provisioned. */
async function app(id: ManagedCloudProviderId, options: ManagedCloudProjectOptions = {}) {
  const made = await managedCloudProject(id, {
    facts: { build: { releaseCommand: COMMAND } },
    ...options,
  });
  const { deps, plan } = made;
  const read = (file: string) => readFile(join(deps.paths.root, file), "utf8");
  const text = await read(plan.cicd.workflowPath);
  const { jobs } = parse(text) as { jobs: { deploy: { steps: Step[] } } };
  const file = (name: string) => read(join(plan.infra.dir, name)).catch(() => undefined);
  return { ...made, text, steps: jobs.deploy.steps, file };
}

const NAME = "Run the release command (app.releaseCommand)";
/** On AWS a step of its own, before that one. */
const WAITS = "Wait for the release command of an earlier deploy";
/** The step that signs in once more, where a sign-in can end before the job does. */
const SIGNS_IN: Partial<Record<ManagedCloudProviderId, string>> = {
  aws: "Sign in to AWS again",
  azure: "Sign in to Azure again",
};
/** GitHub refuses a workflow with a longer step (#96). */
const MAX_RUN = 21_000;

/** What goes on in the fake cloud. */
interface World {
  /** The command's end: its exit status, or it goes on for ever, or its container never starts. */
  end?: number | "hangs" | "never starts" | "loses its host";
  /** How many times the command of an earlier deploy is still there when it is looked for. */
  earlier?: number;
  /** The image has no shell with awk. */
  bare?: boolean;
  /** Azure doesn't say which execution it started, and that one ends at once. */
  nameless?: boolean;
  /** How many times Azure answers that another script runs on the server. */
  conflicts?: number;
  /** Words of a call that the cloud refuses. */
  refuses?: string;
  /** Google Cloud: what the login of the deploys may change ({@link deployRights}). */
  rights?: readonly string[];
  /** Google Cloud: words of a call for which that login has no rights, and that has no answer. */
  denied?: string;
  quiet?: string;
  /** The cloud takes the order to stop the command, which goes on all the same. */
  stays?: boolean;
  /** For how many seconds another deploy is at work on the server. */
  locked?: number;
  /** The run was cancelled meanwhile: nobody reads what the server prints any more. */
  cancelled?: boolean;
}

/** In front of every program: a clock of its own, a Docker with the image, and a fake cloud. */
const FAKES = `import atexit, http.client, io, json, os, subprocess, sys, tempfile, time, urllib.request
WORLD = json.loads(os.environ["WORLD"])
END = WORLD.get("end", 0)
calls, clock, old_ones, its_start, stopped = [], [0.0], [WORLD.get("earlier", 0)], [], []
stopped_old = []
time.monotonic = lambda: clock[0]
def sleep(seconds): clock[0] += seconds
time.sleep = sleep
atexit.register(lambda: json.dump({"calls": calls, "seconds": clock[0]}, open(os.environ["LOG"], "w")))
LINES = ["", ${JSON.stringify(SAID)}] + ([f"opscrew-release ended {END}"] if isinstance(END, int) else [])
def answer(command, out=None, code=0):
    return subprocess.CompletedProcess(command, code, "" if out is None else json.dumps(out), "")
def of(words, name): return words[words.index(name) + 1]
def its_state():
    """Of the task this deploy started: a minute after it began it is over."""
    if stopped: return "stopped"
    return "over" if END != "hangs" and clock[0] - its_start[0] >= (0 if WORLD.get("nameless") else 60) else "runs"
def begins():
    assert not its_start and old_ones[0] <= 0, "two at once"
    its_start.append(clock[0])
def busy():
    old_ones[0] -= 1
    return old_ones[0] >= 0
def fake(command, **options):
    calls.append(command)
    if command[0] == "docker": return fake_docker(command, **options)
    if WORLD.get("refuses") and WORLD["refuses"] in " ".join(command): return answer(command, None, 254)
    return fake_cloud(command, command[1:])
def fake_docker(command, **options):
    if command[1] == "image": return subprocess.CompletedProcess(command, 0, '["docker-entrypoint.sh"]\\n', "")
    assert command[1:3] == ["run", "--rm"], command
    return subprocess.CompletedProcess(command, 127 if WORLD.get("bare") else 0)
subprocess.run = fake
`;

const CLOUDS: Record<ManagedCloudProviderId, string> = {
  aws: `
def fake_cloud(command, words):
    what = " ".join(words[:2])
    if what == "sts get-caller-identity": return answer(command, {"Account": "1", "Arn": "arn:aws:sts::1:assumed-role/x"})
    if what == "secretsmanager describe-secret": return answer(command, {"ARN": "arn:secret"})
    if what == "ecs list-tasks":
        wanted = of(words, "--desired-status")
        if wanted == "RUNNING": running = [] if stopped_old else ["arn:task/old"] if busy() else []
        if wanted == "RUNNING": return answer(command, {"taskArns": running})
        # A task that is stopped is on this list at once, and its container lives a little longer.
        return answer(command, {"taskArns": ["arn:task/old"] if stopped_old else []})
    if what == "ecs register-task-definition": return answer(command, {"taskDefinition": {"taskDefinitionArn": "arn:definition:7"}})
    if what == "ecs describe-services": return answer(command, {"services": [{"networkConfiguration": {"subnets": ["s-1"]}}]})
    if what == "ecs run-task":
        assert not stopped_old or clock[0] - stopped_old[0] >= 30, "two at once"
        begins()
        return answer(command, {"tasks": [{"taskArn": "arn:task/shop/abc"}], "failures": []})
    if what == "ecs stop-task":
        if of(words, "--task") == "arn:task/old":
            stopped_old.append(clock[0])
            old_ones[0] = 0
        elif not WORLD.get("stays"): stopped.append(1)
        return answer(command, {})
    if what == "ecs describe-tasks" and "arn:task/old" in words:
        gone = stopped_old and clock[0] - stopped_old[0] >= 30
        return answer(command, {"tasks": [{"taskArn": "arn:task/old", "lastStatus": "STOPPED" if gone else "RUNNING"}]})
    if what == "ecs describe-tasks":
        state = its_state()
        if state == "runs": return answer(command, {"tasks": [{"lastStatus": "RUNNING", "containers": [{}]}]})
        one = {"reason": "CannotPullContainerError"} if END == "never starts" else {"exitCode": END if state == "over" else 137}
        if END == "loses its host": one = {}
        more = {} if END == "never starts" else {"startedAt": "2026-12-25T00:00:00Z", "stoppedReason": "Host EC2 (instance i-0) terminated."}
        return answer(command, {"tasks": [{"lastStatus": "STOPPED", "containers": [one], **more}]})
    assert what == "logs get-log-events", what
    return answer(command, {"events": [{"message": line} for line in LINES]})
`,
  gcp: `
import urllib.error, urllib.parse
def has_rights(job, form):
    """Whether the deploy's login may do it: the infrastructure gives it rights on single jobs."""
    return f"jobs/{job}" in WORLD["rights"] and not (WORLD.get("denied") and WORLD["denied"] in form)
def fake_cloud(command, words):
    if words == ["auth", "print-access-token"]: return subprocess.CompletedProcess(command, 0, "synthetic\\n", "")
    if words[:2] == ["logging", "read"]: return answer(command, [{"textPayload": line} for line in reversed(LINES)])
    # Of runs, gcloud asks the project: nobody has rights on all of it.
    if words[2] not in ("update", "execute") or not has_rights(words[3], " ".join(words)):
        return subprocess.CompletedProcess(command, 1, "", f"ERROR: (gcloud) PERMISSION_DENIED: Permission 'run.jobs.{words[2]}' denied on resource.\\n")
    if words[2] == "update": return answer(command, {})
    begins()
    return answer(command, {"metadata": {"name": "release-1"}})
def fake_run_api(request, timeout):
    address, _, query = request.full_url.partition("?")
    start = "https://run.googleapis.com/v2/projects/acme-1/locations/europe-west1/jobs/"
    assert address.startswith(start) and request.get_header("Authorization") == "Bearer synthetic", address
    job, _, rest = address[len(start):].partition("/executions")
    form = f"{request.get_method()} executions{rest}"
    calls.append(["api", form])
    if WORLD.get("quiet") and WORLD["quiet"] in form: raise TimeoutError()
    if not has_rights(job, form): raise urllib.error.HTTPError(address, 403, "", {}, io.BytesIO(b"{}"))
    if form == "GET executions":
        # What ended long ago comes first, on a page of its own.
        if "pageToken=" not in query: out = {"executions": [{"completionTime": "2026-12-24T00:00:00Z"}], "nextPageToken": "a/b"}
        else: out = {"executions": [{}]} if busy() else {}
        assert "pageToken=" not in query or query.endswith("a%2Fb"), query
    elif form == "POST executions/release-1:cancel":
        if not WORLD.get("stays"): stopped.append(1)
        out = {}
    else:
        assert form == "GET executions/release-1", form
        well = {"type": "Completed", "state": "CONDITION_SUCCEEDED" if END == 0 else "CONDITION_FAILED", "message": "The container exited with an error."}
        out = {} if its_state() == "runs" else {"completionTime": "2026-12-25T00:00:00Z", "conditions": [{"type": "Started", "state": "CONDITION_SUCCEEDED"}, well]}
    return io.BytesIO(json.dumps(out).encode())
urllib.request.urlopen = fake_run_api
`,
  azure: `
def fake_cloud(command, words):
    method, url = of(words, "--method"), of(words, "--url").split("?")[0]
    if "--body" in words: calls.append(["body", json.load(open(of(words, "--body")[1:]))])
    ended = "Succeeded" if END == 0 else "Failed"
    if url.endswith("/executions"):
        had = [{"name": "old", "properties": {"status": "Running" if not its_start and busy() else "Failed"}}]
        states = {"runs": "Running", "over": ended, "stopped": "Stopped"}
        mine = [{"name": "release-1", "properties": {"status": states[its_state()]}}] if its_start else []
        return answer(command, {"value": had + mine})
    if url.endswith("/start"):
        begins()
        return answer(command, {} if WORLD.get("nameless") else {"name": "release-1"})
    if url.endswith("/stop"):
        if not WORLD.get("stays"): stopped.append(1)
        return answer(command, {})
    if url.endswith("/query"): return answer(command, {"tables": [{"rows": [[line] for line in LINES]}]})
    if "/workspaces/" in url: return answer(command, {"properties": {"customerId": "workspace-1"}})
    assert method in ("get", "patch") and "/Microsoft.App/jobs/" in url, url
    container = {"name": "release", "image": "sample", "resources": {"cpu": 1}}
    job = {"provisioningState": "Succeeded", "configuration": {"replicaTimeout": 1800}, "template": {"containers": [container]}}
    return answer(command, {"properties": job})
`,
};

interface Ran {
  status: number | null;
  out: string;
  calls: (string | object)[][];
  seconds: number;
  outputs: string;
  /** The files in the app's folder on the server. */
  home: string[];
}

async function inPython(code: string, world: World, env: Record<string, string>): Promise<Ran> {
  const dir = await mkdtemp(join(process.env.OPSCREW_TEST_TMP ?? os.tmpdir(), "release-"));
  try {
    const at = (name: string) => join(dir, name).replaceAll("\\", "/");
    await writeFile(at("program.py"), code.replaceAll("/opt/opscrew", at("home")));
    await writeFile(at("output"), "");
    await mkdir(at("home"));
    // What ran there before, as the deploy that started it left it.
    for (const name of ["app.json", "good.json"]) {
      await writeFile(at(`home/${name}`), JSON.stringify({ image: "old", secrets: [] }));
    }
    await writeFile(at("home/compose.yml"), "services: {}");
    const done = spawnSync(python ?? "", [at("program.py")], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...env,
        // An earlier step of the workflow for AWS gives this one to all after it.
        IMAGE_URI: IMAGE,
        WORLD: JSON.stringify(world),
        LOG: at("log.json"),
        TEMP_AT: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: at("output"),
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
      },
    });
    const out = `${done.stdout}${done.stderr}`.replaceAll("\r\n", "\n").replaceAll(at("home"), "~");
    expect(out).not.toContain("Traceback");
    const log = JSON.parse(await readFile(at("log.json"), "utf8")) as Pick<
      Ran,
      "calls" | "seconds"
    >;
    expect(`${out}${JSON.stringify(log.calls)}`).not.toContain(VALUE);
    return {
      status: done.status,
      out,
      ...log,
      outputs: (await readFile(at("output"), "utf8")).replaceAll("\r", ""),
      home: (await readdir(at("home"))).sort(),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs a step of the workflow, whose expressions `known` answers. */
function ranStep(cloud: ManagedCloudProviderId, step: Step, world: World, known = {}) {
  const answers: Record<string, string> = {
    "steps.build.outputs.image": IMAGE,
    "steps.names.outputs.unique": "0a1b2c3d",
    "vars.AZURE_SUBSCRIPTION_ID": "sub-1",
    "vars.GCP_PROJECT_ID": "acme-1",
    ...known,
  };
  const env = Object.entries(step.env ?? {}).map(([name, value]) => [
    name,
    String(value).replace(/\$\{\{ (.+?) \}\}/g, (all, one: string) => {
      const answer = answers[one];
      if (answer === undefined) throw new Error(`the step reads ${all}, which nothing sets`);
      return answer;
    }),
  ]);
  expect(step.shell).toBe("python3 -u {0}");
  return inPython(`${FAKES}${CLOUDS[cloud]}${step.run}`, world, Object.fromEntries(env));
}

const words = (ran: Ran, ...start: string[]) =>
  ran.calls.filter((call) => start.every((word, index) => call[index + 1] === word)) as string[][];

/** What a container of the new image was given to run: the words after the ones that clean it. */
const inContainer = (given: readonly string[]) => given.slice(given.indexOf("opscrew") + 1);
/** The names of its secrets and the words that end its output come before the command. */
const OWN = 2;
const RUNS = ["docker-entrypoint.sh", "npx", "prisma", "migrate", "deploy"];

it.skipIf(python === undefined)(
  "the release command on AWS signs in to the app's bucket as the app does",
  async () => {
    const variable = { name: "S3_BUCKET", files: ["src/files.ts"], clientExposed: false };
    const facts: ManagedCloudProjectOptions["facts"] = {
      build: { releaseCommand: COMMAND },
      services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
      objectStorage: {
        client: "@aws-sdk/client-s3",
        presignedUploads: false,
        variables: ["S3_BUCKET"],
      },
      envVars: [{ ...variable, secretLikely: false }],
    };
    const task = async (steps: Step[]) => {
      const step = steps.find(({ name }) => name === NAME);
      const [given = []] = words(
        await ranStep("aws", step as Step, {}),
        "ecs",
        "register-task-definition",
      );
      return JSON.parse(given[given.indexOf("--cli-input-json") + 1] ?? "");
    };
    const { plan } = await managedCloudProject("aws", { facts, deployed: false });
    const outputs = {
      app_endpoint: "https://shop.example",
      files: { bucket: "opscrew-files-shop", since: "2026-12-25T00:00:00Z" },
    };
    const made = await managedCloudProject("aws", {
      facts,
      outputs,
      deployed: false,
      edit: () => plan,
    });
    await provisionWithValues("aws", made.deps, { plan, engine: made.engine });
    const text = await readFile(join(made.deps.paths.root, plan.cicd.workflowPath), "utf8");
    const its = await task(
      (parse(text) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps,
    );
    const [container] = its.containerDefinitions;
    const { secrets = [], environment = [] } = container;
    const names = [...secrets, ...environment].map(({ name }: { name: string }) => name);
    expect(names).toEqual(expect.arrayContaining(["S3_BUCKET", "AWS_REGION"]));
    expect(its.taskRoleArn).toBe("arn:aws:iam::1:role/opscrew-shop-api-prod-ecs-app");
    // Without a bucket there is no such role.
    expect(await task((await app("aws")).steps)).not.toHaveProperty("taskRoleArn");
  },
);

describe.each(MANAGED_CLOUDS)("the release command on %s", (id) => {
  const skip = python === undefined;
  const run = async (world: World = {}, called = NAME) => {
    const { steps, file } = await app(id);
    const step = steps.find(({ name }) => name === called);
    expect(step).toBeDefined();
    const files = [await file("iam.tf"), await file("compute.tf"), await file("release.tf")];
    const rights = id === "gcp" ? deployRights(files.join("\n")) : [];
    return { steps, rights, ran: await ranStep(id, step as Step, { rights, ...world }) };
  };

  it("is planned, and each deploy runs it between the image's push and the new version", async () => {
    const { plan, steps, deps } = await app(id);
    expect(plan.app.releaseCommand).toBe(COMMAND);
    const at = (name: RegExp) => steps.findIndex((step) => name.test(step.name ?? step.id ?? ""));
    const release = steps.findIndex(({ name }) => name === NAME);
    expect(at(/[Bb]uild and push/)).toBeLessThan(release);
    expect(at(/^Deploy|^Register/)).toBeGreaterThan(release);
    for (const { run = "" } of steps) expect(run.length).toBeLessThanOrEqual(MAX_RUN);
    // A step that fails ends the job, unless one of these says otherwise.
    expect(steps[release]).not.toHaveProperty("if");
    expect(steps[release]).not.toHaveProperty("continue-on-error");
    const said = deps.reporter.lines.map(({ message }) => message).join("\n");
    expect(said).toContain(`Every deploy runs \`${COMMAND}\``);
    expect(said).not.toMatch(/doesn't run the app's database migrations/);
    // Only an app from before has to hear that its start command may do it too.
    expect(said).not.toContain("start command runs its migrations too");
  });

  it("signs in again when the sign-in could end before the new version starts", async () => {
    const { steps } = await app(id);
    const before = (step: number) => steps[step - 1]?.name;
    const release = steps.findIndex(({ name }) => name === NAME);
    const start = steps.findIndex(({ name }) => /^Deploy|^Register/.test(name ?? ""));
    const back = steps.findIndex(({ name }) => name === "Put the version before it back");
    const again = SIGNS_IN[id];
    if (again === undefined) {
      // Google's own file asks GitHub for a new token each time, so it needs no second one.
      expect(steps.filter(({ uses }) => uses?.includes("/auth@"))).toHaveLength(1);
      return;
    }
    expect(before(start)).toBe(again);
    expect(steps[start - 1]).not.toHaveProperty("if");
    expect(before(release)).toMatch(/^Sign in|^Authenticate/);
    const signs = steps.filter(({ uses }) => /azure\/login@|aws-credentials@/.test(uses ?? ""));
    // The same identity each time.
    expect(new Set(signs.map((step) => JSON.stringify(step.with))).size).toBe(1);
    if (id === "aws") {
      // Each wait of half an hour has a sign-in of its own.
      const wait = steps.findIndex(({ name }) => name === WAITS);
      expect([before(wait), before(release), wait]).toEqual([again, again, release - 2]);
      expect(back).toBe(-1);
      return;
    }
    expect(before(back)).toBe(again);
    // A cancelled job has five minutes left, and the sign-in before the start is still good then.
    expect(steps[back - 1]?.if).toBe("${{ failure() && steps.deploy.outcome == 'failure' }}");
    expect(steps[start]?.id).toBe("deploy");
  });

  it("changes nothing for an app without one", async () => {
    const without = await app(id, { facts: {} });
    const { text, steps } = without;
    expect(without.plan.app).not.toHaveProperty("releaseCommand");
    expect(text).not.toMatch(/release command|releaseCommand|opscrew-release/i);
    expect(steps.some(({ name }) => name === NAME)).toBe(false);
    expect(await without.file("release.tf")).toBeUndefined();
    const role = await without.file(id === "aws" ? "iam-oidc.tf" : "iam.tf");
    expect(role).not.toMatch(/ReleaseCommand|RunTask/);
  });

  it.skipIf(skip)("runs once, in the new image, with the app's settings", async () => {
    const { ran } = await run();
    expect(ran.out).toBe("The release command (app.releaseCommand) finished.\n");
    expect(ran.status).toBe(0);
    if (id === "aws") {
      const [given] = words(ran, "ecs", "register-task-definition");
      const task = JSON.parse(given?.[given.indexOf("--cli-input-json") + 1] ?? "");
      expect(task.family).toMatch(/_release$/);
      const [container] = task.containerDefinitions;
      expect(container).toMatchObject({ image: IMAGE, entryPoint: ["sh"] });
      expect(container).not.toHaveProperty("portMappings");
      expect(inContainer(container.command).slice(OWN)).toEqual(RUNS);
      expect(container.secrets.map(({ name }: { name: string }) => name)).toContain("APP_SECRET");
      for (const { valueFrom } of container.secrets) expect(valueFrom).toMatch(/^arn:/);
      const [begun] = words(ran, "ecs", "run-task");
      expect(begun).toContain(JSON.stringify({ subnets: ["s-1"] }).replaceAll(/([:,])/g, "$1 "));
      expect(begun).toContain("release-77-2");
    } else if (id === "gcp") {
      const [given = []] = words(ran, "run", "jobs", "update");
      expect(given).toContain(`--image=${IMAGE}`);
      expect(given.join("\n")).toMatch(
        /--set-secrets=.*APP_SECRET=opscrew_shop-api_prod_APP_SECRET/,
      );
      const args = given.find((word) => word.startsWith("--args="))?.split(":opscrew:") ?? [];
      expect(inContainer(args).slice(OWN)).toEqual(RUNS);
    } else {
      const bodies = ran.calls.filter(([what]) => what === "body");
      expect(bodies).toHaveLength(1);
      const [, body] = bodies[0] as [
        string,
        {
          properties: {
            configuration: { replicaTimeout: number; secrets: object[] };
            template: { containers: { image: string; args: string[]; env: object[] }[] };
          };
        },
      ];
      const { configuration, template } = body.properties;
      expect(configuration.replicaTimeout).toBe(1800);
      expect(configuration.secrets).toContainEqual({
        name: "app-secret",
        keyVaultUrl: expect.stringMatching(/^https:\/\/kv-.*\/secrets\/APP-SECRET$/),
        identity: expect.stringContaining("id-opscrew-runtime-shop-api-prod"),
      });
      const [container] = template.containers;
      expect(container?.image).toBe(IMAGE);
      expect(inContainer(container?.args ?? []).slice(OWN)).toEqual(RUNS);
      expect(container?.env).toContainEqual({ name: "APP_SECRET", secretRef: "app-secret" });
      expect(container?.env).toContainEqual({ name: "PORT", value: "3000" });
    }
  });

  it.skipIf(skip)("fails the deploy with what it wrote when it fails", async () => {
    const { ran, steps } = await run({ end: 1 });
    expect(ran.status).toBe(1);
    expect(ran.out).toMatch(/::error title=The release command failed::/);
    expect(ran.out).toMatch(/The new version was not started, and what ran before it still runs\./);
    expect(ran.out).toMatch(/A migration that stopped halfway .* Fix it and push again\./);
    let { out } = ran;
    if (id === "azure") {
      // Azure's logs are another service, which a step of its own reads.
      expect(ran.outputs).toBe("execution=release-1\nclean=yes\n");
      const show = steps.find(({ name }) => name === "Show what the release command wrote");
      expect(show?.if).toContain("failure()");
      const known = {
        "steps.release.outputs.execution": "release-1",
        "steps.release.outputs.clean": "yes",
      };
      out = (await ranStep(id, show as Step, { end: 1 }, known)).out;
    }
    expect(out).toMatch(
      /The last lines of the release command, without the app's secrets:\n::stop-commands::/,
    );
    expect(out).toContain(SAID);
    expect(out).not.toContain("opscrew-release ended");
  });

  it.skipIf(skip)("doesn't show what an image without a shell wrote", async () => {
    const { ran } = await run({ end: 1, bare: true });
    expect(ran.status).toBe(1);
    expect(ran.out).not.toContain(SAID);
    if (id === "azure") expect(ran.outputs).toContain("clean=no");
    else expect(ran.out).toContain("has no shell with awk");
  });

  it.skipIf(skip)("stops one that goes on for more than its time", async () => {
    const { ran } = await run({ end: "hangs" });
    expect(ran.status).toBe(1);
    expect(ran.out).toMatch(
      /didn't finish within 30 minutes.*Check that it exits when its work is done\./,
    );
    const stop = { aws: ["ecs", "stop-task"], gcp: ["POST executions/release-1:cancel"] };
    const asked =
      id === "azure"
        ? ran.calls.filter((call) => call.join(" ").includes("/executions/release-1/stop?"))
        : words(ran, ...stop[id]);
    expect(asked).toHaveLength(1);
    expect(ran.seconds).toBeLessThan(60 * 60);
  });

  it.skipIf(skip)("doesn't say it was stopped when the cloud didn't confirm that", async () => {
    const { ran } = await run({ end: "hangs", stays: true });
    expect(ran.status).toBe(1);
    expect(ran.out).toMatch(
      /didn't finish within 30 minutes, and (AWS|Azure|Google Cloud) didn't confirm that it was stopped\. It may still run\./,
    );
    expect(ran.out).not.toContain("so it was stopped");
    expect(ran.seconds).toBeLessThan(60 * 60);
  });

  it.skipIf(skip)("fails when its container never starts", async () => {
    const { ran } = await run({ end: "never starts" });
    expect(ran.status).toBe(1);
    if (id === "aws")
      expect(ran.out).toContain("couldn't start its container: CannotPullContainer");
  });

  it.skipIf(skip || id !== "aws")("says so when its container ran and lost its host", async () => {
    const { ran } = await run({ end: "loses its host" });
    expect(ran.status).toBe(1);
    expect(ran.out).toMatch(
      /title=The release command failed::AWS stopped .* before its end: Host/,
    );
    expect(ran.out).toContain("A migration that stopped halfway");
  });

  it.skipIf(skip || id !== "azure")("finds one that ended before Azure showed it", async () => {
    const { ran } = await run({ nameless: true });
    expect(ran.out).toBe("The release command (app.releaseCommand) finished.\n");
    expect(ran.status).toBe(0);
  });

  it.skipIf(skip)("waits for the one of an earlier deploy, and never runs beside it", async () => {
    const step = id === "aws" ? WAITS : NAME;
    const { ran } = await run({ earlier: 5 }, step);
    expect(ran.status).toBe(0);
    expect(ran.seconds).toBeGreaterThanOrEqual(50);
    const never = (await run({ earlier: 100_000 }, step)).ran;
    if (id === "aws") {
      // ECS stops it, and this one starts once its container is gone.
      expect(never.status).toBe(0);
      expect(never.seconds).toBeGreaterThanOrEqual(30 * 60 + 30);
      expect(never.seconds).toBeLessThan(40 * 60);
      expect(words(never, "ecs", "stop-task")).toHaveLength(1);
      expect(words(never, "ecs", "run-task")).toHaveLength(0);
      return;
    }
    expect(never.status).toBe(1);
    expect(never.out).toMatch(/title=The release command did not run::.*earlier deploy still runs/);
    expect(never.out).not.toMatch(/migration that stopped halfway/);
  });

  it.skipIf(skip || id !== "gcp")("runs with rights on its own job alone", async () => {
    const { ran, rights } = await run();
    expect(ran.status).toBe(0);
    expect(rights.map((one) => one.replace(/\/.*/, "")).sort()).toEqual(["jobs", "services"]);
    // The one of another app in the same project.
    const other = (await run({ rights: ["jobs/opscrew-release-other-prod-0a1b2c"] })).ran;
    expect(other.status).toBe(1);
    expect(other.out).toMatch(
      /title=The release command did not run::.* no rights on the Cloud Run job/,
    );
    expect(words(other, "run")).toEqual([]);
  });

  it.skipIf(skip || id !== "gcp").each([
    ["GET executions", "did not run"],
    ["run jobs update", "did not run"],
    ["run jobs execute", "did not run"],
    ["GET executions/release-1", "failed::It was started and may still run"],
  ])("stops at once without rights for %s", async (denied, how) => {
    // The first question has nothing after it.
    const only = denied === "GET executions" ? { rights: [] } : { denied };
    const { ran } = await run({ end: "hangs", ...only });
    expect(ran.status).toBe(1);
    expect(ran.out).toContain(`::error title=The release command ${how}`);
    expect(ran.out).toMatch(
      /no rights on .* some minutes later\. Otherwise run opscrew provision, and merge the deploy workflow/,
    );
    expect(ran.seconds).toBeLessThan(60);
  });

  it.skipIf(skip || id !== "gcp")(
    "never takes no answer for the end of an earlier one",
    async () => {
      const { ran } = await run({ quiet: "GET executions" });
      expect(ran.status).toBe(1);
      expect(ran.out).toContain("Google Cloud didn't say whether it does");
      expect(ran.out).not.toContain("no rights");
      expect(words(ran, "run")).toEqual([]);
      expect(ran.seconds).toBeGreaterThan(30 * 60);
    },
  );

  it.skipIf(skip)("doesn't run when the cloud refuses the start", async () => {
    const refuses = { aws: "run-task", gcp: "jobs execute", azure: "/start?" }[id];
    const { ran } = await run({ refuses });
    expect(ran.status).toBe(1);
    expect(ran.out).toContain("title=The release command did not run::");
  });
});

/** The server's Docker, vault and web: what its deploy program asks of them. */
const SERVER = `
def fake_docker(command, **options):
    if command[1] == "image" and command[2] == "inspect": return subprocess.CompletedProcess(command, 0, 'null\\n', "")
    if command[1] == "container": return subprocess.CompletedProcess(command, 0, "0ld\\n", "")
    if command[1] == "run": return subprocess.CompletedProcess(command, 127 if WORLD.get("bare") else 0)
    if command[1] == "compose" and "run" in command:
        calls.append(["given", sorted(name for name, value in (options.get("env") or {}).items() if value == ${JSON.stringify(VALUE)})])
        options["stdout"].write("\\n".join(LINES) + "\\n")
        options["stdout"].flush()
        if END == "hangs": raise subprocess.TimeoutExpired(command, options["timeout"])
        return subprocess.CompletedProcess(command, END)
    form = " ".join(command)
    out = "ok"
    if "inspect" in command: out = "[]" if "Config.Env" in form else "0 172.18.0.2 " if "StartedAt" not in form else "today 172.18.0.2"
    return subprocess.CompletedProcess(command, 0, out, "")
def fake_cloud(command, words): return subprocess.CompletedProcess(command, 0, "active", "")
class App:
    status, debuglevel = 200, 0
    def __init__(self, *_, **__): pass
    def request(self, *_): pass
    def getresponse(self): return self
http.client.HTTPConnection = App
def web(*asked, **_):
    url = asked[-1].full_url
    if "/attributes/" in url: body = 'PORT: "3000"'
    elif "versions/latest:access" in url: body = json.dumps({"payload": {"data": ${JSON.stringify(Buffer.from(VALUE).toString("base64"))}}})
    elif "/secrets/" in url: body = json.dumps({"value": ${JSON.stringify(VALUE)}})
    else: body = json.dumps({"access_token": "synthetic", "refresh_token": "synthetic"})
    return io.BytesIO(body.encode())
urllib.request.urlopen = web
urllib.request.OpenerDirector.open = web
folder = tempfile.TemporaryDirectory
tempfile.TemporaryDirectory = lambda dir: folder(dir=os.environ["TEMP_AT"])
if WORLD.get("locked"):
    import fcntl
    another = open("/run/opscrew-release.lock", "w")
    fcntl.flock(another, fcntl.LOCK_EX)
    def sleep(seconds):
        clock[0] += seconds
        if clock[0] < WORLD["locked"] or another.closed: return
        another.close()
        if not WORLD.get("cancelled"): return
        # As when SSH's connection is closed.
        read, written = os.pipe()
        os.close(read)
        os.dup2(written, 1)
        os.dup2(written, 2)
    time.sleep = sleep
`;

const SERVERS = [
  { id: "azure", compute: "vm-compose" },
  { id: "gcp", compute: "compute-engine" },
] as const;

describe.each(SERVERS)("the release command on a server of $id", ({ id, compute }) => {
  const skip = python === undefined || (id === "gcp" && process.platform === "win32");
  /** The steps for the server, by name, and the program each of them runs there. */
  const deploy = async (facts?: ManagedCloudProjectOptions["facts"]) => {
    const flag = id === "gcp" ? `compute.service=${compute}` : `compute=${compute}`;
    const made = await app(id, {
      setFlags: [flag],
      ...(facts === undefined ? {} : { facts }),
    });
    const { steps, file } = made;
    expect(await file("release.tf")).toBeUndefined();
    // Room for the app's secrets, each of which makes Azure's longer.
    for (const { run = "" } of steps) expect(run.length).toBeLessThanOrEqual(MAX_RUN - 5000);
    const programs = steps
      .filter(({ name }) => /server|Compute Engine/.test(name ?? ""))
      .map((step) => {
        if (id === "gcp") return { step, program: String(step.env?.PROGRAM) };
        // The step puts the release command's own part between two of the script's.
        const parts = ["SERVER_SCRIPT", "RELEASE_PROGRAM", "SERVER_SCRIPT_END"];
        const script = parts.map((name) => step.env?.[name] ?? "").join("");
        const found = /<<'OPSCREW_PROGRAM'\n([\s\S]*?)\nOPSCREW_PROGRAM/.exec(script);
        return { step, program: found?.[1] ?? "" };
      });
    return { ...made, programs };
  };
  const ranThere = (program: string, world: World = {}) => {
    const args = [IMAGE, "acme-1", JSON.stringify({ APP_SECRET: "app-secret" }), "/health"];
    const code = `${FAKES}${SERVER}sys.argv = ["-", *${JSON.stringify(args)}]\n${program}`;
    return inPython(code.replaceAll("/run/opscrew-release.lock", "/opt/opscrew/lock"), world, {
      OPSCREW_IMAGE: IMAGE,
      OPSCREW_SITES: "shop.example.com",
      OPSCREW_IDENTITY: "/identity",
      OPSCREW_VAULT: "https://kv.vault.azure.net",
      OPSCREW_REGISTRY: "registry.example",
      OPSCREW_TENANT: "tenant",
      OPSCREW_DEPLOY: "77-2",
    });
  };
  const line = (call: unknown[]) => call.join(" ");
  const ups = (ran: Ran) => ran.calls.findIndex((call) => / up (-d|--detach)/.test(line(call)));

  it("is a step of its own, before the one that starts the new version", async () => {
    const { programs, steps, deps } = await deploy();
    expect(programs).toHaveLength(2);
    expect(programs[0]?.step.name).toBe(`${NAME} on the server`);
    // The other step is that of an app without a release command. On Google Cloud, whose servers
    // have no order of their own, both steps begin with the same wait for another deploy.
    const { programs: others } = await deploy({});
    const [other, itself = ""] = [others[0]?.program ?? "", programs[1]?.program];
    const wait = itself.slice(0, itself.length - other.length);
    expect(`${wait}${other}`).toBe(itself);
    expect(wait.includes("/run/opscrew-release.lock")).toBe(id === "gcp");
    expect(programs[0]?.program.startsWith(wait)).toBe(true);
    expect(other).not.toMatch(/opscrew-release|fcntl/);
    const unlocked = (step: Step | undefined) =>
      JSON.parse(JSON.stringify(step).replace(JSON.stringify(wait).slice(1, -1), ""));
    expect(others.map(({ step }) => step)).toEqual([unlocked(programs[1]?.step)]);
    for (const { step } of programs) {
      expect(step).not.toHaveProperty("if");
      expect(step).not.toHaveProperty("continue-on-error");
    }
    // Each of them can take most of an hour, which a sign-in to Azure can be good for.
    const names = steps.map(({ name }) => name);
    const at = names.indexOf(`${NAME} on the server`);
    const signsIn = id === "azure" ? "Sign in to Azure again" : undefined;
    expect(names[at + 1] === signsIn).toBe(id === "azure");
    expect(names[at - 1] === signsIn).toBe(id === "azure");
    // Google's tunnel ends after an hour in which nothing is sent, and the command writes nothing.
    if (id === "gcp") expect(programs[0]?.step.run).toContain("ServerAliveInterval=30");
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const [asked] = requests.filter(({ kind }) => kind === "repo-write");
    expect(asked?.details).toContain(
      `Each deploy runs the release command (app.releaseCommand), \`${COMMAND}\`, once on the server`,
    );
  });

  it.skipIf(skip)("runs it with Compose, and starts nothing else", async () => {
    const { programs } = await deploy();
    const ran = await ranThere(programs[0]?.program ?? "");
    expect(ran.out).toContain("The release command (app.releaseCommand) finished.");
    expect(ran.status).toBe(0);
    if (id === "azure") expect(ran.out).toContain("opscrew-released 77-2");
    const release = ran.calls.findIndex((call) => call[1] === "compose" && call.includes("run"));
    expect(release).toBeGreaterThan(ran.calls.findIndex((call) => call.includes("pull")));
    expect(ups(ran)).toBe(-1);
    // One that a cancelled deploy left there ends first.
    const waits = ran.calls.findIndex((call) => line(call) === "docker wait 0ld");
    expect(waits).toBeGreaterThan(-1);
    expect(waits).toBeLessThan(release);
    expect(line(ran.calls[waits + 1] ?? [])).toBe("docker rm --force 0ld");
    const command = ran.calls[release] as string[];
    expect(line(command)).toMatch(
      / run --rm --no-deps -T --name opscrew-release --entrypoint sh app -c /,
    );
    expect(inContainer(command)).toEqual(expect.arrayContaining(["npx", "prisma", "migrate"]));
    // Once it ended, the name can be the next deploy's.
    expect(ran.calls.map(line)).not.toContain("docker rm --force opscrew-release");
    // Azure's Compose file takes each value from the environment, and Google Cloud's has them.
    const [, given] = ran.calls.find(([what]) => what === "given") ?? [];
    expect(given).toEqual(id === "azure" ? ["OPSCREW_SECRET_1", "OPSCREW_SECRET_2"] : []);
  });

  it.skipIf(skip)("then starts the new version, in the next step", async () => {
    const { programs } = await deploy();
    const ran = await ranThere(programs[1]?.program ?? "");
    expect(ran.status).toBe(0);
    expect(ups(ran)).toBeGreaterThan(-1);
    expect(ran.calls.some((call) => call[1] === "compose" && call.includes("run"))).toBe(false);
  });

  it.skipIf(skip || id !== "gcp")("does nothing there beside another deploy", async () => {
    const { programs } = await deploy();
    for (const { program } of programs) {
      const later = await ranThere(program, { locked: 600 });
      expect(later.status).toBe(0);
      expect(later.seconds).toBeGreaterThanOrEqual(600);
      expect(later.out).toContain("Another deploy is still at work on the server.");
      // That one can be a step that hangs, and this one never waits for ever.
      const never = await ranThere(program, { locked: 100_000 });
      expect(never.status).toBe(1);
      expect(never.out).toContain(
        "Another deploy was still at work on the server after 35 minutes, so the new version was not started.",
      );
      expect(never.seconds).toBeLessThan(36 * 60);
      expect(never.calls).toEqual([]);
      // Nor does one start anything whose run was cancelled while it waited.
      const cancelled = await ranThere(program, { locked: 600, cancelled: true });
      expect(cancelled.status).not.toBe(0);
      expect(cancelled.calls).toEqual([]);
    }
  });

  it.skipIf(skip || id !== "gcp")("leaves the files of the deploy itself alone", async () => {
    const { programs } = await deploy();
    const { home, calls } = await ranThere(programs[0]?.program ?? "");
    // What a deploy starts, and what one that fails goes back to, are its own step's files.
    expect(home).toEqual(["app.json", "compose.yml", "good.json", "lock", "release.log"]);
    expect(calls.map(line).join("\n")).not.toContain("next.json");
  });

  it.skipIf(skip).each([
    ["fails", { end: 3 }, "ended with status 3", 0],
    [
      "takes too long",
      { end: "hangs" },
      "didn't finish within 30 minutes, so it was stopped. Check that it exits when its work is done.",
      1,
    ],
  ] as const)("leaves the app as it was when it %s", async (_what, world, why, removed) => {
    const { programs } = await deploy();
    const ran = await ranThere(programs[0]?.program ?? "", world);
    expect(ran.status).toBe(1);
    expect(ran.out).toContain(why);
    expect(ran.out).toContain("what ran before it still runs.");
    expect(ran.out).toContain("~/release.log");
    expect(ran.out).toContain(SAID);
    expect(ups(ran)).toBe(-1);
    expect(ran.out).not.toContain("opscrew-released");
    const itself = ran.calls.filter((call) => line(call) === "docker rm --force opscrew-release");
    expect(itself).toHaveLength(removed);
  });

  it.skipIf(skip || id !== "azure")("waits while Azure runs another script there", async () => {
    const { programs } = await deploy();
    const { step } = programs[0] ?? {};
    const own = /<<'OPSCREW_STEP'\n([\s\S]*?)\nOPSCREW_STEP/.exec(step?.run ?? "")?.[1];
    const busy = `
def fake_cloud(command, words):
    assert " ".join(words[:3]) == "vm run-command invoke", words
    old_ones[0] = WORLD["conflicts"] if len(calls) == 1 else old_ones[0]
    if busy(): return subprocess.CompletedProcess(command, 1, "", "ERROR: (Conflict) Run command extension execution is in progress.")
    return subprocess.CompletedProcess(command, 0, "said\\n" + ("" if END else "opscrew-released 77-2\\n"), "")
`;
    const ran = (world: World) =>
      inPython(`${FAKES}${busy}${step?.env?.RELEASE_PROGRAM}\n${own}`, world, {
        RG_NAME: "rg",
        VM_NAME: "vm",
        OPSCREW_DEPLOY: "77-2",
      });
    const later = await ran({ conflicts: 6 });
    expect([later.status, later.seconds]).toEqual([0, 120]);
    expect(later.calls).toHaveLength(7);
    const never = await ran({ conflicts: 100_000 });
    expect(never.status).toBe(1);
    expect(never.out).toMatch(/title=The release command did not run::Azure still runs a script/);
    expect(never.seconds).toBeLessThan(36 * 60);
    // Azure calls a script that failed a success.
    const failed = await ran({ conflicts: 0, end: 3 });
    expect(failed.status).toBe(1);
    expect(failed.out).toContain("title=The release command did not finish::");
  });
});

describe("an app that was designed without a release command", () => {
  it("hears at the next design that its start command may run the migrations too", async () => {
    const { deps } = await app("gcp", { facts: {} });
    const file = deps.paths.files.architecture;
    const found = JSON.parse(await readFile(file, "utf8"));
    found.facts.build = { ...found.facts.build, releaseCommand: COMMAND };
    await writeFile(file, JSON.stringify(found));
    const heard = async () => {
      const before = deps.reporter.lines.length;
      await runGcpDesign(deps, { optionId: "gcp-balanced" });
      const said = deps.reporter.lines.slice(before).map(({ message }) => message);
      return said.filter((text) => text.includes("start command runs its migrations too"));
    };
    expect(await heard()).toHaveLength(1);
    expect(await heard()).toEqual([]);
  });
});

describe("a compute that can't run a release command", () => {
  const CASES = [
    { id: "aws", flag: "compute.service=lambda-web", why: /only to answer requests/ },
    { id: "aws", flag: "compute.service=lightsail-containers", why: /only as the app itself/ },
    { id: "azure", flag: "compute=app-service", why: /network\.dataSubnetCidr=10\.42\.14\.0\/27/ },
  ] as const;

  it.each(CASES)("designs $flag without the one that analyze found, and says so", async (one) => {
    const { plan, deps, text } = await app(one.id, {
      setFlags: [one.flag],
      facts: { build: { releaseCommand: COMMAND }, services: [] },
    });
    expect(plan.app).not.toHaveProperty("releaseCommand");
    const said = deps.reporter.lines.map(({ message }) => message).join("\n");
    expect(said).toContain(`Deploys don't run the app's database migrations (\`${COMMAND}\`).`);
    expect(said).toMatch(one.why);
    expect(text).not.toContain(NAME);
  });

  it("runs it on App Service once there is an environment for its job", async () => {
    const { plan, file, steps } = await app("azure", {
      setFlags: ["compute=app-service", "network.dataSubnetCidr=10.42.14.0/27"],
      facts: { build: { releaseCommand: COMMAND }, services: [] },
    });
    expect(plan.app.releaseCommand).toBe(COMMAND);
    expect(await file("release.tf")).toMatch(
      /resource "azurerm_container_app_environment" "data_task"[\s\S]*resource "azurerm_container_app_job" "release"/,
    );
    expect(await file("network.tf")).toContain('resource "azurerm_subnet" "data_task"');
    expect(steps.some(({ name }) => name === NAME)).toBe(true);
  });
});

describe("what the approval says of the release command", () => {
  const at = (provider: ManagedCloudProviderId, app: object = { releaseCommand: COMMAND }) =>
    ({ app, target: { provider, compute: "containers" } }) as unknown as Parameters<
      typeof releaseTaskText
    >[0];
  const plan = at("aws");
  const none = at("aws", {});
  const change = (type: string, action: "create" | "update" | "delete", name = "release") => ({
    type,
    name,
    action,
  });
  const role = (before: string | undefined, actions = ["update"]) => ({
    changes: [change("aws_iam_role_policy", "update", "github_deploy_least_privilege")],
    planJson: {
      resource_changes: [
        {
          address: "aws_iam_role_policy.github_deploy_least_privilege",
          change: { actions, before: before === undefined ? null : { policy: before } },
        },
      ],
    },
  });

  it("names what a plan adds, and what it takes out", () => {
    const adds = [
      [at("gcp"), { changes: [change("google_cloud_run_v2_job", "create")], planJson: {} }],
      [at("azure"), { changes: [change("azurerm_container_app_job", "create")], planJson: {} }],
      [plan, role('{"Sid":"DeployEcs"}')],
      [plan, role(undefined, ["create"])],
    ] as const;
    for (const [plan, summary] of adds) {
      expect(releaseTaskText(plan, summary)).toContain(
        `Each deploy then runs the release command (app.releaseCommand), \`${COMMAND}\`, once in the new image`,
      );
      expect(releaseTaskText(plan, summary)).toMatch(/ The deploy may .*start .* read /);
    }
    // AWS has no name for the tasks of one family alone.
    expect(releaseTaskText(plan, role("{}"))).toContain(
      "look at and stop any task of the app's cluster",
    );
    for (const [none, summary] of [
      [at("gcp", {}), { changes: [change("google_cloud_run_v2_job", "delete")], planJson: {} }],
      [at("aws", {}), role('{"Sid":"StartReleaseCommand"}')],
    ] as const) {
      expect(releaseTaskText(none, summary)).toBe(
        " Deploys no longer run a release command (app.releaseCommand).",
      );
    }
  });

  it("says nothing of one that is there already, or of an app without one", () => {
    const there = role('{"Sid":"StartReleaseCommand"}');
    expect(releaseTaskText(plan, there)).toBe("");
    expect(releaseTaskText(plan, role("{}", ["no-op"]))).toBe("");
    expect(releaseTaskText(plan, { changes: [], planJson: {} })).toBe("");
    expect(releaseTaskText(none, role("{}"))).toBe("");
    const job = change("google_cloud_run_v2_job", "create", "data_task");
    expect(releaseTaskText(at("gcp"), { changes: [job], planJson: {} })).toBe("");
  });

  it("names it each time on one server, whose plan has nothing of it", () => {
    const summary = { changes: [], planJson: {} };
    for (const [provider, compute] of [
      ["aws", "ec2-compose"],
      ["azure", "vm-compose"],
      ["gcp", "compute-engine"],
    ]) {
      const on = (one: typeof plan) =>
        releaseTaskText({ ...one, target: { provider, compute } } as typeof plan, summary);
      expect(on(plan)).toContain(`\`${COMMAND}\`, once on the server`);
      expect(on(none)).toBe("");
    }
  });

  it("names it with the deploy's files of a server on AWS", async () => {
    const { deps } = await managedCloudProject("aws", {
      facts: { build: { releaseCommand: COMMAND } },
      setFlags: ["compute.service=ec2-compose"],
    });
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const said = requests.filter(({ details }) =>
      details?.includes(`\`${COMMAND}\`, once on the server`),
    );
    expect(said.map(({ title }) => title)).toEqual([
      expect.stringContaining("Write the server deploy files"),
    ]);
  });

  it("names the price of an environment that only it has", () => {
    const job = change("azurerm_container_app_job", "create");
    const environment = change("azurerm_container_app_environment", "create", "data_task");
    const data = change("azurerm_container_app_job", "create", "data_task");
    const text = (...changes: (typeof job)[]) =>
      releaseTaskText(at("azure"), { changes, planJson: {} });
    expect(text(job, environment)).toMatch(
      /which Azure charges for all month, is in the price above\.$/,
    );
    expect(text(job, environment, data)).not.toContain("charges for all month");
  });
});
