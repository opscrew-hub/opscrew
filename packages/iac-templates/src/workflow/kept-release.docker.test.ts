/**
 * A start script OpsCrew 0.2.14 wrote, kept because its owner edited the workflow (#749), on Docker
 * with the compose.yaml OpsCrew writes today: an app without a web process and its two workers
 * start, and start again with the next version. The script is 0.2.14's own output
 * (`__fixtures__/release-0.2.14/no-web-start.sh`), with only the app's name changed.
 * It runs only with OPSCREW_DOCKER_TESTS=1 and removes its own containers, network, image and folder.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderCompose } from "../runtime";
import { withProcesses } from "./__fixtures__/plans";
import { fakeBin, runSh, skipReason } from "./__fixtures__/sh";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping a kept start script on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `kept${RUN}`;
const IMAGE = `opscrew-kept-${RUN}`;
const SERVICES = ["app", "mailer", "reports"];

const made: string[] = [];
let root: string | undefined;

afterAll(() => {
  for (const kind of ["container", "volume", "network"] as const) {
    const all = kind === "container" ? ["-a"] : [];
    const filter = `label=com.docker.compose.project=${APP}`;
    const ids = spawnSync("docker", [kind, "ls", "-q", ...all, "--filter", filter], {
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter(Boolean);
    if (ids.length === 0) continue;
    const force = kind === "container" ? ["-f", "-v"] : [];
    spawnSync("docker", [kind, "rm", ...force, ...ids], { stdio: "ignore" });
  }
  for (const ref of made) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
}, 300_000);

describe.skipIf(reason !== undefined)(
  "0.2.14's start script with today's compose.yaml, on Docker",
  { timeout: 900_000 },
  () => {
    it("starts the app and its workers, and replaces them with the next version", () => {
      root = mkdtempSync(join(tmpdir(), "opscrew-kept-release-")).replaceAll("\\", "/");
      const dir = `${root}/apps/${APP}`;
      const context = `${root}/image`;
      for (const each of [dir, `${root}/edge/sites`, context]) mkdirSync(each, { recursive: true });
      if (!hasImage(IMAGES.busybox.ref)) made.push(IMAGES.busybox.ref);
      // Every command of the plan runs until it is stopped.
      const stay = "#!/bin/sh\ntrap 'exit 0' TERM\nwhile :; do sleep 1; done\n";
      writeFileSync(join(context, "node"), stay, { mode: 0o755 });
      for (const version of ["v1", "v2"]) {
        writeFileSync(
          join(context, "Dockerfile"),
          [
            `FROM ${IMAGES.busybox.ref}`,
            "COPY node /bin/node",
            "RUN chmod 755 /bin/node",
            `ENV RELEASE=${version}`,
            "USER nobody",
            'CMD ["node"]',
            "",
          ].join("\n"),
        );
        docker(["build", "-q", "-t", `${IMAGE}:${version}`, context]);
        made.unshift(`${IMAGE}:${version}`);
      }

      const plan = withProcesses(noWebProcessPlan(), {
        workers: [
          { name: "mailer", command: "node mailer.js" },
          { name: "reports", command: "node reports.js" },
        ],
      });
      const named = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, name: APP } });
      writeFileSync(join(dir, "compose.yaml"), renderCompose(named).content);
      writeFileSync(join(dir, "app.env"), "");
      const script = readFileSync(
        new URL("./__fixtures__/release-0.2.14/no-web-start.sh", import.meta.url),
        "utf8",
      ).replaceAll("kept0214", APP);

      const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
      fakeBin(root, {
        // The app's image is only here, so nothing pulls it.
        docker: [
          "#!/bin/sh",
          'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
          'if [ "$1" = pull ] || [ "$1" = logout ]; then exit 0; fi',
          `exec "${real}" "$@"`,
        ].join("\n"),
      });
      const env = {
        WORK: root,
        OPSCREW_APPS_DIR: `${root}/apps`,
        OPSCREW_EDGE_DIR: `${root}/edge`,
        MSYS_NO_PATHCONV: "1",
        MSYS2_ARG_CONV_EXCL: "*",
      };
      for (const version of ["v1", "v2"]) {
        const image = `${IMAGE}:${version}`;
        const done = runSh(script.split("\n"), [image], env);
        expect(done.status, done.output).toBe(0);
        for (const service of SERVICES) {
          const id = docker(["compose", "ps", "-q", service], {
            cwd: dir,
            env: { ...process.env, APP_IMAGE: image },
          });
          expect(
            docker(["inspect", "--format", "{{.State.Status}} {{.Config.Image}}", id]),
            service,
          ).toBe(`running ${image}`);
        }
      }
    });
  },
);
