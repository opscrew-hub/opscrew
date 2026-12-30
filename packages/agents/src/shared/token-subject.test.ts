/**
 * Which repository a managed cloud's login trusts (issue #753): from `opscrew provision` and
 * `opscrew drift` themselves, with GitHub's answers as they come.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { OidcSubject } from "@opscrew/connector-github";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDrift } from "../drift";
import { runProvision } from "../provision/run";
import { FakeGitHub, projectRunner } from "../testing";
import { managedCloudProject, writeManagedState } from "../testing/managed-cloud";
import { type TokenSubjectInput, tokenSubjectRepo } from "./token-subject";

const WITH_IDS: OidcSubject = { immutable: true, prefix: "repo:acme@12/shop@34" };
const NEW_FORM = "repo:acme@12/shop@34:environment:prod";
const OLD_FORM = "repo:acme/shop:environment:prod";
const identity = (createdAt: string, fullName = "acme/shop") => ({
  fullName,
  id: 34,
  ownerId: 12,
  createdAt,
});

/** The app on `id`, designed, with a GitHub that says `subject` of its repository. */
async function project(id: "aws" | "azure" | "gcp", setFlags: readonly string[] = []) {
  const made = await managedCloudProject(id, {
    deployed: false,
    setFlags,
    env: {
      APP_SECRET: fakeSecret("generic-password", "subject app"),
      DATABASE_URL: "postgres://app@db.internal:5432/app",
    },
    runner: projectRunner(),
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
  return { ...made, github, services, provision, trusted };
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

describe("clouds that don't look at the subject", () => {
  it("ask GitHub nothing about it", async () => {
    const app = await project("gcp");
    app.github.subject = { ...WITH_IDS, claimKeys: ["actor"] };
    await app.provision();
    expect(app.github.subjectReads).toEqual([]);
    expect(await app.trusted()).toEqual([]);
  });
});

/** What a provision settles on, and what it warns of. */
async function settled(
  github: TokenSubjectInput["github"],
  given: Partial<TokenSubjectInput> = {},
) {
  const { deps, plan } = await managedCloudProject("aws", { deployed: false });
  const input = { plan, githubRepo: "acme/shop", again: "opscrew provision", github, ...given };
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
      saying("refused", identity("2020-01-01T00:00:00Z", "acme/store")),
    ];
    for (const github of answers) {
      const error = await settled(github).catch((thrown: unknown) => thrown);
      expect((error as OpsCrewError).message).toContain("acme/store now");
      expect((error as OpsCrewError).hint).toContain(
        "git remote set-url origin https://github.com/acme/store.git",
      );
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
    expect(repo).toBeUndefined();
    expect(warned.join()).toContain("a form OpsCrew doesn't know");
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
      expect(repo).toBeUndefined();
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
