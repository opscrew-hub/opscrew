import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ageKeyKind,
  agePostQuantumAvailable,
  ageRecipientOf,
  generateAgeIdentity,
  isAgeRecipient,
  projectHomeFolderId,
  resolveProjectPaths,
  sha256Hex,
  shortAgeRecipient,
} from "@opscrew/core";
import type { RenderedFile } from "@opscrew/iac-templates";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { appPaths } from "../apps/list";
import type { PhaseDeps } from "../context";
import { environmentPaths } from "../environments/paths";
import { ScriptedApprovalHandler, testPlan } from "../testing";
import { FAKE_SOPS, type FakeSops } from "./__fixtures__/fake-sops";
import {
  exposed,
  provisionedFiles,
  readLocal,
  recoveryWorld,
  setFolder,
  VALUES,
  writeLocal,
  writeRepositoryFiles,
} from "./__fixtures__/world";
import {
  legacyKeyWarning,
  oldCommitsNote,
  type RefreshRecoveryResult,
  recoveryStatus,
  recoveryStatusLines,
  refreshRecoveryCopy,
  rotateRecoveryKey,
} from "./copy";
import { copyPath, isCopyPath, localPath, readLocalFiles } from "./files";
import { restoreRecoveryCopy } from "./restore";
import { readRecord, SOPS_CONFIG_PATH, setRecoveryFolder, writeRecord } from "./store";

/** Forces what core's post-quantum probe answers to the code under test; unset, its real answer. */
const probe = vi.hoisted(() => ({ forced: undefined as boolean | undefined }));
vi.mock("@opscrew/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@opscrew/core")>();
  return {
    ...core,
    agePostQuantumAvailable: () => probe.forced ?? core.agePostQuantumAvailable(),
  };
});

const PLAN = { app: { name: "shop" } } as const;
const POSIX = process.platform !== "win32";

/** The changed result, failing the test otherwise. */
function changed(result: RefreshRecoveryResult) {
  if (!result.changed) throw new Error(`expected a change, got ${JSON.stringify(result)}`);
  return result;
}

async function failure(
  promise: Promise<unknown>,
): Promise<{ code: string; message: string; hint?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; hint?: string };
  }
  throw new Error("expected a failure");
}

/** The plaintext sops got on stdin for its `n`th encrypt. */
function encrypted(sops: FakeSops, n = 0): Record<string, string> {
  const call = sops.calls.filter((c) => c.args[0] === "encrypt")[n];
  return (JSON.parse(call?.input ?? "{}") as { files: Record<string, string> }).files;
}

/**
 * A provisioned project whose first copy is made (key written, files in the repository), with a
 * legacy key on every Node.js: the kind tests below make their own copies.
 */
async function withFirstCopy(options: { backup?: string; folder?: boolean } = {}) {
  const world = await recoveryWorld();
  world.deps.agePostQuantum = false;
  await writeLocal(world.deps, provisionedFiles());
  if (options.folder === true) await setFolder(world.deps, join(world.keys, "copies"));
  const keyFile = join(world.keys, "age-key.txt");
  const result = changed(
    await refreshRecoveryCopy(world.deps, PLAN, {
      repositoryPrivate: async () => true,
      keyOut: async () => keyFile,
      ...(options.backup !== undefined ? { backup: async () => options.backup } : {}),
    }),
  );
  await writeRepositoryFiles(world.root, result.repositoryFiles);
  const identity = (await readFile(keyFile, "utf8")).split("\n")[2] as string;
  return { ...world, keyFile, identity, first: result };
}

describe("the copy's files", () => {
  it("are exactly plan.md's list, under home/ and state/, and a missing file is absent", async () => {
    const { deps } = await recoveryWorld();
    const every: Record<string, string> = {
      ...provisionedFiles(),
      "home/known_hosts": "203.0.113.10 ssh-ed25519 FAKE-HOST-KEY\n",
      "home/deploy_secrets.json": '{"host":"203.0.113.10"}\n',
      "home/portainer-env.key": "RkFLRS12YWx1ZS1rZXktZm9yLXRlc3RzLW9ubHktMDA=\n",
      "home/portainer-webhook": "00000000-0000-4000-8000-000000000000\n",
      "home/portainer_password": "FAKE-portainer-password\n",
      "home/check_key": "FAKE-check-key\n",
      "home/beszel_secrets.json": '{"password":"FAKE-beszel-password"}\n',
      "home/gitea_secrets.json":
        '{"secretKey":"0000000000000000000000000000000000000000000000000000000000000000"}\n',
      "home/grafana_cloud_token": "FAKE-grafana-cloud-token\n",
      "state/tfstate/storage.tfstate": '{"version":4}\n',
      "state/cloudflare.json": "{}\n",
    };
    await writeLocal(deps, {
      ...every,
      // Not OpsCrew's to copy: phase outcomes, history, saved plans, backups and anything else.
      "state/state.json": '{"schemaVersion":1,"phases":{}}\n',
      "home/costs.jsonl": "{}\n",
      "state/approvals.jsonl": "{}\n",
      "state/plans/plan-1.json": "{}\n",
      "state/tfstate/prod.tfstate.backup": "{}\n",
      "state/scan.json": "{}\n",
    });
    const files = await readLocalFiles(deps.paths, deps.redactor);
    expect(Object.keys(files).sort()).toEqual(Object.keys(every).sort());
    expect(files["state/tfstate/prod.tfstate"]).toBe(every["state/tfstate/prod.tfstate"]);
    // The check's key and the add-ons' secrets are copied from where OpsCrew keeps them.
    const { checkKey, beszelSecrets, giteaSecrets, grafanaCloudToken } = deps.paths.files;
    expect([
      localPath(deps.paths, "home/check_key"),
      localPath(deps.paths, "home/beszel_secrets.json"),
      localPath(deps.paths, "home/gitea_secrets.json"),
      localPath(deps.paths, "home/grafana_cloud_token"),
    ]).toEqual([checkKey, beszelSecrets, giteaSecrets, grafanaCloudToken]);

    await rm(join(deps.paths.projectHomeDir, "known_hosts"));
    expect(Object.keys(await readLocalFiles(deps.paths, deps.redactor))).not.toContain(
      "home/known_hosts",
    );
  });

  it("accept only the list's paths: no other name, no .., no absolute path", () => {
    for (const path of [
      "home/generated_values.json",
      "home/portainer_password",
      "home/check_key",
      "home/beszel_secrets.json",
      "home/gitea_secrets.json",
      "home/grafana_cloud_token",
      "state/server.json",
      "state/cloudflare.json",
      "state/tfstate/prod.tfstate",
    ]) {
      expect(isCopyPath(path)).toBe(true);
    }
    for (const path of [
      "state/state.json",
      "home/../deploy_key",
      "home/other",
      "home/sub/deploy_key",
      "state/plans/plan-1.json",
      "state/tfstate/../../x.tfstate",
      "state/tfstate/a/b.tfstate",
      "state/tfstate/prod.tfstate.backup",
      "state\\server.json",
      "/etc/passwd",
      "C:/Users/x/deploy_key",
      "opscrew/plan.yaml",
    ]) {
      expect(isCopyPath(path)).toBe(false);
    }
  });

  it("backs up and restores home/gitea_secrets.json at mode 0600 and registers its secrets with the redactor", async () => {
    const { deps, sops, identity, root } = await withFirstCopy();
    const giteaPayload = JSON.stringify({
      adminPassword: "FAKE-gitea-admin-password-00000001",
      secretKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      webhookSecret: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      appApiToken: "FAKE-gitea-bot-token-000000000001",
    });
    await writeLocal(deps, { "home/gitea_secrets.json": `${giteaPayload}\n` });

    const refreshed = changed(
      await refreshRecoveryCopy(deps, PLAN, { repositoryPrivate: async () => true }),
    );
    await writeRepositoryFiles(root, refreshed.repositoryFiles);
    expect(encrypted(sops, 1)["home/gitea_secrets.json"]).toBe(`${giteaPayload}\n`);
    expect(deps.redactor.redact("FAKE-gitea-admin-password-00000001")).not.toContain(
      "FAKE-gitea-admin-password-00000001",
    );
    expect(deps.redactor.redact("FAKE-gitea-bot-token-000000000001")).not.toContain(
      "FAKE-gitea-bot-token-000000000001",
    );

    // Simulate a fresh machine: remove local gitea_secrets.json and restore from encrypted copy.
    await rm(deps.paths.files.giteaSecrets);
    const restored = await restoreRecoveryCopy(deps, { identity });
    expect(restored.restored).toContain("home/gitea_secrets.json");
    expect(await readFile(deps.paths.files.giteaSecrets, "utf8")).toBe(`${giteaPayload}\n`);
    if (POSIX) {
      expect((await stat(deps.paths.files.giteaSecrets)).mode & 0o777).toBe(0o600);
    }
  });
});

describe("refreshRecoveryCopy", () => {
  it("the first time writes the key once (0600) to the named file and returns the copy, .sops.yaml and .gitattributes", async () => {
    const backup = legacyKey().recipient;
    const { deps, sops, keyFile, identity, first, root } = await withFirstCopy({
      backup,
      folder: true,
    });

    expect(first.firstKey).toEqual({ path: keyFile });
    const keyText = await readFile(keyFile, "utf8");
    expect(keyText).toMatch(/^# created: 2026-10-11T12:00:00.000Z\n# public key: age1/);
    const recipient = ageRecipientOf(identity);
    expect(keyText).toContain(`# public key: ${recipient}\n`);
    if (POSIX) expect((await stat(keyFile)).mode & 0o777).toBe(0o600);

    expect(first.repositoryFiles.map((file) => file.path)).toEqual([
      "opscrew/secrets.sops.json",
      "opscrew/.sops.yaml",
      ".gitattributes",
    ]);
    const config = parse(await readFile(join(root, "opscrew/.sops.yaml"), "utf8"));
    expect(config).toEqual({
      creation_rules: [{ path_regex: "secrets\\.sops\\.json$", age: `${recipient},${backup}` }],
    });
    expect(await readFile(join(root, ".gitattributes"), "utf8")).toBe(
      "opscrew/secrets.sops.json text eol=lf\nopscrew/.sops.yaml text eol=lf\n",
    );

    // The plaintext went only on stdin, to the two recipients.
    expect(sops.calls).toHaveLength(1);
    const [call] = sops.calls;
    expect(call?.args.slice(-2)).toEqual(["--age", `${recipient},${backup}`]);
    expect(encrypted(sops)).toEqual(provisionedFiles());
    expect(JSON.stringify(call?.args)).not.toContain(VALUES.db);

    // The folder copy is the repository's copy, written at once.
    const copy = await readFile(join(root, "opscrew/secrets.sops.json"), "utf8");
    expect(first.folderCopy).toBe(join(dirname(keyFile), "copies", "shop.sops.json"));
    expect(await readFile(first.folderCopy as string, "utf8")).toBe(copy);

    // The record holds hashes, times and the public keys only.
    const record = JSON.parse(await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"));
    const hashes = Object.fromEntries(
      Object.entries(provisionedFiles()).map(([path, text]) => [path, sha256Hex(text)]),
    );
    expect(record).toEqual({
      hashes,
      folderHashes: hashes,
      copySha256: sha256Hex(copy),
      copiedAt: "2026-10-11T12:00:00.000Z",
      repositoryCopyAt: "2026-10-11T12:00:00.000Z",
      recipients: [recipient, backup],
      namesKeys: true,
    });

    // The key and the files' contents are nowhere but in the key file and on stdin.
    const shown = `${await exposed(deps, first)}\n${first.repositoryFiles.map((f) => f.content).join("\n")}`;
    for (const secret of [
      identity,
      ...Object.values(provisionedFiles()),
      ...Object.values(VALUES),
    ]) {
      expect(shown).not.toContain(secret.trim());
    }
    expect(deps.redactor.redact(`key ${identity}`)).not.toContain(identity);
  });

  it("compares hashes: nothing changed, nothing encrypted; a changed file goes to .sops.yaml's recipients without a key", async () => {
    const { deps, sops, identity, root } = await withFirstCopy();
    let asked = 0;
    const options = {
      keyOut: async () => {
        asked++;
        return "/never";
      },
    };
    expect(await refreshRecoveryCopy(deps, PLAN, options)).toEqual({ changed: false });
    expect(sops.calls).toHaveLength(1);

    await writeLocal(deps, { "state/tfstate/prod.tfstate": '{"version":4,"serial":4}\n' });
    const next = changed(await refreshRecoveryCopy(deps, PLAN, options));
    expect(asked).toBe(0);
    expect(next.firstKey).toBeUndefined();
    expect(next.repositoryFiles.map((file) => file.path)).toEqual(["opscrew/secrets.sops.json"]);
    expect(sops.calls[1]?.args.slice(-2)).toEqual(["--age", ageRecipientOf(identity)]);
    expect(encrypted(sops, 1)["state/tfstate/prod.tfstate"]).toBe('{"version":4,"serial":4}\n');
    // No identity reaches sops when it encrypts.
    expect(sops.calls.every((call) => call.env?.SOPS_AGE_KEY === undefined)).toBe(true);

    await writeRepositoryFiles(root, next.repositoryFiles);
    expect(await refreshRecoveryCopy(deps, PLAN, options)).toEqual({ changed: false });
  });

  it("refuses a key file inside the repository or OpsCrew's folder, a relative one, an existing one, and a backup that is not a recipient", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "opscrew-recovery-home-"));
    const { deps, keys, sops } = await recoveryWorld({ home: elsewhere });
    await writeLocal(deps, provisionedFiles());
    const existing = join(keys, "taken.txt");
    await writeFile(existing, "mine\n");
    const cases: [string, string | undefined, RegExp][] = [
      [join(deps.paths.root, "age-key.txt"), undefined, /inside the repository/],
      // A folder whose name starts with two dots is still inside the repository.
      [join(deps.paths.root, "..keys", "age-key.txt"), undefined, /inside the repository/],
      [join(deps.paths.homeDir, "age-key.txt"), undefined, /inside OpsCrew's folder/],
      ["age-key.txt", undefined, /needs a full path/],
      [existing, undefined, /^A file already exists at .*Nothing was written\.$/],
      [join(keys, "new.txt"), "age1-not-a-recipient", /not an age recipient/],
    ];
    for (const [file, backup, message] of cases) {
      const error = await failure(
        refreshRecoveryCopy(deps, PLAN, {
          repositoryPrivate: async () => true,
          keyOut: async () => file,
          ...(backup !== undefined ? { backup: async () => backup } : {}),
        }),
      );
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toMatch(message);
    }
    expect(await readFile(existing, "utf8")).toBe("mine\n");
    await expect(stat(join(deps.paths.stateDir, "recovery.json"))).rejects.toThrow();
    await expect(stat(join(keys, "new.txt"))).rejects.toThrow();
    // Every refusal comes before anything is encrypted.
    expect(sops.calls).toEqual([]);
  });

  it("an existing key file with a folder set: refused up front, the folder copy and the record as they were", async () => {
    const { deps, keys, sops } = await recoveryWorld();
    await writeLocal(deps, provisionedFiles());
    await setFolder(deps, join(keys, "copies"));
    const existing = join(keys, "taken.txt");
    await writeFile(existing, "mine\n");
    const error = await failure(
      refreshRecoveryCopy(deps, PLAN, {
        repositoryPrivate: async () => true,
        keyOut: async () => existing,
      }),
    );
    expect(error.message).toMatch(/^A file already exists at /);
    expect(sops.calls).toEqual([]);
    await expect(stat(join(keys, "copies", "shop.sops.json"))).rejects.toThrow();
    await expect(stat(join(deps.paths.stateDir, "recovery.json"))).rejects.toThrow();
    expect(await readFile(existing, "utf8")).toBe("mine\n");
  });

  it("a run without a key never asks the public-repository question", async () => {
    const handler = new ScriptedApprovalHandler(() => true);
    const { deps } = await recoveryWorld({ interactive: true, approvalHandler: handler });
    await writeLocal(deps, provisionedFiles());
    const result = await refreshRecoveryCopy(deps, PLAN, { repositoryPrivate: async () => false });
    expect(result).toEqual({
      changed: false,
      warning: expect.stringContaining("needs a file to write your new age key to"),
    });
    expect(handler.requests).toEqual([]);
  });

  it("without a file for the key makes no key and no copy, and says how to name one", async () => {
    const { deps, sops } = await recoveryWorld();
    await writeLocal(deps, provisionedFiles());
    const result = await refreshRecoveryCopy(deps, PLAN, { repositoryPrivate: async () => true });
    expect(result).toEqual({
      changed: false,
      warning: expect.stringContaining("needs a file to write your new age key to"),
    });
    expect(sops.calls).toEqual([]);
    await expect(stat(join(deps.paths.stateDir, "recovery.json"))).rejects.toThrow();
  });

  it("the user's own key: the first copy is encrypted to it, with no key file, and says to which (FR-1412)", async () => {
    const { deps, keys, sops } = await recoveryWorld();
    await writeLocal(deps, provisionedFiles());
    const mine = generateAgeIdentity();
    const backup = generateAgeIdentity().recipient;
    let asked = 0;
    const result = changed(
      await refreshRecoveryCopy(deps, PLAN, {
        repositoryPrivate: async () => true,
        recipient: async () => ` ${mine.recipient}\n`,
        keyOut: async () => {
          asked++;
          return join(keys, "age-key.txt");
        },
        backup: async () => backup,
      }),
    );
    expect(result.recipient).toBe(mine.recipient);
    expect(result.firstKey).toBeUndefined();
    expect(asked).toBe(0);
    await expect(stat(join(keys, "age-key.txt"))).rejects.toThrow();
    expect(sops.calls[0]?.args.slice(-2)).toEqual(["--age", `${mine.recipient},${backup}`]);
    const rule = result.repositoryFiles.find((file) => file.path === "opscrew/.sops.yaml");
    expect(parse(rule?.content ?? "").creation_rules[0].age).toBe(`${mine.recipient},${backup}`);

    const wrong = await recoveryWorld();
    await writeLocal(wrong.deps, provisionedFiles());
    const error = await failure(
      refreshRecoveryCopy(wrong.deps, PLAN, {
        repositoryPrivate: async () => true,
        recipient: async () => mine.identity,
      }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe("The age key is not an age recipient.");
    expect(error.message + (error.hint ?? "")).not.toContain(mine.identity);
    expect(wrong.sops.calls).toEqual([]);
  });

  it("stops when the repository's copy is not the one this computer wrote (FR-1417)", async () => {
    const { deps, root, sops } = await withFirstCopy();
    await writeFile(
      join(root, "opscrew/secrets.sops.json"),
      '{"files":{},"sops":{"mac":"other"}}\n',
    );
    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    const error = await failure(refreshRecoveryCopy(deps, PLAN));
    expect(error.code).toBe("SECRETS_COPY_CHANGED_ELSEWHERE");
    expect(error.message).toContain("another computer or checkout updated it");
    expect(error.hint).toContain("opscrew secrets restore");
    expect(sops.calls).toHaveLength(1);

    // A fresh clone with a copy and nothing restored: the same stop.
    const fresh = await recoveryWorld();
    await writeRepositoryFiles(fresh.root, [
      { path: "opscrew/secrets.sops.json", content: "{}\n", kind: "doc" },
    ]);
    await writeLocal(fresh.deps, provisionedFiles());
    const unknown = await failure(refreshRecoveryCopy(fresh.deps, PLAN));
    expect(unknown.code).toBe("SECRETS_COPY_CHANGED_ELSEWHERE");
    // Nothing says who wrote it, so the message doesn't either.
    expect(unknown.message).toContain("this checkout has no record of writing or restoring it");
    expect(unknown.message).not.toContain("updated it");
  });

  it("without sops: a warning, the local files as they were, nothing recorded or written (FR-1416)", async () => {
    const fetches: string[] = [];
    const { deps, keys } = await recoveryWorld({
      env: { OPSCREW_SOPS_BIN: undefined },
      fetch: async (input) => {
        fetches.push(String(input));
        throw new Error("network is down");
      },
    });
    await writeLocal(deps, provisionedFiles());
    const result = await refreshRecoveryCopy(deps, PLAN, {
      repositoryPrivate: async () => true,
      keyOut: async () => join(keys, "age-key.txt"),
    });
    expect(result.changed).toBe(false);
    expect(result.warning).toMatch(
      /^OpsCrew could not get sops, which encrypts the recovery copy of this app's secrets, so the copy was not updated; the secrets on this computer stay as they are\. Could not download sops 3\.13\.3 from https:\/\/github\.com\/getsops\/sops\/releases\//,
    );
    expect(result.warning).toContain("OPSCREW_SOPS_BIN");
    expect(fetches).toHaveLength(1);
    expect(await readLocal(deps, Object.keys(provisionedFiles()))).toEqual(provisionedFiles());
    await expect(stat(join(keys, "age-key.txt"))).rejects.toThrow();
    await expect(stat(join(deps.paths.stateDir, "recovery.json"))).rejects.toThrow();
  });

  it("a public repository: an interactive run asks once, warns what is readable, and records the answer", async () => {
    const handler = new ScriptedApprovalHandler([true]);
    const { deps, keys, sops, root } = await recoveryWorld({
      interactive: true,
      approvalHandler: handler,
    });
    await writeLocal(deps, provisionedFiles());
    const options = {
      repositoryPrivate: async () => false,
      keyOut: async () => join(keys, "age-key.txt"),
    };
    const result = changed(await refreshRecoveryCopy(deps, PLAN, options));
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({ kind: "repo-write" });
    expect(handler.requests[0]?.title).toContain("public repository");
    expect(handler.requests[0]?.details).toContain(
      "Anyone can keep a copy of the encrypted file and try to open it later, and the names of the files it holds are readable, though not their contents.",
    );
    expect(result.repositoryFiles.map((file) => file.path)).toContain("opscrew/secrets.sops.json");
    const record = JSON.parse(await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"));
    expect(record.publicConfirmed).toBe(true);
    await writeRepositoryFiles(root, result.repositoryFiles);

    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    changed(await refreshRecoveryCopy(deps, PLAN, options));
    expect(handler.requests).toHaveLength(1);
    expect(sops.calls).toHaveLength(2);

    // A "no": only the folder copy and the creation rule, and OpsCrew does not ask again.
    const declined = new ScriptedApprovalHandler([false]);
    const no = await recoveryWorld({ interactive: true, approvalHandler: declined });
    await writeLocal(no.deps, provisionedFiles());
    await setFolder(no.deps, join(no.keys, "copies"));
    const noOptions = { ...options, keyOut: async () => join(no.keys, "age-key.txt") };
    const first = changed(await refreshRecoveryCopy(no.deps, PLAN, noOptions));
    expect(first.repositoryFiles.map((file) => file.path)).toEqual([
      "opscrew/.sops.yaml",
      ".gitattributes",
    ]);
    expect(first.folderCopy).toBe(join(no.keys, "copies", "shop.sops.json"));
    expect(first.warning).toContain("you chose not to commit");
    expect(first.warning).toContain("copy that file to opscrew/secrets.sops.json and commit it");
    await writeRepositoryFiles(no.root, first.repositoryFiles);
    // Nothing changed since the folder copy: nothing is asked, encrypted or written again.
    expect(await refreshRecoveryCopy(no.deps, PLAN, noOptions)).toEqual({ changed: false });
    expect(declined.requests).toHaveLength(1);
    expect(no.sops.calls).toHaveLength(1);
  });

  it("a public repository, non-interactive: only the folder copy and how to commit it; without a folder, nothing", async () => {
    const { deps, keys, sops, root } = await recoveryWorld();
    // A legacy key, so the copy's warning follows the folder's (078 FR-7808).
    deps.agePostQuantum = false;
    await writeLocal(deps, provisionedFiles());
    const options = {
      repositoryPrivate: async () => false,
      keyOut: async () => join(keys, "age-key.txt"),
    };
    const none = await refreshRecoveryCopy(deps, PLAN, options);
    expect(none.changed).toBe(false);
    expect(none.warning).toContain("No folder is set for the copy either, so OpsCrew made none.");
    expect(sops.calls).toEqual([]);
    await expect(stat(join(keys, "age-key.txt"))).rejects.toThrow();

    await setFolder(deps, join(keys, "copies"));
    const result = changed(await refreshRecoveryCopy(deps, PLAN, options));
    expect(result.repositoryFiles.map((file) => file.path)).not.toContain(
      "opscrew/secrets.sops.json",
    );
    expect(result.folderCopy).toBe(join(keys, "copies", "shop.sops.json"));
    expect(result.warning).toBe(
      `The repository is public, so OpsCrew does not commit the encrypted recovery copy of this app's secrets without asking. Anyone can keep a copy of the encrypted file and try to open it later, and the names of the files it holds are readable, though not their contents. It wrote the copy only to ${result.folderCopy}. To commit it, run \`opscrew provision\` in a terminal, which asks first, or copy that file to opscrew/secrets.sops.json and commit it. ${legacyKeyWarning(deps.paths)}`,
    );
    await expect(stat(join(root, "opscrew/secrets.sops.json"))).rejects.toThrow();
    const record = JSON.parse(await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"));
    // The repository's copy is still behind: no hashes are recorded for it, only the folder's.
    expect(record.hashes).toBeUndefined();
    expect(Object.keys(record.folderHashes).sort()).toEqual(Object.keys(provisionedFiles()).sort());
    expect(record.publicConfirmed).toBeUndefined();
    await writeArtifact("plan", deps.paths.files.plan, testPlan());
    expect((await recoveryStatus(deps)).behind).toBe(true);

    // The uncommitted copy is not encrypted again while nothing changed; a change is.
    await writeRepositoryFiles(root, result.repositoryFiles);
    const folderCopy = await readFile(result.folderCopy as string, "utf8");
    expect(await refreshRecoveryCopy(deps, PLAN, options)).toEqual({ changed: false });
    expect(sops.calls).toHaveLength(1);
    expect(await readFile(result.folderCopy as string, "utf8")).toBe(folderCopy);
    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    expect(changed(await refreshRecoveryCopy(deps, PLAN, options)).folderCopy).toBe(
      result.folderCopy,
    );
    expect(sops.calls).toHaveLength(2);
  });

  it("registers every generated value by itself after reading the files", async () => {
    const { deps } = await recoveryWorld();
    await writeLocal(deps, provisionedFiles());
    await refreshRecoveryCopy(deps, PLAN);
    const shown = deps.redactor.redact(
      `db=${VALUES.db} key=${VALUES.secretKeyBase} redis=${VALUES.redis}`,
    );
    for (const value of Object.values(VALUES)) expect(shown).not.toContain(value);
  });

  it("keeps the key it made when .sops.yaml is not in this checkout, encrypting to the recipients it recorded (D16)", async () => {
    const { deps, root, sops, identity } = await withFirstCopy();
    await rm(join(root, "opscrew"), { recursive: true });
    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    let asked = false;
    const keyOut = async () => {
      asked = true;
      return "/never";
    };
    const options = { repositoryPrivate: async () => true, keyOut };
    const result = changed(await refreshRecoveryCopy(deps, PLAN, options));
    expect(asked).toBe(false);
    expect(result.firstKey).toBeUndefined();
    const recipient = ageRecipientOf(identity);
    expect(result.recipients).toEqual([recipient]);
    expect(result.repositoryFiles.map((file) => file.path)).toContain("opscrew/.sops.yaml");
    expect(sops.calls).toHaveLength(2);
    expect(sops.calls[1]?.args.slice(-2)).toEqual(["--age", recipient]);

    // A record from before OpsCrew kept the recipients still says to merge the pull request.
    const { recipients: _kept, ...older } = await readRecord(deps.paths);
    await writeRecord(deps.paths, older);
    await rm(join(root, "opscrew"), { recursive: true, force: true });
    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.12"}\n' });
    expect(await refreshRecoveryCopy(deps, PLAN, options)).toEqual({
      changed: false,
      warning: expect.stringContaining("opscrew/.sops.yaml, which names the keys that open it"),
    });
  });

  it.skipIf(!agePostQuantumAvailable())(
    "refuses recorded recipients (D16) that mix the kinds or are no age keys, before sops runs (078 FR-7807; needs Node.js 24.15 or later)",
    async () => {
      const { deps, root, sops, identity } = await withFirstCopy();
      await rm(join(root, "opscrew"), { recursive: true });
      await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
      const record = await readRecord(deps.paths);
      const main = ageRecipientOf(identity);
      const hybrid = generateAgeIdentity(undefined, { postQuantum: true }).recipient;
      const runs = sops.calls.length;
      for (const [recipients, says] of [
        [[main, hybrid], "names a post-quantum age key and a legacy one"],
        [[main, "age1-not-a-key"], "does not name one or two age keys"],
      ] as const) {
        await writeRecord(deps.paths, { ...record, recipients: [...recipients] });
        const error = await failure(refreshRecoveryCopy(deps, PLAN));
        expect(error.code).toBe("ARTIFACT_INVALID");
        expect(error.message).toContain(says);
        expect(error.message).not.toContain(hybrid);
      }
      expect(sops.calls).toHaveLength(runs);
    },
  );
});

describe("rotateRecoveryKey", () => {
  it("makes a new key, keeps, replaces or drops the backup, and the old key no longer opens the copy", async () => {
    const backup = legacyKey();
    const { deps, keys, sops, identity, root } = await withFirstCopy({
      backup: backup.recipient,
      folder: true,
    });
    await writeArtifact("plan", deps.paths.files.plan, testPlan());
    const kept = await rotateRecoveryKey(deps, { keyOut: join(keys, "rotated.txt") });
    expect(kept.handover).toEqual({ path: join(keys, "rotated.txt") });
    expect(kept.files.map((file) => file.path)).toEqual([
      "opscrew/secrets.sops.json",
      "opscrew/.sops.yaml",
    ]);
    const newIdentity = (await readFile(join(keys, "rotated.txt"), "utf8")).split(
      "\n",
    )[2] as string;
    const config = parse(kept.files[1]?.content ?? "");
    expect(config.creation_rules[0].age).toBe(`${ageRecipientOf(newIdentity)},${backup.recipient}`);
    expect(encrypted(sops, 1)).toEqual(provisionedFiles());
    expect(kept.message).toContain(
      "Older commits of opscrew/secrets.sops.json can still be opened with the old key. If the old key may have leaked, change the secrets themselves too",
    );
    expect(kept.message).toContain(
      `OpsCrew wrote your new age key to ${join(keys, "rotated.txt")}.`,
    );
    expect(await readFile(join(keys, "copies", "shop.sops.json"), "utf8")).toBe(
      kept.files[0]?.content,
    );

    // The old key cannot open the new copy; the new one and the backup can.
    const copy = kept.files[0]?.content ?? "";
    const decrypt = (key: string) =>
      sops
        .runner({ run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) })
        .run(FAKE_SOPS, ["decrypt"], { input: copy, env: { SOPS_AGE_KEY: key } });
    expect((await decrypt(identity)).exitCode).toBe(128);
    expect((await decrypt(newIdentity)).exitCode).toBe(0);
    expect((await decrypt(backup.identity)).exitCode).toBe(0);

    await writeRepositoryFiles(root, kept.files);
    const other = legacyKey().recipient;
    const replaced = await rotateRecoveryKey(deps, {
      keyOut: join(keys, "replaced.txt"),
      backup: other,
    });
    expect(parse(replaced.files[1]?.content ?? "").creation_rules[0].age).toMatch(
      new RegExp(`,${other}$`),
    );
    await writeRepositoryFiles(root, replaced.files);
    const dropped = await rotateRecoveryKey(deps, {
      keyOut: join(keys, "dropped.txt"),
      backup: null,
    });
    const recipients = parse(dropped.files[1]?.content ?? "").creation_rules[0].age.split(",");
    expect(recipients).toHaveLength(1);
    expect(isAgeRecipient(recipients[0])).toBe(true);
    expect(dropped.message).not.toContain("and the backup key");

    const shown = await exposed(deps, kept, replaced, dropped);
    for (const secret of [identity, newIdentity, ...Object.values(VALUES)]) {
      expect(shown).not.toContain(secret);
    }
  });

  it("a public repository without a committed copy: the first copy's rule, so only the folder copy, and why", async () => {
    const { deps, keys, sops, root } = await recoveryWorld();
    await writeLocal(deps, provisionedFiles());
    await writeArtifact("plan", deps.paths.files.plan, testPlan());
    const options = { repositoryPrivate: async () => false };

    // No folder either: refused before a key is made.
    const nowhere = await failure(
      rotateRecoveryKey(deps, { ...options, keyOut: join(keys, "rotated.txt") }),
    );
    expect(nowhere.code).toBe("PHASE_PRECONDITION");
    expect(nowhere.message).toContain(
      "No folder is set for the copy either, so OpsCrew made none. Set one with `opscrew secrets folder <path>`, or run `opscrew rotate recovery-key` in a terminal to be asked.",
    );
    await expect(stat(join(keys, "rotated.txt"))).rejects.toThrow();
    expect(sops.calls).toEqual([]);

    await setFolder(deps, join(keys, "copies"));
    const rotated = await rotateRecoveryKey(deps, {
      ...options,
      keyOut: join(keys, "rotated.txt"),
    });
    expect(rotated.files.map((file) => file.path)).toEqual([
      "opscrew/.sops.yaml",
      ".gitattributes",
    ]);
    expect(rotated.message).toContain(
      "The repository is public, so OpsCrew does not commit the encrypted recovery copy of this app's secrets without asking. Anyone can keep a copy of the encrypted file",
    );
    expect(rotated.message).toContain(
      `It wrote the copy only to ${join(keys, "copies", "shop.sops.json")}.`,
    );
    expect(rotated.message).toContain("Merge the pull request with opscrew/.sops.yaml");
    expect(await readFile(join(keys, "copies", "shop.sops.json"), "utf8")).toContain("sops");
    await expect(stat(join(root, "opscrew/secrets.sops.json"))).rejects.toThrow();

    // Interactive: asked first, like the first copy.
    const handler = new ScriptedApprovalHandler([true]);
    const asked = await recoveryWorld({ interactive: true, approvalHandler: handler });
    await writeLocal(asked.deps, provisionedFiles());
    const yes = await rotateRecoveryKey(asked.deps, {
      ...options,
      keyOut: join(asked.keys, "rotated.txt"),
    });
    expect(handler.requests.map((request) => request.kind)).toEqual(["repo-write"]);
    expect(yes.files.map((file) => file.path)).toContain("opscrew/secrets.sops.json");
    expect(handler.requests[0]?.details).toContain("makes now opens it.");

    // A backup key is named.
    const backup = generateAgeIdentity().recipient;
    const no = new ScriptedApprovalHandler([false]);
    const named = await recoveryWorld({ interactive: true, approvalHandler: no });
    await writeLocal(named.deps, provisionedFiles());
    await failure(
      rotateRecoveryKey(named.deps, { ...options, keyOut: join(named.keys, "new.txt"), backup }),
    );
    expect(no.requests[0]?.details).toMatch(
      new RegExp(`makes now and your backup key \\(.*${backup.slice(-8)}\\) open it\\.`),
    );
  });

  it("an existing key file with a folder set: refused up front, the folder copy and the record as they were", async () => {
    const { deps, keys, sops } = await withFirstCopy({ folder: true });
    const folderCopy = join(keys, "copies", "shop.sops.json");
    const before = {
      folder: await readFile(folderCopy, "utf8"),
      record: await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"),
    };
    const existing = join(keys, "taken.txt");
    await writeFile(existing, "mine\n");
    const error = await failure(rotateRecoveryKey(deps, { keyOut: existing }));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toMatch(/^A file already exists at /);
    expect(sops.calls).toHaveLength(1);
    expect({
      folder: await readFile(folderCopy, "utf8"),
      record: await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"),
    }).toEqual(before);
    expect(await readFile(existing, "utf8")).toBe("mine\n");
  });

  it("refuses a .sops.yaml that does not parse before anything changes; a rule naming no age keys is replaced when the backup is dropped or given", async () => {
    const { deps, keys, root, sops } = await withFirstCopy({
      backup: legacyKey().recipient,
    });
    const before = {
      copy: await readFile(join(root, "opscrew/secrets.sops.json"), "utf8"),
      record: await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"),
    };
    await writeFile(join(root, "opscrew/.sops.yaml"), "creation_rules: [broken\n");
    for (const backup of [undefined, null, legacyKey().recipient]) {
      const refused = await failure(
        rotateRecoveryKey(deps, {
          keyOut: join(keys, "refused.txt"),
          ...(backup !== undefined ? { backup } : {}),
        }),
      );
      expect(refused.code).toBe("ARTIFACT_INVALID");
      expect(refused.message).toContain("opscrew/.sops.yaml does not parse");
      expect(refused.hint).toContain("git restore opscrew/.sops.yaml");
      await expect(stat(join(keys, "refused.txt"))).rejects.toThrow();
    }
    await writeLocal(deps, { "state/server.json": '{"ipv4":"203.0.113.30"}\n' });
    expect((await failure(refreshRecoveryCopy(deps, PLAN))).code).toBe("ARTIFACT_INVALID");
    expect(sops.calls).toHaveLength(1);
    expect(await readFile(join(root, "opscrew/.sops.yaml"), "utf8")).toBe(
      "creation_rules: [broken\n",
    );
    expect({
      copy: await readFile(join(root, "opscrew/secrets.sops.json"), "utf8"),
      record: await readFile(join(deps.paths.stateDir, "recovery.json"), "utf8"),
    }).toEqual(before);

    // A rule that parses but names no age key: keeping the backup needs it, replacing it does not.
    const badRule = "creation_rules:\n  - path_regex: 'secrets\\.sops\\.json$'\n    age: none\n";
    await writeFile(join(root, "opscrew/.sops.yaml"), badRule);
    const kept = await failure(rotateRecoveryKey(deps, { keyOut: join(keys, "kept.txt") }));
    expect(kept.code).toBe("ARTIFACT_INVALID");
    await expect(stat(join(keys, "kept.txt"))).rejects.toThrow();
    const dropped = await rotateRecoveryKey(deps, {
      keyOut: join(keys, "dropped.txt"),
      backup: null,
    });
    expect(parse(dropped.files[1]?.content ?? "").creation_rules[0].age.split(",")).toHaveLength(1);
    await writeFile(join(root, "opscrew/.sops.yaml"), badRule);
    await writeRepositoryFiles(root, [dropped.files[0] as RenderedFile]);
    const other = legacyKey().recipient;
    const given = await rotateRecoveryKey(deps, { keyOut: join(keys, "given.txt"), backup: other });
    expect(parse(given.files[1]?.content ?? "").creation_rules[0].age).toMatch(
      new RegExp(`,${other}$`),
    );
  });

  it("refuses another computer's copy, and a key file inside the repository", async () => {
    const { deps, root, keys } = await withFirstCopy();
    expect((await failure(rotateRecoveryKey(deps, { keyOut: join(root, "key.txt") }))).code).toBe(
      "INVALID_INPUT",
    );
    await writeFile(join(root, "opscrew/secrets.sops.json"), "{}\n");
    expect(
      (await failure(rotateRecoveryKey(deps, { keyOut: join(keys, "rotated.txt") }))).code,
    ).toBe("SECRETS_COPY_CHANGED_ELSEWHERE");
    await expect(stat(join(keys, "rotated.txt"))).rejects.toThrow();
  });
});

/** A legacy key, or a post-quantum one (which needs Node.js 24.15 or later). */
const legacyKey = () => generateAgeIdentity(undefined, { postQuantum: false });
const pqKey = () => generateAgeIdentity(undefined, { postQuantum: true });
/** Post-quantum keys need Node.js 24.15 or later: on an older one, the tests that make one skip. */
const NO_PQ = !agePostQuantumAvailable();

/** Each recipient's kind in the creation rule of `.sops.yaml` among `files`. */
function ruleKinds(files: readonly RenderedFile[]) {
  const rule = files.find((file) => file.path === SOPS_CONFIG_PATH);
  return (parse(rule?.content ?? "").creation_rules[0].age as string).split(",").map(ageKeyKind);
}

describe("one kind per copy (078 FR-7807)", () => {
  /** A provisioned project with no copy yet, whose new keys are post-quantum when `pq`. */
  async function firstCopyWorld(pq: boolean) {
    const world = await recoveryWorld();
    world.deps.agePostQuantum = pq;
    await writeLocal(world.deps, provisionedFiles());
    await writeArtifact("plan", world.deps.paths.files.plan, testPlan());
    return { ...world, keyFile: join(world.keys, "age-key.txt") };
  }

  /** {@link firstCopyWorld} with its first copy made with `backup` and in the repository. */
  async function withCopy(pq: boolean, backup: string) {
    const world = await firstCopyWorld(pq);
    const first = changed(
      await refreshRecoveryCopy(world.deps, PLAN, {
        repositoryPrivate: async () => true,
        keyOut: async () => world.keyFile,
        backup: async () => backup,
      }),
    );
    await writeRepositoryFiles(world.root, first.repositoryFiles);
    return world;
  }

  /** A whole post-quantum recipient: `age1pq1` and more than the 10 characters its short form keeps. */
  const WHOLE_PQ = /age1pq1[a-z0-9]{11}/;

  it.skipIf(NO_PQ)(
    "the first copy: a backup of the other kind than the main key is refused before sops runs or a key file is written (needs Node.js 24.15 or later)",
    async () => {
      const [hybrid, old] = [pqKey(), legacyKey()];
      const cases = [
        // A new post-quantum key with a legacy backup, and the reverse.
        { pq: true, backup: old.recipient, says: /new key .*post-quantum.*backup key .*legacy/ },
        {
          pq: false,
          backup: hybrid.recipient,
          says: /new key .*legacy.*backup key .*post-quantum/,
        },
        // The user's own key with a backup of the other kind, both ways.
        {
          pq: true,
          own: hybrid.recipient,
          backup: old.recipient,
          says: /Your age key .*post-quantum.*backup key .*legacy/,
        },
        {
          pq: true,
          own: old.recipient,
          backup: hybrid.recipient,
          says: /Your age key .*legacy.*backup key .*post-quantum/,
        },
      ];
      for (const { pq, own, backup, says } of cases) {
        const { deps, sops, keyFile } = await firstCopyWorld(pq);
        const error = await failure(
          refreshRecoveryCopy(deps, PLAN, {
            repositoryPrivate: async () => true,
            ...(own !== undefined ? { recipient: async () => own } : {}),
            keyOut: async () => keyFile,
            backup: async () => backup,
          }),
        );
        expect(error.code).toBe("INVALID_INPUT");
        expect(error.message).toMatch(says);
        expect(error.message).toContain("only as strong as the legacy key");
        // Recipients only shortened, and never an identity.
        const shown = `${error.message} ${error.hint}`;
        expect(shown).not.toMatch(WHOLE_PQ);
        if (own !== undefined || !pq) expect(shown).toContain(shortAgeRecipient(hybrid.recipient));
        for (const identity of [hybrid.identity, old.identity]) {
          expect(shown).not.toContain(identity);
        }
        expect(sops.calls).toEqual([]);
        await expect(stat(keyFile)).rejects.toThrow();
        await expect(stat(join(deps.paths.stateDir, "recovery.json"))).rejects.toThrow();
      }
    },
  );

  it.skipIf(NO_PQ)(
    "the first copy: same-kind pairs, and single keys of either kind, pass (needs Node.js 24.15 or later)",
    async () => {
      const cases = [
        { pq: true, backup: pqKey().recipient },
        { pq: false, backup: legacyKey().recipient },
        { pq: true, own: pqKey().recipient, backup: pqKey().recipient },
        { pq: true, own: legacyKey().recipient, backup: legacyKey().recipient },
        { pq: true },
        { pq: false },
        { pq: false, own: pqKey().recipient },
        { pq: true, own: legacyKey().recipient },
      ];
      for (const { pq, own, backup } of cases) {
        const { deps, keyFile } = await firstCopyWorld(pq);
        const result = changed(
          await refreshRecoveryCopy(deps, PLAN, {
            repositoryPrivate: async () => true,
            ...(own !== undefined ? { recipient: async () => own } : {}),
            keyOut: async () => keyFile,
            ...(backup !== undefined ? { backup: async () => backup } : {}),
          }),
        );
        const kind = own !== undefined ? ageKeyKind(own) : pq ? "post-quantum" : "legacy";
        expect(ruleKinds(result.repositoryFiles)).toEqual(
          backup === undefined ? [kind] : [kind, kind],
        );
      }
    },
  );

  it("rotateRecoveryKey: a kept legacy backup is refused for a post-quantum new key before the key file is written or sops runs", async () => {
    const { deps, keys, sops } = await withCopy(false, legacyKey().recipient);
    deps.agePostQuantum = true;
    const keyOut = join(keys, "rotated.txt");
    const calls = sops.calls.length;
    const error = await failure(rotateRecoveryKey(deps, { keyOut }));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toMatch(/new key .*post-quantum.*backup key .*legacy/);
    expect(error.message).toContain("only as strong as the legacy key");
    expect(error.hint).toContain("`--backup age1pq1…`");
    expect(error.hint).toContain("`--no-backup`");
    expect(sops.calls).toHaveLength(calls);
    await expect(stat(keyOut)).rejects.toThrow();
  });

  it.skipIf(NO_PQ)(
    "rotateRecoveryKey to a post-quantum key: --no-backup and a post-quantum --backup proceed with post-quantum keys only (needs Node.js 24.15 or later)",
    async () => {
      const { deps, keys, root } = await withCopy(false, legacyKey().recipient);
      deps.agePostQuantum = true;
      const dropped = await rotateRecoveryKey(deps, {
        keyOut: join(keys, "dropped.txt"),
        backup: null,
      });
      expect(ruleKinds(dropped.files)).toEqual(["post-quantum"]);
      expect(dropped.message).toContain("Older commits of opscrew/secrets.sops.json");
      await writeRepositoryFiles(root, dropped.files);
      const given = await rotateRecoveryKey(deps, {
        keyOut: join(keys, "given.txt"),
        backup: pqKey().recipient,
      });
      expect(ruleKinds(given.files)).toEqual(["post-quantum", "post-quantum"]);
      expect(given.message).toContain("Older commits of opscrew/secrets.sops.json");
      expect(given.message).not.toContain("legacy");
      const identity = (await readFile(join(keys, "given.txt"), "utf8")).split("\n")[2] as string;
      expect(ageKeyKind(identity)).toBe("post-quantum");
    },
  );

  it.skipIf(NO_PQ)(
    "rotateRecoveryKey to a legacy key: the same rule the other way round (needs Node.js 24.15 or later)",
    async () => {
      const { deps, keys, sops } = await withCopy(true, pqKey().recipient);
      deps.agePostQuantum = false;
      const calls = sops.calls.length;
      const keyOut = join(keys, "rotated.txt");
      for (const backup of [undefined, pqKey().recipient]) {
        const error = await failure(
          rotateRecoveryKey(deps, { keyOut, ...(backup !== undefined ? { backup } : {}) }),
        );
        expect(error.code).toBe("INVALID_INPUT");
        expect(error.message).toMatch(/new key .*legacy.*backup key .*post-quantum/);
        expect(error.hint).toContain("`--backup age1…`");
        expect(error.hint).toContain("`--no-backup`");
        expect(`${error.message} ${error.hint}`).not.toMatch(WHOLE_PQ);
        expect(sops.calls).toHaveLength(calls);
        await expect(stat(keyOut)).rejects.toThrow();
      }
      const dropped = await rotateRecoveryKey(deps, { keyOut, backup: null });
      expect(ruleKinds(dropped.files)).toEqual(["legacy"]);
    },
  );

  /** How often `part` occurs in `text`. */
  const count = (text: string, part: string) => text.split(part).length - 1;
  const MOVES_TO_LEGACY = "moves from a post-quantum key to a legacy one";

  it.skipIf(NO_PQ)(
    "rotateRecoveryKey from a post-quantum rule to a legacy key: says the copy moves to a legacy key, and warns, but rotates (needs Node.js 24.15 or later)",
    async () => {
      const { deps, keys } = await withCopy(true, pqKey().recipient);
      deps.agePostQuantum = false;
      const rotated = await rotateRecoveryKey(deps, {
        keyOut: join(keys, "rotated.txt"),
        backup: null,
      });
      expect(ruleKinds(rotated.files)).toEqual(["legacy"]);
      expect(rotated.message).toContain(
        `The copy ${MOVES_TO_LEGACY}, because this Node.js can't make post-quantum keys.`,
      );
      expect(rotated.message.endsWith(legacyKeyWarning(deps.paths))).toBe(true);
      expect(count(rotated.message, oldCommitsNote(copyPath(deps.paths)))).toBe(1);
    },
  );

  it("rotateRecoveryKey from a legacy rule to a legacy key: only the legacy warning", async () => {
    const { deps, keys } = await withCopy(false, legacyKey().recipient);
    const rotated = await rotateRecoveryKey(deps, { keyOut: join(keys, "rotated.txt") });
    expect(ruleKinds(rotated.files)).toEqual(["legacy", "legacy"]);
    expect(rotated.message).not.toContain(MOVES_TO_LEGACY);
    expect(rotated.message.endsWith(legacyKeyWarning(deps.paths))).toBe(true);
    expect(count(rotated.message, oldCommitsNote(copyPath(deps.paths)))).toBe(1);
  });
});

describe("two apps' copies (T2839)", () => {
  it("each rotation changes only its own app's rule, and a refresh keeps each app's key", async () => {
    // 0.2.9's repository: both copies sealed to K0 and the backup under the one general rule.
    const backup = legacyKey();
    const {
      deps: first,
      keys,
      sops,
      root,
      identity: k0,
    } = await withFirstCopy({
      backup: backup.recipient,
    });
    const pay = { ...first, paths: appPaths(first.paths, "pay") };
    await writeLocal(pay, provisionedFiles());
    const payFirst = changed(
      await refreshRecoveryCopy(
        pay,
        { app: { name: "pay" } },
        { repositoryPrivate: async () => true },
      ),
    );
    expect(payFirst.recipients).toEqual([ageRecipientOf(k0), backup.recipient]);
    // Its first refresh brings its own rule, which 0.2.9 did not write.
    const payRule = payFirst.repositoryFiles.find((file) => file.path === SOPS_CONFIG_PATH);
    expect(parse(payRule?.content ?? "").creation_rules).toHaveLength(2);
    await writeRepositoryFiles(
      root,
      payFirst.repositoryFiles.filter((file) => file.path !== SOPS_CONFIG_PATH),
    );

    const rotatedFirst = await rotateRecoveryKey(first, { keyOut: join(keys, "first-2.txt") });
    await writeRepositoryFiles(root, rotatedFirst.files);
    const rotatedPay = await rotateRecoveryKey(pay, { keyOut: join(keys, "pay-2.txt") });
    expect(rotatedPay.files.map((file) => file.path)).toEqual([
      "opscrew/apps/pay/secrets.sops.json",
      SOPS_CONFIG_PATH,
    ]);
    await writeRepositoryFiles(root, rotatedPay.files);

    const identityIn = async (file: string) =>
      (await readFile(join(keys, file), "utf8")).split("\n")[2] as string;
    const [ka, kp] = [await identityIn("first-2.txt"), await identityIn("pay-2.txt")];
    const config = await readFile(join(root, SOPS_CONFIG_PATH), "utf8");
    const rules = parse(config).creation_rules as { path_regex: string; age: string }[];
    expect(rules.map((rule) => rule.age)).toEqual([
      `${ageRecipientOf(kp)},${backup.recipient}`,
      `${ageRecipientOf(ka)},${backup.recipient}`,
    ]);
    expect(rules[1]?.path_regex).toBe("secrets\\.sops\\.json$");

    const opens = async (path: string, key: string) =>
      (
        await sops
          .runner({ run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) })
          .run(FAKE_SOPS, ["decrypt"], {
            input: await readFile(join(root, path), "utf8"),
            env: { SOPS_AGE_KEY: key },
          })
      ).exitCode === 0;
    const copies = async () => ({
      first: [
        await opens("opscrew/secrets.sops.json", ka),
        await opens("opscrew/secrets.sops.json", kp),
        await opens("opscrew/secrets.sops.json", backup.identity),
      ],
      pay: [
        await opens("opscrew/apps/pay/secrets.sops.json", kp),
        await opens("opscrew/apps/pay/secrets.sops.json", ka),
        await opens("opscrew/apps/pay/secrets.sops.json", backup.identity),
      ],
    });
    expect(await copies()).toEqual({ first: [true, false, true], pay: [true, false, true] });

    // The next refresh of either app's copy keeps that app's own key.
    await writeLocal(first, { "state/server.json": '{"ipv4":"203.0.113.20"}\n' });
    const refreshed = changed(await refreshRecoveryCopy(first, PLAN));
    expect(refreshed.recipients).toEqual([ageRecipientOf(ka), backup.recipient]);
    expect(refreshed.repositoryFiles.map((file) => file.path)).toEqual([
      "opscrew/secrets.sops.json",
    ]);
    await writeRepositoryFiles(root, refreshed.repositoryFiles);
    await writeLocal(pay, { "state/server.json": '{"ipv4":"203.0.113.21"}\n' });
    const payRefreshed = changed(await refreshRecoveryCopy(pay, { app: { name: "pay" } }));
    expect(payRefreshed.recipients).toEqual([ageRecipientOf(kp), backup.recipient]);
    await writeRepositoryFiles(root, payRefreshed.repositoryFiles);
    expect(await copies()).toEqual({ first: [true, false, true], pay: [true, false, true] });
    expect(await readFile(join(root, SOPS_CONFIG_PATH), "utf8")).toBe(config);
  });
  it("one rule: after the first app's rotation, a refresh of a further app's copy keeps the keys it is sealed to", async () => {
    const backup = legacyKey();
    const {
      deps: first,
      keys,
      root,
      identity: k0,
    } = await withFirstCopy({ backup: backup.recipient });
    const pay = { ...first, paths: appPaths(first.paths, "pay") };
    await writeLocal(pay, provisionedFiles());
    const payFirst = changed(
      await refreshRecoveryCopy(
        pay,
        { app: { name: "pay" } },
        { repositoryPrivate: async () => true },
      ),
    );
    // 0.2.9 wrote no rule of pay's own.
    await writeRepositoryFiles(
      root,
      payFirst.repositoryFiles.filter((file) => file.path !== SOPS_CONFIG_PATH),
    );
    const sealed = [ageRecipientOf(k0), backup.recipient];

    const rotated = await rotateRecoveryKey(first, { keyOut: join(keys, "first-2.txt") });
    await writeRepositoryFiles(root, rotated.files);
    const ka = (await readFile(join(keys, "first-2.txt"), "utf8")).split("\n")[2] as string;

    await writeLocal(pay, { "state/server.json": '{"ipv4":"203.0.113.22"}\n' });
    const refreshed = changed(await refreshRecoveryCopy(pay, { app: { name: "pay" } }));
    expect(refreshed.recipients).toEqual(sealed);
    const config = refreshed.repositoryFiles.find((file) => file.path === SOPS_CONFIG_PATH);
    expect(
      (parse(config?.content ?? "").creation_rules as { age: string }[]).map((rule) => rule.age),
    ).toEqual([sealed.join(","), `${ageRecipientOf(ka)},${backup.recipient}`]);
  });
});

describe("setRecoveryFolder", () => {
  it("writes and clears .opscrew/secrets.json, and refuses a folder inside the repository", async () => {
    const { deps, keys } = await recoveryWorld();
    await writeArtifact("plan", deps.paths.files.plan, testPlan());
    const file = join(deps.paths.stateDir, "secrets.json");
    await setRecoveryFolder(deps, join(keys, "copies"));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ folder: join(keys, "copies") });
    expect(await readFile(join(deps.paths.stateDir, ".gitignore"), "utf8")).toBe("*\n");
    expect((await recoveryStatus(deps)).folder).toBe(join(keys, "copies"));

    for (const [folder, message] of [
      [join(deps.paths.root, "backups"), /inside the repository/],
      [deps.paths.root, /inside the repository/],
      ["backups", /needs a full path/],
    ] as const) {
      const error = await failure(setRecoveryFolder(deps, folder));
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toMatch(message);
    }
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ folder: join(keys, "copies") });

    await setRecoveryFolder(deps, undefined);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
    expect((await recoveryStatus(deps)).folder).toBeUndefined();
  });
});

describe("recoveryStatus", () => {
  it("shows the copy's last update, its recipients, whether it is behind, and the folder", async () => {
    const before = await recoveryWorld();
    await writeLocal(before.deps, provisionedFiles());
    expect(await recoveryStatus(before.deps)).toEqual({
      exists: false,
      recipients: 0,
      behind: true,
    });

    const { deps, keys, root } = await withFirstCopy({
      backup: legacyKey().recipient,
      folder: true,
    });
    expect(await recoveryStatus(deps)).toEqual({
      exists: true,
      lastModified: "2026-10-21T10:00:00Z",
      recipients: 2,
      kind: "legacy",
      warning: legacyKeyWarning(deps.paths),
      behind: false,
      folder: join(keys, "copies"),
    });

    await writeLocal(deps, { "home/deploy_secrets.json": '{"host":"203.0.113.10"}\n' });
    expect((await recoveryStatus(deps)).behind).toBe(true);

    // Without the repository's copy, the folder copy's metadata.
    await rm(join(root, "opscrew/secrets.sops.json"));
    await writeArtifact("plan", deps.paths.files.plan, testPlan());
    expect(await recoveryStatus(deps)).toMatchObject({ exists: true, recipients: 2 });
  });

  it("says when this computer has no local record instead of claiming up to date (#274)", async () => {
    const { deps, root } = await withFirstCopy();
    await rm(deps.paths.projectHomeDir, { recursive: true, force: true });
    await rm(deps.paths.stateDir, { recursive: true, force: true });

    const status = await recoveryStatus(deps);
    expect(status.exists).toBe(true);
    expect(status.behind).toBe(false);
    expect(status.noLocalFiles).toContain("opscrew secrets restore");

    const lines = recoveryStatusLines(status);
    expect(lines).not.toContain("Up to date with the files on this computer.");
    expect(lines.join("\n")).toContain("This computer has no local record");
    expect(lines.join("\n")).toContain("opscrew secrets restore");

    // Outside prod, names the environment flag (`--env demo`, L4).
    const demoDeps: PhaseDeps = {
      ...deps,
      paths: resolveProjectPaths(root, {
        env: { OPSCREW_HOME: deps.paths.homeDir },
        environment: "demo",
      }),
    };
    const demoCopyDir = join(root, "opscrew", "environments", "demo");
    await mkdir(demoCopyDir, { recursive: true });
    await writeFile(
      join(demoCopyDir, "secrets.sops.json"),
      await readFile(join(root, "opscrew", "secrets.sops.json"), "utf8"),
    );
    const demoStatus = await recoveryStatus(demoDeps);
    expect(recoveryStatusLines(demoStatus).join("\n")).toContain(
      "opscrew secrets restore --env demo",
    );
  });
});

describe("the legacy warning and the copy's kind (078 FR-7808, FR-7809)", () => {
  /** A provisioned project whose first copy is sealed to `main` (and `backup`) and committed. */
  async function sealedWorld(main: "legacy" | "post-quantum", backup?: string) {
    const world = await recoveryWorld();
    world.deps.agePostQuantum = main === "post-quantum";
    await writeLocal(world.deps, provisionedFiles());
    await writeArtifact("plan", world.deps.paths.files.plan, testPlan());
    const first = changed(
      await refreshRecoveryCopy(world.deps, PLAN, {
        repositoryPrivate: async () => true,
        keyOut: async () => join(world.keys, "age-key.txt"),
        ...(backup !== undefined ? { backup: async () => backup } : {}),
      }),
    );
    await writeRepositoryFiles(world.root, first.repositoryFiles);
    return { ...world, first };
  }

  it("names the risk in one sentence, the rotation with --app and --env when needed, and the older commits", () => {
    const root = join(tmpdir(), "opscrew-warning");
    const prod = resolveProjectPaths(root);
    const text = legacyKeyWarning(prod);
    expect(text).toMatch(
      /^The recovery copy is sealed to a legacy age key, which age 1\.4 warns about: [^.]*quantum computers[^.]*X25519\. /,
    );
    expect(text).toContain("`opscrew rotate recovery-key --key-out <path>`");
    expect(text.endsWith(oldCommitsNote("opscrew/secrets.sops.json"))).toBe(true);

    const staging = resolveProjectPaths(root, { app: "blog", environment: "staging" });
    expect(legacyKeyWarning(staging)).toContain(
      "`opscrew rotate recovery-key --app blog --env staging --key-out <path>`",
    );
    expect(legacyKeyWarning(staging)).toContain(oldCommitsNote(copyPath(staging)));
  });

  it("with the probe forced false, says to update Node.js to 24.15 or later first", () => {
    const paths = resolveProjectPaths(join(tmpdir(), "opscrew-warning"));
    probe.forced = false;
    try {
      expect(legacyKeyWarning(paths)).toContain(
        "Update Node.js to 24.15 or later, which makes post-quantum keys, then run `opscrew rotate recovery-key --key-out <path>`.",
      );
    } finally {
      probe.forced = undefined;
    }
    probe.forced = true;
    try {
      expect(legacyKeyWarning(paths)).not.toContain("Node.js");
    } finally {
      probe.forced = undefined;
    }
  });

  it("a legacy copy: its kind, and the warning once in the status lines", async () => {
    const { deps } = await sealedWorld("legacy", legacyKey().recipient);
    const status = await recoveryStatus(deps);
    expect(status).toMatchObject({ kind: "legacy", warning: legacyKeyWarning(deps.paths) });
    const lines = recoveryStatusLines(status);
    expect(lines[0]).toBe(
      "Recovery copy (opscrew/secrets.sops.json), last updated 2026-10-21 10:00 UTC: 2 keys can open it (legacy).",
    );
    expect(lines.filter((line) => line.includes("legacy age key"))).toEqual([
      `Warning: ${legacyKeyWarning(deps.paths)}`,
    ]);
  });

  it.skipIf(NO_PQ)(
    "a post-quantum copy: its kind, no warning, and no whole recipient (needs Node.js 24.15 or later)",
    async () => {
      const { deps } = await sealedWorld("post-quantum", pqKey().recipient);
      const status = await recoveryStatus(deps);
      expect(status.kind).toBe("post-quantum");
      expect(status).not.toHaveProperty("warning");
      const lines = recoveryStatusLines(status);
      expect(lines[0]).toBe(
        "Recovery copy (opscrew/secrets.sops.json), last updated 2026-10-21 10:00 UTC: 2 keys can open it (post-quantum).",
      );
      expect(lines.join("\n")).not.toMatch(/legacy|age1pq1|AGE-SECRET-KEY/);
    },
  );

  it("no copy: no kind and no warning", async () => {
    const world = await recoveryWorld();
    await writeLocal(world.deps, provisionedFiles());
    const status = await recoveryStatus(world.deps);
    expect(status).not.toHaveProperty("kind");
    expect(status).not.toHaveProperty("warning");
    expect(recoveryStatusLines(status).join("\n")).not.toContain("Warning");
  });

  it("refreshRecoveryCopy warns when it writes a copy sealed to a legacy key: the first, the user's own, a later update", async () => {
    const first = await sealedWorld("legacy");
    expect(first.first.warning).toBe(legacyKeyWarning(first.deps.paths));
    expect(first.first.warning).not.toMatch(/AGE-SECRET-KEY|age1/);

    await writeLocal(first.deps, { "state/server.json": '{"ipv4":"203.0.113.11"}\n' });
    const later = changed(await refreshRecoveryCopy(first.deps, PLAN));
    expect(later.warning).toBe(legacyKeyWarning(first.deps.paths));
    await writeRepositoryFiles(first.root, later.repositoryFiles);
    // Nothing written: no warning.
    expect(await refreshRecoveryCopy(first.deps, PLAN)).toEqual({ changed: false });

    const own = await recoveryWorld();
    own.deps.agePostQuantum = true;
    await writeLocal(own.deps, provisionedFiles());
    const result = changed(
      await refreshRecoveryCopy(own.deps, PLAN, {
        repositoryPrivate: async () => true,
        recipient: async () => legacyKey().recipient,
      }),
    );
    expect(result.warning).toBe(legacyKeyWarning(own.deps.paths));
  });

  it.skipIf(NO_PQ)(
    "refreshRecoveryCopy gives no warning for a copy sealed to post-quantum keys (needs Node.js 24.15 or later)",
    async () => {
      const { first } = await sealedWorld("post-quantum", pqKey().recipient);
      expect(first).not.toHaveProperty("warning");
    },
  );
});

describe("each environment's copy follows its app's rule (078 FR-7811)", () => {
  /** Prod's first copy, made with a legacy key, and staging's, both in the repository. */
  async function twoEnvironments(options: { backup?: string; folder?: boolean } = {}) {
    const world = await recoveryWorld();
    world.deps.agePostQuantum = false;
    await writeLocal(world.deps, provisionedFiles());
    await writeArtifact("plan", world.deps.paths.files.plan, testPlan());
    const keyFile = join(world.keys, "age-key.txt");
    const prod = changed(
      await refreshRecoveryCopy(world.deps, PLAN, {
        repositoryPrivate: async () => true,
        keyOut: async () => keyFile,
        ...(options.backup !== undefined ? { backup: async () => options.backup } : {}),
      }),
    );
    await writeRepositoryFiles(world.root, prod.repositoryFiles);
    const staging = { ...world.deps, paths: environmentPaths(world.deps.paths, "staging") };
    await writeLocal(staging, provisionedFiles());
    if (options.folder === true) await setFolder(staging, join(world.keys, "copies"));
    const first = changed(
      await refreshRecoveryCopy(staging, PLAN, { repositoryPrivate: async () => true }),
    );
    await writeRepositoryFiles(world.root, first.repositoryFiles);
    const identity = (await readFile(keyFile, "utf8")).split("\n")[2] as string;
    return { ...world, identity, staging, stagingPath: copyPath(staging.paths) };
  }
  type World = Awaited<ReturnType<typeof twoEnvironments>>;

  /** Whether `key` opens the copy at `path` in the repository. */
  async function opens(world: World, path: string, key: string) {
    const result = await world.sops
      .runner({ run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) })
      .run(FAKE_SOPS, ["decrypt"], {
        input: await readFile(join(world.root, path), "utf8"),
        env: { SOPS_AGE_KEY: key },
      });
    return result.exitCode === 0;
  }

  /** Rotates prod's key, puts its files in the repository and returns the new identity. */
  async function rotateProd(world: World, file: string) {
    const rotated = await rotateRecoveryKey(world.deps, { keyOut: join(world.keys, file) });
    await writeRepositoryFiles(world.root, rotated.files);
    return (await readFile(join(world.keys, file), "utf8")).split("\n")[2] as string;
  }

  it("unchanged files sealed to other keys than the rule: encrypted again to the rule, with the folder copy, the record and the files for the pull request", async () => {
    const world = await twoEnvironments({ folder: true });
    const newKey = await rotateProd(world, "rotated.txt");
    const before = await readRecord(world.staging.paths);
    const encrypts = world.sops.calls.filter((call) => call.args[0] === "encrypt").length;

    const result = changed(await refreshRecoveryCopy(world.staging, PLAN));
    expect(result.recipients).toEqual([ageRecipientOf(newKey)]);
    expect(result.repositoryFiles.map((file) => file.path)).toEqual([world.stagingPath]);
    expect(encrypted(world.sops, encrypts)).toEqual(
      await readLocalFiles(world.staging.paths, world.staging.redactor),
    );
    const copy = result.repositoryFiles[0]?.content as string;
    expect(await readFile(result.folderCopy as string, "utf8")).toBe(copy);
    expect(await readRecord(world.staging.paths)).toMatchObject({
      recipients: [ageRecipientOf(newKey)],
      copySha256: sha256Hex(copy),
      hashes: before.hashes,
    });
    await writeRepositoryFiles(world.root, result.repositoryFiles);
    expect(await opens(world, world.stagingPath, newKey)).toBe(true);
    expect(await opens(world, world.stagingPath, world.identity)).toBe(false);
    // It follows the rule now: nothing to do.
    expect(await refreshRecoveryCopy(world.staging, PLAN)).toEqual({ changed: false });
  });

  it.skipIf(NO_PQ)(
    "US3 5: after prod's rotation to a post-quantum key, refreshing staging re-encrypts its copy to the new key (needs Node.js 24.15 or later)",
    async () => {
      const world = await twoEnvironments();
      world.deps.agePostQuantum = true;
      const newKey = await rotateProd(world, "pq.txt");
      expect(ageKeyKind(ageRecipientOf(newKey))).toBe("post-quantum");

      const result = changed(await refreshRecoveryCopy(world.staging, PLAN));
      expect(result.recipients).toEqual([ageRecipientOf(newKey)]);
      expect(result).not.toHaveProperty("warning");
      await writeRepositoryFiles(world.root, result.repositoryFiles);
      expect(await opens(world, world.stagingPath, newKey)).toBe(true);
      expect(await opens(world, world.stagingPath, world.identity)).toBe(false);
      expect((await recoveryStatus(world.staging)).kind).toBe("post-quantum");
    },
  );

  const OTHER_KEYS =
    "sealed to other keys than opscrew/.sops.yaml names; the next `opscrew provision --env staging` encrypts it again.";

  it("status after prod's rotation: staging's copy is behind its rule, with the command that encrypts it again, until the refresh", async () => {
    const world = await twoEnvironments();
    expect(await recoveryStatus(world.staging)).not.toHaveProperty("otherKeys");
    await rotateProd(world, "rotated.txt");

    const status = await recoveryStatus(world.staging);
    expect(status).toMatchObject({
      kind: "legacy",
      otherKeys: OTHER_KEYS,
      behind: false,
      // The rule is legacy too: rotating is still the advice.
      warning: legacyKeyWarning(world.staging.paths),
    });
    const lines = recoveryStatusLines(status);
    expect(lines).toContain(`Behind: ${OTHER_KEYS}`);
    expect(lines).not.toContain("Up to date with the files on this computer.");

    const result = changed(await refreshRecoveryCopy(world.staging, PLAN));
    await writeRepositoryFiles(world.root, result.repositoryFiles);
    expect(await recoveryStatus(world.staging)).not.toHaveProperty("otherKeys");
  });

  it("status from the folder copy alone: no promise that provision encrypts it again", async () => {
    const world = await twoEnvironments({ folder: true });
    await rotateProd(world, "rotated.txt");
    // A public repository whose user didn't commit the copy: only the folder copy is read.
    await rm(join(world.root, world.stagingPath));
    await writeArtifact("plan", world.staging.paths.files.plan, testPlan());
    const status = await recoveryStatus(world.staging);
    expect(status).toMatchObject({ exists: true });
    expect(status).not.toHaveProperty("otherKeys");
  });

  it.skipIf(NO_PQ)(
    "status after prod's rotation to a post-quantum key: staging's legacy copy is behind, with no advice to rotate again (needs Node.js 24.15 or later)",
    async () => {
      const world = await twoEnvironments();
      world.deps.agePostQuantum = true;
      await rotateProd(world, "pq.txt");
      const status = await recoveryStatus(world.staging);
      expect(status).toMatchObject({ kind: "legacy", otherKeys: OTHER_KEYS });
      expect(status).not.toHaveProperty("warning");
      expect(recoveryStatusLines(status).join("\n")).not.toContain("rotate recovery-key");
    },
  );

  it("the rule's recipients in another order: the copy stays as it is", async () => {
    const backup = legacyKey();
    const world = await twoEnvironments({ backup: backup.recipient });
    const config = join(world.root, SOPS_CONFIG_PATH);
    const main = ageRecipientOf(world.identity);
    const text = await readFile(config, "utf8");
    const swapped = text.replace(`${main},${backup.recipient}`, `${backup.recipient},${main}`);
    expect(swapped).not.toBe(text);
    await writeFile(config, swapped);
    const runs = world.sops.calls.length;
    expect(await refreshRecoveryCopy(world.staging, PLAN)).toEqual({ changed: false });
    expect(world.sops.calls).toHaveLength(runs);
  });

  it("a copy with no rule of its own (an older repository): unchanged files stay as they are after the first app's rotation", async () => {
    const { deps: first, keys, root, sops } = await withFirstCopy();
    const pay = { ...first, paths: appPaths(first.paths, "pay") };
    await writeLocal(pay, provisionedFiles());
    const payFirst = changed(
      await refreshRecoveryCopy(
        pay,
        { app: { name: "pay" } },
        { repositoryPrivate: async () => true },
      ),
    );
    // 0.2.9 wrote no rule of pay's own.
    await writeRepositoryFiles(
      root,
      payFirst.repositoryFiles.filter((file) => file.path !== SOPS_CONFIG_PATH),
    );
    const rotated = await rotateRecoveryKey(first, { keyOut: join(keys, "first-2.txt") });
    await writeRepositoryFiles(root, rotated.files);
    const runs = sops.calls.length;
    expect(await refreshRecoveryCopy(pay, { app: { name: "pay" } })).toEqual({ changed: false });
    expect(sops.calls).toHaveLength(runs);
  });

  it("carries home/project-id in the recovery copy, handles behind for migrated vs unmigrated homes, and maps it to projects/<id>/project-id for other environments (#274 L5, NL2)", async () => {
    const world = await recoveryWorld();
    const folderId = projectHomeFolderId(world.deps.paths);
    expect(folderId).toBeDefined();
    const rootMarkerFile = join(world.deps.paths.homeDir, "projects", folderId ?? "", "project-id");

    // Only project-id locally: treated as no local files yet (not behind, nothing to encrypt).
    await writeLocal(world.deps, { "home/project-id": "shop-legacy123456\n" });
    const emptyStatus = await recoveryStatus(world.deps);
    expect(emptyStatus.noLocalFiles).toContain("opscrew secrets restore");
    expect(emptyStatus.behind).toBe(false);
    expect(
      await refreshRecoveryCopy(world.deps, PLAN, { repositoryPrivate: async () => true }),
    ).toEqual({ changed: false });

    // Create a copy before the marker exists (unmigrated home).
    await rm(rootMarkerFile, { force: true });
    await writeLocal(world.deps, provisionedFiles());
    const saved = changed(
      await refreshRecoveryCopy(world.deps, PLAN, {
        repositoryPrivate: async () => true,
        keyOut: async () => join(world.keys, "key.txt"),
      }),
    );
    await writeRepositoryFiles(world.root, saved.repositoryFiles);

    // Unmigrated marker (equals projectHomeId): ignored in `behind`.
    await writeLocal(world.deps, { "home/project-id": `${folderId}\n` });
    const unmigratedStatus = await recoveryStatus(world.deps);
    expect(unmigratedStatus.behind).toBe(false);
    expect(unmigratedStatus.noLocalFiles).toBeUndefined();

    // Migrated marker (differs from projectHomeId): counts as behind until refreshed.
    await writeLocal(world.deps, { "home/project-id": "shop-legacy123456\n" });
    const migratedBehind = await recoveryStatus(world.deps);
    expect(migratedBehind.behind).toBe(true);
    const refreshed = changed(
      await refreshRecoveryCopy(world.deps, PLAN, { repositoryPrivate: async () => true }),
    );
    await writeRepositoryFiles(world.root, refreshed.repositoryFiles);
    expect((await recoveryStatus(world.deps)).behind).toBe(false);

    // Restoring prod onto a fresh computer restores projects/<id>/project-id.
    const keyLines = (await readFile(join(world.keys, "key.txt"), "utf8")).split(/\r?\n/);
    const identity = keyLines.find((line) => line.startsWith("AGE-SECRET-KEY-")) ?? "";
    await rm(world.deps.paths.projectHomeDir, { recursive: true, force: true });
    await restoreRecoveryCopy(world.deps, { identity });
    expect(await readFile(rootMarkerFile, "utf8")).toBe("shop-legacy123456\n");

    // Another environment (`--env demo`): localPath and readLocalFiles map home/project-id to
    // `projects/<id>/project-id` (not the environment subfolder) and round-trip it on restore.
    const demoDeps = { ...world.deps, paths: environmentPaths(world.deps.paths, "demo") };
    expect(localPath(demoDeps.paths, "home/project-id")).toBe(rootMarkerFile);
    await writeLocal(demoDeps, provisionedFiles());
    const demoSaved = changed(
      await refreshRecoveryCopy(demoDeps, PLAN, { repositoryPrivate: async () => true }),
    );
    await writeRepositoryFiles(world.root, demoSaved.repositoryFiles);
    await rm(join(world.deps.paths.homeDir, "projects", folderId ?? ""), {
      recursive: true,
      force: true,
    });
    await restoreRecoveryCopy(demoDeps, { identity });
    expect(await readFile(rootMarkerFile, "utf8")).toBe("shop-legacy123456\n");
  });
});
