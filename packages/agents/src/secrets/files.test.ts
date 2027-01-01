// Feature 025 (T2508): the preview key joins the recovery copy; feature 027 (T2711): the hosting record.
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hostingRecordFile, updateHostingRecord } from "../hosting/record";
import { kubernetesConnectionFile } from "../kubernetes/record";
import {
  ensureK8sValueKey,
  k8sValueKeyFile,
  kubernetesRecordFile,
  writeKubernetesRecord,
} from "../provision/kubernetes-client";
import { createTestPhaseDeps, testPlan } from "../testing";
import { appValuesFile, writeAppValues } from "../values/record";
import { fileMode, isCopyPath, localPath, readLocalFiles, registerGeneratedValues } from "./files";

describe("the recovery copy's files", () => {
  it("hold a preview environment's preview key, both halves, private at 0600", async () => {
    const deps = await createTestPhaseDeps({ environment: "preview" });
    expect(isCopyPath("home/preview_key")).toBe(true);
    expect(isCopyPath("home/preview_key.pub")).toBe(true);
    expect(isCopyPath("home/preview-gate-token")).toBe(true);
    expect(fileMode("home/preview-gate-token")).toBe(0o600);
    expect(localPath(deps.paths, "home/preview_key")).toBe(deps.paths.files.previewKey);
    expect(localPath(deps.paths, "home/preview_key.pub")).toBe(deps.paths.files.previewKeyPub);
    expect(fileMode("home/preview_key")).toBe(0o600);
    await mkdir(dirname(deps.paths.files.previewKey), { recursive: true });
    await writeFile(deps.paths.files.previewKey, "the private half\n");
    await writeFile(deps.paths.files.previewKeyPub, "ssh-ed25519 AAAA opscrew-preview@x\n");
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files).sort()).toEqual(["home/preview_key", "home/preview_key.pub"]);
  });

  it("hold a mail server's passwords, private at 0600 and masked one by one (103)", async () => {
    const deps = await createTestPhaseDeps();
    const path = "home/mailcow_secrets.json";
    expect(isCopyPath(path)).toBe(true);
    expect(fileMode(path)).toBe(0o600);
    const adminPassword = fakeSecret("generic-password", "mailcow-admin");
    const file = localPath(deps.paths, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ adminPassword }));
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual([path]);
    registerGeneratedValues(deps.redactor, files, new Set());
    expect(deps.redactor.redact(`it is ${adminPassword}`)).not.toContain(adminPassword);
  });

  it("hold the hosting account's record, which lists what OpsCrew made there (027)", async () => {
    const deps = await createTestPhaseDeps();
    expect(isCopyPath("state/hosting.json")).toBe(true);
    expect(localPath(deps.paths, "state/hosting.json")).toBe(hostingRecordFile(deps.paths));
    await updateHostingRecord(deps.paths, (current) => ({
      ...current,
      objects: [{ kind: "hostname", key: "notes.example.com" }],
    }));
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual(["state/hosting.json"]);
  });

  it("hold what a cluster's app is operated with: the key of its fingerprints and its records (111)", async () => {
    const deps = await createTestPhaseDeps();
    const paths = [
      "home/kubernetes-env.key",
      "state/kubernetes.json",
      "state/kubernetes.prod.json",
    ];
    for (const path of paths) {
      expect([path, isCopyPath(path), fileMode(path)]).toEqual([path, true, 0o600]);
    }
    expect(localPath(deps.paths, "home/kubernetes-env.key")).toBe(k8sValueKeyFile(deps.paths));
    expect(localPath(deps.paths, "state/kubernetes.json")).toBe(
      kubernetesConnectionFile(deps.paths),
    );
    expect(localPath(deps.paths, "state/kubernetes.prod.json")).toBe(
      kubernetesRecordFile(deps.paths),
    );
    expect(isCopyPath("state/kubernetes.PROD/x.json")).toBe(false);
    await ensureK8sValueKey(deps);
    const record = {
      clusterServer: "https://cluster.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      namespace: "shop",
      updatedAt: "2026-10-11T12:00:00.000Z",
    };
    await writeKubernetesRecord(deps.paths, record);
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual([paths[0], paths[2]]);
    // A later run that learned nothing new leaves the copy as it is.
    await writeKubernetesRecord(deps.paths, { ...record, updatedAt: "2026-10-12T12:00:00.000Z" });
    expect(await readLocalFiles(deps.paths, deps.redactor)).toEqual(files);
  });

  it("register each value a previous-value variable holds on its own, beside the whole", async () => {
    const deps = await createTestPhaseDeps();
    const [key, earlier, auth, current] = [1, 2, 3, 4].map(() => randomBytes(32).toString("hex"));
    const env = {
      APP_PREVIOUS_KEYS: `${key},${earlier}`,
      BETTER_AUTH_SECRETS: `2:${current},1:${auth}`,
    };
    registerGeneratedValues(
      deps.redactor,
      { "home/generated_values.json": `${JSON.stringify({ env })}\n` },
      new Set(),
    );
    for (const value of [earlier, current, ...Object.values(env)]) {
      expect(deps.redactor.redact(`x ${value} y`)).not.toContain(value);
    }
  });

  it("hold the app's recorded values (048), registered but for the app's address", async () => {
    const deps = await createTestPhaseDeps();
    expect(isCopyPath("home/app_values.json")).toBe(true);
    expect(localPath(deps.paths, "home/app_values.json")).toBe(appValuesFile(deps));
    expect(fileMode("home/app_values.json")).toBe(0o600);
    const key = fakeSecret("stripe-live-key", "copy");
    const build = fakeSecret("generic-password", "copy-build");
    await writeAppValues(
      deps,
      { app: { env: [] } },
      {
        app: { STRIPE_SECRET_KEY: key, APP_URL: "https://shop.example.com" },
        build: { NEXT_PUBLIC_KEY: build },
      },
    );
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual(["home/app_values.json"]);
    for (const value of [key, build]) {
      expect(deps.redactor.redact(`x ${value} y`)).not.toContain(value);
    }
    expect(deps.redactor.redact("https://shop.example.com")).toBe("https://shop.example.com");
  });

  it("keeps saved object-storage keys out of the recovery copy (FR-1318 / 048)", async () => {
    const deps = await createTestPhaseDeps();
    expect(isCopyPath("home/storage_key.json")).toBe(false);
    const file = localPath(deps.paths, "home/storage_key.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      `${JSON.stringify({ provider: "r2", bucket: "shop-uploads", account: "acc-1", accessKeyId: randomBytes(16).toString("hex"), secretAccessKey: randomBytes(32).toString("hex") })}\n`,
    );
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual([]);
  });
  it("keep a mapped service host readable when the copy is made, a mapped password still masked (071)", async () => {
    const deps = await createTestPhaseDeps();
    const password = fakeSecret("generic-password", "copy-mapped");
    await writeAppValues(
      deps,
      { app: { env: [] } },
      { app: { WORDPRESS_DB_HOST: "db-pooler", WORDPRESS_DB_PASSWORD: password }, build: {} },
    );
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((service) =>
        service.kind === "postgres"
          ? {
              ...service,
              variables: { host: "WORDPRESS_DB_HOST", password: "WORDPRESS_DB_PASSWORD" },
            }
          : service,
      ),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await readLocalFiles(deps.paths, deps.redactor);
    expect(deps.redactor.redact("the host is db-pooler")).toBe("the host is db-pooler");
    expect(deps.redactor.redact(`x ${password} y`)).not.toContain(password);
  });

  it("keep the values the user gave as plain readable, a secret and a derived value masked (#781)", async () => {
    const deps = await createTestPhaseDeps();
    const key = fakeSecret("stripe-live-key", "copy-plain");
    const made = fakeSecret("generic-password", "copy-plain-made");
    await writeAppValues(
      deps,
      { app: { env: [] } },
      {
        app: { FEATURE_MODE: "gradual", STRIPE_SECRET_KEY: key, CACHE_LINK: made },
        build: { VITE_THEME: "midnight" },
      },
    );
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          { name: "FEATURE_MODE", secret: false, source: "user" },
          { name: "VITE_THEME", secret: false, source: "user" },
          { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
          { name: "CACHE_LINK", secret: false, source: "derived" },
        ],
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await readLocalFiles(deps.paths, deps.redactor);
    expect(deps.redactor.redact("gradual midnight")).toBe("gradual midnight");
    for (const value of [key, made]) {
      expect(deps.redactor.redact(`x ${value} y`)).not.toContain(value);
    }
  });

  it("mask every recorded value when the plan no longer reads, and still read the files", async () => {
    const deps = await createTestPhaseDeps();
    await writeAppValues(
      deps,
      { app: { env: [] } },
      { app: { WORDPRESS_DB_HOST: "db-pooler" }, build: {} },
    );
    await mkdir(dirname(deps.paths.files.plan), { recursive: true });
    await writeFile(deps.paths.files.plan, "services: [not a plan\n");
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual(["home/app_values.json"]);
    expect(deps.redactor.redact("the host is db-pooler")).not.toContain("db-pooler");
  });

  it("mask every recorded value when the plan can't be read at all (a folder), never stopping", async () => {
    const deps = await createTestPhaseDeps();
    await writeAppValues(
      deps,
      { app: { env: [] } },
      { app: { WORDPRESS_DB_HOST: "db-pooler" }, build: {} },
    );
    await mkdir(deps.paths.files.plan, { recursive: true });
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files)).toEqual(["home/app_values.json"]);
    expect(deps.redactor.redact("the host is db-pooler")).not.toContain("db-pooler");
  });
});
