// Feature 123: SC-12303. With the Git host switched off, a release, a failed one, the rollback, a
// changed value and the status still work. (`rotate/server.test.ts` has the replaced credentials.)
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { expect, it } from "vitest";
import { rollback } from "../rollback";
import { generatedValuesFile } from "../shared/app-secrets";
import { deployStateReport } from "../status/deploys";
import { FakeSecretStore, releaseWorld, versionId, versionImage } from "../testing";
import { checkValueChange } from "../values";
import { writeAppValues } from "../values/record";
import { changeReleasedValues } from "../values/released";
import { releaseApp } from "./run";

it("releases, fails, goes back, changes a value and reports with the Git host switched off", async () => {
  const w = await releaseWorld();
  try {
    /** What was asked of the Git host, in whatever way. */
    const asked: string[] = [];
    const run = w.fakes.run.bind(w.fakes);
    w.fakes.run = async (command, args, options) => {
      const remote = ["fetch", "pull", "clone", "ls-remote", "push"].some((word) =>
        args.includes(word),
      );
      if (
        command === "gh" ||
        (command === "git" && remote && !args.some((a) => a.startsWith("ssh://deploy@")))
      ) {
        asked.push([command, ...args].join(" "));
        return { exitCode: 128, stdout: "", stderr: "Could not resolve host" };
      }
      return run(command, args, options);
    };
    const deps = {
      ...w.deps,
      fetch: async (url: string | URL | Request) => {
        asked.push(String(url));
        throw new TypeError("fetch failed");
      },
    };
    // The edge in front of the app is asked for its own list of addresses.
    const ofGitHost = () => asked.filter((one) => !one.startsWith("https://api.cloudflare.com/"));
    const status = async () => (await deployStateReport(deps, w.plan)).lines.join("\n");
    w.fakes.versions = [{ digit: "b", commit: w.first, subject: "The app" }];
    w.fakes.runs("b", w.first);

    // A release that fails leaves the version from before, and status says both.
    const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
    w.fakes.outcome = "1";
    await expect(releaseApp(deps)).rejects.toBeInstanceOf(OpsCrewError);
    expect(await status()).toContain(`Running: ${w.first.slice(0, 12)} "The app"`);
    expect(await status()).toContain(`The last release (${second.slice(0, 12)}) failed`);

    // The next one goes live.
    w.fakes.outcome = "0";
    expect(await releaseApp(deps)).toMatchObject({ changed: true, commit: second });
    w.fakes.versions.unshift({ digit: "c", commit: second, subject: "Show prices" });
    w.fakes.files = { commit: second, script: "5".repeat(64) };
    w.fakes.runs("c", second);
    w.fakes.facts.started = `1800000100 release ${versionId("c")}`;
    expect(await status()).toContain('"Show prices", released 2027-');
    expect(await status()).not.toContain("The last release");

    await rollback(deps, {});
    expect(w.fakes.facts.image).toBe(versionImage("b"));
    expect(await status()).toContain('"The app", put back by a rollback 2027-');

    // None of them asks the Git host anything.
    expect(ofGitHost()).toEqual([]);

    const [old, changed] = ["off-old", "off-new"].map((seed) =>
      fakeSecret("stripe-live-key", seed),
    ) as [string, string];
    const password = fakeSecret("generic-password", "off-db");
    const app = {
      DATABASE_URL: `postgres://app:${password}@db:5432/app`,
      SESSION_SECRET: password,
      STRIPE_SECRET_KEY: old,
    };
    const store = new FakeSecretStore({
      OPSCREW_APP_ENV: Object.entries(app)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    });
    await store.reach(deps);
    await writeAppValues(deps, w.plan, { app, build: {} });
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(
      generatedValuesFile(deps),
      JSON.stringify({ dbPassword: password, env: { SESSION_SECRET: password } }),
    );
    const names = { set: ["STRIPE_SECRET_KEY"], unset: [], redeploy: true };
    await changeReleasedValues(
      deps,
      w.plan,
      await checkValueChange(deps, w.plan, names),
      { STRIPE_SECRET_KEY: changed },
      { services: store.services },
    );
    expect(store.secrets?.OPSCREW_APP_ENV).toContain(changed);
    expect(await status()).toContain('"The app", started again 2027-');

    // The change looks whether the old pipeline is back, and goes on without an answer.
    expect(ofGitHost()).toEqual([expect.stringMatching(/ fetch --quiet \S+ refs\/heads\/main$/)]);
  } finally {
    await w.remove();
  }
}, 120_000);
