import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatform, gitPlatformWording } from "@opscrew/git-platforms";
import { DASHBOARD_ENVIRONMENT } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { checkBitbucketRun } from "./bitbucket-run";

const STEP_TOKEN = fakeSecret("bitbucket-token", "step");
const ENV = {
  OPSCREW_ACTIONS_RUN: "1",
  BITBUCKET_PIPELINE_UUID: "{00000000-0000-4000-8000-000000000001}",
  BITBUCKET_REPO_FULL_NAME: "acme/shop",
  BITBUCKET_REPO_IS_PRIVATE: "true",
  BITBUCKET_BUILD_NUMBER: "12",
  BITBUCKET_OAUTH_TOKEN: STEP_TOKEN,
};

/** Runs the check with Bitbucket's `answer`: a body, a status to refuse with, or an error. */
async function check(
  answer: object | number | Error,
  env: Record<string, string | undefined> = {},
) {
  const asked: { url: string; authorization: string | null }[] = [];
  const fetch: FetchLike = async (input, init) => {
    asked.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    if (answer instanceof Error) throw answer;
    if (typeof answer === "number") return new Response("{}", { status: answer });
    return new Response(
      JSON.stringify({ uuid: ENV.BITBUCKET_PIPELINE_UUID, build_number: 12, ...answer }),
    );
  };
  const note = checkBitbucketRun(
    { env: { ...ENV, ...env }, fetch, redactor: new Redactor(), version: "9.9.9" },
    ["HCLOUD_TOKEN", "CLOUDFLARE_API_TOKEN"],
  );
  return { note: await note, asked };
}

const variables = (...names: string[]) => ({
  variables: names.map((key) => ({ key, value: `value-of-${key}` })),
});

describe("a dashboard job in a Bitbucket pipeline (#638)", () => {
  it("goes on with the job's own inputs, asking with the step's token", async () => {
    const { note, asked } = await check(variables("OP", "OPSCREW_RUN_HASH"), {
      BITBUCKET_TOKEN: fakeSecret("bitbucket-token", "stored"),
    });
    expect(note).toBeUndefined();
    expect(asked).toEqual([
      {
        url: "https://api.bitbucket.org/2.0/repositories/acme/shop/pipelines/12",
        authorization: `Bearer ${STEP_TOKEN}`,
      },
    ]);
    expect((await check(variables())).note).toBeUndefined();
  });

  it("stops a run with its own value for a stored secret, naming no value", async () => {
    for (const name of [
      "HCLOUD_TOKEN",
      "OPSCREW_RECOVERY_KEY",
      "OPSCREW_STATE_PASSPHRASE",
      "OPSCREW_STORAGE_SECRET_ACCESS_KEY",
      "OPSCREW_REGISTRY_TOKEN",
      "OPSCREW_DATA_KEY",
      "OPSCREW_SECRETS_KEY",
      "OPSCREW_ACTIONS_RUN",
      "OPSCREW_RUNTIME",
      "OPSCREW_RUN_ID",
      "OPSCREW_A_LATER_ONE",
      "BITBUCKET_OAUTH_TOKEN",
      "NODE_OPTIONS",
      "NODE_EXTRA_CA_CERTS",
      "npm_config_registry",
      "NPM_CONFIG_REGISTRY",
      "LD_PRELOAD",
      "BASH_ENV",
      "GODEBUG",
      "GIT_SSH_COMMAND",
      "DOCKER_HOST",
      "XDG_CONFIG_HOME",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "EXPERIMENTAL_BUILDKIT_SOURCE_POLICY",
      "TF_CLI_ARGS",
      "https_proxy",
      "PATH",
    ]) {
      const error = await check(variables("OP", name)).then(
        () => undefined,
        (e: unknown) => e as { code: string; message: string; hint: string },
      );
      expect(error, name).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: `This run was started with its own value for ${name}. Nothing was changed.`,
        hint: expect.stringContaining("Start it again without it"),
      });
      expect(JSON.stringify([error?.message, error?.hint])).not.toContain("value-of");
    }
    await expect(check(variables("HCLOUD_TOKEN", "CLOUDFLARE_API_TOKEN"))).rejects.toMatchObject({
      message: expect.stringContaining("CLOUDFLARE_API_TOKEN and HCLOUD_TOKEN"),
    });
  });

  it("checks a run that turns the job's flag off, in the dashboard's environment", async () => {
    for (const flag of ["0", undefined]) {
      const env = {
        OPSCREW_ACTIONS_RUN: flag,
        BITBUCKET_DEPLOYMENT_ENVIRONMENT: DASHBOARD_ENVIRONMENT,
      };
      await expect(check(variables("HCLOUD_TOKEN"), env)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
      });
    }
  });

  it("doesn't take another run's answer for its own", async () => {
    const other = { uuid: "{00000000-0000-4000-8000-000000000002}", ...variables() };
    expect((await check(other)).note).toContain("Bitbucket's answer is about another run");
  });

  it("goes on and says so when Bitbucket doesn't tell", async () => {
    const start = "OpsCrew couldn't check whether this run was started with its own values";
    for (const answer of [{}, 403, 500, new Error(`no route, ${STEP_TOKEN}`)]) {
      const { note } = await check(answer);
      expect(note).toContain(start);
      expect(note).not.toContain(STEP_TOKEN);
    }
    const none = await check({}, { BITBUCKET_OAUTH_TOKEN: undefined });
    expect(none.note).toContain("the step has no BITBUCKET_OAUTH_TOKEN");
    expect(none.asked).toEqual([]);
    expect((await check({}, { BITBUCKET_BUILD_NUMBER: undefined })).note).toContain(start);
    expect((await check({}, { BITBUCKET_REPO_FULL_NAME: "shop" })).note).toContain(start);
  });

  it("refuses a repository that isn't private, before it asks anything", async () => {
    for (const value of ["false", "", undefined]) {
      await expect(check(1, { BITBUCKET_REPO_IS_PRIVATE: value })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("isn't private"),
      });
    }
  });

  it("does nothing outside such a job", async () => {
    for (const env of [
      { OPSCREW_ACTIONS_RUN: undefined },
      { OPSCREW_ACTIONS_RUN: "0", BITBUCKET_DEPLOYMENT_ENVIRONMENT: "opscrew-production" },
      { BITBUCKET_PIPELINE_UUID: undefined },
    ]) {
      const { note, asked } = await check(500, { ...env, BITBUCKET_REPO_IS_PRIVATE: "false" });
      expect(note).toBeUndefined();
      expect(asked).toEqual([]);
    }
  });

  it("lets a run bring only names that OpsCrew's own code never reads", async () => {
    const read = new Set<string>();
    for (const name of ["agents", "cli", "core", "iac-templates"]) {
      const src = fileURLToPath(new URL(`../../../${name}/src/`, import.meta.url));
      for (const file of await readdir(src, { recursive: true })) {
        if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
        const text = await readFile(path.join(src, file), "utf8");
        for (const [found] of text.matchAll(/OPSCREW_RUN_[A-Z0-9_]*/g)) read.add(found);
      }
    }
    // The check's own prefix, and the id the deploy's start script gets, which a run may not bring.
    expect([...read].sort()).toEqual(["OPSCREW_RUN_", "OPSCREW_RUN_ID"]);
  });

  it("takes its secrets from the environment the dashboard's pipelines may name", () => {
    const shared = gitPlatformWording(gitPlatform("bitbucket")).sharedSecrets;
    expect(shared?.environment).toBe(DASHBOARD_ENVIRONMENT);
  });
});
