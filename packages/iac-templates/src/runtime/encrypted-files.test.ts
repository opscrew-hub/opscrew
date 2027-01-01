// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in expected text.
// Feature 127: the encrypted files the app reads, in every container of its image (T12705, FR-12708).
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { withBuild, withFiles, withProcesses, withSqlite } from "../workflow/__fixtures__/plans";
import { poolPlan, scalingPlan } from "../workflow/__fixtures__/scaling";
import { encryptedFileVolumes } from "./encrypted-files";
import { renderCompose, renderRuntimeFiles, renderServerCompose } from "./index";

const FILES = [
  { file: "config/service.enc.json", mountPath: "/app/config/service.json" },
  { file: "keys/app.p12.age", mountPath: "/run/secrets/app.p12" },
];

/** An app with a Dockerfile of its own, whose WORKDIR OpsCrew knows. */
const OWN = withBuild(testPlan(), "own-dockerfile");

const withEncryptedFiles = (plan: DeployPlan, encryptedFiles = FILES): DeployPlan => ({
  ...plan,
  environment: {
    ...(plan.environment ?? { deploySource: { from: "main" } }),
    runner: "server",
    encryptedFiles,
  } as DeployPlan["environment"],
});

interface Service {
  image: string;
  read_only?: boolean;
  volumes?: (string | { type: string; source: string; target: string; read_only: boolean })[];
}
const servicesOf = (content: string) =>
  (parse(content) as { services: Record<string, Service> }).services;

/** The mounts of the encrypted files of one service (a created server's app has a marker beside them). */
const filesOf = (service: Service | undefined) =>
  (service?.volumes ?? []).filter(
    (volume) => typeof volume !== "string" && volume.target !== "/.opscrew",
  );

const IMAGE = "${APP_IMAGE:?APP_IMAGE is not set; deploy with the OpsCrew workflow}";
const mounts = (image = IMAGE) =>
  FILES.map(({ mountPath }) => ({
    type: "bind",
    source: `./.files/${image}${mountPath}`,
    target: mountPath,
    read_only: true,
    bind: { create_host_path: false },
  }));

describe("the encrypted files in the app's containers (T12705, FR-12708)", () => {
  it("mounts each read-only from its version's set in the app, its workers, cron and release", () => {
    const base = withProcesses(testPlan({ postgres: true }), {
      workers: [{ name: "mailer", command: "node mailer.js" }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "node nightly.js" }],
    });
    const plan = withEncryptedFiles({
      ...base,
      app: { ...base.app, releaseCommand: "node migrate.js" },
    });
    const services = servicesOf(renderCompose(plan).content);
    const own = Object.entries(services).filter(([, { image }]) => image === IMAGE);
    expect(own.map(([name]) => name).sort()).toEqual(["app", "cron", "mailer", "release"]);
    for (const [name, service] of own) expect(filesOf(service), name).toEqual(mounts());
    for (const [name, service] of Object.entries(services)) {
      if (service.image !== IMAGE) expect(filesOf(service), name).toEqual([]);
    }
  });

  it("gives a canary the files of its own version", () => {
    const plan = withEncryptedFiles(scalingPlan({ canary: true }));
    const { canary } = servicesOf(renderCompose(plan).content);
    expect(canary?.image).toContain("CANARY_IMAGE");
    expect(filesOf(canary)).toEqual(mounts(canary?.image));
  });

  it("gives every other server's copy and worker them too, kept or created", () => {
    const plan = withEncryptedFiles(scalingPlan());
    for (const server of ["web-2", "w-2"]) {
      const services = servicesOf(renderServerCompose(plan, server).content);
      const own = Object.values(services).filter(({ image }) => image === IMAGE);
      expect(own.length, server).toBeGreaterThan(0);
      for (const service of own) expect(filesOf(service), server).toEqual(mounts());
    }
    const created = renderRuntimeFiles(withEncryptedFiles(poolPlan())).filter(({ path }) =>
      /\/created\/.*\.yaml$/.test(path),
    );
    expect(created.length).toBeGreaterThan(1);
    for (const { path, content } of created) {
      const own = Object.values(servicesOf(content)).filter(({ image }) => image === IMAGE);
      expect(own.length, path).toBeGreaterThan(0);
      for (const service of own) expect(filesOf(service), path).toEqual(mounts());
    }
  });

  it("keeps the app's own volumes beside them", () => {
    const plan = withEncryptedFiles(withSqlite(OWN, { workdir: "/app" }));
    const { app } = servicesOf(renderCompose(plan).content);
    expect(app?.volumes?.some((volume) => typeof volume === "string")).toBe(true);
    expect(filesOf(app)).toEqual(mounts());
  });

  it("refuses a path at, in or around a volume of the app's", () => {
    const workdir = "/app";
    for (const plan of [withSqlite(OWN, { workdir }), withFiles(OWN, { workdir })]) {
      const services = servicesOf(renderCompose(plan).content);
      const volume = services.app?.volumes?.find((one) => typeof one === "string") as string;
      const folder = volume.split(":")[1] ?? "";
      for (const mountPath of [folder, `${folder}/service.json`]) {
        const placed = withEncryptedFiles(plan, [{ file: "a.enc.json", mountPath }]);
        expect(() => renderCompose(placed), mountPath).toThrow(
          `puts a.enc.json at ${mountPath} in the app's container, but ${folder}`,
        );
      }
      const parent = folder.slice(0, folder.lastIndexOf("/"));
      expect(() =>
        encryptedFileVolumes(withEncryptedFiles(plan, [{ file: "a.enc.json", mountPath: parent }])),
      ).toThrow("a mount that keeps the app's data");
    }
  });

  it("changes nothing in a plan without them (SC-12706)", () => {
    const plan = testPlan({ postgres: true });
    const own = { ...plan.environment, runner: "server" };
    const without = DeployPlanSchema.parse({ ...plan, environment: own });
    const values = DeployPlanSchema.parse({
      ...plan,
      environment: { ...own, encryptedEnvFile: ".env.production" },
    });
    expect(encryptedFileVolumes(without)).toEqual([]);
    expect(renderCompose(values).content).toBe(renderCompose(without).content);
    expect(renderCompose(without).content).not.toContain(".files");
  });
});
