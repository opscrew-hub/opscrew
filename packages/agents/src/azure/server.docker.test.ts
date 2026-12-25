/**
 * What a deploy starts on the app's own virtual machine at Azure (issue #540), with a real Docker:
 * Caddy serves the app over TLS, leads plain HTTP there, and the app gets its values as they are. An
 * app that stops by itself is no finished deploy.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`, on Linux: it needs Docker and the network for the images.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadManagedProviderPlugin } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const IMAGE = "opscrew-azure-server-test:1";
const CRASHES = "opscrew-azure-server-test:crashes";
const BUSYBOX =
  "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4";
/** What a shell, YAML and Docker Compose would each change, if they read it. */
const VALUE = `p$HOME\${X}$$"'\\ #: é\nsecond line`;

/** The script that a deploy runs on the server. */
async function serverScript(input: { secretNames?: string[]; healthPath?: string }) {
  const plugin = await loadManagedProviderPlugin("azure", {
    homeDir: TMP,
    allowBundled: false,
    allowWorkspaceFallback: true,
  });
  const { designTarget, applyOverrides, renderWorkflow } = plugin;
  if (!designTarget || !applyOverrides || !renderWorkflow) throw new Error("Azure's package");
  const { target } = designTarget({
    facts: { services: [] },
    requirements: { region: "eu-central", dnsProvider: "none" },
    preset: "lean",
  });
  const workflow = renderWorkflow({
    appName: "shop",
    environment: "prod",
    target: applyOverrides({ target, setFlags: ["compute=vm-compose"] }).target,
    containerPort: 8080,
    ...input,
  });
  const { jobs } = parse(workflow.content) as {
    jobs: { deploy: { steps: { run?: string }[] } };
  };
  const script = jobs.deploy.steps.at(-1)?.run ?? "";
  return /<<'OPSCREW_SERVER'\n([\s\S]+?\n)OPSCREW_SERVER\n/.exec(script)?.[1] ?? "";
}

/** This computer's own 80 and 443 may be taken. */
const withOwnPorts = (text: string) =>
  text.replace("80:80", "18080:80").replace("443:443", "18443:443");

async function composeFile(): Promise<string> {
  const script = await serverScript({ secretNames: ["APP_SECRET"] });
  return /<<'OPSCREW_COMPOSE'\n([\s\S]+?\n)OPSCREW_COMPOSE\n/.exec(script)?.[1] ?? "";
}

describe.skipIf(!RUN)("the app's server at Azure, with a real Docker (#540)", () => {
  let dir = "";
  const compose = (...args: string[]) =>
    run("docker", ["compose", "--file", path.join(dir, "compose.yml"), ...args], {
      env: {
        ...process.env,
        OPSCREW_IMAGE: IMAGE,
        // Caddy makes the certificates of these two itself.
        OPSCREW_SITES: "localhost, shop.localhost",
        OPSCREW_SECRET_1: VALUE,
      },
    });
  const curl = async (...args: string[]) =>
    (await run("curl", ["--silent", "--show-error", "--insecure", "--max-time", "60", ...args]))
      .stdout;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(TMP, "opscrew-azure-server-"));
    await writeFile(path.join(dir, "compose.yml"), withOwnPorts(await composeFile()));
    await writeFile(
      path.join(dir, "Dockerfile"),
      `FROM ${BUSYBOX}
CMD mkdir -p /site && printf '%s' "$APP_SECRET" >/site/index.html && exec httpd -f -p "$PORT" -h /site
`,
    );
    await run("docker", ["build", "--tag", IMAGE, dir]);
    await writeFile(
      path.join(dir, "crashes.Dockerfile"),
      `FROM ${BUSYBOX}
CMD mkdir -p /site && echo here >/site/index.html && httpd -p "$PORT" -h /site && sleep 2
`,
    );
    const crashes = ["--tag", CRASHES, "--file", path.join(dir, "crashes.Dockerfile")];
    await run("docker", ["build", ...crashes, dir]);
    await compose("up", "--detach", "--remove-orphans", "--wait", "--wait-timeout", "180");
  }, 300_000);

  afterAll(async () => {
    if (dir === "") return;
    await compose("down", "--volumes");
    await run("docker", ["image", "rm", "--force", IMAGE, CRASHES, "opscrew-app:good"]);
    await rm(dir, { recursive: true, force: true });
  }, 120_000);

  it("serves each name over TLS, with the value the app was given, unchanged", async () => {
    for (const name of ["localhost", "shop.localhost"]) {
      const url = `https://${name}:18443/`;
      // Caddy is up a moment before it has made the certificate of each name.
      const retry = ["--retry", "20", "--retry-delay", "1", "--retry-all-errors"];
      expect(await curl(...retry, "--resolve", `${name}:18443:127.0.0.1`, url)).toBe(VALUE);
    }
  });

  it("answers plain HTTP only with the way to HTTPS", async () => {
    const answered = await curl(
      "--output",
      "/dev/null",
      "--write-out",
      "%{http_code} %{redirect_url}",
      "http://localhost:18080/",
    );
    expect(answered).toBe("308 https://localhost/");
  });

  it("starts nothing again when nothing changed", async () => {
    const started = async () => (await compose("ps", "--quiet")).stdout;
    const before = await started();
    await compose("up", "--detach", "--remove-orphans", "--wait");
    expect(await started()).toBe(before);
  });

  it("is a finished deploy only with an app that answers and goes on, or the version before it runs again", async () => {
    let script = withOwnPorts(await serverScript({ healthPath: "/not-there" }));
    for (const [from, to] of [
      ["/opt/opscrew", path.join(dir, "opscrew")],
      ['dir="/run"', `dir=${JSON.stringify(dir)}`],
      // The images are of this test, and those of others stay.
      ['"pull", "--quiet"', '"version"'],
      ['"image", "prune", "--all", "--force", "--filter", "until=168h"', '"version"'],
      ["range(36)", "range(6)"],
    ] as const) {
      expect(script).toContain(from);
      script = script.replaceAll(from, to);
    }
    await writeFile(path.join(dir, "server.sh"), script);
    const deploy = (image: string) =>
      run("sh", [path.join(dir, "server.sh")], {
        env: {
          ...process.env,
          OPSCREW_DEPLOY: "7-1",
          OPSCREW_IMAGE: image,
          OPSCREW_SITES: "localhost",
          OPSCREW_IDENTITY: "none",
        },
      }).then(
        ({ stdout, stderr }) => stdout + stderr,
        ({ stdout, stderr }: { stdout: string; stderr: string }) => `failed: ${stdout}${stderr}`,
      );
    const alone = await deploy(CRASHES);
    expect(alone).toMatch(/^failed: /);
    expect(alone).not.toContain("opscrew-ready");
    expect(alone).toMatch(/No version ran before it, so the app is down until a deploy works/);
    // "Not found" is an answer of the app too.
    expect(await deploy(IMAGE)).toContain("opscrew-ready 7-1");
    for (let again = 0; again < 2; again++) {
      const said = await deploy(CRASHES);
      expect(said).toMatch(/^failed: /);
      expect(said).not.toContain("opscrew-ready");
      expect(said).toMatch(/The new version didn't .*The version before it runs again/s);
      const { stdout } = await run("docker", [
        "inspect",
        "--format",
        "{{.Config.Image}} {{.State.Status}}",
        "opscrew-app-1",
      ]);
      expect(stdout.trim()).toBe("opscrew-app:good running");
    }
  }, 300_000);
});
