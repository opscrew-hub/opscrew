/**
 * A bucket for an app's files on Google Cloud, from the design to the values the app gets, and the
 * key of one with an S3 client (feature 109). The infrastructure files are in
 * `packages/providers/gcp/src/file-access.test.ts`.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appKeepsOwnStorage } from "../design/cloud-storage";
import { storageKeyVariables } from "../shared/cloud-bucket";
import { ScriptedApprovalHandler } from "../testing/deps";
import { fakeFileKeys } from "../testing/file-keys";
import {
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "../testing/managed-cloud";
import { runGcpDesign } from "./index";
import { runGcpDrift } from "./operations";

const variable = (name: string, secretLikely = false) => ({
  name,
  files: ["src/files.ts"],
  clientExposed: false,
  secretLikely,
});

const S3: Partial<ProjectFacts> = {
  services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
  objectStorage: {
    client: "@aws-sdk/client-s3",
    presignedUploads: false,
    variables: ["S3_BUCKET", "S3_ENDPOINT"],
  },
  envVars: [
    variable("AWS_ACCESS_KEY_ID", true),
    variable("AWS_REGION"),
    variable("AWS_SECRET_ACCESS_KEY", true),
    variable("S3_BUCKET"),
    variable("S3_ENDPOINT"),
  ],
};
const GOOGLE: Partial<ProjectFacts> = {
  services: [],
  googleStorage: {
    client: "@google-cloud/storage",
    presignedUploads: false,
    signsLinks: false,
    variables: ["GCS_BUCKET"],
  },
  envVars: [variable("APP_NAME"), variable("GCS_BUCKET")],
};

const project = (facts: Partial<ProjectFacts>, options: ManagedCloudProjectOptions = {}) =>
  managedCloudProject("gcp", { deployed: false, ...options, facts });
type Project = Awaited<ReturnType<typeof project>>;

async function answer(deps: Project["deps"], keep: Requirements["keepExternalServices"]) {
  const { requirements } = deps.paths.files;
  const before = await readArtifact("requirements", requirements);
  await writeArtifact("requirements", requirements, { ...before, keepExternalServices: keep });
}
const design = (deps: Project["deps"], setFlags: string[] = []) =>
  runGcpDesign(deps, { optionId: "gcp-balanced", setFlags, allowWorkspaceFallback: true });
const bucketOf = (plan: DeployPlan) =>
  plan.target.provider === "gcp" ? plan.target.components.storage : undefined;
const env = (plan: DeployPlan) => Object.fromEntries(plan.app.env.map((one) => [one.name, one]));

describe("109 opscrew design gives an app that keeps files a bucket on Google Cloud", () => {
  it("lets Google's client in without a key, with the bucket's name alone", async () => {
    const { plan, deps } = await project(GOOGLE);
    expect(bucketOf(plan)).toMatchObject({
      service: "cloud-storage",
      config: { appAccess: true, s3Key: false, signsLinks: false, ownName: true, storageGb: 50 },
    });
    expect(env(plan)).toMatchObject({
      GCS_BUCKET: { source: "derived", secret: false },
      APP_NAME: { source: "user" },
    });
    expect(Object.keys(env(plan)).join(" ")).not.toMatch(/AWS_|S3_/);
    expect((await design(deps)).warnings.join("\n")).not.toMatch(/bucket.*key/);
  });

  it("gives an S3 client a key and the settings Google's own endpoint needs", async () => {
    const { plan, deps } = await project(S3);
    expect(bucketOf(plan)?.config).toMatchObject({ appAccess: true, s3Key: true });
    const open = { source: "derived", secret: false };
    const hidden = { source: "derived", secret: true };
    expect(env(plan)).toMatchObject({
      AWS_ACCESS_KEY_ID: hidden,
      AWS_SECRET_ACCESS_KEY: hidden,
      AWS_DEFAULT_REGION: open,
      AWS_ENDPOINT_URL_S3: open,
      AWS_REGION: open,
      AWS_REQUEST_CHECKSUM_CALCULATION: open,
      AWS_RESPONSE_CHECKSUM_VALIDATION: open,
      S3_BUCKET: open,
      S3_ENDPOINT: open,
    });
    const said = (await design(deps)).warnings.join("\n");
    expect(said).toMatch(/S3 client.*key.*rotate storage/s);
    expect(said).not.toMatch(/gives the app no/);
  });

  it("goes by Google's client when the app has both, and says how to change that", async () => {
    const { plan, deps } = await project({ ...S3, googleStorage: GOOGLE.googleStorage });
    expect(bucketOf(plan)?.config.s3Key).toBe(false);
    expect((await design(deps)).warnings.join("\n")).toMatch(/storage\.s3Key=true/);
    const { plan: keyed } = await design(deps, ["storage.s3Key=true"]);
    expect(bucketOf(keyed)?.config.s3Key).toBe(true);
    expect(env(keyed)).toMatchObject({ AWS_SECRET_ACCESS_KEY: { source: "derived" } });
    expect(env(keyed)).not.toHaveProperty("GCS_BUCKET.source", "derived");
  });

  it("names the variable it uses when the code reads no bucket's name", async () => {
    const { plan, deps } = await project({
      ...GOOGLE,
      googleStorage: {
        client: "google-cloud-storage",
        presignedUploads: false,
        signsLinks: false,
        variables: [],
      },
      envVars: [],
    });
    expect(env(plan).GCS_BUCKET).toMatchObject({ source: "derived" });
    expect((await design(deps)).warnings.join("\n")).toMatch(/GCS_BUCKET.*make the app read it/);
  });

  it("says that a key file in the code isn't needed, and plans the change", async () => {
    const { deps } = await project(GOOGLE);
    await mkdir(join(deps.paths.root, "src"), { recursive: true });
    await writeFile(
      join(deps.paths.root, "src/files.ts"),
      'import { Storage } from "@google-cloud/storage";\nexport const s = new Storage({ keyFilename: "key.json" });\n',
    );
    const { plan, warnings } = await design(deps);
    expect(warnings.join("\n")).toMatch(/src\/files\.ts.*key/);
    expect(plan.codeChanges).toContainEqual(
      expect.objectContaining({ id: "storage-sign-in-1", path: "src/files.ts" }),
    );
  });

  it("says how long a signed link lasts, for each client", async () => {
    const google = await project({
      ...GOOGLE,
      googleStorage: {
        client: "@google-cloud/storage",
        presignedUploads: true,
        signsLinks: true,
        variables: ["GCS_BUCKET"],
      },
    });
    expect(bucketOf(google.plan)?.config).toMatchObject({ signsLinks: true, browserUploads: true });
    expect((await design(google.deps)).warnings.join("\n")).toMatch(/12 hours/);
  });

  it("goes back to the app's own storage and keeps a bucket with files", async () => {
    const { deps, plan } = await project(S3);
    await writeManagedState(deps, plan, {
      resources: [
        {
          mode: "managed",
          type: "google_storage_bucket",
          name: "app",
          provider: 'provider["registry.opentofu.org/hashicorp/google"]',
          instances: [
            { schema_version: 0, attributes: { name: `opscrew-files-${"ab12".repeat(10)}` } },
          ],
        },
      ],
    });
    expect(bucketOf((await design(deps)).plan)?.config).toMatchObject({ ownName: true });
    await answer(deps, { s3: true });
    const { plan: next, warnings } = await design(deps);
    expect(bucketOf(next)?.config).toMatchObject({ appAccess: false, ownName: true });
    expect(env(next)).toMatchObject({
      AWS_SECRET_ACCESS_KEY: { source: "user", secret: true },
      S3_BUCKET: { source: "user" },
    });
    expect(env(next)).not.toHaveProperty("AWS_REQUEST_CHECKSUM_CALCULATION");
    expect(warnings.join("\n")).toMatch(/bucket stays/);
  });

  it("leaves an earlier bucket its name, and the app its storage until the user says", async () => {
    const old = {
      service: "cloud-storage",
      why: "x",
      monthlyCostUsd: 1,
      config: {},
      alternatives: [],
    };
    const { deps, plan } = await project(S3, {
      edit: (one) => {
        if (one.target.provider !== "gcp") throw new Error("a plan for Google Cloud");
        const components = { ...one.target.components, storage: old };
        return { ...one, target: { ...one.target, components } };
      },
    });
    await writeManagedState(deps, plan, {
      resources: [
        {
          mode: "managed",
          type: "google_storage_bucket",
          name: "app",
          provider: 'provider["registry.opentofu.org/hashicorp/google"]',
          instances: [
            { schema_version: 0, attributes: { name: "opscrew-shop-api-prod-assets-1a2b3c" } },
          ],
        },
      ],
    });
    expect(bucketOf((await design(deps)).plan)).toEqual(old);
    await answer(deps, { s3: false });
    expect(bucketOf((await design(deps)).plan)?.config).toMatchObject({
      appAccess: true,
      ownName: false,
    });
  });
});

/** The plan of a design that knew nothing of the bucket. */
const withoutBucket =
  (facts: Partial<ProjectFacts>) =>
  (plan: DeployPlan): DeployPlan => {
    if (plan.target.provider !== "gcp") throw new Error("a plan for Google Cloud");
    const { storage: _left, ...components } = plan.target.components;
    const variables = (facts.envVars ?? []).map(({ name, secretLikely }) => ({
      name,
      secret: secretLikely,
      source: "user" as const,
    }));
    return {
      ...plan,
      app: { ...plan.app, env: variables },
      target: { ...plan.target, components },
    };
  };

describe.each([
  ["Google's own client", GOOGLE, "GCS_BUCKET"],
  ["an S3 client", S3, "S3_BUCKET"],
])("109 a deployed app with %s stays where its files are", (_client, facts, name) => {
  const keeps = async (deps: Project["deps"]) => {
    const { facts: found } = await readArtifact("architecture", deps.paths.files.architecture);
    return appKeepsOwnStorage(deps, found, "gcp");
  };

  it("on a computer without the state, until there is an answer", async () => {
    const { deps } = await project(facts, { edit: withoutBucket(facts) });
    expect(await keeps(deps)).toBe(true);
    const { plan, warnings } = await design(deps);
    expect(bucketOf(plan)).toBeUndefined();
    expect(env(plan)[name]?.source).toBe("user");
    expect(warnings.join("\n")).toContain("keepExternalServices.s3: false");
  });

  it("and its bucket stays in the plan when it goes back to its own", async () => {
    const { deps } = await project(facts);
    expect(await keeps(deps)).toBe(false);
    await answer(deps, { s3: true });
    const { plan, warnings } = await design(deps);
    expect(bucketOf(plan)?.config).toMatchObject({ appAccess: false });
    expect(warnings.join("\n")).toMatch(/can't tell.*components\.storage/s);
  });

  it("and a new one goes by .env", async () => {
    const { deps } = await project(facts);
    await rm(deps.paths.files.plan);
    expect(await keeps(deps)).toBe(false);
    await writeFile(join(deps.paths.root, ".env"), `${name}=acme-uploads\n`);
    expect(await keeps(deps)).toBe(true);
  });
});

describe("109 values that are an example's", () => {
  it.each(["my-bucket", "bucket-name", "example", "<bucket>", "your-bucket", "changeme"])(
    "aren't the app's own storage: %s",
    async (value) => {
      const { deps } = await project(S3);
      await rm(deps.paths.files.plan);
      await writeFile(join(deps.paths.root, ".env"), `S3_BUCKET=${value}\n`);
      const { facts } = await readArtifact("architecture", deps.paths.files.architecture);
      expect(await appKeepsOwnStorage(deps, facts, "gcp")).toBe(false);
      expect(bucketOf((await design(deps)).plan)).toBeDefined();
    },
  );

  it("are named by the design, by variable and place and never the value", async () => {
    const { deps } = await project(S3);
    await rm(deps.paths.files.plan);
    await writeFile(
      join(deps.paths.root, ".env"),
      "S3_BUCKET=my-bucket\nS3_ENDPOINT=https://s3.example.com\n",
    );
    const said = (await design(deps)).warnings.join("\n");
    expect(said).toMatch(
      /S3_ENDPOINT in \.env and S3_BUCKET in \.env.*example.*keepExternalServices\.s3: true/,
    );
    expect(said).not.toMatch(/my-bucket|s3\.example\.com/);
    // Until it is deployed, each design says it.
    expect((await design(deps)).warnings.join("\n")).toMatch(/S3_BUCKET in \.env.*example/);
  });

  it("say nothing of the bucket beside them, and a real address does", async () => {
    const { deps } = await project(S3);
    await rm(deps.paths.files.plan);
    const { facts } = await readArtifact("architecture", deps.paths.files.architecture);
    const own = async (text: string) => {
      await writeFile(join(deps.paths.root, ".env"), text);
      return appKeepsOwnStorage(deps, facts, "gcp");
    };
    expect(await own("S3_ENDPOINT=https://s3.example.com\n")).toBe(false);
    expect(await own("S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com\n")).toBe(false);
    expect(await own("S3_ENDPOINT=https://fsn1.your-objectstorage.com\n")).toBe(true);
    expect(await own("S3_BUCKET=my-shop-uploads\n")).toBe(true);
  });
});

describe("109 when an app that runs moves to its bucket on Google Cloud", () => {
  const ENDPOINT = { app_endpoint: "https://shop-abc.a.run.app" };
  const switching = async (create: boolean) => {
    const { deps, plan, engine } = await project(
      { ...GOOGLE, envVars: [variable("GCS_BUCKET")] },
      { outputs: ENDPOINT },
    );
    const bucket = { type: "google_storage_bucket", name: "app", provider: "google" };
    engine.pending = create
      ? [{ ...bucket, address: "google_storage_bucket.app", action: "create" }]
      : [];
    const { apply } = engine;
    engine.apply = async (...args) => {
      engine.outputs = { ...ENDPOINT, files: outputs.files };
      return apply(...args);
    };
    await provisionWithValues("gcp", deps, { plan, engine });
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    return requests.find(({ kind }) => kind === "iac-apply")?.details ?? "";
  };

  it("the approval says that new copies use it right after the apply, and the order", async () => {
    expect(await switching(false)).toMatch(
      /new copies.*right after this apply.*copy the files.*before you approve.*deploy.*once more.*without overwriting/is,
    );
    expect(await switching(true)).toMatch(
      /new copies.*right after this apply.*empty.*copy the files.*as soon as.*deploy.*once more.*without overwriting/is,
    );
  });

  it("says nothing of it for an app that doesn't run yet", async () => {
    const { deps, plan, engine } = await project(
      { ...GOOGLE, envVars: [variable("GCS_BUCKET")] },
      { outputs: {} },
    );
    await provisionWithValues("gcp", deps, { plan, engine });
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    expect(JSON.stringify(requests)).not.toMatch(/new copies/i);
  });

  it("the design says it too", async () => {
    const { deps } = await project(S3, { edit: withoutBucket(S3) });
    await answer(deps, { s3: false });
    const said = (await design(deps)).warnings.join("\n");
    expect(said).toMatch(
      /new copies.*right after.*provision.*copy.*then deploy.*once more.*without overwriting/is,
    );
    expect(said).not.toMatch(/deploy that switches/);
  });
});

describe("109 what the design says of the app's keys and files on Google Cloud", () => {
  it.each([
    [
      "Google's client",
      { ...GOOGLE, envVars: [variable("GCS_BUCKET")] },
      /signs in to the bucket as one, so every container/,
    ],
    ["an S3 client", S3, /key of the bucket.*every container/],
  ])("says who else on the app's server gets at the files, with %s", async (_what, facts, says) => {
    const { deps } = await project(facts);
    const { plan, warnings } = await design(deps, ["compute=compute-engine"]);
    expect(plan.target.provider === "gcp" && plan.target.compute).toBe("compute-engine");
    expect(warnings.join("\n")).toMatch(says);

    const fake = fakeFileKeys();
    const server = await project(facts, {
      outputs,
      cloud: fake.cloud,
      edit: () => plan,
    });
    server.engine.pending = [
      {
        address: "google_storage_bucket_iam_member.files_object_user",
        type: "google_storage_bucket_iam_member",
        name: "files_object_user",
        provider: "google",
        action: "create",
      },
    ];
    await provisionWithValues("gcp", server.deps, { plan, engine: server.engine });
    const { requests } = server.deps.approvalHandler as ScriptedApprovalHandler;
    expect(requests.find(({ kind }) => kind === "iac-apply")?.details).toMatch(says);
  });

  it("keeps the right to sign links that the user asked for", async () => {
    const { deps, plan } = await project(GOOGLE);
    expect(bucketOf(plan)?.config.signsLinks).toBe(false);
    const { plan: signs } = await design(deps, ["storage.signsLinks=true"]);
    expect(bucketOf(signs)?.config.signsLinks).toBe(true);
    const { plan: again, warnings } = await design(deps);
    expect(bucketOf(again)?.config.signsLinks).toBe(true);
    expect(warnings.join("\n")).toMatch(/12 hours/);
    const { plan: off } = await design(deps, ["storage.signsLinks=false"]);
    expect(bucketOf(off)?.config.signsLinks).toBe(false);
  });

  it("keeps the key that the user asked for, for an app with both clients", async () => {
    const { deps, plan } = await project({ ...S3, googleStorage: GOOGLE.googleStorage as never });
    expect(bucketOf(plan)?.config.s3Key).toBe(false);
    const { plan: keyed } = await design(deps, ["storage.s3Key=true"]);
    expect(bucketOf(keyed)?.config.s3Key).toBe(true);
    expect(env(keyed)).toHaveProperty("AWS_ACCESS_KEY_ID");
    const { plan: again } = await design(deps);
    expect(bucketOf(again)).toEqual(bucketOf(keyed));
    expect(env(again)).toEqual(env(keyed));
    const { plan: off } = await design(deps, ["storage.s3Key=false"]);
    expect(bucketOf(off)?.config.s3Key).toBe(false);
    // Its S3 client has the user's own keys again, as before.
    expect(env(off)).toEqual(env(plan));
    expect(bucketOf((await design(deps)).plan)?.config.s3Key).toBe(false);
  });

  const signing = (signsLinks: boolean) => ({
    ...GOOGLE,
    envVars: [variable("GCS_BUCKET")],
    googleStorage: {
      client: "@google-cloud/storage",
      presignedUploads: false,
      signsLinks,
      variables: ["GCS_BUCKET"],
    },
  });
  const found = async (deps: Project["deps"], facts: Partial<ProjectFacts>) => {
    const { architecture } = deps.paths.files;
    const before = await readArtifact("architecture", architecture);
    await writeArtifact("architecture", architecture, {
      ...before,
      facts: { ...before.facts, ...facts },
    });
  };

  // Finding 25.
  it("takes the right to sign links away once the code signs none, and says so", async () => {
    const { deps, plan } = await project(signing(true));
    expect(bucketOf(plan)?.config.signsLinks).toBe(true);
    await found(deps, signing(false));
    const { plan: next, warnings } = await design(deps);
    expect(bucketOf(next)?.config.signsLinks).toBe(false);
    expect(warnings.join("\n")).toMatch(/right to sign links.*storage\.signsLinks=true/);
    expect((await design(deps)).warnings.join("\n")).not.toMatch(/right to sign links/);
  });

  it("keeps the user's No to it, whatever the code does", async () => {
    const { deps } = await project(signing(true));
    const { plan: off } = await design(deps, ["storage.signsLinks=false"]);
    expect(bucketOf(off)?.config.signsLinks).toBe(false);
    const { plan: again } = await design(deps);
    expect(bucketOf(again)?.config.signsLinks).toBe(false);
    expect(again.target.provider === "gcp" && again.target.choices).toContain(
      "storage.signsLinks=false",
    );
  });

  it("the approval says that the app loses the right to sign links", async () => {
    const { deps, plan, engine } = await project(signing(false), { outputs });
    engine.pending = [
      {
        address: "google_service_account_iam_member.runtime_signs_links",
        type: "google_service_account_iam_member",
        name: "runtime_signs_links",
        provider: "google",
        action: "delete",
      },
    ];
    await provisionWithValues("gcp", deps, { plan, engine });
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    expect(requests.find(({ kind }) => kind === "iac-apply")?.details).toMatch(
      /takes away.*right to sign links.*storage\.signsLinks=true/,
    );
  });

  it("says what Rails needs to sign links without a key", async () => {
    const { deps } = await project({
      ...GOOGLE,
      frameworks: [{ name: "rails", path: "." }],
      googleStorage: {
        client: "google-cloud-storage",
        presignedUploads: false,
        signsLinks: true,
        variables: ["GCS_BUCKET"],
      },
    });
    expect((await design(deps)).warnings.join("\n")).toMatch(/iam: true.*config\/storage\.yml/);
  });

  it.each(["GOOGLE_APPLICATION_CREDENTIALS_JSON", "GOOGLE_CREDENTIALS"])(
    "leaves out the key in %s",
    async (name) => {
      const { deps, plan } = await project({
        ...GOOGLE,
        envVars: [variable("GCS_BUCKET"), variable(name, true)],
      });
      expect(env(plan)).not.toHaveProperty(name);
      const said = (await design(deps)).warnings.join("\n");
      expect(said).toContain(`no ${name}`);
      // Finding 26: it may be a key for something else.
      expect(said).toMatch(/service account the right.*or.*variable of another name/);
    },
  );

  it("names a key left out with the files that read it, and no public files", async () => {
    const envVars = [variable("GCS_BUCKET"), variable("GOOGLE_APPLICATION_CREDENTIALS", true)];
    const { deps } = await project({ ...GOOGLE, envVars });
    const said = (await design(deps)).warnings.join("\n");
    expect(said).toMatch(/no GOOGLE_APPLICATION_CREDENTIALS.*src\/files\.ts/);
    expect(said).toMatch(/makePublic/);
  });

  it("says that AWS's variables then have the bucket's key, for an app that uses SES too", async () => {
    const { deps } = await project(S3);
    const said = (await design(deps)).warnings.join("\n");
    expect(said).toMatch(/SES, SQS or Bedrock.*key of the bucket on Google Cloud/);
    expect(said).toMatch(/ACL/);
  });

  it("leaves an app with MinIO's client at its storage, and changes its code after a No", async () => {
    const { deps, plan } = await project({
      services: [{ kind: "s3", evidence: ["dependency:minio"] }],
      objectStorage: { client: "minio", presignedUploads: false, variables: ["MINIO_BUCKET"] },
      envVars: [
        variable("MINIO_BUCKET"),
        variable("MINIO_ROOT_PASSWORD", true),
        variable("MINIO_ROOT_USER"),
      ],
    });
    expect(bucketOf(plan)).toBeUndefined();
    await mkdir(join(deps.paths.root, "src"), { recursive: true });
    await writeFile(join(deps.paths.root, "src/files.ts"), 'import { Client } from "minio";\n');
    await answer(deps, { s3: false });
    const { plan: next } = await design(deps);
    expect(bucketOf(next)?.config).toMatchObject({ appAccess: true, s3Key: true });
    expect(storageKeyVariables(next)).toEqual({
      ids: ["AWS_ACCESS_KEY_ID", "MINIO_ROOT_USER"],
      secrets: ["AWS_SECRET_ACCESS_KEY", "MINIO_ROOT_PASSWORD"],
    });
    expect(next.codeChanges).toContainEqual(
      expect.objectContaining({ id: "storage-client-1", path: "src/files.ts" }),
    );
  });
});

const BUCKET = `opscrew-files-${"ab12".repeat(10)}`;
const ACCOUNT = "files-shop-prod-1a2b3c@shop-project.iam.gserviceaccount.com";
const outputs = {
  files: { bucket: BUCKET, since: "2026-12-25T00:00:00Z" },
  files_key_account: ACCOUNT,
  app_endpoint: "https://shop-abc.run.app",
};

/** Every text of `root`'s files and of what the run said, asked and recorded. */
async function everything(deps: Project["deps"]): Promise<string> {
  const files = await readdir(deps.paths.root, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(
    files
      .filter((one) => one.isFile())
      .map((one) => readFile(join(one.parentPath, one.name), "utf8")),
  );
  const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
  return [
    ...texts,
    deps.reporter.text(),
    JSON.stringify(requests),
    JSON.stringify(deps.audit.entries),
  ].join("\n");
}

describe("109 the key of an app with an S3 client", () => {
  const started = async (fake: ReturnType<typeof fakeFileKeys>, more = {}) => {
    const made = await project(S3, { outputs: {}, cloud: fake.cloud, ...more });
    const run = () =>
      provisionWithValues("gcp", made.deps, { plan: made.plan, engine: made.engine });
    return { ...made, run, asked: () => made.deps.approvalHandler as ScriptedApprovalHandler };
  };

  it("makes it after the approved apply, and gives its secret to Secret Manager alone", async () => {
    const fake = fakeFileKeys();
    const { run, engine, deps, asked } = await started(fake, {
      env: { AWS_ACCESS_KEY_ID: "the-terminals-own" },
    });
    const { apply } = engine;
    engine.apply = async (...args) => {
      expect(fake.done).toEqual([]);
      engine.outputs = { ...engine.outputs, ...outputs };
      return apply(...args);
    };
    await run();
    expect(fake.done).toEqual(["made GOOG1KEY0", "wrote the secret", "wrote the id"]);
    expect(Object.fromEntries(fake.store)).toMatchObject({
      AWS_ACCESS_KEY_ID: "GOOG1KEY0",
      AWS_SECRET_ACCESS_KEY: fake.secrets[0],
      AWS_ENDPOINT_URL_S3: "https://storage.googleapis.com",
      S3_ENDPOINT: "https://storage.googleapis.com",
      AWS_REGION: "auto",
      AWS_DEFAULT_REGION: "auto",
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
      AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
      S3_BUCKET: BUCKET,
    });
    const [approval] = asked().requests.slice(-1);
    expect(approval?.details).toMatch(/makes? a key.*AWS_ACCESS_KEY_ID.*AWS_SECRET_ACCESS_KEY/);
    const all = await everything(deps);
    expect(all).not.toContain(fake.secrets[0]);
    expect(all).not.toContain("opscrew.invalid");
    expect(JSON.stringify(deps.audit.entries)).toContain("GOOG1KEY0");
  });

  it("tells the user to revoke the key of the storage before it, once", async () => {
    const fake = fakeFileKeys({
      stored: { AWS_ACCESS_KEY_ID: "the-users-own", AWS_SECRET_ACCESS_KEY: "x" },
    });
    const { run, engine, deps } = await started(fake);
    const { apply } = engine;
    engine.apply = async (...args) => {
      engine.outputs = { ...engine.outputs, ...outputs };
      return apply(...args);
    };
    await run();
    const said = deps.reporter.text();
    expect(said).toMatch(/AWS_ACCESS_KEY_ID.*storage of its own.*revoke/);
    expect(said).not.toContain("the-users-own");
    await run();
    expect(deps.reporter.text().slice(said.length)).not.toMatch(/revoke/);
  });

  it("asks nothing and makes nothing once it is there", async () => {
    const fake = fakeFileKeys();
    const { run, asked, engine } = await started(fake, { outputs });
    await run();
    const before = [asked().requests.length, engine.applied, fake.done.length];
    await run();
    expect([asked().requests.length, engine.applied, fake.done.length]).toEqual(before);
  });

  it.each(["make", "store"] as const)(
    "deletes the key it can't use and makes another after a run that stopped after %s",
    async (step) => {
      const fake = fakeFileKeys();
      fake.stopAfter = step;
      const { run, asked } = await started(fake, { outputs });
      await expect(run()).rejects.toMatchObject({
        message: expect.stringMatching(/key/),
        hint: expect.stringMatching(/provision.*again/),
      });
      fake.restart();
      await run();
      expect(asked().requests.at(-1)?.details).toMatch(/GOOG1KEY0.*delete|delete.*GOOG1KEY0/);
      expect(fake.keys.map(({ id }) => id)).toEqual(["GOOG1KEY1"]);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1KEY1");
      expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe(fake.secrets[1]);
    },
  );

  it("repairs a pair of two keys that a rotation left, and says so", async () => {
    const fake = fakeFileKeys({
      keys: ["GOOG1OLD", "GOOG1NEW"],
      stored: { AWS_ACCESS_KEY_ID: "GOOG1OLD", AWS_SECRET_ACCESS_KEY: "of the new one" },
    });
    const { run, asked } = await started(fake, { outputs });
    await run();
    expect(asked().requests.at(-1)?.details).toMatch(/earlier run stopped.*new copies/);
    expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1KEY2");
    expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe(fake.secrets[0]);
    // The running copies may still have the old one.
    expect(fake.keys.map(({ id }) => id)).toEqual(["GOOG1OLD", "GOOG1KEY2"]);
  });

  describe("beside another command", () => {
    it("stops before anything is asked while another run makes the key", async () => {
      const fake = fakeFileKeys({ keys: ["GOOG1THEIRS"] });
      fake.locked = true;
      const { run, asked, engine } = await started(fake, { outputs });
      await expect(run()).rejects.toMatchObject({
        message: expect.stringMatching(/another.*01:10/i),
        hint: expect.stringMatching(/provision/),
      });
      expect(asked().requests.filter(({ kind }) => kind === "iac-apply")).toEqual([]);
      expect(engine.applied).toBe(0);
      expect(fake.keys).toHaveLength(1);
    });

    it.each([
      ["another run stored a key", ["GOOG1OLD", "GOOG1HALF"]],
      ["the other run finished the key it was making", ["GOOG1HALF"]],
    ])("leaves the keys as they are when, while it waited, %s", async (_what, keys) => {
      const fake = fakeFileKeys({
        keys,
        stored: { AWS_ACCESS_KEY_ID: "GOOG1OLD", AWS_SECRET_ACCESS_KEY: "x" },
      });
      const { run } = await started(fake, {
        outputs,
        approvalHandler: new ScriptedApprovalHandler((one) => {
          if (one.kind === "iac-apply") {
            fake.store.set("AWS_ACCESS_KEY_ID", "GOOG1HALF");
            fake.store.set("AWS_SECRET_ACCESS_KEY", "of the half");
          }
          return true;
        }),
      });
      await expect(run()).rejects.toMatchObject({
        message: expect.stringMatching(/another.*changed/i),
      });
      expect(fake.keys.map(({ id }) => id)).toEqual(keys);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1HALF");
      expect(fake.done).toEqual([]);
      // The next one finds a key that works.
      await run();
      expect(fake.keys.map(({ id }) => id)).toEqual(keys);
    });

    it("lets one of two first provisions make the key", async () => {
      const fake = fakeFileKeys();
      const { run } = await started(fake, { outputs });
      let second: unknown;
      fake.meanwhile.make = async () => {
        second = await run().catch((one: Error) => one);
      };
      await run();
      expect(String(second)).toMatch(/another/i);
      expect(fake.keys.map(({ id }) => id)).toEqual(["GOOG1KEY0"]);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1KEY0");
      expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe(fake.secrets[0]);
    });
  });

  it("replaces a key that someone deleted in the console", async () => {
    const fake = fakeFileKeys({
      stored: { AWS_ACCESS_KEY_ID: "GOOG1GONE", AWS_SECRET_ACCESS_KEY: "gone" },
    });
    const { run } = await started(fake, { outputs });
    await run();
    expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1KEY0");
  });

  it("keeps the older key of a rotation that isn't finished, and says how to finish it", async () => {
    const fake = fakeFileKeys({
      keys: ["GOOG1OLD", "GOOG1NEW"],
      stored: { AWS_ACCESS_KEY_ID: "GOOG1NEW", AWS_SECRET_ACCESS_KEY: "x" },
    });
    const { run, deps } = await started(fake, { outputs });
    await run();
    expect(fake.keys).toHaveLength(2);
    expect(deps.reporter.text()).toMatch(/GOOG1OLD.*opscrew rotate storage/);
  });

  it("changes nothing without the approval", async () => {
    const fake = fakeFileKeys({ keys: ["GOOG1LEFT"] });
    const { run } = await started(fake, {
      outputs,
      approvalHandler: new ScriptedApprovalHandler(() => false),
    });
    await expect(run()).rejects.toThrow();
    expect(fake.done).toEqual([]);
  });

  // Finding 26: the value may be the key of another service of Google's.
  it("leaves such a key in Secret Manager, without giving it to the app", async () => {
    const { deps, plan, engine } = await project(
      {
        ...GOOGLE,
        envVars: [
          variable("GCS_BUCKET"),
          variable("GCS_CREDENTIALS", true),
          variable("GOOGLE_CREDENTIALS", true),
        ],
      },
      {
        outputs,
        cloud: {
          storedSecrets: async ({ names }) =>
            names.filter((name) =>
              ["GCS_BUCKET", "GCS_CREDENTIALS", "GOOGLE_CREDENTIALS"].includes(name),
            ),
        },
      },
    );
    await provisionWithValues("gcp", deps, { plan, engine });
    const infra = await readFile(join(deps.paths.root, plan.infra.dir, "secrets.tf"), "utf8");
    expect(infra).toContain("GOOGLE_CREDENTIALS");
    expect(infra).not.toContain("GCS_CREDENTIALS");
    const workflow = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
    expect(workflow).not.toContain("GOOGLE_CREDENTIALS");
    const drift = await runGcpDrift(deps, { plan, engine, githubRepo: "acme/shop" });
    expect(drift.files.changed.filter((file) => file.endsWith("secrets.tf"))).toEqual([]);
    const said = deps.reporter.text();
    expect(said).toMatch(/GOOGLE_CREDENTIALS stays in .*Secret Manager.*another service.*revoke/);
    expect(said).toMatch(/GCS_CREDENTIALS in .*Secret Manager.*revoke.*nothing else uses/);
  });

  it("tells the user to revoke a key file that Google's client no longer needs", async () => {
    const { deps, plan, engine } = await project(
      {
        ...GOOGLE,
        envVars: [variable("GCS_BUCKET"), variable("GOOGLE_APPLICATION_CREDENTIALS", true)],
      },
      { outputs, cloud: { storedSecrets: async () => ["GOOGLE_APPLICATION_CREDENTIALS"] } },
    );
    await provisionWithValues("gcp", deps, { plan, engine });
    expect(deps.reporter.text()).toMatch(/GOOGLE_APPLICATION_CREDENTIALS.*revoke/);
  });

  it("makes none for an app with Google's own client", async () => {
    const fake = fakeFileKeys();
    const { files, app_endpoint } = outputs;
    const { deps, plan, engine, cloud } = await project(
      { ...GOOGLE, envVars: [variable("GCS_BUCKET")] },
      { outputs: { files, app_endpoint }, cloud: fake.cloud },
    );
    await provisionWithValues("gcp", deps, { plan, engine });
    expect(Object.fromEntries(fake.store)).toEqual({ GCS_BUCKET: BUCKET });
    expect(cloud.calls.some(({ method }) => method === "fileKeys")).toBe(false);
  });
});
