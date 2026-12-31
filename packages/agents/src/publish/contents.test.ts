import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateAgeIdentity, NodeCommandRunner, PlantedRepositoryError } from "@opscrew/core";
import {
  dotenvxFile,
  dotenvxValue,
  fakeSecret,
  gitCryptBlob,
  sopsDotenv,
  sopsValue,
  sopsYaml,
} from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing/deps";
import { type TestFolder, testFolder } from "./__fixtures__/repo";
import {
  checkContents,
  neverSent,
  type PublishContents,
  readContents,
  withPublishSource,
} from "./contents";

let folder: TestFolder;
afterEach(async () => {
  if (folder) await rm(folder.outside, { recursive: true, force: true, maxRetries: 5 });
});

async function depsOf(f: TestFolder) {
  return createTestPhaseDeps({ root: f.root, env: f.env, runner: new NodeCommandRunner() });
}

async function read(f: TestFolder): Promise<PublishContents> {
  return withPublishSource(await depsOf(f), readContents);
}

async function check(f: TestFolder, base?: string) {
  return withPublishSource(await depsOf(f), async (source) =>
    checkContents(source, await readContents(source), base),
  );
}

async function refusal(run: Promise<unknown>) {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e as { code: string; message: string; hint: string },
  );
  if (error === undefined) throw new Error("expected a refusal");
  expect(error.message).toMatch(/Nothing was sent or created/);
  return error;
}

describe("neverSent", () => {
  it.each([
    ".env",
    "apps/web/.env.production",
    "prod.env",
    ".ENV",
    ".env.keys",
    ".env-prod",
    ".env.test",
    ".env.d",
    ".env.js",
    "prod.env.test",
    "prod.env.ts.local",
    ".env-cmdrc",
    ".envrc",
    "deploy/prod.env.local",
    ".git-credentials",
    "tfplan",
    "infra/prod.tfplan",
    "certs/server.der",
    "team.kdbx",
    ".opscrew/state/terraform.tfstate",
    "infra/terraform.tfstate",
    "infra/terraform.tfstate.backup",
    "infra/.terraform/modules/modules.json",
    ".config/sops/age/keys.txt",
    "ssh/id_ed25519",
    "certs/server.key",
    "config/master.key",
    "cert.p12",
  ])("holds back %s", (path) => {
    expect(neverSent(path)).toBeDefined();
  });

  it.each([
    ".env.example",
    ".env.local.sample",
    ".env-sample",
    "prod.env.template",
    ".envrc.example",
    "src/config.env.ts",
    "types/vite.env.d.ts",
    "src/config.env.test.ts",
    "types/.env.d.ts",
    ".env.d.ts",
    "src/x.env.vue",
    "src/x.env.svelte",
    "docs/prod.env.md",
    "docs/tfplan.md",
    "example.env",
    ".env.vault",
    "opscrew/secrets.sops.json",
    "opscrew/environments/staging/secrets.sops.json",
    "src/env.ts",
    ".envoy/config.yaml",
    "ssh/id_ed25519.pub",
    "opscrew/plan.yaml",
    ".terraform.lock.hcl",
    "infra/main.tf",
    "android/app/debug.keystore",
    "src/keys.ts",
  ])("lets %s through", (path) => {
    expect(neverSent(path)).toBeUndefined();
  });
});

describe("a folder without a repository", () => {
  it("lists exactly what Git would take, holds the rest back, and changes nothing", async () => {
    folder = await testFolder({
      ".gitignore": "node_modules/\n*.log\n",
      "src/čaj i kafa.ts": "export {};\n",
      "package.json": "{}\n",
      "node_modules/x/index.js": "x\n",
      "debug.log": "x\n",
      ".env": "A=b\n",
      ".env.example": "A=\n",
      ".opscrew/state/a.json": "{}\n",
    });
    const contents = await read(folder);
    expect(contents).toMatchObject({ branch: "main", isRepo: false });
    expect(contents.commit).toBeUndefined();
    expect(contents.files.map((file) => file.path)).toEqual([
      ".env.example",
      ".gitignore",
      "package.json",
      "src/čaj i kafa.ts",
    ]);
    expect(contents.leftOut).toEqual([
      { path: ".env", kind: "a .env file" },
      { path: ".opscrew/state/a.json", kind: "OpsCrew's own folder" },
    ]);
    expect(existsSync(join(folder.root, ".git"))).toBe(false);
    expect(await check(folder)).toEqual({
      commits: [],
      guessesLeftOut: 0,
      usesLfs: false,
      ignored: [],
      binaries: 0,
    });
  });

  it("sends OpsCrew's recovery copy only when every value in it is encrypted", async () => {
    const enc = "ENC[AES256_GCM,data:q83vEjRW,iv:EjRWeJCrze8=,tag:mrvM3e7/ABE=,type:str]";
    const sops = {
      age: [
        {
          recipient: generateAgeIdentity(undefined, { postQuantum: false }).recipient,
          enc: "-----BEGIN AGE ENCRYPTED FILE-----\nq83vEjRW\n-----END AGE ENCRYPTED FILE-----\n",
        },
      ],
      lastmodified: "2026-10-21T10:00:00Z",
      mac: enc,
      unencrypted_suffix: "_unencrypted",
      version: "3.10.2",
    };
    const copy = (values: object, more: object = {}) =>
      JSON.stringify({ ...values, sops: { ...sops, ...more } }, null, 2);
    const path = "opscrew/secrets.sops.json";
    folder = await testFolder({
      [path]: copy({
        files: { "home/deploy_key": enc, DB_PASSWORD: enc },
        AUTH0CLIENTSECRET: enc,
        S3BUCKETACCESSKEY1: enc,
        EMPTY: "",
      }),
    });
    expect(await check(folder)).toMatchObject({ commits: [] });

    const plain = "plain-words-only";
    const key = fakeSecret("generic-password");
    const value = (name: string) => `the value of "${name}"`;
    const sopsPart = 'its "sops" part isn\'t what SOPS writes for age keys';
    for (const [text, why] of [
      [copy({ DB_PASSWORD: enc, NOTE: plain }), value("NOTE")],
      [copy({ NESTED: { A: [plain] } }), value("NESTED > A > 0")],
      [copy({ PORT: 5432 }), value("PORT")],
      [copy({ DB_PASSWORD: `ENC[AES256_GCM,${plain}]` }), value("DB_PASSWORD")],
      [copy({ DB_PASSWORD: enc.replace("q83vEjRW", plain) }), value("DB_PASSWORD")],
      [copy({ DB_PASSWORD: enc.replace(/,tag:[^,]+/, "") }), value("DB_PASSWORD")],
      [copy({ files: { [key]: enc } }), `the name "files > ${key.slice(0, 4)}…" looks like`],
      [copy({ DB_PASSWORD: enc }, { note: plain }), sopsPart],
      [copy({ DB_PASSWORD: enc }, { version: plain }), sopsPart],
      [
        copy({ DB_PASSWORD: enc }).replace("{", `{ "DB_PASSWORD": "${plain}",`),
        "a name is in it twice",
      ],
      [
        copy({ DB_PASSWORD: enc }).replace('"mac"', `"mac": "${plain}", "mac"`),
        "a name is in it twice",
      ],
      [JSON.stringify({ DB_PASSWORD: enc }), sopsPart],
      ["not json", "it isn't a JSON object"],
    ] as const) {
      await folder.write({ [path]: text });
      const error = await refusal(check(folder));
      expect(error.message).toContain(`recovery copy that isn't encrypted (${why}`);
      expect(error.message).not.toContain(plain);
      expect(error.message).not.toContain(key);
    }
  });

  it("sends a .env file once SOPS or dotenvx encrypted it, and leaves it out with a plain value", async () => {
    const password = fakeSecret("generic-password");
    folder = await testFolder({
      ".env": sopsDotenv({ DB_PASSWORD: sopsValue("db"), LOG_LEVEL_unencrypted: "info" }),
      ".env.production": dotenvxFile([`DB_PASSWORD=${dotenvxValue("db")}`, "REGION_PLAIN=eu"]),
      "prod.env": sopsDotenv({ DB_PASSWORD: password, API_KEY: sopsValue("key") }),
      "wrong-place.env": sopsDotenv({ DB_PASSWORD_unencrypted: password }),
      "cut.env": sopsDotenv({ DB_PASSWORD: sopsValue("db") }, { sops_mac: "cut" }),
      "unread.env": sopsDotenv(
        { DB_PASSWORD: sopsValue("db") },
        { sops_encrypted_regex: "(PASSWORD" },
      ),
      ".env.keys": `DOTENV_PRIVATE_KEY=${"0f".repeat(32)}\n`,
      ".env.staging": "A=1\n",
    });
    const contents = await read(folder);
    expect(contents.files.map(({ path }) => path)).toEqual([".env", ".env.production"]);
    const kinds = Object.fromEntries(contents.leftOut.map(({ path, kind }) => [path, kind]));
    expect(kinds).toEqual({
      ".env.keys": "a .env file",
      ".env.staging": "a .env file",
      "cut.env": expect.stringContaining("a .env file encrypted with SOPS, but what SOPS writes"),
      "prod.env": 'a .env file encrypted with SOPS, but with plain text in "DB_PASSWORD"',
      "unread.env":
        "a .env file encrypted with SOPS, but OpsCrew can't read its encrypted_regex setting, which says what stays plain",
      "wrong-place.env":
        'a .env file encrypted with SOPS, but with plain text in "DB_PASSWORD_unencrypted"',
    });
    expect(await check(folder)).toMatchObject({ commits: [], binaries: 0 });
  });

  it("gives the same tree again, and another once a file changes", async () => {
    folder = await testFolder({ "a.txt": "1\n" });
    const first = await read(folder);
    expect((await read(folder)).tree).toBe(first.tree);
    await folder.write({ "a.txt": "2\n" });
    expect((await read(folder)).tree).not.toBe(first.tree);
  });

  it("stops on a secret in a file without a value or a commit in the message", async () => {
    const token = fakeSecret("github-token");
    folder = await testFolder({ "src/api.ts": `const t = "${token}";\n` });
    const error = await refusal(check(folder));
    expect(error.message).toContain("- src/api.ts: GitHub token");
    expect(JSON.stringify(error) + error.message).not.toContain(token);
  });

  it("never takes a file as plain text that a filter such as git-crypt should encrypt", async () => {
    folder = await testFolder({
      ".gitattributes": "conf/*.yaml filter=git-crypt diff=git-crypt\nconf/open.yaml -filter\n",
      "conf/č-keys.yaml": "a: b\n",
      "conf/open.yaml": "a: b\n",
    });
    const stopped = await refusal(read(folder));
    expect(stopped.message).toContain("- conf/č-keys.yaml: filter git-crypt");
    expect(stopped.message).not.toContain("open.yaml");
    expect(stopped.hint).toContain("git show HEAD:<file>");

    // A repository without commits, whose attributes are only in its Git folder.
    await rm(join(folder.root, ".gitattributes"));
    await folder.git(["init", "--quiet", "--initial-branch=main"]);
    await mkdir(join(folder.root, ".git", "info"), { recursive: true });
    await writeFile(join(folder.root, ".git", "info", "attributes"), "*.yaml filter=sops\n");
    expect((await refusal(read(folder))).message).toContain("- conf/open.yaml: filter sops");
  });

  it("lets Git LFS files into a first commit", async () => {
    folder = await testFolder({ ".gitattributes": "*.psd filter=lfs\n", "a.psd": "x\n" });
    expect((await read(folder)).files.map(({ path }) => path)).toContain("a.psd");
  });

  it("refuses an empty folder, a repository inside, and one inside a larger repository", async () => {
    folder = await testFolder();
    expect((await refusal(read(folder))).message).toContain("no file here");
    await folder.write({ "a.txt": "a\n", "lib/b.txt": "b\n" });
    await folder.git(["init", "-q"], join(folder.root, "lib"));
    expect((await refusal(read(folder))).message).toContain("lib/ is a Git repository of its own");
    await folder.git(["init", "-q"], folder.outside);
    expect((await refusal(read(folder))).message).toContain("part of a larger Git repository");
  });

  it("refuses a folder in a checkout Git can't use, and one that looks like a repository", async () => {
    folder = await testFolder({ "a.txt": "a\n" });
    await mkdir(join(folder.outside, ".git"));
    expect((await refusal(read(folder))).message).toMatch(
      /^This folder is in the Git checkout .*, but Git can't use it as a repository\./,
    );
    await rm(join(folder.outside, ".git"), { recursive: true });
    await folder.write({ HEAD: "ref: refs/heads/main\n", "refs/heads/x": "" });
    await expect(read(folder)).rejects.toBeInstanceOf(PlantedRepositoryError);
  });

  it("treats a repository without commits the same, with its own ignore rules", async () => {
    folder = await testFolder({ "a.txt": "a\n", "private.txt": "p\n" });
    await folder.git(["init", "-q", "-b", "trunk"]);
    await folder.git(["add", "private.txt"]);
    await mkdir(join(folder.root, ".git/info"), { recursive: true });
    await folder.write({ ".git/info/exclude": "private.txt\n" });
    const contents = await read(folder);
    expect(contents).toMatchObject({ branch: "trunk", isRepo: true });
    expect(contents.files.map((file) => file.path)).toEqual(["a.txt"]);
    expect(await folder.git(["diff", "--cached", "--name-only"])).toBe("private.txt");
  });
});

describe("a repository's history", () => {
  async function repo(files: Record<string, string> = { "a.txt": "a\n" }) {
    folder = await testFolder();
    await folder.git(["init", "-q"]);
    return folder.commit("first", files);
  }

  it("covers the commits the destination doesn't have", async () => {
    const first = await repo();
    const second = await folder.commit("second", { "b č.txt": "b\n" });
    expect((await check(folder)).commits).toEqual([first, second]);
    expect((await check(folder, first)).commits).toEqual([second]);
    expect((await read(folder)).files.map((file) => file.path)).toEqual(["a.txt", "b č.txt"]);
  });

  it("names a secret in an old commit whose file is gone (SC-10203)", async () => {
    await repo();
    const token = fakeSecret("gitlab-token");
    const planted = await folder.commit("oops", { "conf/ž.ts": `const t = "${token}";\n` });
    await folder.git(["rm", "-q", "conf/ž.ts"]);
    await folder.git(["commit", "-q", "-m", "removed"]);
    const error = await refusal(check(folder));
    expect(error.message).toContain(`- conf/ž.ts, commit ${planted.slice(0, 12)}: GitLab token`);
    expect(error.message + error.hint).not.toContain(token);
    expect(error.hint).toContain("history");
  });

  it("finds one brought in only by a merge, on a side branch, or in a commit's message", async () => {
    await repo();
    const token = fakeSecret("github-token");
    await folder.git(["checkout", "-q", "-b", "side"]);
    const side = await folder.commit(`fix ${token}`, { "s.txt": "s\n" });
    await folder.git(["checkout", "-q", "main"]);
    await folder.commit("main", { "m.txt": "m\n" });
    await folder.git(["merge", "-q", "--no-commit", "--no-ff", "side"]);
    const merge = await folder.commit("merge", { "evil.ts": `x = "${token}"\n` });
    const { message } = await refusal(check(folder));
    expect(message).toContain(`- evil.ts, commit ${merge.slice(0, 12)}: GitHub token`);
    expect(message).toContain(`- the commit's message, commit ${side.slice(0, 12)}: GitHub token`);
    expect(message).not.toContain(token);
  });

  it("sees the real commits behind replaced ones", async () => {
    await repo();
    const bad = await folder.commit("bad", { "k.ts": `x = "${fakeSecret("github-token")}"\n` });
    await folder.git(["rm", "-q", "k.ts"]);
    await folder.git(["commit", "-q", "-m", "clean"]);
    const clean = await folder.git(["commit-tree", "HEAD^{tree}", "-m", "looks clean"]);
    await folder.git(["replace", bad, clean]);
    expect((await refusal(check(folder))).message).toContain("k.ts");
  });

  it("names a file that never leaves, also when the same text has an innocent name", async () => {
    await repo({ ".env.example": "A=1\n", "a.txt": "a\n" });
    const bad = await folder.commit("env", { ".env": "A=1\n" });
    await folder.git(["rm", "-q", ".env"]);
    await folder.git(["commit", "-q", "-m", "gone"]);
    const { message } = await refusal(check(folder));
    expect(message).toContain(`- .env, commit ${bad.slice(0, 12)}: a .env file`);
    expect(message).not.toContain(".env.example");
  });

  it("sends an encrypted .env file only when each version of it is encrypted (FR-11605)", async () => {
    const encrypted = (seed: string) => sopsDotenv({ DB_PASSWORD: sopsValue(seed) });
    await repo({ ".env": encrypted("1"), "a.txt": "a\n" });
    const good = await folder.commit("changed", { ".env": encrypted("2") });
    expect((await check(folder)).commits).toHaveLength(2);

    const password = fakeSecret("generic-password");
    const bad = await folder.commit("oops", { ".env": sopsDotenv({ DB_PASSWORD: password }) });
    await folder.commit("again", { ".env": encrypted("3") });
    // What the project's own scan leaves out doesn't open this check.
    await folder.write({
      "opscrew/scan.yaml": 'ignore:\n  - paths: [".env"]\n    reason: a test\n',
    });
    const error = await refusal(check(folder));
    expect(error.message).toContain(
      `- .env, commit ${bad.slice(0, 12)}: a .env file encrypted with SOPS, but with plain text in "DB_PASSWORD"`,
    );
    expect(error.message + error.hint).not.toContain(password);
    expect(error.hint).toContain("in each commit that is sent");
    // Only what the destination doesn't have counts.
    expect((await refusal(check(folder, good))).message).toContain(bad.slice(0, 12));
    expect((await check(folder, bad)).commits).toHaveLength(1);
  });

  it("still holds back a .env file that was plain once, or that git-crypt encrypted", async () => {
    await repo({ ".env": "A=1\n" });
    await folder.commit("encrypted", { ".env": dotenvxFile([`A=${dotenvxValue("a")}`]) });
    expect((await refusal(check(folder))).message).toMatch(/- \.env, commit \w+: a \.env file$/m);
    await rm(folder.outside, { recursive: true, force: true, maxRetries: 5 });
    await repo({ "a.txt": "a\n" });
    await writeFile(join(folder.root, "prod.env"), gitCryptBlob());
    await folder.commit("git-crypt");
    expect((await refusal(check(folder))).message).toContain(": a .env file\n");
  });

  it("names a plain value in another encrypted file, in the commit that has it", async () => {
    const password = fakeSecret("generic-password");
    await repo({ "conf/secrets.yaml": sopsYaml([`password: ${sopsValue("p")}`]) });
    expect((await check(folder)).commits).toHaveLength(1);
    const bad = await folder.commit("oops", {
      "conf/secrets.yaml": sopsYaml([`password: ${password}`]),
    });
    await folder.commit("again", {
      "conf/secrets.yaml": sopsYaml([`password: ${sopsValue("q")}`]),
    });
    const { message } = await refusal(check(folder));
    expect(message).toContain(
      `- conf/secrets.yaml, commit ${bad.slice(0, 12)}: Plain text in a file encrypted with SOPS: "password"`,
    );
    expect(message).not.toContain(password);
  });

  it("names every committed file the ignore rules match now, with its first commit", async () => {
    const first = await repo({ "old.dat": "x\n", "a.txt": "a\n" });
    await folder.git(["rm", "-q", "old.dat"]);
    const second = await folder.commit("second", { ".gitignore": "*.dat\n", "new.dat": "y\n" });
    await folder.commit("third", { "new.dat": "z\n" });
    expect((await check(folder)).ignored).toEqual([
      { path: "old.dat", commit: first },
      { path: "new.dat", commit: second },
    ]);
    expect((await check(folder, first)).ignored.map(({ path }) => path)).toEqual(["new.dat"]);
    await folder.commit("allow", { ".gitignore": "" });
    expect((await check(folder)).ignored).toEqual([]);
  });

  it("finds a secret in the message of a tag that was merged", async () => {
    await repo();
    const token = fakeSecret("github-token");
    const tagged = await folder.commit("side", { "s.txt": "s\n" });
    // Git keeps a merged tag's message only when the tag is signed, so the header is added by hand.
    const [head = "", ...rest] = (await folder.git(["cat-file", "commit", "HEAD"])).split("\n\n");
    const tag = [`object ${tagged}`, "type commit", "tag v1", "", `with ${token}`].join("\n ");
    const object = join(folder.outside, "merge");
    await writeFile(object, `${head}\nmergetag ${tag}\n\n${rest.join("\n\n")}\n`);
    const merge = await folder.git(["hash-object", "-t", "commit", "-w", object]);
    await folder.git(["reset", "-q", "--soft", merge]);
    const { message } = await refusal(check(folder));
    expect(message).toContain(
      `- the commit's header, such as a merged tag's message, commit ${merge.slice(0, 12)}: GitHub token`,
    );
    expect(message).not.toContain(token);
  });

  it("reads UTF-16 text, and counts the binary files it can't read", async () => {
    folder = await testFolder();
    await folder.git(["init", "-q"]);
    await writeFile(join(folder.root, "data"), Buffer.from([1, 0, 0, 0, 2, 0, 0, 0]));
    await folder.commit("first", { "logo.png": "x", "a.txt": "a\n" });
    expect((await check(folder)).binaries).toBe(2);
    const text = `\ufeff$t = "${fakeSecret("github-token")}"\r\n`;
    await writeFile(join(folder.root, "set.ps1"), Buffer.from(text, "utf16le"));
    await folder.commit("second");
    expect((await refusal(check(folder))).message).toContain("- set.ps1");
  });

  it("finds an age key, leaves guesses in test code out, and notices Git LFS", async () => {
    const guess = `const password = "${fakeSecret("generic-password")}";\n`;
    await repo({
      "src/x.test.ts": guess,
      ".gitattributes": "*.psd filter=lfs diff=lfs merge=lfs -text\n",
    });
    expect(await check(folder)).toMatchObject({ guessesLeftOut: 1, usesLfs: true });
    // Its line end written as text, so a letter stands right before the key.
    await folder.commit("key", { "notes.md": `key:\\n${fakeSecret("age")}\n` });
    expect((await refusal(check(folder))).message).toContain("notes.md");
  });

  it("refuses a detached HEAD and a shallow clone", async () => {
    await repo();
    await folder.commit("second", { "b.txt": "b\n" });
    const clone = join(folder.outside, "clone");
    await folder.git(["clone", "-q", "--depth=1", `file://${folder.root}`, clone]);
    expect((await refusal(read({ ...folder, root: clone }))).message).toContain("part of its hist");
    await folder.git(["checkout", "-q", "--detach"]);
    expect((await refusal(read(folder))).message).toContain("No branch");
  });

  it("stops at a history too large to check in full", async () => {
    await repo();
    const runner = new NodeCommandRunner();
    const deps = await createTestPhaseDeps({
      root: folder.root,
      env: folder.env,
      runner: {
        async run(command, args, options) {
          const result = await runner.run(command, args, options);
          return args.some((arg) => arg.startsWith("--batch-check"))
            ? { ...result, stdout: result.stdout.replace(/ \d+/g, " 300000000") }
            : result;
        },
      },
    });
    const run = withPublishSource(deps, async (source) =>
      checkContents(source, await readContents(source)),
    );
    expect((await refusal(run)).message).toContain("too much for OpsCrew to check in full");
  });

  it("refuses an old Git before anything else", async () => {
    folder = await testFolder({ "a.txt": "a\n" });
    const deps = await createTestPhaseDeps({
      root: folder.root,
      env: folder.env,
      runner: {
        run: async () => ({ exitCode: 0, stdout: "git version 2.30.9\n", stderr: "" }),
      },
    });
    expect((await refusal(withPublishSource(deps, readContents))).message).toContain("2.31");
  });
});
