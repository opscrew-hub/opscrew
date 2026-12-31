/**
 * Which repository a managed cloud's login trusts (issue #753): from `opscrew provision` and
 * `opscrew drift` themselves, with GitHub's answers as they come.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OidcSubject } from "@opscrew/connector-github";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { cloudFacts } from "../clouds/facts";
import { BY_SUBJECT } from "../clouds/repo-trust";
import { runDrift } from "../drift";
import { runProvision } from "../provision/run";
import { FakeGitHub, projectRunner, ScriptedApprovalHandler, ScriptedRunner } from "../testing";
import { managedCloudProject, writeManagedState } from "../testing/managed-cloud";
import { subjectChangeText, type TokenSubjectInput, tokenSubjectRepo } from "./token-subject";

const WITH_IDS: OidcSubject = { immutable: true, prefix: "repo:acme@12/shop@34" };
const NEW_FORM = "repo:acme@12/shop@34:environment:prod";
const OLD_FORM = "repo:acme/shop:environment:prod";
const OLDER = "2020-01-01T00:00:00Z";
const identity = (createdAt: string, fullName = "acme/shop", id = 34, ownerId = 12) => ({
  fullName,
  id,
  ownerId,
  createdAt,
});

/** The infrastructure plan's entry for the login, which trusted `before` and now `after`. */
function loginChange(id: "aws" | "azure", before: string, after: string) {
  const issuer = "token.actions.githubusercontent.com";
  const policy = (subject: string) => ({
    assume_role_policy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: "sts:AssumeRoleWithWebIdentity",
          Principal: { Federated: `arn:aws:iam::000000000000:oidc-provider/${issuer}` },
          Condition: {
            StringEquals: { [`${issuer}:aud`]: "sts.amazonaws.com", [`${issuer}:sub`]: subject },
          },
        },
      ],
    }),
  });
  const credential = (subject: string) => ({
    issuer: `https://${issuer}`,
    audience: ["api://AzureADTokenExchange"],
    subject,
  });
  const values = id === "aws" ? policy : credential;
  const type = id === "aws" ? "aws_iam_role" : "azurerm_federated_identity_credential";
  const address = `${type}.github`;
  const change = { actions: ["update"], before: values(before), after: values(after) };
  return {
    pending: { address, type, name: "github", provider: id, action: "update" as const },
    json: { address, type, name: "github", change },
  };
}

/** The app on `id`, designed, with a GitHub that says `subject` of its repository. */
async function project(id: "aws" | "azure" | "gcp", setFlags: readonly string[] = []) {
  const real = projectRunner();
  const origin: { url?: string } = {};
  const runner = new ScriptedRunner(async (command, args, options) =>
    origin.url !== undefined && args.includes("get-url")
      ? { exitCode: 0, stdout: `${origin.url}\n`, stderr: "" }
      : real.run(command, args, options),
  );
  const approvalHandler = new ScriptedApprovalHandler();
  const made = await managedCloudProject(id, {
    approvalHandler,
    deployed: false,
    setFlags,
    env: {
      APP_SECRET: fakeSecret("generic-password", "subject app"),
      DATABASE_URL: "postgres://app@db.internal:5432/app",
    },
    runner,
  });
  const { deps, engine, plan } = made;
  const github = new FakeGitHub();
  const services = { engine: async () => engine, github };
  const provision = async (options: { planOnly?: boolean; github?: FakeGitHub | null } = {}) => {
    await runProvision(deps, {
      push: false,
      secrets: false,
      ...(options.planOnly ? { planOnly: true } : {}),
      services: {
        ...services,
        ...("github" in options ? { github: options.github ?? null } : {}),
        askEnv: async () => ({ value: "value" }),
        tcpConnect: async () => true,
        sleep: async () => undefined,
      },
    });
    await writeManagedState(deps, plan);
  };
  /** The subjects in the infrastructure files. */
  const trusted = async () => {
    const dir = join(deps.paths.root, plan.infra.dir);
    const names = await readdir(dir).catch(() => []);
    const texts = await Promise.all(
      names.filter((name) => name.endsWith(".tf")).map((name) => readFile(join(dir, name), "utf8")),
    );
    return texts.flatMap((text) => text.match(/repo:[^"\s]+/g) ?? []);
  };
  return { ...made, approvalHandler, github, origin, services, provision, trusted };
}

describe.each(["aws", "azure"] as const)("the login of the deploys on %s", (id) => {
  it("trusts exactly the subject GitHub gives the repository's tokens", async () => {
    const app = await project(id);
    app.github.subject = WITH_IDS;
    await app.provision();
    expect(app.github.subjectReads).toEqual(["acme/shop"]);
    expect(await app.trusted()).toEqual([NEW_FORM]);
    // The comparison finds nothing, also on a computer without GitHub.
    for (const github of [app.github, null]) {
      const report = await runDrift(app.deps, { services: { ...app.services, github } });
      expect(report.files).toEqual({ changed: [], created: [] });
    }
  });

  it("keeps the older form for a repository that has it", async () => {
    const app = await project(id);
    await app.provision();
    expect(await app.trusted()).toEqual([OLD_FORM]);
  });

  it("corrects a login made with the older form, which drift names", async () => {
    const app = await project(id);
    await app.provision();
    app.github.subject = WITH_IDS;
    const file = `${app.plan.infra.dir}/${id === "aws" ? "iam-oidc.tf" : "iam.tf"}`;
    const report = await runDrift(app.deps, { services: app.services });
    expect(report.files.changed).toEqual([file]);
    expect(await app.trusted()).toEqual([OLD_FORM]);
    await app.provision();
    expect(await app.trusted()).toEqual([NEW_FORM]);
  });

  it("says in each approval and plan-only run which subject the plan replaces", async () => {
    const app = await project(id);
    app.github.subject = WITH_IDS;
    // The files have the new subject after the first run; the cloud has it after an apply.
    const { pending, json } = loginChange(id, OLD_FORM, NEW_FORM);
    app.engine.pending = [pending];
    app.engine.pendingJson = [json];
    const words = `${OLD_FORM} until now, ${NEW_FORM} from then on`;
    const warned: string[] = [];
    app.deps.reporter.warn = (text: string) => {
      warned.push(text);
    };
    for (let run = 0; run < 2; run += 1) {
      warned.length = 0;
      await app.provision({ planOnly: true });
      expect(warned.filter((text) => text.includes(words))).toHaveLength(1);
    }
    await app.provision();
    const asked = app.approvalHandler.requests.filter(({ kind }) => kind === "iac-apply");
    expect(asked[0]?.details).toContain(words);
  });

  it("isn't handed to another repository that has the name now", async () => {
    const app = await project(id);
    app.github.subject = WITH_IDS;
    await app.provision();
    const planned = app.engine.planned.length;
    app.github.subject = { immutable: true, prefix: "repo:acme@99/shop@77" };
    const error = await app.provision().catch((thrown: unknown) => thrown);
    expect((error as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((error as OpsCrewError).message).toContain("another repository now than the one");
    expect((error as OpsCrewError).hint).toContain(
      `delete ${app.plan.infra.dir}/${id === "aws" ? "iam-oidc.tf" : "iam.tf"}`,
    );
    expect((error as OpsCrewError).hint).toContain("If acme/shop is your own copy of it");
    expect(app.engine.planned).toHaveLength(planned);
    expect(await app.trusted()).toEqual([NEW_FORM]);
  });

  it.each([
    [
      "a renamed repository",
      { immutable: true, prefix: "repo:acme@12/store@34" },
      "acme/store now",
    ],
    [
      "another repository",
      { immutable: true, prefix: "repo:acme@99/shop@77" },
      "another repository",
    ],
    ["a format of its own", { ...WITH_IDS, claimKeys: ["repo", "actor"] }, "repo and actor"],
  ])("compares with what it trusts, and warns, for %s", async (_name, subject, words) => {
    const app = await project(id);
    app.github.subject = WITH_IDS;
    await app.provision();
    app.github.subject = subject;
    const warned: string[] = [];
    app.deps.reporter.warn = (text: string) => {
      warned.push(text);
    };
    const report = await runDrift(app.deps, { services: app.services });
    expect(report.files).toEqual({ changed: [], created: [] });
    expect(warned).toContainEqual(expect.stringContaining(words));
  });

  it("stops before anything is made when the tokens have a format of their own", async () => {
    const app = await project(id);
    app.github.subject = { ...WITH_IDS, claimKeys: ["repo", "job_workflow_ref"] };
    for (const planOnly of [true, false]) {
      const error = await app.provision({ planOnly }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(OpsCrewError);
      expect((error as OpsCrewError).message).toContain("repo and job_workflow_ref");
      expect((error as OpsCrewError).message).toContain("Nothing was changed");
      expect((error as OpsCrewError).hint).toContain("use_default=true");
    }
    expect(app.engine.planned).toEqual([]);
    expect(await app.trusted()).toEqual([]);
  });
});

describe.each(["aws", "azure", "gcp"] as const)("a provision on %s", (id) => {
  it("notices that origin names another repository", async () => {
    const app = await project(id);
    app.origin.url = "git@github.com:me/shop.git";
    await expect(app.provision({ planOnly: true })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("origin is me/shop"),
      hint: expect.stringMatching(
        /^If this repository is acme\/shop now, point origin at it\. If origin is right, run `opscrew analyze`\. Then run /,
      ),
    });
    expect(app.engine.planned).toEqual([]);
    expect(app.github.subjectReads).toEqual([]);
  });

  it.each(["https://github.com/Acme/Shop.git", "https://git.example.com/me/shop.git"])(
    "goes on with origin at %s",
    async (url) => {
      const app = await project(id);
      app.origin.url = url;
      await app.provision({ planOnly: true });
      expect(app.engine.planned).not.toEqual([]);
    },
  );
});

describe("a plan's change of the subject", () => {
  it("is nothing for a new login, a removed one, or the same one", () => {
    const { json } = loginChange("azure", OLD_FORM, OLD_FORM);
    const { before, after } = json.change;
    for (const change of [
      { before, after },
      { before: null, after },
      { before, after: null },
    ]) {
      expect(
        subjectChangeText({ resource_changes: [{ ...json, change }] }, BY_SUBJECT),
      ).toBeUndefined();
    }
    for (const plan of [undefined, {}, { resource_changes: [null, {}] }]) {
      expect(subjectChangeText(plan, BY_SUBJECT)).toBeUndefined();
    }
  });

  it("is seen when one login is removed and another made", () => {
    const { json } = loginChange("aws", OLD_FORM, NEW_FORM);
    const { before, after } = json.change;
    const all = [{ change: { before, after: null } }, { change: { before: null, after } }];
    expect(subjectChangeText({ resource_changes: all }, BY_SUBJECT)).toContain(NEW_FORM);
  });

  it("never shows a part of a longer text", () => {
    const text = (subject: string) => ({ user_data: `run ${subject};TOKEN=not-for-the-line` });
    const plan = {
      resource_changes: [{ change: { before: text(OLD_FORM), after: text(NEW_FORM) } }],
    };
    expect(subjectChangeText(plan, BY_SUBJECT)).toBeUndefined();
  });
});

/** Google's sign-in condition, for the repository `name` with `id`, or without one. */
const condition = (id?: number, name = "acme/shop") =>
  `assertion.repository == '${name}'${id === undefined ? "" : ` && assertion.repository_id == '${id}'`} && assertion.environment == 'prod'`;

/** The infrastructure plan's entry for Google's sign-in, which had `before` and now has `after`. */
function conditionChange(before: string, after: string) {
  const type = "google_iam_workload_identity_pool_provider";
  const values = (text: string) => ({
    oidc: [{ issuer_uri: "https://token.actions.githubusercontent.com" }],
    attribute_condition: text,
  });
  const at = { address: `${type}.github`, type, name: "github" };
  const change = { actions: ["update"], before: values(before), after: values(after) };
  return {
    pending: { ...at, provider: "gcp", action: "update" as const },
    json: { ...at, change },
  };
}

describe("the login of the deploys on gcp", () => {
  /** The app on Google Cloud, whose repository has the id 34, with what was warned. */
  async function google() {
    const app = await project("gcp");
    app.github.identity = identity(OLDER);
    const warned: string[] = [];
    app.deps.reporter.warn = (text: string) => {
      warned.push(text);
    };
    const file = `${app.plan.infra.dir}/iam.tf`;
    const conditions = async () => {
      const text = await readFile(join(app.deps.paths.root, file), "utf8").catch(() => "");
      return [...text.matchAll(/attribute_condition\s*= "([^"]*)"/g)].map(([, one]) => one);
    };
    return { ...app, warned, file, conditions };
  }

  it("trusts the repository's own id, whatever subject its tokens have", async () => {
    const app = await google();
    // A subject format of its own changes nothing: the claims beside it stay.
    app.github.subject = { ...WITH_IDS, claimKeys: ["actor"] };
    await app.provision();
    expect(app.github.subjectReads).toEqual([]);
    expect(await app.conditions()).toEqual([condition(34)]);
    // The comparison finds nothing, also on a computer without GitHub, and so does a provision.
    for (const github of [app.github, null]) {
      const report = await runDrift(app.deps, { services: { ...app.services, github } });
      expect(report.files).toEqual({ changed: [], created: [] });
    }
    await app.provision({ github: null });
    expect(await app.conditions()).toEqual([condition(34)]);
    expect(app.warned.filter((text) => text.includes("ID"))).toEqual([]);
  });

  it("trusts the name alone without GitHub, says how to fix it, and adds the id then", async () => {
    const app = await google();
    await app.provision({ github: null });
    expect(await app.conditions()).toEqual([condition()]);
    expect(app.warned).toContainEqual(
      expect.stringMatching(
        /couldn't read the ID of acme\/shop.*name and the environment only\. Set a GitHub token that can push to acme\/shop .*provision/,
      ),
    );
    const report = await runDrift(app.deps, { services: app.services });
    expect(report.files.changed).toEqual([app.file]);
    await app.provision();
    expect(await app.conditions()).toEqual([condition(34)]);
  });

  it("goes on with a token that can only read, and adds the id with one that can push", async () => {
    const app = await google();
    await app.provision({ github: null });
    app.github.canPush = false;
    app.warned.length = 0;
    const report = await runDrift(app.deps, { services: app.services });
    expect(report.files).toEqual({ changed: [], created: [] });
    expect(app.warned.filter((text) => /can't confirm|\bID\b/.test(text))).toEqual([]);
    await app.provision();
    expect(await app.conditions()).toEqual([condition()]);
    expect(app.warned).toContainEqual(
      expect.stringMatching(/checks the ID of acme\/shop on GitHub as well once .* can push to/),
    );
    app.github.canPush = true;
    await app.provision();
    expect(await app.conditions()).toEqual([condition(34)]);
  });

  it("says in the approval and in a plan-only run that the id is checked from then on", async () => {
    const app = await google();
    const { pending, json } = conditionChange(condition(), condition(34));
    app.engine.pending = [pending];
    app.engine.pendingJson = [json];
    const words = "also checked for the ID of acme/shop on GitHub (34). Its deploys go on working.";
    await app.provision({ planOnly: true });
    expect(app.warned.filter((text) => text.includes(words))).toHaveLength(1);
    await app.provision();
    const asked = app.approvalHandler.requests.filter(({ kind }) => kind === "iac-apply");
    expect(asked[0]?.details).toContain(words);
    expect(asked[0]?.allowDestroy).not.toBe(true);
  });

  it("isn't handed to another repository that has the name now, and drift says so", async () => {
    const app = await google();
    await app.provision();
    const planned = app.engine.planned.length;
    app.github.identity = identity(OLDER, "acme/shop", 77, 99);
    await expect(app.provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "is another repository now than the one Google Cloud trusts (acme/shop (ID 34))",
      ),
      hint: expect.stringContaining(`delete ${app.file}`),
    });
    expect(app.engine.planned).toHaveLength(planned);
    const report = await runDrift(app.deps, { services: app.services });
    expect(report.files).toEqual({ changed: [], created: [] });
    expect(app.warned).toContainEqual(expect.stringContaining("another repository now"));
    expect(await app.conditions()).toEqual([condition(34)]);
  });

  it("stops for a renamed repository with what to run", async () => {
    const app = await google();
    await app.provision();
    app.github.identity = identity(OLDER, "acme/store");
    await expect(app.provision()).rejects.toMatchObject({
      message: expect.stringContaining("calls this repository acme/store now"),
      hint: expect.stringMatching(/^Point origin at acme\/store and run `opscrew analyze`/),
    });
    expect(await app.conditions()).toEqual([condition(34)]);
  });
});

describe("the repository that Google trusts", () => {
  const google = { cloud: "gcp" } as const;

  it("follows the user's own repository to a new owner and name", async () => {
    const given = { ...google, trusts: "acme/shop@34", githubRepo: "globex/store" };
    const moved = saying("refused", identity(OLDER, "Globex/Store", 34, 56));
    expect(await settled(moved, given)).toEqual({ repo: "Globex/Store@34", warned: [] });
    for (const github of [null, saying("refused")]) {
      await expect(settled(github, given)).rejects.toMatchObject({
        message: expect.stringContaining("trust acme/shop, and this repository is globex/store"),
      });
    }
  });

  it("is only one the token can push to, unless the files have it already", async () => {
    const readOnly = saying("refused", identity(OLDER));
    readOnly.canPush = false;
    // A first provision, and one after the name changed.
    for (const trusts of [{}, { trusts: "acme/store" }]) {
      await expect(settled(readOnly, { ...google, ...trusts })).rejects.toMatchObject({
        message: expect.stringContaining("may only read it, or GitHub doesn't report"),
      });
    }
    for (const trusts of ["acme/shop", "Acme/Shop"]) {
      const { repo, warned } = await settled(readOnly, { ...google, trusts });
      expect(repo).toBe(trusts);
      expect(warned).toEqual([
        expect.stringContaining("a GitHub token that can push to acme/shop"),
      ]);
    }
    const known = { ...google, trusts: "acme/shop@34" };
    expect((await settled(readOnly, known)).repo).toBe("acme/shop@34");
  });

  it("is never taken from an answer that isn't one", async () => {
    for (const name of ["acme/x' || true", "acme@12/shop@34", ""]) {
      const { repo, warned } = await settled(saying("refused", identity(OLDER, name)), google);
      expect(repo).toBe("acme/shop");
      expect(warned).toEqual([expect.stringContaining("a form OpsCrew doesn't know")]);
    }
  });

  it("is named in the approval when it changes", () => {
    const trust = cloudFacts("gcp").repoTrust({ provider: "gcp" } as never);
    const text = (before: string, after: string) =>
      subjectChangeText({ resource_changes: [conditionChange(before, after).json] }, trust);
    expect(text(condition(34), condition(34))).toBeUndefined();
    expect(text(condition(34), condition(34, "acme/store"))).toContain(
      "acme/shop (ID 34) until now, acme/store (ID 34) from then on",
    );
    expect(text(condition(34), condition(77))).toContain(
      "acme/shop (ID 34) until now, acme/shop (ID 77) from then on",
    );
    expect(text(`x ${condition()}`, condition(34))).toBeUndefined();
  });
});

/** What a provision settles on, and what it warns of. */
async function settled(
  github: TokenSubjectInput["github"],
  given: Partial<TokenSubjectInput> & {
    readonly cloud?: "aws" | "gcp";
    readonly trusts?: string;
  } = {},
) {
  const { trusts, cloud = "aws", ...rest } = given;
  const { deps, plan } = await managedCloudProject(cloud, { deployed: false });
  if (trusts !== undefined) {
    const dir = join(deps.paths.root, plan.infra.dir);
    await mkdir(dir, { recursive: true });
    const [name, id] = trusts.split("@");
    const text =
      cloud === "aws"
        ? `values = ["repo:${trusts}:environment:prod"]`
        : `attribute_condition = "${condition(id === undefined ? id : Number(id), name)}"`;
    await writeFile(join(dir, cloud === "aws" ? "iam-oidc.tf" : "iam.tf"), `${text}\n`);
  }
  const input = { plan, githubRepo: "acme/shop", again: "opscrew provision", github, ...rest };
  const warned: string[] = [];
  deps.reporter.warn = (text: string) => {
    warned.push(text);
  };
  const repo = await tokenSubjectRepo(deps, input);
  return { repo, warned };
}

const saying = (subject: OidcSubject | "refused", of?: ReturnType<typeof identity>): FakeGitHub => {
  const github = new FakeGitHub();
  github.subject = subject;
  github.identity = of;
  return github;
};

describe("the repository in the subject", () => {
  it("is written as GitHub writes it", async () => {
    expect(await settled(saying({ immutable: false, prefix: "repo:Acme/Shop" }))).toEqual({
      repo: "Acme/Shop",
      warned: [],
    });
    // The claims that GitHub's default has, named by hand.
    const named = { ...WITH_IDS, claimKeys: ["repo", "context"] };
    expect((await settled(saying(named))).repo).toBe("acme@12/shop@34");
  });

  it("is never another repository's: a renamed one stops with what to run", async () => {
    const answers = [
      saying({ immutable: true, prefix: "repo:acme@12/store@34" }),
      saying("refused", identity(OLDER, "acme/store")),
    ];
    for (const github of answers) {
      const error = await settled(github).catch((thrown: unknown) => thrown);
      expect((error as OpsCrewError).message).toContain("acme/store now");
      expect((error as OpsCrewError).hint).toContain("Point origin at acme/store and run");
      expect((error as OpsCrewError).hint).not.toContain("https://");
    }
  });

  it.each([
    "repo:acme@*/shop@34",
    "repo:acme@12/shop",
    "repo:acme@12/shop@34x",
    'repo:acme@12/shop@34"\n}',
    "repo:acme@12/shop@34:environment:*",
    "repo:*",
    "repo:acme/shop",
    "",
  ])("never comes from an answer that isn't one: %j", async (prefix) => {
    const { repo, warned } = await settled(saying({ immutable: true, prefix }));
    expect(repo).toBe("acme/shop");
    expect(warned.join()).toContain("a form OpsCrew doesn't know");
  });

  it("is never another one's that took the name, however GitHub tells", async () => {
    const answers = [
      saying({ immutable: true, prefix: "repo:acme@99/shop@77" }),
      saying("refused", identity(OLDER, "acme/shop", 77, 99)),
      // The older form says no id: the repository itself does.
      saying({ immutable: false, prefix: "repo:acme/shop" }, identity(OLDER, "acme/shop", 77, 99)),
    ];
    for (const github of answers) {
      await expect(settled(github, { trusts: "acme@12/shop@34" })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("than the one AWS trusts"),
      });
    }
  });

  it("follows the user's own repository to a new owner and name", async () => {
    const trusts = "acme@12/shop@34";
    const githubRepo = "globex/store";
    const moved = { immutable: true, prefix: "repo:globex@56/store@34" };
    const after = { repo: "globex@56/store@34", warned: [] };
    expect(await settled(saying(moved), { trusts, githubRepo })).toEqual(after);
    const unread = saying("refused", identity(OLDER, githubRepo, 34, 56));
    expect((await settled(unread, { trusts, githubRepo })).repo).toBe(after.repo);
    // Nobody says whether it is the same one, also when GitHub's answer has no ids.
    const older = saying({ immutable: false, prefix: `repo:${githubRepo}` });
    for (const github of [null, saying("refused"), older]) {
      await expect(settled(github, { trusts, githubRepo })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("trust acme/shop, and this repository is globex/store"),
        hint: expect.stringContaining("Set a GitHub token that can read globex/store"),
      });
    }
  });

  it("is only one the token can push to, until ids are trusted", async () => {
    const readOnly = (subject: OidcSubject | "refused") => {
      const github = saying(subject, identity("2026-08-01T00:00:00Z"));
      github.canPush = false;
      return github;
    };
    for (const subject of [WITH_IDS, "refused"] as const) {
      for (const given of [{}, { trusts: "acme/shop" }]) {
        await expect(settled(readOnly(subject), given)).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining("may only read it, or GitHub doesn't report"),
        });
      }
    }
    // Nothing would change: the files and GitHub agree on the older form.
    const same = readOnly({ immutable: false, prefix: "repo:acme/shop" });
    const unchanged = { repo: "acme/shop", warned: [] };
    expect(await settled(same, { trusts: "acme/shop" })).toEqual(unchanged);
    const known = { trusts: "acme@12/shop@34" };
    expect((await settled(readOnly(WITH_IDS), known)).repo).toBe("acme@12/shop@34");
  });

  it("isn't taken from the subject when GitHub doesn't say whose repository it is", async () => {
    const github = saying(WITH_IDS);
    github.getRepo = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "GitHub refused to read acme/shop.");
    };
    const { repo, warned } = await settled(github);
    expect(repo).toBe("acme/shop");
    expect(warned).toEqual([expect.stringContaining("GitHub refused to read acme/shop")]);
    // The older form, without the repository's id, doesn't replace trusted ids.
    const older = saying({ immutable: false, prefix: "repo:acme/shop" });
    const kept = await settled(older, { trusts: "acme@12/shop@34" });
    expect(kept.repo).toBe("acme@12/shop@34");
    expect(kept.warned).toEqual([expect.stringContaining("which repository has the name now")]);
  });

  it("keeps the case of the letters that the files have, then GitHub's", async () => {
    const said = saying("refused", identity(OLDER, "Acme/Shop"));
    expect((await settled(said, { trusts: "ACME/shop" })).repo).toBe("ACME/shop");
    expect((await settled(null, { trusts: "Acme/Shop" })).repo).toBe("Acme/Shop");
    expect((await settled(said)).repo).toBe("Acme/Shop");
  });

  it("never puts a name in a command that isn't a repository's", async () => {
    const { repo, warned } = await settled(saying("refused", identity(OLDER, "acme/x`; id #")));
    expect(repo).toBe("acme/shop");
    expect(warned.join()).not.toContain("id #");
  });

  it("is worked out from the repository's age and ids when GitHub doesn't show it", async () => {
    const { repo, warned } = await settled(saying("refused", identity("2026-07-15T00:00:00Z")));
    expect(repo).toBe("acme@12/shop@34");
    expect(warned).toEqual([expect.stringContaining("trust acme@12/shop@34")]);
    expect(warned[0]).toContain("Actions: Read");
  });

  it("is the older form, said out loud, when nothing tells", async () => {
    const old = await settled(saying("refused", identity("2026-07-14T23:59:59Z")));
    const offline = new FakeGitHub();
    const down = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "Could not reach GitHub to read it.");
    };
    offline.oidcSubject = down;
    offline.getRepo = down;
    for (const { repo, warned } of [old, await settled(offline), await settled(null)]) {
      expect(repo).toBe("acme/shop");
      expect(warned).toEqual([expect.stringContaining("trust acme/shop, without the numbers")]);
      expect(warned[0]).toContain("opscrew provision");
    }
  });

  it("isn't asked for where no login is bound to it", async () => {
    const github = saying(WITH_IDS);
    const { plan } = await managedCloudProject("aws", {
      deployed: false,
      setFlags: ["compute.service=ec2-compose"],
    });
    const gitlab = { ...plan, cicd: { ...plan.cicd, provider: "gitlab-ci" } } as DeployPlan;
    const cases = [{ plan }, { plan: gitlab }, { githubRepo: undefined }];
    for (const given of cases) {
      expect(await settled(github, given)).toEqual({ repo: undefined, warned: [] });
    }
    expect(github.subjectReads).toEqual([]);
  });
});

describe("a provision without GitHub", () => {
  it("goes on trusting what the provision before settled", async () => {
    const app = await project("aws");
    app.github.subject = WITH_IDS;
    await app.provision();
    await app.provision({ github: null });
    expect(await app.trusted()).toEqual([NEW_FORM]);
  });
});
