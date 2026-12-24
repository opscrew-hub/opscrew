/**
 * What a deploy starts on the app's own virtual machine at Azure (issue #540), with a real Docker:
 * Caddy serves the app over TLS, leads plain HTTP there, and the app gets its values as they are.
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
const BUSYBOX =
  "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4";
/** What a shell, YAML and Docker Compose would each change, if they read it. */
const VALUE = `p$HOME\${X}$$"'\\ #: é\nsecond line`;

async function composeFile(): Promise<string> {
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
    secretNames: ["APP_SECRET"],
  });
  const { jobs } = parse(workflow.content) as {
    jobs: { deploy: { steps: { run?: string }[] } };
  };
  const script = jobs.deploy.steps.at(-1)?.run ?? "";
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
    // This computer's own 80 and 443 may be taken.
    const file = (await composeFile()).replace("80:80", "18080:80").replace("443:443", "18443:443");
    await writeFile(path.join(dir, "compose.yml"), file);
    await writeFile(
      path.join(dir, "Dockerfile"),
      `FROM ${BUSYBOX}
CMD mkdir -p /site && printf '%s' "$APP_SECRET" >/site/index.html && exec httpd -f -p "$PORT" -h /site
`,
    );
    await run("docker", ["build", "--tag", IMAGE, dir]);
    await compose("up", "--detach", "--remove-orphans", "--wait", "--wait-timeout", "180");
  }, 300_000);

  afterAll(async () => {
    if (dir === "") return;
    await compose("down", "--volumes");
    await run("docker", ["image", "rm", "--force", IMAGE]);
    await rm(dir, { recursive: true, force: true });
  }, 120_000);

  it("serves each name over TLS, with the value the app was given, unchanged", async () => {
    for (const name of ["localhost", "shop.localhost"]) {
      const url = `https://${name}:18443/`;
      expect(await curl("--resolve", `${name}:18443:127.0.0.1`, url)).toBe(VALUE);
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
});
