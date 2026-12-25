import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { withBuild } from "../workflow/__fixtures__/plans";
import { cloudProcesses, renderCompose, renderRuntimeFiles } from "./index";

const withProcesses = (base: DeployPlan, processes: unknown): DeployPlan =>
  DeployPlanSchema.parse({ ...base, processes });
const node = withBuild(testPlan(), "generated-dockerfile", { language: "node", version: "24" });
const WORKER = {
  name: "mailer",
  command: "node m.js",
  source: "user",
  count: 2,
  single: false,
  stopGraceSeconds: 45,
  memoryMb: 256,
  enabled: true,
};
const JOBS = [
  { name: "report", schedule: "0 3 * * *", command: "node r.js $HOME", enabled: true },
  { name: "tick", schedule: "@hourly", route: "/tick", enabled: true },
];

describe("the workers and jobs of an app on a managed cloud's server (feature 110)", () => {
  it("are none for an app without an enabled one", () => {
    expect(cloudProcesses(node)).toBeUndefined();
    const off = { workers: [{ ...WORKER, enabled: false }], cron: [] };
    expect(cloudProcesses(withProcesses(node, off))).toBeUndefined();
  });

  it("are the services of OpsCrew's own servers, without the image, settings and networks", () => {
    const plan = withProcesses(node, { workers: [WORKER], cron: JOBS });
    const own = parse(renderCompose(plan).content) as {
      services: Record<string, Record<string, unknown>>;
    };
    const cloud = cloudProcesses(plan);
    expect(Object.keys(cloud?.services ?? {})).toEqual(["mailer", "cron"]);
    const { mailer = {}, cron = {} } = cloud?.services ?? {};
    for (const key of ["command", "deploy", "stop_grace_period", "mem_limit", "restart"]) {
      expect(mailer[key], key).toEqual(own.services.mailer?.[key]);
    }
    expect(cron.command).toEqual(own.services.cron?.command);
    for (const service of [mailer, cron]) {
      expect(service).not.toHaveProperty("image");
      expect(service).not.toHaveProperty("networks");
      expect(service).not.toHaveProperty("environment");
      expect(service).not.toHaveProperty("env_file");
    }
  });

  it("have the crontab of OpsCrew's own servers, where Compose reads no variable", () => {
    const plan = withProcesses(node, { workers: [], cron: JOBS });
    const file = renderRuntimeFiles(plan).find(({ path }) => path.endsWith("/crontab"));
    const [config] = Object.values(cloudProcesses(plan)?.configs ?? {});
    expect(String(config?.content).replaceAll("$$", "$")).toBe(file?.content);
    expect(config?.content).toContain("node r.js $$HOME");
  });

  it("keep a read-only root except for cron, whose crontab Compose can't write into one", () => {
    const elixir = withBuild(testPlan(), "generated-dockerfile", {
      language: "elixir",
      version: "1.18",
    });
    const { app } = node;
    const js = { ...node, app: { ...app, build: { ...app.build, jsRuntime: "node" } } };
    for (const base of [elixir, js as DeployPlan]) {
      const plan = withProcesses(base, { workers: [WORKER], cron: JOBS });
      const cloud = cloudProcesses(plan)?.services ?? {};
      expect(cloud.mailer).toMatchObject({ read_only: true, tmpfs: [expect.any(String)] });
      expect(cloud.cron).not.toHaveProperty("read_only");
      expect(cloud.cron).toHaveProperty("tmpfs", (cloud.mailer as { tmpfs?: unknown }).tmpfs);
      // A server's crontab is a file beside compose.yaml, which a read-only root takes.
      const own = parse(renderCompose(plan).content) as {
        services: Record<string, object>;
      };
      expect(own.services.cron).toMatchObject({ read_only: true });
    }
  });

  it("add supercronic to the image only for jobs, by its hash", () => {
    const image = (processes: unknown) =>
      cloudProcesses(withProcesses(node, processes))?.imageLines;
    expect(image({ workers: [WORKER], cron: [] })).toEqual([]);
    expect(image({ workers: [], cron: JOBS })).toEqual([
      expect.stringMatching(/^ADD .*--checksum=sha256:[0-9a-f]{64} .*supercronic/),
    ]);
  });
});
