/**
 * The workers and scheduled jobs of an app on its own server at Azure and Google Cloud (feature
 * 110), with a real Docker: each cloud's deploy program, as `opscrew provision` writes it into the
 * workflow, starts, updates, stops and puts back the app's worker and jobs. The clouds' own answers
 * (sign-in, values, metadata) are fakes; AWS EC2 runs the files of OpsCrew's own servers, whose
 * container tests are the CLI's (`test/e2e/docker.test.ts`).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`, on Linux: it needs Docker and the network for the images.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { IMAGES } from "@opscrew/iac-templates";
import { DeclaredAppSchema, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runAzureDesign } from "../azure/design";
import { runGcpDesign } from "../gcp/design";
import { managedCloudProject, provisionManagedCloud } from "../testing/managed-cloud";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const IMAGE = "opscrew-cloud-processes-test";
/** What a shell, YAML and Docker Compose would each change, if they read it. */
const VALUES = { APP_SECRET: `p$HOME\${X}$$"'\\ #: é`, CRON_SECRET: "synthetic-for-the-jobs" };

const APP = `
const seen = Buffer.from(process.env.APP_SECRET ?? "").toString("base64");
const [what, version] = [process.argv[2], process.env.VERSION];
if (what === "worker") {
  console.log("worker", version, process.env.PORT, seen);
  if (version === "broken") setTimeout(() => process.exit(3), 1000);
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 3000));
  setInterval(() => {}, 1000);
} else if (what === "job") {
  console.log("job", version, seen);
} else {
  require("node:http").createServer((request, answer) => {
    const good = request.headers.authorization === "Bearer " + process.env.CRON_SECRET;
    if (request.url === "/tick") console.log("tick", good);
    answer.end("ok");
  }).listen(process.env.PORT);
  process.on("SIGTERM", () => process.exit(0));
}
`;

/** Answers for the program what the cloud would, whichever way it asks. */
const CLOUD = (values: Record<string, string>, metadata: Record<string, string>) => `
import base64, io, json, urllib.request
VALUES = json.loads(${JSON.stringify(JSON.stringify(values))})
METADATA = json.loads(${JSON.stringify(JSON.stringify(metadata))})
def opened(self, asked, data=None, timeout=None):
    url = asked if isinstance(asked, str) else asked.full_url
    if "/attributes/" in url:
        return io.BytesIO(METADATA[url.rsplit("/", 1)[1]].encode())
    if "/secrets/" in url:
        name = next(one for one in VALUES if one.replace("_", "-") in url.replace("_", "-"))
        text = VALUES[name]
        data = base64.b64encode(text.encode()).decode()
        return io.BytesIO(json.dumps({"value": text, "payload": {"data": data}}).encode())
    return io.BytesIO(b'{"access_token": "synthetic"}')
urllib.request.OpenerDirector.open = opened
`;

/** The images are of this test and those of others stay; the rest goes to Docker, but what DOCKER_FAILS has in it. */
const DOCKER = (real: string) => `#!/bin/sh
if [ -n "$DOCKER_FAILS" ]; then case "$*" in *"$DOCKER_FAILS"*) exit 1;; esac; fi
case "$*" in login*|pull*|"image prune"*|*" pull "*) exit 0;; esac
exec ${real} "$@"
`;

/** The builds whose containers have a read-only root (the image itself stays this test's). */
const generated = (language: string, version: string, more = {}) => ({
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "The test chose it.",
  runtime: { language, version },
  probe: "node",
  ...more,
});
const CLOUDS = [
  { id: "azure", compute: "vm-compose", app: "any image", build: undefined, single: false },
  { id: "gcp", compute: "compute-engine", app: "any image", build: undefined, single: false },
  {
    ...({ id: "azure", compute: "vm-compose" } as const),
    app: "an Elixir image that never runs twice",
    build: generated("elixir", "1.18"),
    single: true,
  },
  {
    ...({ id: "gcp", compute: "compute-engine" } as const),
    app: "a jsRuntime image that never runs twice",
    build: generated("node", "24", { jsRuntime: "node" }),
    single: true,
  },
] as const;

describe.skipIf(!RUN).each(CLOUDS)(
  "the server of an app at $id, $app, with a real Docker (110)",
  ({ id, compute, build, single }) => {
    let dir = "";
    let deploy: (version: string, fails?: string) => Promise<string>;
    const docker = async (...args: string[]) => {
      const { stdout, stderr } = await run("docker", args);
      return stdout + stderr;
    };
    const state = async (name: string, form: string) =>
      (await docker("inspect", "--format", form, `opscrew-${name}-1`)).trim();
    const image = (version: string) => `${IMAGE}:${version}`;

    beforeAll(async () => {
      dir = await mkdtemp(path.join(TMP, "opscrew-cloud-processes-"));
      const facts = {
        port: 3000,
        healthEndpoint: "/up",
        envVars: [],
        services: [],
      };
      const setFlags = [`compute=${compute}`];
      const { deps, engine } = await managedCloudProject(id, { deployed: false, facts, setFlags });
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        processes: {
          workers: [{ name: "mailer", command: "node /app.js worker", single: true }],
          cron: [
            { name: "report", schedule: "* * * * *", command: "node /app.js job" },
            { name: "tick", schedule: "*/1 * * * *", route: "/tick" },
          ],
        },
      });
      const input = {
        optionId: `${id}-balanced`,
        allowWorkspaceFallback: true,
        setFlags,
        declared,
      };
      const designed = await (id === "azure" ? runAzureDesign : runGcpDesign)(deps, input);
      const plan = DeployPlanSchema.parse({
        ...designed.plan,
        app: {
          ...designed.plan.app,
          ...(build === undefined ? {} : { build }),
          ...(single ? { single } : {}),
        },
        ...(single ? { deploy: { ...designed.plan.deploy, strategy: "recreate" } } : {}),
      });
      await writeArtifact("plan", deps.paths.files.plan, plan);
      const secrets = Object.entries(VALUES).map(([name, value]) => ({ name, value }));
      await provisionManagedCloud(id, deps, { plan, engine, secrets });

      const root = deps.paths.root;
      const workflow = await readFile(path.join(root, plan.cicd.workflowPath), "utf8");
      const { steps } = Object.values(
        (
          parse(workflow) as {
            jobs: Record<string, { steps: { run?: string; env?: Record<string, string> }[] }>;
          }
        ).jobs,
      ).reduce((all, job) => ({ steps: [...all.steps, ...job.steps] }), { steps: [] });
      const lines = steps.flatMap(
        ({ run: script = "" }) =>
          /- <<EOF\nFROM \$IMAGE_TAG\n([\s\S]+?)\nEOF/.exec(script)?.[1] ?? [],
      );
      expect(lines).toHaveLength(1);

      await writeFile(path.join(dir, "app.js"), APP);
      await writeFile(
        path.join(dir, "Dockerfile"),
        `FROM ${IMAGES.nodeAlpine.ref}
ARG VERSION
ENV VERSION=$VERSION
COPY app.js /app.js
${lines[0]}
USER node
CMD ["node", "/app.js"]
`,
      );
      for (const version of ["one", "two", "broken"]) {
        await docker("build", "--build-arg", `VERSION=${version}`, "--tag", image(version), dir);
      }

      const bin = path.join(dir, "bin");
      await mkdir(bin);
      const real = (await run("sh", ["-c", "command -v docker"])).stdout.trim();
      await writeFile(path.join(bin, "docker"), DOCKER(real));
      await writeFile(path.join(bin, "systemctl"), "#!/bin/sh\nexit 0\n");
      for (const name of ["docker", "systemctl"]) await chmod(path.join(bin, name), 0o755);

      const home = path.join(dir, "opscrew");
      const here = (text: string) =>
        text
          .replaceAll("/opt/opscrew", home)
          .replace('dir="/run"', `dir=${JSON.stringify(dir)}`)
          .replace("80:80", "18080:80")
          .replace("443:443", "18443:443");
      const metadata: Record<string, string> = {};
      let command: string[];
      let given: Record<string, string> = {};
      if (id === "azure") {
        const script = steps.map(({ env }) => env?.SERVER_SCRIPT).find((one) => one !== undefined);
        await writeFile(path.join(dir, "server.sh"), here(script ?? ""));
        command = ["sh", path.join(dir, "server.sh")];
        given = {
          OPSCREW_DEPLOY: "7-1",
          OPSCREW_SITES: "localhost",
          OPSCREW_IDENTITY: "none",
          OPSCREW_VAULT: "https://vault.example",
        };
      } else {
        const env = steps.find((step) => step.env?.PROGRAM !== undefined)?.env ?? {};
        await writeFile(path.join(dir, "program.py"), here(env.PROGRAM ?? ""));
        const hcl = await readFile(path.join(root, plan.infra.dir, "compute.tf"), "utf8");
        for (const key of ["opscrew-compose", "opscrew-caddyfile"]) {
          const [, text = '""'] = new RegExp(`${key}\\s+= ("(?:[^"\\\\]|\\\\.)*")`).exec(hcl) ?? [];
          metadata[key] = here(JSON.parse(text) as string);
        }
        command = ["python3", path.join(dir, "program.py")];
        given = { APP_SECRETS: env.APP_SECRETS ?? "{}", HEALTH_PATH: env.HEALTH_PATH ?? "" };
      }
      await mkdir(path.join(dir, "python"));
      await writeFile(path.join(dir, "python", "sitecustomize.py"), CLOUD(VALUES, metadata));
      deploy = (version, fails = "") => {
        const [file = "", ...args] = command;
        const { APP_SECRETS = "", HEALTH_PATH = "", ...env } = given;
        const own = id === "gcp" ? [image(version), "acme-1", APP_SECRETS, HEALTH_PATH] : [];
        return run(file, [...args, ...own], {
          env: {
            ...process.env,
            ...env,
            OPSCREW_IMAGE: image(version),
            DOCKER_FAILS: fails,
            PATH: `${bin}:${process.env.PATH}`,
            PYTHONPATH: path.join(dir, "python"),
          },
        }).then(
          ({ stdout, stderr }) => stdout + stderr,
          ({ stdout, stderr }: { stdout: string; stderr: string }) => `failed: ${stdout}${stderr}`,
        );
      };
    }, 600_000);

    afterAll(async () => {
      if (dir === "") return;
      const left = (
        await docker("ps", "-aq", "--filter", "label=com.docker.compose.project=opscrew")
      )
        .split("\n")
        .filter((one) => one !== "");
      if (left.length > 0) await docker("rm", "--force", ...left);
      for (const name of ["caddy_data", "caddy_config"]) {
        await docker("volume", "rm", "--force", `opscrew_${name}`);
      }
      await docker("network", "rm", "--force", "opscrew_default");
      const images = ["one", "two", "broken"].map(image);
      await docker("image", "rm", "--force", ...images, "opscrew-app:good");
      await rm(dir, { recursive: true, force: true });
    }, 120_000);

    /** What happened to the containers of `service` during `work`, in its order. */
    async function eventsOf(service: string, work: () => Promise<void>): Promise<string[]> {
      const since = String(Math.floor(Date.now() / 1000));
      await work();
      const until = String(Math.ceil(Date.now() / 1000));
      const said = await docker(
        ...["events", "--since", since, "--until", until],
        ...["--filter", `label=com.docker.compose.service=${service}`],
        ...["--filter", "event=start", "--filter", "event=die"],
        ...["--format", "{{.Action}} {{.Actor.Attributes.image}} {{.Actor.Attributes.exitCode}}"],
      );
      return said
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.replace(/ (<no value>)?$/, "").replace(`${IMAGE}:`, ""));
    }

    /** The order in which the containers of the app and its worker stopped and started. */
    async function orderDuring(work: () => Promise<void>): Promise<string[]> {
      const since = String(Math.floor(Date.now() / 1000));
      await work();
      const until = String(Math.ceil(Date.now() / 1000));
      const said = await docker(
        ...["events", "--since", since, "--until", until],
        ...["--filter", "label=com.docker.compose.project=opscrew"],
        ...["--filter", "event=start", "--filter", "event=die", "--format"],
        '{{.Action}} {{index .Actor.Attributes "com.docker.compose.service"}} {{.Actor.Attributes.image}}',
      );
      return said
        .split("\n")
        .filter((line) => / (app|mailer) /.test(line))
        .map((line) => line.replace(`${IMAGE}:`, "").replace("opscrew-app:good", "two"));
    }

    it("runs the worker with the app's settings, and the jobs on time", async () => {
      expect(await deploy("one")).not.toMatch(/^failed: /);
      const seen = Buffer.from(VALUES.APP_SECRET).toString("base64");
      expect(await docker("logs", "opscrew-mailer-1")).toBe(`worker one 3000 ${seen}\n`);
      const until = Date.now() + 100_000;
      let logs = "";
      let app = "";
      while (Date.now() < until && !(logs.includes(`job one ${seen}`) && app.includes("tick"))) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        logs = await docker("logs", "opscrew-cron-1");
        app = await docker("logs", "opscrew-app-1");
      }
      expect(logs).toContain(`job one ${seen}`);
      expect(app).toMatch(/^tick true$/m);
    }, 400_000);

    it("lets the old worker and the jobs' program finish before the new one of each starts", async () => {
      let cron: string[] = [];
      let order: string[] = [];
      const worker = await eventsOf("mailer", async () => {
        cron = await eventsOf("cron", async () => {
          order = await orderDuring(async () => {
            expect(await deploy("two")).not.toMatch(/^failed: /);
          });
        });
      });
      // An app that never runs twice may upgrade its own data at its start: no old worker is left.
      if (single) {
        expect(order).toEqual([
          "die mailer one",
          "die app one",
          "start app two",
          "start mailer two",
        ]);
      }
      // It needs three seconds to stop: one that Docker killed ends with 137.
      expect(worker).toEqual(["die one 0", "start two"]);
      expect(cron).toEqual([expect.stringMatching(/^die one /), "start two"]);
    }, 400_000);

    it("puts the earlier version back when the new worker doesn't keep running", async () => {
      let said = "";
      const order = await orderDuring(async () => {
        said = await deploy("broken");
      });
      expect(said).toMatch(/^failed: /);
      if (single) {
        // The broken worker ends and starts by itself until it is stopped.
        const last = order.slice(order.lastIndexOf("start mailer broken") + 1);
        expect(last).toEqual([
          "die mailer broken",
          "die app broken",
          "start app two",
          "start mailer two",
        ]);
      }
      expect(said).toMatch(
        /The worker mailer didn't run for 30 seconds with the new version\..*The version before it runs again/s,
      );
      for (const service of ["app", "mailer", "cron"]) {
        expect(await state(service, "{{.State.Status}}"), service).toBe("running");
        expect(await docker("exec", `opscrew-${service}-1`, "printenv", "VERSION")).toBe("two\n");
      }
    }, 400_000);

    it.skipIf(!single)(
      "starts nothing new when the old worker can't be stopped",
      async () => {
        let said = "";
        const order = await orderDuring(async () => {
          said = await deploy("one", "stop ");
        });
        expect(said).toMatch(/^failed: .*Docker couldn't stop the workers and scheduled jobs/s);
        expect(order.join("\n")).not.toMatch(/ one$/m);
        expect(await docker("exec", "opscrew-app-1", "printenv", "VERSION")).toBe("two\n");
      },
      400_000,
    );

    it.skipIf(!single)(
      "says when the earlier version runs without its worker",
      async () => {
        const said = await deploy("one", "--remove-orphans");
        expect(said).toMatch(
          /^failed: .*The version before it runs again, but Docker couldn't start its workers and scheduled jobs\./s,
        );
        expect(await docker("exec", "opscrew-app-1", "printenv", "VERSION")).toBe("two\n");
        expect(await deploy("one")).not.toMatch(/^failed: /);
        expect(await state("mailer", "{{.State.Status}}")).toBe("running");
      },
      400_000,
    );
  },
);
