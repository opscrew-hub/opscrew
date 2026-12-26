/**
 * The scheduled jobs of a PHP app in a real container (#575): the image of the Dockerfile that adapt
 * writes, started as the plan's `cron` service starts it, runs its job. Without a job in the plan the
 * same image can't start one: supercronic is what the job needs of it.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`: it builds the image, for which it needs the network.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { renderCompose } from "@opscrew/iac-templates";
import type { AppBuild, DeployPlan } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { makeFacts, testPlan } from "../testing";
import { renderDockerFiles } from "./build-files";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1";
const docker = async (...args: string[]) => {
  const { stdout, stderr } = await run("docker", args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout + stderr;
};

const images: string[] = [];
const containers: string[] = [];
const folders: string[] = [];
afterAll(async () => {
  for (const one of containers) await docker("rm", "--force", "--volumes", one);
  for (const one of images) await docker("image", "rm", "--force", one);
  for (const one of folders) await rm(one, { recursive: true, force: true });
}, 120_000);

const facts = makeFacts({
  name: "app",
  languages: ["php"],
  packageManager: "none",
  frameworks: [],
  appKind: "fullstack",
  port: 8080,
  webRoot: "public",
});

function planWith(enabled: boolean): DeployPlan {
  const base = testPlan();
  const build = {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "PHP.",
    runtime: { language: "php", version: "8.4" },
    probe: "php",
    phpVersion: "8.4",
    phpRuntime: "php-fpm",
  } as AppBuild;
  const job = { name: "tick", schedule: "* * * * *", command: "php cron.php", enabled };
  return {
    ...base,
    app: { ...base.app, build },
    processes: { workers: [], cron: [job] },
  };
}

async function imageOf(plan: DeployPlan): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-php-cron-"));
  folders.push(root);
  const files = await renderDockerFiles({ fetch }, facts, plan, {
    dockerfile: true,
    warn: () => undefined,
    root,
  });
  const app = [
    { path: "public/index.php", content: "<?php echo 'up';\n" },
    { path: "cron.php", content: "<?php echo 'the job ran';\n" },
  ];
  for (const { path, content } of [...files, ...app]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const tag = `opscrew-php-cron:${randomBytes(4).toString("hex")}`;
  images.push(tag);
  await docker("build", "--quiet", "--tag", tag, root);
  return tag;
}

describe.skipIf(!RUN)("the cron service of a PHP app, in Docker", () => {
  it("runs the plan's job, which an image from before had no program for", async () => {
    const plan = planWith(true);
    const { services } = parse(renderCompose(plan).content) as {
      services: Record<string, { command?: string[] }>;
    };
    const command = services.cron?.command ?? [];
    expect(command[0]).toBe("supercronic");
    // Every second instead of the minute that the crontab of a plan can have.
    const folder = await mkdtemp(join(tmpdir(), "opscrew-php-cron-"));
    folders.push(folder);
    await writeFile(join(folder, "crontab"), "* * * * * * * php cron.php\n", { mode: 0o644 });
    const crontab = `${join(folder, "crontab")}:${command[1]}:ro`;

    const before = await imageOf(planWith(false));
    await expect(
      docker("run", "--rm", "--volume", crontab, before, ...command),
    ).rejects.toMatchObject({ stderr: expect.stringMatching(/supercronic.*not found/) });

    const name = `opscrew-php-cron-${randomBytes(4).toString("hex")}`;
    containers.push(name);
    await docker(
      "run",
      "--detach",
      "--name",
      name,
      "--volume",
      crontab,
      await imageOf(plan),
      ...command,
    );
    await expect
      .poll(() => docker("logs", name), { timeout: 30_000, interval: 1_000 })
      .toContain("the job ran");
  }, 1_200_000);
});
