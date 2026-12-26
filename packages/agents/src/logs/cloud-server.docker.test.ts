/**
 * The log lines of an app on its own server at Google Cloud and Azure (feature 110), with a real
 * Docker: what each server's own program reads there. Google Cloud's runs as the service and timer
 * that a deploy installs, so only on GitHub's throwaway runners: it writes to `/etc/systemd`.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`, on Linux: it needs Docker and the network for the image.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { FetchLike } from "@opscrew/contracts";
import { loadManagedProviderPlugin } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const BUSYBOX =
  "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4";
const SECRET = fakeSecret("stripe-live-key", "cloud-server-logs");
const service = (command: string) => `
    image: ${BUSYBOX}
    environment: { APP_SECRET: ${JSON.stringify(SECRET)} }
    command: ["sh", "-c", ${JSON.stringify(`trap 'exit 0' TERM; ${command}; while :; do sleep 1; done`)}]`;
const COMPOSE = `name: opscrew
services:
  app:${service("echo from the app; echo to its errors >&2")}
  mailer:${service("echo from the worker")}
    deploy: { replicas: 2 }
  cron:${service("echo from a job")}
  caddy:${service("echo from the proxy")}
`;
const PROCESSES = {
  services: { mailer: { command: ["true"], deploy: { replicas: 2 } }, cron: { command: ["true"] } },
  configs: {},
  imageLines: [],
};

const plugin = (id: "gcp" | "azure") =>
  loadManagedProviderPlugin(id, {
    homeDir: TMP,
    allowBundled: false,
    allowWorkspaceFallback: true,
  });

describe.skipIf(!RUN)("the log lines on the app's own server, with a real Docker", () => {
  let dir = "";
  const compose = (...args: string[]) =>
    run("docker", ["compose", "--file", path.join(dir, "compose.yml"), ...args]);

  beforeAll(async () => {
    dir = await mkdtemp(path.join(TMP, "opscrew-server-logs-"));
    await writeFile(path.join(dir, "compose.yml"), COMPOSE);
    await compose("up", "--detach");
    // What the containers write first is there a moment after they run.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }, 180_000);
  afterAll(async () => {
    if (dir === "") return;
    await compose("down", "--volumes", "--timeout", "2");
    await rm(dir, { recursive: true, force: true });
  }, 120_000);

  describe("at Azure", () => {
    /** Azure, whose Run Command is a shell here that gets the parameters in their order. */
    async function connector() {
      const { createConnector } = await plugin("azure");
      if (createConnector === undefined) throw new Error("Azure's package");
      const fetch: FetchLike = async (input, init) => {
        if (String(input).includes("/instanceView")) {
          return Response.json({ statuses: [{ code: "PowerState/running" }] });
        }
        const { script, parameters } = JSON.parse(String(init?.body)) as {
          script: string[];
          parameters: { value: string }[];
        };
        const file = path.join(dir, "script.sh");
        await writeFile(file, script.join("\n"));
        const values = parameters.map(({ value }) => value);
        const { stdout, stderr } = await run("sh", [file, ...values]);
        expect(Buffer.byteLength(stdout)).toBeLessThan(4_000);
        const message = `Enable succeeded: \n[stdout]\n${stdout}\n[stderr]\n${stderr}`;
        return Response.json({ value: [{ message }] });
      };
      return createConnector({
        fetch,
        env: { AZURE_SUBSCRIPTION_ID: "sub-1", AZURE_ACCESS_TOKEN: "t" },
        redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
        sleep: async () => undefined,
      });
    }
    const beside = { appName: "shop", environment: "prod", workers: ["mailer"], jobs: ["report"] };
    const app = { region: "westeurope", computeKind: "vm-compose" };

    it("are those of the app, its workers and jobs", async () => {
      const azure = await connector();
      const read = async (more: object = {}) =>
        (await azure.readLogs({ ...app, logGroup: "vm", beside, ...more }))
          .map(({ stream, message }) => `${stream}: ${message}`)
          .sort();
      expect(await read()).toEqual([
        "app: from the app",
        "app: to its errors",
        "cron: from a job",
        "mailer: from the worker",
        "mailer: from the worker",
      ]);
      expect(await read({ service: "cron" })).toEqual(["cron: from a job"]);
      expect(await read({ since: new Date(Date.now() + 60_000) })).toEqual([]);
    });

    it("say how the workers and jobs do", async () => {
      const azure = await connector();
      const { healthy, services } = await azure.readStatus({ ...app, ...beside });
      expect(services).toMatchObject([
        { name: "mailer", status: "Running", detail: "2 of 2 copies run" },
        { name: "cron", status: "Running" },
      ]);
      expect(healthy).toBe(true);
    });
  });

  describe.skipIf(process.env.GITHUB_ACTIONS !== "true")("at Google Cloud", () => {
    const UNIT = "opscrew-logs";
    let paths: string[] = [];
    let cloud: Server;
    interface Entry {
      logName: string;
      labels: Record<string, string>;
      textPayload?: string;
      jsonPayload?: { containers: { part: string; running: boolean }[] };
    }
    const sent: { entries: Entry[] }[] = [];

    beforeAll(async () => {
      const { designTarget, applyOverrides, renderWorkflow } = await plugin("gcp");
      if (!designTarget || !applyOverrides || !renderWorkflow) throw new Error("Google's package");
      const { target } = designTarget({
        facts: { services: [] },
        requirements: { region: "eu-central", dnsProvider: "none" },
        preset: "lean",
      });
      const workflow = renderWorkflow({
        appName: "shop",
        environment: "prod",
        githubRepo: "acme/shop",
        target: applyOverrides({ target, setFlags: ["compute=compute-engine"] }).target,
        processes: PROCESSES,
      } as Parameters<typeof renderWorkflow>[0]);
      const { jobs } = parse(workflow.content) as {
        jobs: { deploy: { steps: { env?: Record<string, string> }[] } };
      };
      const program = jobs.deploy.steps.map(({ env }) => env?.PROGRAM ?? "").join("\n");
      const files = JSON.parse(
        JSON.parse(/^LOGS = json\.loads\((".*")\)$/m.exec(program)?.[1] ?? '"{}"') as string,
      ) as Record<string, string>;
      paths = Object.keys(files);
      expect(paths).toHaveLength(3);
      cloud = createServer((request, response) => {
        const known: Record<string, string> = {
          "/project/project-id": "acme-1",
          "/instance/name": "opscrew-shop-prod",
          "/instance/zone": "projects/7/zones/europe-west1-a",
          "/instance/id": "42",
          "/instance/service-accounts/default/token": '{"access_token":"synthetic"}',
        };
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          if (request.method === "POST") sent.push(JSON.parse(body) as { entries: Entry[] });
          response.end(known[request.url ?? ""] ?? "{}");
        });
      }).listen(0, "127.0.0.1");
      await new Promise((resolve) => cloud.once("listening", resolve));
      const at = `http://127.0.0.1:${(cloud.address() as AddressInfo).port}`;
      for (const [name, content] of Object.entries(files)) {
        const file = path.join(dir, path.basename(name));
        await writeFile(
          file,
          content
            .replace("http://metadata.google.internal/computeMetadata/v1/", `${at}/`)
            .replace("https://logging.googleapis.com/v2/entries:write", `${at}/write`),
        );
        await run("sudo", ["install", "-D", "--mode", "0644", file, name]);
      }
      await run("sudo", ["systemctl", "daemon-reload"]);
      await run("sudo", ["systemctl", "restart", `${UNIT}.timer`]);
    }, 60_000);
    afterAll(async () => {
      await run("sudo", ["systemctl", "stop", `${UNIT}.timer`, `${UNIT}.service`]);
      await run("sudo", ["rm", "-f", ...paths]);
      await run("sudo", ["systemctl", "daemon-reload"]);
      cloud?.close();
    });

    const until = async (count: number) => {
      for (let wait = 0; wait < 100 && sent.length < count; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      const unit = await run("systemctl", ["status", `${UNIT}.service`]).catch(
        ({ stdout }: { stdout: string }) => ({ stdout }),
      );
      expect(sent.length, unit.stdout).toBeGreaterThanOrEqual(count);
    };

    it("are sent by the timer, once each, with little more than the right to read them", async () => {
      await until(1);
      const texts = ({ entries }: { entries: Entry[] }) =>
        entries
          .filter(({ textPayload }) => textPayload !== undefined)
          .map(({ labels, textPayload }) => `${labels["opscrew-part"]}: ${textPayload}`)
          .sort();
      expect(texts(sent[0] ?? { entries: [] })).toEqual([
        "app: from the app",
        "app: to its errors",
        "cron: from a job",
        "mailer: from the worker",
        "mailer: from the worker",
      ]);
      expect(JSON.stringify(sent)).not.toContain(SECRET);
      const [status] = sent[0]?.entries ?? [];
      expect(status?.jsonPayload?.containers.map(({ part }) => part).sort()).toEqual([
        "app",
        "cron",
        "mailer",
        "mailer",
      ]);
      // The next minute's has nothing new but the status.
      await until(2);
      expect(sent[1]?.entries).toHaveLength(1);
      const { stdout } = await run("systemctl", ["show", `${UNIT}.service`, "--property=Result"]);
      expect(stdout.trim()).toBe("Result=success");
    }, 150_000);
  });
});
