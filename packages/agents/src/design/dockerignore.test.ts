import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DOCKERIGNORE_PROTECTIVE_RULES, renderDockerAssets } from "@opscrew/iac-templates";
import { type ProjectFacts, ProjectFactsSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { collectCodeChangeSignals, deriveCodeChanges } from "./code-changes";
import {
  analyzeDockerignore,
  analyzeOpenedFiles,
  keepOpenedOut,
  missingEnvExampleNames,
  openedFilesError,
  PROTECTIVE_SAMPLE_PATHS,
  patchDockerignore,
  patchEnvExample,
} from "./dockerignore";

function baseFacts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return ProjectFactsSchema.parse({
    name: "shop",
    languages: ["typescript"],
    packageManager: "pnpm",
    appKind: "api",
    frameworks: [],
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
    envVars: [],
    services: [],
    monorepo: false,
    appDir: ".",
    docker: {},
    git: {},
    ...overrides,
  });
}

describe("outdated .dockerignore and .env.example detection and minimal patching (#374)", () => {
  it("detects missing protective exclusions only (never build output/caches), normalises leading /, and is idempotent", () => {
    const existing = ["# Custom project rules", "local-scratch/", "/.git", "./.opscrew/", ""].join(
      "\n",
    );
    const first = patchDockerignore(existing);
    expect(first.changed).toBe(true);
    expect(first.conflicts).toEqual([]);
    // Leading `/` and `./` are normalised via BuildKit's dockerIgnoreRules.
    expect(first.missing).not.toContain(".git");
    expect(first.missing).not.toContain(".opscrew");
    expect(first.missing).toContain(".env");
    expect(first.missing).toContain("opscrew");
    // Build-output and cache directories are never added to an existing user-curated file.
    expect(first.missing).not.toContain("build");
    expect(first.missing).not.toContain("dist");
    expect(first.missing).not.toContain(".next");
    expect(first.missing).not.toContain("node_modules");
    expect(first.missing).not.toContain("__pycache__");
    expect(first.missing.some((r) => r.startsWith("!"))).toBe(false);
    expect(first.content.startsWith(existing)).toBe(true);
    expect(first.content).toContain("# Added by OpsCrew (protective exclusions):");
    expect(first.content).toContain("local-scratch/");

    // Second pass is 100% idempotent.
    const second = patchDockerignore(first.content);
    expect(second.changed).toBe(false);
    expect(second.missing).toEqual([]);
    expect(second.content).toBe(first.content);
  });

  it("treats protective rules that match an existing ! negation target as conflicts and recognises broader/allow-list coverage", () => {
    // `.env*` already covers `.env` and `.env.*`; `**/.env.*` conflicts with `!.env.production` and is not appended.
    const viteEnv = [".env*", "!.env.production", ""].join("\n");
    const envAnalysis = analyzeDockerignore(viteEnv);
    expect(envAnalysis.missing).not.toContain(".env");
    expect(envAnalysis.missing).not.toContain(".env.*");
    expect(envAnalysis.conflicts).toContain("**/.env.*");
    expect(envAnalysis.missing).not.toContain("**/.env.*");

    const envPatched = patchDockerignore(viteEnv);
    expect(envPatched.content).toContain("!.env.production");
    expect(envPatched.content).not.toMatch(/# Added by OpsCrew[\s\S]*\n\.env\.\*\n/);

    // Broader `.env*` + `**/.env*` already covers all four `.env` protective rules.
    const broadEnv = analyzeDockerignore(".env*\n**/.env*\n");
    expect(broadEnv.missing).not.toContain(".env");
    expect(broadEnv.missing).not.toContain(".env.*");
    expect(broadEnv.missing).not.toContain("**/.env");
    expect(broadEnv.missing).not.toContain("**/.env.*");

    // A plain allow-list `.dockerignore` (`*`) or one that only brings back files (`!package.json`)
    // excludes all 12 protective rules with no additions (finding 2).
    const plainAllow = patchDockerignore("*\n");
    expect(plainAllow.changed).toBe(false);
    expect(plainAllow.missing).toEqual([]);
    expect(plainAllow.conflicts).toEqual([]);
    expect(plainAllow.content).not.toContain("!.env.example");

    const fileOnlyAllow = patchDockerignore("*\n!package.json\n", ["package.json"]);
    expect(fileOnlyAllow.changed).toBe(false);
    expect(fileOnlyAllow.missing).toEqual([]);

    // An unlisted / gitignored folder (`!config` with no tracked files under it) or glob negation
    // (`!src/**`, `!**/config`) fails safe and still proposes the recursive `**/` secret rules.
    const untrackedFolderAllow = analyzeDockerignore("*\n!config\n", ["package.json"]);
    expect(untrackedFolderAllow.missing).toEqual(
      expect.arrayContaining(["**/.env", "**/.env.*", "**/*.pem", "**/*.key"]),
    );
    expect(analyzeDockerignore("*\n!src/**\n", ["src/a.ts"]).missing).toContain("**/.env");
    expect(analyzeDockerignore("*\n!**/config\n", ["package.json"]).missing).toContain("**/.env");

    // Railpack with a subfolder build context (`apps/api`) evaluates `!src` relative to `apps/api`.
    const railpackSubfolderFacts = baseFacts({
      languages: ["python"],
      packageManager: "pip",
      appDir: "apps/api",
      monorepo: true,
      docker: { dockerignore: "apps/api/.dockerignore" },
    });
    const railpackSubfolder = deriveCodeChanges(railpackSubfolderFacts, "railpack", undefined, {
      files: ["apps/api/.dockerignore", "apps/api/requirements.txt", "apps/api/src/main.py"],
      dockerignores: { "apps/api/.dockerignore": "*\n!src\n!requirements.txt\n" },
    });
    const railpackTask = railpackSubfolder.find((c) => c.kind === "dockerignore");
    expect(railpackTask?.path).toBe("apps/api/.dockerignore");
    expect(railpackTask?.reason).toContain("**/.env");

    // An allow-list file that brings folders back (`!src`, `!certs`) still needs recursive `**/`
    // secret exclusions so `src/.env` and `certs/server.key` stay out of the image (finding A).
    const folderAllow = analyzeDockerignore("*\n!src\n!certs\n");
    expect(folderAllow.missing).toEqual(
      expect.arrayContaining(["**/.env", "**/.env.*", "**/*.pem", "**/*.key"]),
    );
    expect(folderAllow.missing).not.toContain(".git");
    expect(folderAllow.missing).not.toContain(".env");
    expect(folderAllow.missing).not.toContain("opscrew");
    expect(folderAllow.missing.some((r) => r.startsWith("!"))).toBe(false);

    // A protective rule written before a `!src` folder line is undone by `!src`, so it must be
    // appended after `!src`, and patching a second time is a no-op (round 4 finding 1).
    const undoneBeforeFolder = patchDockerignore("*\n**/.env\n!src\n");
    expect(undoneBeforeFolder.changed).toBe(true);
    expect(undoneBeforeFolder.missing).toContain("**/.env");
    expect(patchDockerignore(undoneBeforeFolder.content).changed).toBe(false);

    // Every protective rule has a sample path in PROTECTIVE_SAMPLE_PATHS (Nit).
    for (const rule of DOCKERIGNORE_PROTECTIVE_RULES) {
      expect(PROTECTIVE_SAMPLE_PATHS[rule], `missing sample path for ${rule}`).toBeDefined();
    }

    // Invariant: OpsCrew's own rendered starter `.dockerignore` is never flagged or patched (round 6 B1).
    const starter = renderDockerAssets(baseFacts(), {
      dockerfile: false,
      appPort: 3000,
      healthPath: "/health",
    }).find((f) => f.path === ".dockerignore")?.content;
    expect(starter).toBeDefined();
    expect(patchDockerignore(starter ?? "", [])).toEqual({
      changed: false,
      content: starter,
      missing: [],
      conflicts: [],
    });
  });

  it("derives an update task for an incomplete .dockerignore, skips buildpacks, and respects Dockerfile-specific overrides", () => {
    const facts = baseFacts({
      docker: { dockerfile: "Dockerfile", dockerignore: ".dockerignore" },
    });
    const incomplete = deriveCodeChanges(facts, "own-dockerfile", undefined, {
      files: ["Dockerfile", ".dockerignore"],
      dockerignores: { ".dockerignore": ".git\nnode_modules\n" },
    });
    const task = incomplete.find((c) => c.kind === "dockerignore");
    expect(task).toBeDefined();
    expect(task?.path).toBe(".dockerignore");
    expect(task?.reason).toContain("missing protective exclusions");

    // Buildpacks do not read `.dockerignore`: skip the update branch.
    const buildpacks = deriveCodeChanges(facts, "buildpacks", undefined, {
      files: ["Dockerfile", ".dockerignore"],
      dockerignores: { ".dockerignore": ".git\n" },
    });
    expect(buildpacks.find((c) => c.kind === "dockerignore")).toBeUndefined();

    // Complete .dockerignore produces no task.
    const complete = deriveCodeChanges(facts, "own-dockerfile", undefined, {
      files: ["Dockerfile", ".dockerignore"],
      dockerignores: { ".dockerignore": `${DOCKERIGNORE_PROTECTIVE_RULES.join("\n")}\n` },
    });
    expect(complete.find((c) => c.kind === "dockerignore")).toBeUndefined();

    // Dockerfile-specific `<Dockerfile>.dockerignore` override is checked instead of root `.dockerignore`.
    const monoFacts = baseFacts({
      appDir: "apps/api",
      monorepo: true,
      docker: { dockerfile: "apps/api/Dockerfile", dockerignore: ".dockerignore" },
    });
    const override = deriveCodeChanges(monoFacts, "own-dockerfile", undefined, {
      files: [".dockerignore", "apps/api/Dockerfile", "apps/api/Dockerfile.dockerignore"],
      dockerignores: {
        ".dockerignore": `${DOCKERIGNORE_PROTECTIVE_RULES.join("\n")}\n`,
        "apps/api/Dockerfile.dockerignore": ".git\n",
      },
    });
    const overrideTask = override.find((c) => c.kind === "dockerignore");
    expect(overrideTask?.path).toBe("apps/api/Dockerfile.dockerignore");
  });

  it("detects missing .env.example variable names (names only, never values) and patches idempotently", () => {
    const existing = "# Custom header\nDATABASE_URL=\n";
    expect(missingEnvExampleNames(existing, ["DATABASE_URL", "STRIPE_KEY", "API_URL"])).toEqual([
      "STRIPE_KEY",
      "API_URL",
    ]);
    const patched = patchEnvExample(existing, ["DATABASE_URL", "STRIPE_KEY"]);
    expect(patched.changed).toBe(true);
    expect(patched.content.startsWith(existing)).toBe(true);
    expect(patched.content).toContain("STRIPE_KEY=\n");
    expect(patchEnvExample(patched.content, ["DATABASE_URL", "STRIPE_KEY"]).changed).toBe(false);

    const facts = baseFacts({
      envVars: [
        { name: "DATABASE_URL", files: ["src/db.ts"], secretLikely: true, clientExposed: false },
        { name: "STRIPE_KEY", files: ["src/pay.ts"], secretLikely: true, clientExposed: false },
      ],
    });
    const changes = deriveCodeChanges(facts, "generated-dockerfile", undefined, {
      files: [".env.example"],
      envExample: { path: ".env.example", content: existing },
    });
    const envTask = changes.find((c) => c.kind === "env-example");
    expect(envTask?.path).toBe(".env.example");
    expect(envTask?.reason).toContain("STRIPE_KEY");
    expect(envTask?.reason).toContain("never values");
  });

  it("never picks a sibling app's .env.example in a multi-app monorepo (#374)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-374-sibling-"));
    try {
      const sibling = join(root, "apps/admin/.env.example");
      await mkdir(dirname(sibling), { recursive: true });
      await writeFile(sibling, "ADMIN_ONLY=\n", "utf8");
      await mkdir(join(root, "apps/web"), { recursive: true });
      await writeFile(join(root, "apps/web/package.json"), "{}", "utf8");

      const webFacts = baseFacts({
        appDir: "apps/web",
        monorepo: true,
        envVars: [
          {
            name: "DATABASE_URL",
            files: ["apps/web/src/db.ts"],
            secretLikely: true,
            clientExposed: false,
          },
        ],
      });
      const signals = await collectCodeChangeSignals(root, webFacts);
      expect(signals.envExample).toBeUndefined();
      const changes = deriveCodeChanges(webFacts, "generated-dockerfile", undefined, signals);
      expect(changes.find((c) => c.path === "apps/admin/.env.example")).toBeUndefined();

      // When a root `.env.example` exists for a subfolder app, design proposes updating it
      // (rather than saying the app "has no .env.example", finding B).
      await writeFile(join(root, ".env.example"), "OTHER_VAR=\n", "utf8");
      const withRootSignals = await collectCodeChangeSignals(root, webFacts);
      expect(withRootSignals.envExample?.path).toBe(".env.example");
      const withRootChanges = deriveCodeChanges(
        webFacts,
        "generated-dockerfile",
        undefined,
        withRootSignals,
      );
      const envTask = withRootChanges.find((c) => c.kind === "env-example");
      expect(envTask?.path).toBe(".env.example");
      expect(envTask?.reason).toContain("Update .env.example to list 1 missing");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips container-only recommendations for native apps without a container build", () => {
    const nativeFacts = baseFacts({
      appKind: "worker",
      docker: {},
    });
    const changes = deriveCodeChanges(nativeFacts, undefined, undefined, {
      files: ["README.md"],
    });
    expect(changes.find((c) => c.kind === "dockerfile")).toBeUndefined();
    expect(changes.find((c) => c.kind === "dockerignore")).toBeUndefined();
    expect(changes.find((c) => c.kind === "health-endpoint")).toBeUndefined();
  });
});

describe("further files to keep out (085)", () => {
  it("adds each one the file doesn't cover, once", () => {
    const { content } = patchDockerignore("node_modules\n", undefined, [
      "web/.npmrc",
      "a[b]/.npmrc",
    ]);
    expect(content.split("\n")).toEqual(expect.arrayContaining(["web/.npmrc", "a?b?/.npmrc"]));
    const again = patchDockerignore(content, undefined, ["web/.npmrc", "a[b]/.npmrc"]);
    expect(again.changed).toBe(false);
    expect(analyzeDockerignore(content).missing).toEqual([]);
  });
});

describe("files Git keeps encrypted (feature 116)", () => {
  const opened = {
    files: ["conf/a.yaml", "secrets/deep/b.json"],
    ignorePatterns: ["conf/a.yaml", "secrets/**", "**/*.keys"],
  };

  it("adds the patterns the file says nothing about, below its own lines, once", () => {
    const first = keepOpenedOut("node_modules\nsecrets", opened);
    expect(first.missing).toEqual(["conf/a.yaml", "**/*.keys"]);
    expect(first.content).toMatch(/^node_modules\nsecrets\n# .+\nconf\/a\.yaml\n\*\*\/\*\.keys\n$/);
    expect(keepOpenedOut(first.content, opened)).toEqual({ content: first.content, missing: [] });
    expect(keepOpenedOut("*\n!src\n", opened).missing).toEqual([]);
    // A file without them stays as it is, to the byte.
    expect(keepOpenedOut("a\r\nb", { files: [], ignorePatterns: [] }).content).toBe("a\r\nb");
  });

  it("names what a `!` line lets into the image", () => {
    expect(analyzeOpenedFiles("*\n!conf\n", opened).letThrough).toEqual(["conf/a.yaml"]);
    expect(analyzeOpenedFiles("*\n!conf\nconf/*.yaml\n", opened).letThrough).toEqual([]);
    const { message } = openedFilesError(".dockerignore", ["conf/a\u001b[2K\n.yaml"]);
    expect(message).toContain("conf/a\\u001b[2K\\u000a.yaml");
  });

  async function changesOf(files: Record<string, string>, ignore: string) {
    const root = await mkdtemp(join(tmpdir(), "opscrew-ignore-"));
    try {
      for (const [path, text] of Object.entries({ ...files, ".dockerignore": ignore })) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      const facts = baseFacts({ docker: { dockerignore: ".dockerignore" } });
      const signals = await collectCodeChangeSignals(root, facts);
      return deriveCodeChanges(facts, "generated-dockerfile", undefined, signals);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const complete = `${DOCKERIGNORE_PROTECTIVE_RULES.join("\n")}\n`;
  const value = "do-not-show-this";
  const repo = {
    ".gitattributes": "conf/** filter=git-crypt diff=git-crypt\n",
    "conf/a.yaml": `password: ${value}\n`,
  };

  it("has design propose the missing patterns", async () => {
    const change = (await changesOf(repo, complete)).find(({ kind }) => kind === "dockerignore");
    expect(change?.reason).toContain("missing protective exclusions (conf/**)");
    expect(JSON.stringify(change)).not.toContain(value);
  });

  it("stops design when the user's file lets one through, by its path only", async () => {
    const error = await changesOf(repo, `${complete}*\n!conf\n`).catch((e) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error.message).toContain(".dockerignore lets conf/a.yaml into the app's image");
    expect(error.hint).toContain("starts with `!`");
    expect(error.message + error.hint).not.toContain(value);
  });

  it("changes nothing for a repository without encrypted files", async () => {
    const plain = { "conf/a.yaml": "a: b\n" };
    const ignores = [complete, `${complete}*\n!conf\n`, "node_modules\n"];
    for (const ignore of ignores) {
      const without = await changesOf(plain, ignore);
      const textOnly = await changesOf({ ...plain, ".gitattributes": "* text=auto\n" }, ignore);
      expect(textOnly).toEqual(without);
    }
  });
});
