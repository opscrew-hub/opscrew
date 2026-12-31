import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimLocalState, localStateProblem, requireOwnLocalState, shellName } from "./local-state";
import { clearProjectHomeCache, legacyProjectIdFor, resolveProjectPaths } from "./paths";
import { sha256Hex } from "./values";

const POSIX = process.platform !== "win32";

/** What the drive of the temporary folder does with names, tried on it. */
const DRIVE = (() => {
  const dir = mkdtempSync(path.join(tmpdir(), "opscrew-local-state-drive-"));
  try {
    mkdirSync(path.join(dir, "Apps"));
    const ignoresCase = existsSync(path.join(dir, "apps"));
    for (const n of [1, 2, 3, 4]) mkdirSync(path.join(dir, `.opscrea${n}`));
    mkdirSync(path.join(dir, ".opscrew", "here"), { recursive: true });
    // `OP`, four hexadecimal digits of the name, `~1`: the fifth name of one start gets it.
    const listed = POSIX
      ? ""
      : execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", "/ad", dir], { encoding: "utf8" });
    const hashed = /(\S+~\d+)\s+\.opscrew\s*$/m.exec(listed)?.[1];
    return { ignoresCase, hashed: hashed?.startsWith("OPSCRE") ? undefined : hashed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
/** Why a test can't run here, at the end of its name. */
const needs = (what: string, there: boolean) => (there ? "" : ` (skipped: ${what})`);
let tmp: string;
let root: string;

beforeEach(async () => {
  clearProjectHomeCache();
  tmp = realpathSync.native(await mkdtemp(path.join(tmpdir(), "opscrew-local-state-")));
  root = path.join(tmp, "shop");
  await mkdir(root);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

/** The mark that OpsCrew was in `dir` before any record. */
const markOf = (dir: string) => path.join(tmp, "home", "local-state", sha256Hex(dir));

function git(cwd: string, ...args: string[]): string {
  const config = ["user.name=t", "user.email=t@example.com", "protocol.file.allow=always"];
  return execFileSync("git", [...config.flatMap((c) => ["-c", c]), ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
}

async function put(file: string, text = "{}") {
  await mkdir(path.dirname(path.join(tmp, file)), { recursive: true });
  await writeFile(path.join(tmp, file), text);
}

/** A repository at `dir` that tracks `files`. */
async function repository(dir: string, ...files: string[]) {
  await mkdir(path.join(tmp, dir), { recursive: true });
  git(path.join(tmp, dir), "init", "-q");
  for (const file of [...files, "README.md"]) await put(`${dir}/${file}`);
  git(path.join(tmp, dir), "add", "-f", ".");
  git(path.join(tmp, dir), "commit", "-q", "-m", "app");
}

/** The paths OpsCrew has for `dir`, as a command resolves them now. */
function pathsOf(dir = root) {
  clearProjectHomeCache();
  return resolveProjectPaths(dir, { env: { OPSCREW_HOME: path.join(tmp, "home") } });
}

describe("records Git tracks", () => {
  it.each([
    "server.json",
    "recovery.json",
    "approvals.jsonl",
    "plans/x.tfplan",
    "apps/blog/server.json",
    "environments/dev/server.json",
    "scan.json",
  ])("stop: .opscrew/%s", async (file) => {
    await repository("shop", `.opscrew/${file}`);
    const problem = localStateProblem(pathsOf());
    expect(problem?.code).toBe("PHASE_PRECONDITION");
    expect(problem?.message).toContain(`OpsCrew's own records in Git (.opscrew/${file})`);
    expect(() => requireOwnLocalState(pathsOf())).toThrow("may be someone else's");
  });

  it("stop also when OpsCrew ran here before, and name three files at most", async () => {
    await repository("shop", ...["a", "b", "c", "d", "e"].map((name) => `.opscrew/${name}`));
    await mkdir(pathsOf().projectHomeDir, { recursive: true });
    expect(localStateProblem(pathsOf())?.message).toContain(
      "(.opscrew/a, .opscrew/b, .opscrew/c and 2 more)",
    );
  });

  it("stop in a folder below the repository's root, in a worktree and in a submodule", async () => {
    await repository("shop", ".opscrew/server.json", "apps/web/.opscrew/server.json");
    expect(localStateProblem(pathsOf(path.join(root, "apps", "web")))?.message).toContain(
      "(.opscrew/server.json)",
    );
    const worktree = path.join(tmp, "worktree");
    git(root, "worktree", "add", "-q", worktree);
    expect(localStateProblem(pathsOf(worktree))).toBeDefined();
    await repository("outer");
    git(path.join(tmp, "outer"), "submodule", "add", "-q", root, "inner");
    expect(localStateProblem(pathsOf(path.join(tmp, "outer", "inner")))).toBeDefined();
  });

  it("stop when .opscrew itself is a submodule", async () => {
    await repository("records", "server.json");
    await repository("shop");
    git(root, "submodule", "add", "-q", path.join(tmp, "records"), ".opscrew");
    expect(localStateProblem(pathsOf())?.message).toContain("in Git (.opscrew)");
  });

  it.runIf(POSIX)("stop when .opscrew is a link the repository brought", async () => {
    await repository("shop", "records/server.json");
    await symlink("records", path.join(root, ".opscrew"));
    git(root, "add", "-f", ".opscrew");
    expect(localStateProblem(pathsOf())?.message).toContain("in Git (.opscrew)");
  });

  it.skipIf(POSIX)("stop whatever the case and under the short name Windows gives", async () => {
    await repository("shop", ".OpsCrew/server.json");
    const blob = git(root, "rev-parse", "HEAD:README.md").trim();
    git(root, "update-index", "--add", "--cacheinfo", `100644,${blob},OPSCRE~1/server.json`);
    const problem = localStateProblem(pathsOf());
    expect(problem?.message).toContain(".OpsCrew/server.json");
    expect(problem?.message).toContain("OPSCRE~1/server.json");
    expect(problem?.hint).toContain("git rm -r --cached");
  });

  it.runIf(DRIVE.hashed !== undefined)(
    `stop under the hashed short name Windows gives a fifth name${needs("this drive gives no such names", DRIVE.hashed !== undefined)}`,
    async () => {
      const short = DRIVE.hashed ?? "";
      const fill = [1, 2, 3, 4].map((n) => `.opscrea${n}/x`);
      await repository("theirs", ...fill, ".opscrew/.gitignore");
      const theirs = path.join(tmp, "theirs");
      const blob = git(theirs, "hash-object", "-w", "README.md").trim();
      git(theirs, "update-index", "--add", "--cacheinfo", `100644,${blob},${short}/server.json`);
      git(theirs, "commit", "-q", "-m", "records");
      git(tmp, "clone", "-q", theirs, "mine");
      const mine = path.join(tmp, "mine");
      expect(readdirSync(path.join(mine, ".opscrew")).sort()).toEqual([
        ".gitignore",
        "server.json",
      ]);
      const problem = localStateProblem(pathsOf(mine));
      expect(problem?.message).toContain(`in Git (${short}/server.json)`);
      expect(problem?.hint).toContain(`\`git rm -r --cached ${short}\``);
      git(mine, "rm", "-r", "-q", "--cached", short);
      expect(localStateProblem(pathsOf(mine))?.message).not.toContain("in Git");
    },
  );

  it.runIf(DRIVE.ignoresCase)(
    `stop when Git has another case for a folder above${needs("this drive tells cases apart", DRIVE.ignoresCase)}`,
    async () => {
      await repository("theirs", "Apps/web/package.json");
      const theirs = path.join(tmp, "theirs");
      const blob = git(theirs, "hash-object", "-w", "README.md").trim();
      const file = "apps/web/.opscrew/server.json";
      git(
        theirs,
        "-c",
        "core.ignorecase=false",
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${blob},${file}`,
      );
      git(theirs, "commit", "-q", "-m", "records");
      git(tmp, "clone", "-q", theirs, "mine");
      const web = path.join(tmp, "mine", "Apps", "web");
      expect(readdirSync(web).sort()).toEqual([".opscrew", "package.json"]);
      for (const dir of [web, path.join(tmp, "mine", "apps", "web")]) {
        const problem = localStateProblem(pathsOf(dir));
        expect(problem?.message).toContain(`in Git (${file})`);
        expect(problem?.hint).toContain("`git rm -r --cached :/apps/web/.opscrew`");
      }
      git(web, "rm", "-r", "-q", "--cached", ":/apps/web/.opscrew");
      expect(localStateProblem(pathsOf(web))?.message).not.toContain("in Git");
    },
  );

  it("don't stop another folder of the repository", async () => {
    await repository("shop", "apps/web/.opscrew/server.json", "apps/api/package.json");
    await mkdir(path.join(root, "apps", "api", ".opscrew"));
    expect(localStateProblem(pathsOf(path.join(root, "apps", "api")))).toBeUndefined();
    await mkdir(path.join(root, ".opscrew"));
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it("stop also in a folder OpsCrew was in before them, and in a run that restored its own", async () => {
    await repository("shop");
    claimLocalState(pathsOf());
    await put("shop/.opscrew/server.json");
    git(root, "add", "-f", ".");
    expect(localStateProblem(pathsOf())?.message).toContain("in Git");
    await rm(markOf(root), { recursive: true });
    claimLocalState(pathsOf(), true);
    expect(existsSync(markOf(root))).toBe(false);
  });

  it("stop in a folder below whose tracked files make it look like a repository of its own", async () => {
    await repository("shop", "apps/web/README.md");
    const web = path.join(root, "apps", "web");
    claimLocalState(pathsOf(web));
    await put("shop/apps/web/HEAD", "ref: refs/heads/main\n");
    await put("shop/apps/web/config", "[core]\n\tbare = true\n");
    for (const file of ["objects/x", "refs/x", ".opscrew/server.json"]) {
      await put(`shop/apps/web/${file}`);
    }
    git(root, "add", "-f", ".");
    git(root, "commit", "-q", "-m", "records");
    expect(localStateProblem(pathsOf(web))?.message).toContain("in Git (.opscrew/server.json)");
    await rm(markOf(web), { recursive: true });
    claimLocalState(pathsOf(web), true);
    expect(existsSync(markOf(web))).toBe(false);
  });

  it.runIf(POSIX)(
    "show the names of tracked files without the characters a terminal acts on",
    async () => {
      const tricky = ".opscrew/\u001b[2K\rRun this first";
      const long = `.opscrew/${"x".repeat(200)}`;
      await repository("shop", tricky, long);
      const blob = git(root, "rev-parse", "HEAD:README.md").trim();
      const folder = ".opscrew:\u001b[2Kx";
      git(root, "update-index", "--add", "--cacheinfo", `100644,${blob},${folder}/server.json`);
      const problem = localStateProblem(pathsOf());
      const text = `${problem?.message} ${problem?.hint}`;
      for (const char of ["\u001b", "\r"]) expect(text).not.toContain(char);
      expect(problem?.message).toContain(".opscrew/\\u001b[2K\\u000dRun this first");
      expect(problem?.message).toContain(`.opscrew/${"x".repeat(71)}…`);
      expect(problem?.message).not.toContain("x".repeat(72));
      expect(problem?.hint).toContain(".opscrew:\\u001b[2Kx");
    },
  );

  it.runIf(POSIX)("give a folder's whole name in the command, however long", async () => {
    const parent = "x".repeat(90);
    await repository("shop", `${parent.toUpperCase()}/.opscrew/server.json`);
    // Only Git has the other name, whether or not the disk tells the two apart.
    await rm(path.join(root, parent.toUpperCase()), { recursive: true });
    await mkdir(path.join(root, parent, ".opscrew"), { recursive: true });
    const problem = localStateProblem(pathsOf(path.join(root, parent)));
    expect(problem?.hint).toContain(`git rm -r --cached :/${parent.toUpperCase()}/.opscrew`);
    expect(problem?.message).not.toContain("X".repeat(81));
  });

  it("stop whatever repository, index or path rule the environment points Git at", async () => {
    await repository("shop", ".opscrew/server.json");
    await repository("other");
    vi.stubEnv("GIT_DIR", path.join(tmp, "other", ".git"));
    vi.stubEnv("GIT_INDEX_FILE", path.join(tmp, "none"));
    vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
    expect(localStateProblem(pathsOf())).toBeDefined();
  });

  it("keep the files on this computer with the first way out, and delete them with the second", async () => {
    await repository("shop", ".opscrew/server.json");
    const hint = localStateProblem(pathsOf())?.hint ?? "";
    const commands = [...hint.matchAll(/`(git [^`]+)`/g)].map((match) => match[1] ?? "");
    expect(commands).toEqual(["git rm -r --cached .opscrew", "git rm -r .opscrew"]);
    expect(hint).toContain("`npx opscrew secrets restore`");
    expect(hint).toContain("Git deletes them on every other computer that pulls the commit");
    expect(hint).toMatch(/someone you work with set it up, ask them.*stranger's repository, run/);
    await mkdir(pathsOf().projectHomeDir, { recursive: true });
    git(root, "rm", "-r", "-q", "--cached", ".opscrew");
    expect(await readFile(path.join(root, ".opscrew", "server.json"), "utf8")).toBe("{}");
    expect(localStateProblem(pathsOf())).toBeUndefined();

    git(root, "reset", "-q", "--hard");
    git(root, "rm", "-r", "-q", ".opscrew");
    expect(existsSync(path.join(root, ".opscrew"))).toBe(false);
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });
});

describe("records Git does not track", () => {
  it("are this computer's when OpsCrew has a folder for the project, whether .gitignore names them or not", async () => {
    await repository("shop", ".opscrew/.gitignore", "apps/web/README.md");
    await put("shop/.opscrew/server.json");
    await mkdir(pathsOf().projectHomeDir, { recursive: true });
    expect(localStateProblem(pathsOf())).toBeUndefined();
    await put("shop/.gitignore", ".opscrew/\n");
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it("are this computer's when OpsCrew was here before them, at the root and in a folder below", async () => {
    await repository("shop", "apps/web/README.md");
    const web = path.join(root, "apps", "web");
    for (const dir of [root, web]) claimLocalState(pathsOf(dir));
    await put("shop/.opscrew/server.json");
    await put("shop/apps/web/.opscrew/recovery.json");
    for (const dir of [root, web]) expect(localStateProblem(pathsOf(dir))).toBeUndefined();
    // An origin added later gives the project another folder, not another mark.
    git(root, "remote", "add", "origin", "https://github.com/example/shop.git");
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it.each(["server.json", "environments/dev/server.json", "apps/blog/recovery.json"])(
    "stop in an unpacked archive after `git init`: .opscrew/%s",
    async (file) => {
      await put(`shop/.opscrew/${file}`);
      await put("shop/.gitignore", ".opscrew/\n");
      git(root, "init", "-q");
      git(root, "add", ".");
      git(root, "commit", "-q", "-m", "app");
      const problem = localStateProblem(pathsOf());
      expect(problem?.message).toContain("nothing on this computer shows that OpsCrew wrote them");
      expect(problem?.message).not.toContain("git status");
      expect(problem?.hint).toContain(`make the empty folder ${markOf(root)}`);
      claimLocalState(pathsOf());
      expect(localStateProblem(pathsOf())).toBeDefined();
      await mkdir(markOf(root), { recursive: true });
      expect(localStateProblem(pathsOf())).toBeUndefined();
    },
  );

  it.runIf(POSIX)("stop when a link leads out of the folder", async () => {
    await repository("shop");
    await put("theirs/server.json");
    await mkdir(path.join(root, ".opscrew", "apps"), { recursive: true });
    await symlink(path.join(tmp, "theirs"), path.join(root, ".opscrew", "apps", "blog"));
    expect(localStateProblem(pathsOf())).toBeDefined();
  });

  it.each(["kubernetes.staging.json", "kubernetes.json"])(
    "stop at a Kubernetes cluster's record %s",
    async (name) => {
      await repository("shop");
      await put(`shop/.opscrew/${name}`);
      expect(localStateProblem(pathsOf())).toBeDefined();
    },
  );

  it("are named in a way out that cmd.exe and a POSIX shell both take", () => {
    expect(shellName(".opscrew")).toBe(".opscrew");
    expect(shellName("OPD1EA~1")).toBe("OPD1EA~1");
    expect(shellName(":/My Apps/web/.opscrew")).toBe('":/My Apps/web/.opscrew"');
    expect(shellName(":/R&D/.opscrew")).toBe('":/R&D/.opscrew"');
    // What a shell reads inside double quotes too is quoted for a POSIX shell alone.
    expect(shellName("$HOME/.opscrew")).toBe("'$HOME/.opscrew'");
    expect(shellName('a "b"/.opscrew')).toBe("'a \"b\"/.opscrew'");
    expect(shellName("it's $5/.opscrew")).toBe("'it'\\''s $5/.opscrew'");
  });

  it("go on without a mark when they lead nowhere", async () => {
    await repository("shop");
    await put("shop/.opscrew/approvals.jsonl");
    await put("shop/.opscrew/values/app.json");
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it("are claimed while they lead nowhere, so a record written later counts", async () => {
    await repository("shop");
    await put("shop/.opscrew/secrets.json");
    await put("shop/.opscrew/.DS_Store");
    claimLocalState(pathsOf());
    expect(existsSync(markOf(root))).toBe(true);
    await put("shop/.opscrew/server.json");
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it("are this computer's in a run that put them there itself", async () => {
    await repository("shop");
    await put("shop/.opscrew/server.json");
    claimLocalState(pathsOf());
    expect(localStateProblem(pathsOf())).toBeDefined();
    claimLocalState(pathsOf(), true);
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });
});

describe("records where Git can't say", () => {
  it("stop while OpsCrew has no folder of its own for the project", async () => {
    await put("shop/.opscrew/server.json");
    const problem = localStateProblem(pathsOf());
    const home = path.join(tmp, "home", "projects", legacyProjectIdFor(root));
    expect(problem?.message).toContain("nothing on this computer shows that OpsCrew wrote them");
    expect(problem?.message).not.toContain("git status");
    expect(problem?.hint).toContain(`delete ${path.join(root, ".opscrew")}`);
    expect(problem?.hint).toContain(`rename its earlier folder in ${path.dirname(home)}`);
    await mkdir(home, { recursive: true });
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it("stop in an archive unpacked inside another repository", async () => {
    await repository("shop");
    await put("shop/unpacked/.opscrew/server.json");
    const inside = path.join(root, "unpacked");
    expect(localStateProblem(pathsOf(inside))?.message).toContain("nothing on this computer shows");
  });

  it("stop with a repository Git refuses to read, and say so", async () => {
    await repository("shop", ".opscrew/server.json");
    await writeFile(path.join(root, ".git", "index"), "not an index");
    expect(localStateProblem(pathsOf())?.message).toContain("`git status` shows why");
  });

  it("stop in a checkout Git can't read although OpsCrew was here before, and say what to do", async () => {
    await repository("shop");
    claimLocalState(pathsOf());
    await mkdir(pathsOf().projectHomeDir, { recursive: true });
    await put("shop/.opscrew/server.json");
    expect(localStateProblem(pathsOf())).toBeUndefined();
    await writeFile(path.join(root, ".git", "index"), "not an index");
    const problem = localStateProblem(pathsOf());
    expect(problem?.message).toContain("`git status` shows why");
    expect(problem?.hint).toContain(`Run \`git status\` in ${root}`);
    expect(problem?.hint).not.toContain("make the empty folder");
    vi.stubEnv("PATH", path.join(tmp, "nothing"));
    vi.stubEnv("Path", path.join(tmp, "nothing"));
    expect(localStateProblem(pathsOf())?.message).toContain("`git status` shows why");
    // Records that lead nowhere still count once OpsCrew was here before them.
    await rm(path.join(root, ".opscrew", "server.json"));
    await put("shop/.opscrew/approvals.jsonl");
    expect(localStateProblem(pathsOf())).toBeUndefined();
  });

  it("stop without git on this computer", async () => {
    await repository("shop", ".opscrew/server.json");
    vi.stubEnv("PATH", path.join(tmp, "nothing"));
    vi.stubEnv("Path", path.join(tmp, "nothing"));
    expect(localStateProblem(pathsOf())?.message).toContain("`git status` shows why");
  });

  it("go on with what a scan writes, and further down with a record they stop", async () => {
    for (const name of ["scan.json", "state.json", "costs.jsonl", ".gitignore"]) {
      await put(`shop/.opscrew/${name}`);
    }
    await mkdir(path.join(root, ".opscrew", "apps", "blog"), { recursive: true });
    expect(localStateProblem(pathsOf())).toBeUndefined();
    await put("shop/.opscrew/apps/blog/recovery.json");
    expect(localStateProblem(pathsOf())).toBeDefined();
  });

  it("are this computer's once OpsCrew was here before them, which makes no project folder", async () => {
    claimLocalState(pathsOf());
    await put("shop/.opscrew/server.json");
    expect(localStateProblem(pathsOf())).toBeUndefined();
    expect(existsSync(pathsOf().projectHomeDir)).toBe(false);
  });

  it("are claimed after a scan, and not when they were there first", async () => {
    await put("shop/.opscrew/scan.json");
    claimLocalState(pathsOf());
    expect(existsSync(markOf(root))).toBe(true);
    await put("other/.opscrew/server.json");
    claimLocalState(pathsOf(path.join(tmp, "other")));
    // Without Git's word, not in a run that restored them either.
    claimLocalState(pathsOf(path.join(tmp, "other")), true);
    expect(existsSync(markOf(path.join(tmp, "other")))).toBe(false);
  });
});

it("a project without .opscrew has no problem", () => {
  expect(localStateProblem(pathsOf())).toBeUndefined();
});
