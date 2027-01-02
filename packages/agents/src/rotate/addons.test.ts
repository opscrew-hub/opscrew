// Feature 025 (T2511): `opscrew rotate recovery-key`, which took over `opscrew secrets rotate`.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitPlatformClient } from "@opscrew/contracts";
import { ageKeyKind, exists, findExecutable, generateAgeIdentity } from "@opscrew/core";
import { gitPlatform } from "@opscrew/git-platforms";
import { DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { FakeSops } from "../secrets/__fixtures__/fake-sops";
import {
  provisionedFiles,
  recoveryWorld,
  writeLocal,
  writeRepositoryFiles,
} from "../secrets/__fixtures__/world";
import { refreshRecoveryCopy } from "../secrets/copy";
import { COPY_PATH } from "../secrets/files";
import { SOPS_CONFIG_PATH } from "../secrets/store";
import { gitClient } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createProject,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testKubernetesPlan,
  testPlan,
} from "../testing";
import { publishRotatedKey, type RotatedKeyRepository } from "./addons";
import { credentialsRecordFile } from "./record";

/**
 * A git project with its first recovery copy (with `backup`, if given) committed on main, and
 * approvals `answer` gives.
 */
async function rotatable(answer: (kind: string) => boolean = () => true, backup?: string) {
  const project = await createProject();
  const sops = new FakeSops();
  const approvalHandler = new ScriptedApprovalHandler((request) => answer(request.kind));
  const world = await recoveryWorld({
    root: project.root,
    sops,
    runner: sops.runner(projectRunner()),
    approvalHandler,
  });
  await writeLocal(world.deps, provisionedFiles());
  const first = await refreshRecoveryCopy(
    world.deps,
    { app: { name: "shop" } },
    {
      repositoryPrivate: async () => true,
      keyOut: async () => join(world.keys, "first.txt"),
      ...(backup !== undefined ? { backup: async () => backup } : {}),
    },
  );
  if (!first.changed) throw new Error("expected the first copy");
  await writeRepositoryFiles(project.root, first.repositoryFiles);
  await project.git(project.root, "add", "opscrew", ".gitattributes");
  await project.git(project.root, "commit", "-m", "copy");
  const github = { api: new FakeGitHub(), owner: "acme", repo: "shop", defaultBranch: "main" };
  return { ...world, project, github, approvalHandler, git: gitClient(world.deps) };
}

describe.skipIf(findExecutable("git") === undefined)("publishRotatedKey", () => {
  it("commits the copy on the deploy branch and opens its own pull request", async () => {
    const r = await rotatable();
    const keyOut = join(r.keys, "new.txt");
    const result = await publishRotatedKey(r.deps, {
      git: r.git,
      repository: r.github,
      plan: testPlan(),
      keyOut,
      backup: null,
    });
    expect(result).toMatchObject({ branch: "opscrew/deploy-setup", pushed: true });
    expect(result.handover.path).toBe(keyOut);
    const [pull] = r.github.api.pulls;
    expect(pull?.title).toBe("Rotate the recovery copy's key");
    expect(pull?.body).toContain(`\`${COPY_PATH}\`: the copy, encrypted again to the new key.`);
    expect(pull?.body).toContain("The backup key is dropped.");
    expect(pull?.body).toContain("Older commits of opscrew/secrets.sops.json can still be opened");
    const log = await r.project.git(
      r.project.root,
      "log",
      "-1",
      "--format=%s",
      "opscrew/deploy-setup",
    );
    expect(log).toBe("chore(opscrew): rotate the recovery copy's key for shop");
    const committed = await r.project.git(
      r.project.root,
      "show",
      `opscrew/deploy-setup:${SOPS_CONFIG_PATH}`,
    );
    const identity = (await readFile(keyOut, "utf8")).split("\n")[2] as string;
    expect(committed).toContain("age1");
    expect(JSON.stringify([result, r.github.api.pulls, r.approvalHandler.requests])).not.toContain(
      identity,
    );
    // The rotation is recorded, committed with the copy, and the copy holds its generation, so
    // another computer's provision asks for a restore with the new key first.
    const record = await readArtifact("credentials", credentialsRecordFile(r.deps.paths));
    expect(record.environments.prod?.["recovery-key"]).toMatchObject({ generation: 2 });
    expect(pull?.body).toContain(
      "- `opscrew/credentials.yaml`: when the key was rotated (no value).",
    );
    const recordCommitted = await r.project.git(
      r.project.root,
      "show",
      "opscrew/deploy-setup:opscrew/credentials.yaml",
    );
    expect(recordCommitted).toContain("recovery-key:");
    const generated = JSON.parse(await readFile(generatedValuesFile(r.deps), "utf8"));
    expect(generated.generations).toEqual({ "recovery-key": 2 });
  });

  it("says that a cluster's snapshots go to the old key until the next provision", async () => {
    const r = await rotatable();
    const plan = DeployPlanSchema.parse({
      ...testKubernetesPlan({ database: { sizeGb: 10 } }),
      snapshots: { offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" } },
    });
    const { message } = await publishRotatedKey(r.deps, {
      git: r.git,
      repository: r.github,
      plan,
      keyOut: join(r.keys, "new.txt"),
    });
    expect(message).toContain("in your cluster still go to the old key");
    expect(message).toContain("run `opscrew provision`, which gives the cluster the new one");
    expect(message).toContain("Keep the old key");
  });

  it("says when to replace the key GitHub holds, also when it can't be read", async () => {
    for (const [stored, readable] of [
      [true, true],
      [false, false],
      [false, true],
    ]) {
      const r = await rotatable();
      if (stored) r.github.api.secrets.set("OPSCREW_RECOVERY_KEY", "a stored key");
      if (!readable) {
        r.github.api.actionsSecretExists = async () => Promise.reject(new Error("no rights"));
      }
      const keyOut = join(r.keys, "new.txt");
      const { message } = await publishRotatedKey(r.deps, {
        git: r.git,
        repository: r.github,
        plan: testPlan(),
        keyOut,
      });
      if (stored || !readable) {
        expect(message).toContain("OPSCREW_RECOVERY_KEY on GitHub holds the old key");
        expect(message).toContain("leave it until the pull request is merged");
        expect(message).toContain(`replace it with the key in ${keyOut}`);
      } else expect(message).not.toContain("OPSCREW_RECOVERY_KEY");
    }
  });

  it("leaves the record and the generations as they were when no new key was made", async () => {
    const r = await rotatable();
    const generated = await readFile(generatedValuesFile(r.deps), "utf8");
    // A key is never written over a file, so this run makes none.
    const keyOut = join(r.keys, "taken.txt");
    await writeFile(keyOut, "the user's own file\n");
    const error = await publishRotatedKey(r.deps, {
      git: r.git,
      repository: r.github,
      plan: testPlan(),
      keyOut,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(await exists(credentialsRecordFile(r.deps.paths))).toBe(false);
    expect(await readFile(generatedValuesFile(r.deps), "utf8")).toBe(generated);
    expect(r.github.api.pulls).toEqual([]);
  });

  it("a backup of the other kind than the new key: refused, the record and the generations as they were (078)", async () => {
    // The backup is of the kind core makes by default; the new key is asked of the other kind.
    const backup = generateAgeIdentity().recipient;
    const r = await rotatable(undefined, backup);
    r.deps.agePostQuantum = ageKeyKind(backup) === "legacy";
    const generated = await readFile(generatedValuesFile(r.deps), "utf8");
    const keyOut = join(r.keys, "new.txt");
    const error = await publishRotatedKey(r.deps, {
      git: r.git,
      repository: r.github,
      plan: testPlan(),
      keyOut,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("only as strong as the legacy key"),
    });
    expect(await exists(credentialsRecordFile(r.deps.paths))).toBe(false);
    expect(await readFile(generatedValuesFile(r.deps), "utf8")).toBe(generated);
    expect(await exists(keyOut)).toBe(false);
    expect(r.github.api.pulls).toEqual([]);
  });

  it("without an approved push keeps the commit local and says how to finish", async () => {
    const r = await rotatable((kind) => kind !== "git-push");
    const result = await publishRotatedKey(r.deps, {
      git: r.git,
      repository: r.github,
      plan: testPlan(),
      keyOut: join(r.keys, "new.txt"),
    });
    expect(result.pushed).toBe(false);
    expect(r.github.api.pulls).toEqual([]);
    expect(r.deps.reporter.lines.map((m) => m.message).join("\n")).toContain(
      "Not pushed. The commit stays on the local branch opscrew/deploy-setup; push it yourself and open a pull request into main.",
    );
  });
});

describe.skipIf(findExecutable("git") === undefined)("publishRotatedKey off GitHub", () => {
  const HOSTS = [
    ["gitlab", "merge request"],
    ["forgejo", "pull request"],
    ["gitea", "pull request"],
    ["azure-devops", "pull request"],
    ["bitbucket", "pull request"],
  ] as const;

  /** The project's repository on `id`, whose client records the change requests it opens. */
  function repositoryOn(id: (typeof HOSTS)[number][0], overrides: Record<string, unknown> = {}) {
    const opened: { title: string; body: string; head: string; base: string }[] = [];
    const written: string[] = [];
    const client = {
      getRepo: async () => ({ private: true, defaultBranch: "main" }),
      secretExists: async () => false,
      setSecret: async (_remote: unknown, name: string) => {
        written.push(name);
      },
      findOpenChangeRequest: async () => undefined,
      createChangeRequest: async (_remote: unknown, input: (typeof opened)[number]) => {
        opened.push(input);
        return { ...input, number: 7, url: "https://git.example.com/acme/shop/7" };
      },
      ...overrides,
    } as unknown as GitPlatformClient;
    const repository: RotatedKeyRepository = {
      platform: gitPlatform(id),
      remote: { host: "git.example.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
      client,
      defaultBranch: "main",
      containerImage: "registry.example.com/acme/shop",
    };
    return { repository, opened, written };
  }

  it.each(HOSTS)("proposes the copy on %s in a %s, behind its approvals", async (id, noun) => {
    const r = await rotatable();
    const { repository, opened, written } = repositoryOn(id);
    const keyOut = join(r.keys, "new.txt");
    const result = await publishRotatedKey(r.deps, {
      git: r.git,
      repository,
      plan: testPlan(),
      keyOut,
    });
    expect(result).toMatchObject({
      branch: "opscrew/deploy-setup",
      pushed: true,
      prUrl: "https://git.example.com/acme/shop/7",
      noun,
    });
    expect(opened).toEqual([
      expect.objectContaining({
        title: "Rotate the recovery copy's key",
        head: "opscrew/deploy-setup",
        base: "main",
      }),
    ]);
    expect(opened[0]?.body).toContain(`This ${noun} moves the encrypted recovery copy`);
    expect(result.message).toContain(`Merge the ${noun} with ${COPY_PATH}`);
    expect(result.message).not.toContain("OPSCREW_RECOVERY_KEY");
    expect(r.approvalHandler.requests.map((request) => request.kind)).toEqual(
      expect.arrayContaining(["git-push", "pull-request"]),
    );
    expect(written).toEqual([]);
    const identity = (await readFile(keyOut, "utf8")).split("\n")[2] as string;
    expect(JSON.stringify([result, opened, r.approvalHandler.requests])).not.toContain(identity);
  });

  it.each(HOSTS)(
    "leaves the key stored on %s, which opens the copy until the merge, and says when to replace it",
    async (id, noun) => {
      for (const secretExists of [
        async () => true,
        // Not readable: the user is told all the same.
        async () => Promise.reject(new Error("no rights")),
      ]) {
        const r = await rotatable();
        const { repository, written } = repositoryOn(id, { secretExists });
        const keyOut = join(r.keys, "new.txt");
        const result = await publishRotatedKey(r.deps, {
          git: r.git,
          repository,
          plan: testPlan(),
          keyOut,
        });
        expect(result.message).toContain(`leave it until the ${noun} is merged`);
        expect(result.message).toContain(`replace it with the key in ${keyOut}`);
        expect(written).toEqual([]);
      }
    },
  );

  it("keeps both keys usable when the push fails: the new one is in its file, the old one opens main's copy", async () => {
    const r = await rotatable();
    const { repository, opened } = repositoryOn("bitbucket");
    const before = await r.project.git(r.project.root, "show", `main:${COPY_PATH}`);
    await r.project.git(
      r.project.root,
      "remote",
      "set-url",
      "--push",
      "origin",
      join(r.keys, "missing.git"),
    );
    const keyOut = join(r.keys, "new.txt");
    await expect(
      publishRotatedKey(r.deps, { git: r.git, repository, plan: testPlan(), keyOut }),
    ).rejects.toThrow();
    expect(await exists(keyOut)).toBe(true);
    expect(opened).toEqual([]);
    expect(await r.project.git(r.project.root, "show", `main:${COPY_PATH}`)).toBe(before);
    const said = r.deps.reporter.text();
    expect(said).toContain(`The new key is in ${keyOut}, but no pull request`);
    expect(said).toContain("Keep the old key");
    expect(said).toContain("push the branch if it isn't there yet");
  });

  it("says the same when the merge request can't be opened", async () => {
    const r = await rotatable();
    const refusal = new Error("GitLab refused it");
    const { repository } = repositoryOn("gitlab", {
      createChangeRequest: async () => {
        throw refusal;
      },
    });
    const keyOut = join(r.keys, "new.txt");
    await expect(
      publishRotatedKey(r.deps, { git: r.git, repository, plan: testPlan(), keyOut }),
    ).rejects.toThrow("GitLab refused it");
    expect(r.deps.reporter.text()).toContain(
      "no merge request with the new copy is open on GitLab",
    );
  });
});
