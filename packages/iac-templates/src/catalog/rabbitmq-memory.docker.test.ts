/**
 * RabbitMQ's memory alarm on Docker: while it is on, RabbitMQ takes no message from any publisher,
 * so an idle node must not raise it, neither with the smallest memory limit the catalog accepts nor
 * with the default one. Each node runs the pinned image with the settings file OpsCrew writes.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1. The run removes its containers, and
 * the image if it pulled it.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { serverPlan } from "../workflow/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { serviceSpec } from "./index";
import type { ServiceContext } from "./types";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping RabbitMQ's memory alarm on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const IMAGE = IMAGES.rabbitmq.ref;
const SPEC = serviceSpec("rabbitmq");

const started: string[] = [];
const folders: string[] = [];
let pulled = false;

afterAll(() => {
  for (const name of started) spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  if (pulled) spawnSync("docker", ["rmi", IMAGE], { stdio: "ignore" });
}, 300_000);

/** The settings file OpsCrew writes for a node with `memoryMb`; it reads only these two fields. */
function settings(memoryMb: number) {
  const ctx = { plan: serverPlan(), service: { memoryMb } } as unknown as ServiceContext;
  const [file] = SPEC.configFiles?.(ctx) ?? [];
  if (file === undefined) throw new Error("RabbitMQ has no settings file.");
  return file;
}

describe.skipIf(reason !== undefined)("RabbitMQ's memory alarm on Docker", () => {
  it.each([SPEC.memory.minimumMb, SPEC.memory.defaultMb])(
    "is off on an idle node with %d MB",
    async (memoryMb) => {
      if (!hasImage(IMAGE)) {
        docker(["pull", "-q", IMAGE]);
        pulled = true;
      }
      const { target, content } = settings(memoryMb);
      const folder = mkdtempSync(join(tmpdir(), "opscrew-rabbitmq-"));
      folders.push(folder);
      const file = join(folder, "rabbitmq.conf");
      writeFileSync(file, content);
      chmodSync(folder, 0o755);
      chmodSync(file, 0o644);

      const name = `opscrew-rabbitmq-${RUN}-${memoryMb}`;
      started.push(name);
      docker([
        ...["run", "-d", "--name", name, "--hostname", "rabbitmq", "--memory", `${memoryMb}m`],
        ...["-v", `${file}:${target}:ro`, IMAGE],
      ]);
      // A check made before the server wrote its cookie writes one as root, which the server can't read.
      const check = (command: string) => {
        const script = `[ -s /var/lib/rabbitmq/.erlang.cookie ] && exec rabbitmq-diagnostics -q ${command}`;
        return spawnSync("docker", ["exec", name, "sh", "-c", script], { encoding: "utf8" });
      };
      const log = () => {
        const { stdout, stderr } = spawnSync("docker", ["logs", "--tail", "60", name], {
          encoding: "utf8",
        });
        return `${stdout}${stderr}`;
      };
      // A starting node uses more, so the alarm may be on for its first seconds.
      let last = check("check_running");
      for (let i = 0; i < 45 && last.status !== 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        last = check("check_running");
      }
      expect(last.status, last.stdout + last.stderr + log()).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      const alarms = check("check_local_alarms");
      expect(alarms.status, alarms.stdout + alarms.stderr + log()).toBe(0);
    },
    900_000,
  );
});
