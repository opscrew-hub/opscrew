/** `opscrew rotate storage` of an app with an S3 client on Google Cloud (feature 109). */
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ScriptedApprovalHandler } from "../testing/deps";
import { type FileKeyStep, fakeFileKeys } from "../testing/file-keys";
import { type ManagedCloudProjectOptions, managedCloudProject } from "../testing/managed-cloud";
import { cloudRotationLine, rotateCloudAppSecrets } from "./cloud";

const FACTS: Partial<ProjectFacts> = {
  services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
  objectStorage: {
    client: "@aws-sdk/client-s3",
    presignedUploads: false,
    variables: ["S3_BUCKET"],
  },
  envVars: [],
};
const outputs = {
  files: { bucket: `opscrew-files-${"ab12".repeat(10)}`, since: "2026-12-25T00:00:00Z" },
  files_key_account: "files-shop@shop-project.iam.gserviceaccount.com",
};

async function app(options: ManagedCloudProjectOptions = {}) {
  const fake = fakeFileKeys({
    keys: ["GOOG1OLD"],
    stored: { AWS_ACCESS_KEY_ID: "GOOG1OLD", AWS_SECRET_ACCESS_KEY: "old" },
  });
  const deploys: { fail?: boolean; done: string[] } = { done: [] };
  const made = await managedCloudProject("gcp", {
    outputs,
    facts: FACTS,
    ...options,
    cloud: { ...fake.cloud, ...options.cloud },
  });
  const run = { id: 7, runId: 7, htmlUrl: "https://github.com/acme/shop/actions/runs/7" };
  const github = async () => ({
    owner: "acme",
    repo: "shop",
    defaultBranch: "main",
    api: {
      dispatchWorkflow: async (
        _owner: string,
        _repo: string,
        _file: string,
        _ref: string,
        _inputs: Record<string, string>,
        accepted?: () => Promise<void>,
      ) => {
        await accepted?.();
        fake.done.push("deployed");
        deploys.done.push(fake.store.get("AWS_ACCESS_KEY_ID") ?? "");
        return { runId: 7, url: run.htmlUrl };
      },
      waitForWorkflowRun: async () => ({
        ...run,
        headSha: "c".repeat(40),
        status: "completed",
        conclusion: deploys.fail === true ? "failure" : "success",
      }),
    },
  });
  made.engine.resources = made.plan.app.env.map(
    ({ name }) => `google_secret_manager_secret.env["${name}"]`,
  );
  const waits: number[] = [];
  const rotate = (more = {}) =>
    rotateCloudAppSecrets(made.deps, made.plan, ["storage"], {
      engine: made.engine,
      github: github as never,
      sleep: async (ms: number) => void waits.push(ms),
      ...more,
    });
  return { ...made, fake, deploys, rotate, waits };
}
const ids = (fake: ReturnType<typeof fakeFileKeys>) => fake.keys.map(({ id }) => id);

describe("109 opscrew rotate storage on Google Cloud", () => {
  it("makes, stores, deploys, checks, and only then deletes the old key", async () => {
    const { rotate, fake, deploys, deps, waits } = await app();
    const { names } = await rotate();
    expect(fake.done).toEqual([
      "made GOOG1KEY1",
      "wrote the secret",
      "wrote the id",
      "deployed",
      "deleted GOOG1OLD",
    ]);
    expect(names).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
    expect(deploys.done).toEqual(["GOOG1KEY1"]);
    // Google takes up to a minute to know a new key.
    expect(waits).toContain(60_000);
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    expect(requests.at(-1)?.details).toMatch(/GOOG1OLD/);
    const said = [
      deps.reporter.text(),
      JSON.stringify(requests),
      JSON.stringify(deps.audit.entries),
    ];
    expect(said.join("\n")).not.toContain(fake.secrets[0]);
  });

  it.each<[FileKeyStep, string[]]>([
    ["make", ["GOOG1KEY2"]],
    ["store", ["GOOG1KEY2"]],
    ["stored", ["GOOG1KEY1"]],
    ["remove", ["GOOG1KEY2"]],
  ])("finishes a run that stopped after %s", async (step, left) => {
    const { rotate, fake, deploys } = await app();
    fake.stopAfter = step;
    await expect(rotate()).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew rotate storage"),
    });
    fake.restart();
    // The running app's key works all along, until another is deployed.
    if (step !== "remove") expect(ids(fake)).toContain("GOOG1OLD");
    await rotate();
    expect(ids(fake)).toEqual(left);
    expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe(left[0]);
    expect(deploys.done.at(-1)).toBe(left[0]);
  });

  const said = (deps: Awaited<ReturnType<typeof app>>["deps"]) =>
    (deps.approvalHandler as ScriptedApprovalHandler).requests
      .filter(({ kind }) => kind === "remote-exec")
      .at(-1)?.details ?? "";

  // Finding 13: the store with the secret of one key and the id of another.
  it("writes the key's id again when that write fails, without another key", async () => {
    const { rotate, fake } = await app();
    fake.failing = 2;
    await rotate();
    expect(fake.secrets).toHaveLength(1);
    expect(ids(fake)).toEqual(["GOOG1KEY1"]);
    expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1KEY1");
    expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe(fake.secrets[0]);
  });

  it("says that new copies of the app can't reach their files with half of a key", async () => {
    const { rotate, fake } = await app();
    fake.failing = 100;
    const error = await rotate().catch((one: Error & { hint?: string }) => one);
    expect(error).toMatchObject({
      message: expect.stringMatching(/new copies of the app can't reach.*files/i),
      hint: expect.stringContaining("opscrew rotate storage"),
    });
    expect(ids(fake)).toContain("GOOG1OLD");
    expect(fake.done).not.toContain("deployed");
  });

  it.each(["rotate", "a rotation that stops again"] as const)(
    "repairs a pair of two keys by itself, and says so (%s)",
    async (then) => {
      const { rotate, fake, deps } = await app();
      fake.stopAfter = "store";
      await expect(rotate()).rejects.toThrow(/new copies of the app/);
      fake.restart();
      if (then !== "rotate") {
        // The key that shows what happened stays until there is a whole pair.
        fake.stopAfter = "make";
        await expect(rotate()).rejects.toThrow();
        fake.restart();
        expect(ids(fake).length).toBeGreaterThan(2);
      }
      await rotate();
      expect(said(deps)).toMatch(/earlier run stopped.*new copies/);
      expect(ids(fake)).toHaveLength(1);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe(ids(fake)[0]);
      expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe(fake.secrets.at(-1));
    },
  );

  // Finding 12: two commands at once, on this computer or on two.
  describe("beside another command", () => {
    it("changes nothing when another run stored a key while this one waited", async () => {
      const other = { run: () => {} };
      const { rotate, fake } = await app({
        approvalHandler: new ScriptedApprovalHandler((one) => {
          if (one.kind === "remote-exec") other.run();
          return true;
        }),
      });
      other.run = () => fake.rotated("GOOG1THEIRS", ["GOOG1OLD"]);
      await expect(rotate()).rejects.toThrow(/another.*changed.*key/i);
      expect(fake.done).toEqual([]);
      expect(ids(fake)).toEqual(["GOOG1THEIRS"]);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1THEIRS");
      expect(fake.locked).toBe(false);
    });

    it("leaves the key of a run that is still making it, before anything is asked", async () => {
      const { rotate, fake, deps } = await app();
      fake.locked = true;
      fake.keys.push({ id: "GOOG1THEIRS", createdAt: "2026-12-01T00:30:00Z", active: true });
      await expect(rotate()).rejects.toMatchObject({
        message: expect.stringMatching(/another.*01:10/i),
        hint: expect.stringContaining("opscrew rotate storage"),
      });
      expect(said(deps)).toBe("");
      expect(ids(fake)).toContain("GOOG1THEIRS");
      expect(fake.locked).toBe(true);
    });

    it("lets one of two rotations through, and the app ends with a key that works", async () => {
      const { rotate, fake } = await app();
      let second: unknown;
      fake.meanwhile.make = async () => {
        second = await rotate().catch((one: Error) => one);
      };
      await rotate();
      expect(String(second)).toMatch(/another/i);
      expect(ids(fake)).toEqual(["GOOG1KEY1"]);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1KEY1");
      expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe(fake.secrets[0]);
    });

    it("doesn't store a key that was deleted while Google got to know it", async () => {
      const { rotate, fake } = await app();
      const error = await rotate({
        sleep: async () => {
          fake.keys = fake.keys.filter(({ id }) => id === "GOOG1OLD");
        },
      }).catch((one: Error) => one);
      expect(String(error)).toMatch(/another.*changed/i);
      expect(fake.store.get("AWS_ACCESS_KEY_ID")).toBe("GOOG1OLD");
      expect(fake.store.get("AWS_SECRET_ACCESS_KEY")).toBe("old");
      expect(ids(fake)).toEqual(["GOOG1OLD"]);
    });

    it("deletes nothing when the app has another key after the deploy", async () => {
      const { rotate, fake } = await app();
      fake.meanwhile.stored = async () => {
        fake.meanwhile = {};
        fake.rotated("GOOG1THEIRS");
      };
      await expect(rotate()).rejects.toThrow(/another.*changed/i);
      expect(ids(fake)).toEqual(["GOOG1OLD", "GOOG1KEY1", "GOOG1THEIRS"]);
    });

    it("stores nothing for an app that a destroy took meanwhile, nor says that its key works", async () => {
      const { rotate, fake } = await app();
      const error = await rotate({
        sleep: async () => {
          fake.destroyed = true;
          fake.keys = [];
          fake.store.clear();
        },
      }).catch((one: Error) => one);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toMatch(/still works/);
      expect([...fake.store]).toEqual([]);
    });
  });

  it("keeps the old key when the deploy fails, and only deploys again the next time", async () => {
    const { rotate, fake, deploys } = await app();
    deploys.fail = true;
    await expect(rotate()).rejects.toThrow(/did not succeed/);
    expect(ids(fake)).toEqual(["GOOG1OLD", "GOOG1KEY1"]);
    deploys.fail = false;
    await rotate();
    expect(ids(fake)).toEqual(["GOOG1KEY1"]);
    expect(fake.secrets).toHaveLength(1);
  });

  it("keeps the old key while the app isn't healthy", async () => {
    const { rotate, fake } = await app({
      cloud: {
        readStatus: async () => ({
          healthy: false,
          region: "europe-west1",
          accountId: "account-1",
          compute: { kind: "cloud-run", status: "CONDITION_FAILED" },
          services: [],
          alarms: [],
        }),
      },
    });
    await expect(rotate()).rejects.toMatchObject({
      message: expect.stringMatching(/GOOG1OLD.*still works/),
    });
    expect(ids(fake)).toContain("GOOG1OLD");
  });

  it("changes nothing without the approval, or without GitHub to deploy with", async () => {
    const refused = await app({
      approvalHandler: new ScriptedApprovalHandler((one) => one.kind !== "remote-exec"),
    });
    await expect(refused.rotate()).rejects.toThrow();
    const alone = await app();
    await expect(alone.rotate({ github: undefined })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing was changed"),
    });
    expect([...refused.fake.done, ...alone.fake.done]).toEqual([]);
  });

  it("says that an app without such a key has none, and lists the one of an app that has", async () => {
    const { deps, plan, engine } = await managedCloudProject("aws", { facts: FACTS });
    await expect(rotateCloudAppSecrets(deps, plan, ["storage"], { engine })).rejects.toMatchObject({
      message: expect.stringContaining("Nothing was changed"),
    });
    expect(cloudRotationLine((await app()).plan, "")).toContain("opscrew rotate storage");
  });
});
