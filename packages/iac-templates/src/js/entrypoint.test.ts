import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  JS_ENTRYPOINT_PATH,
  JS_IMAGE_ENTRYPOINT,
  JS_RUNTIME_USER,
  JS_TMPFS,
  type JsEntrypointOptions,
  jsEntrypointSh,
  jsStopGraceSeconds,
} from "./entrypoint";
import { nodeHeapMb, nodeMemoryEnv, nodeMemorySh } from "./memory";

describe("the image's entrypoint", () => {
  it("runs tini as PID 1 without -g, as uid 10001 with a /tmp only that user can open", () => {
    expect(JS_IMAGE_ENTRYPOINT).toEqual(["/usr/local/bin/tini", "--", JS_ENTRYPOINT_PATH]);
    expect(JS_RUNTIME_USER).toBe("10001:10001");
    expect(JS_TMPFS).toBe("/tmp:mode=0700,uid=10001,gid=10001");
  });

  it("gives the app ten seconds after the drain to close", () => {
    expect(jsStopGraceSeconds(30)).toBe(40);
  });

  it("sizes the heap only on Node.js", () => {
    const web = ["x"];
    expect(jsEntrypointSh({ runtime: "node", folder: "/app", web })).toContain(
      "\nopscrew_node_memory\n",
    );
    for (const runtime of ["bun", "deno"] as const) {
      expect(jsEntrypointSh({ runtime, folder: "/app", web })).not.toContain("NODE_OPTIONS");
    }
  });

  it("quotes every word a shell would read, and refuses roots it can't hold and no command", () => {
    const of = (web: string[] | string) =>
      jsEntrypointSh({ runtime: "bun", folder: "/app/my api", web }).trimEnd().split("\n");
    expect(of(["bun", "src/$(id).ts", "it's"]).slice(-2)).toEqual([
      "cd '/app/my api'",
      `exec bun 'src/$(id).ts' 'it'\\''s'`,
    ]);
    expect(of("PORT=1 node a.js && echo 'x'").at(-1)).toBe(
      `exec sh -c 'PORT=1 node a.js && echo '\\''x'\\'''`,
    );
    expect(() => of([])).toThrow(/can't be empty/);
    expect(() =>
      jsEntrypointSh(
        { runtime: "bun", folder: "/app", web: ["x"] },
        { tmp: "/t'mp", cgroup: "/c" },
      ),
    ).toThrow(/root can hold only/);
    expect(() => nodeMemorySh("/c'g")).toThrow(/single quote/);
  });
});

describe("nodeHeapMb", () => {
  it("is three quarters of the memory, rounded down, and at least 1 MiB", () => {
    expect([512, 1024, 511, 1].map(nodeHeapMb)).toEqual([384, 768, 383, 1]);
  });

  it("passes the plan's memory through the environment", () => {
    expect(nodeMemoryEnv(768)).toEqual({ OPSCREW_NODE_FALLBACK_MEMORY_MB: "768" });
  });
});

/** The shell of the harness: `sh` (dash or busybox in the images), or OPSCREW_TEST_SH. */
const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");
const shellWorks =
  spawnSync(SHELL[0] as string, [...SHELL.slice(1), "-c", "echo ok"], {
    encoding: "utf8",
  }).stdout?.trim() === "ok";

const MIB = 1024 * 1024;

describe.skipIf(!shellWorks)(`the entrypoint in ${SHELL.join(" ")}`, () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Fake app, /tmp and cgroup folders. */
  function roots() {
    dir = mkdtempSync(join(tmpdir(), "opscrew-js-entrypoint-"));
    const root = dir.replaceAll("\\", "/");
    const made = { app: `${root}/app`, tmp: `${root}/tmp`, cgroup: `${root}/cgroup` };
    for (const folder of Object.values(made)) mkdirSync(folder);
    writeFileSync(
      `${made.app}/server.sh`,
      `printf 'args:%s in %s options:%s\\n' "$*" "$(basename "$PWD")" "\${NODE_OPTIONS-unset}"\n`,
    );
    return made;
  }

  function run(
    r: ReturnType<typeof roots>,
    options: Partial<JsEntrypointOptions> = {},
    env: Record<string, string> = {},
    args: string[] = [],
  ) {
    const script = jsEntrypointSh(
      { runtime: "node", folder: r.app, web: ["sh", "./server.sh", "web"], ...options },
      { tmp: r.tmp, cgroup: r.cgroup },
    );
    const file = `${r.tmp}/../entrypoint.sh`;
    writeFileSync(file, script);
    return spawnSync(SHELL[0] as string, [...SHELL.slice(1), file, ...args], {
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
    });
  }

  it.each<[string, string]>([
    ["cgroup v2", "memory.max"],
    ["cgroup v1", "memory/memory.limit_in_bytes"],
  ])("sizes the heap at 75 percent of the %s limit, whatever the plan says", (from, file) => {
    const r = roots();
    mkdirSync(`${r.cgroup}/memory`);
    writeFileSync(`${r.cgroup}/${file}`, `${512 * MIB}\n`);
    const result = run(r, {}, nodeMemoryEnv(2048));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("args:web in app options:--max-old-space-size=384");
    expect(result.stderr.trim()).toBe(
      `opscrew: Node.js heap: 384 MiB, 75% of the 512 MiB the container has (${from})`,
    );
  });

  it.each<[string, string | undefined]>([
    ["says max", "max"],
    ["is v1's 2^63", "9223372036854771712"],
    ["is empty", ""],
    ["is missing", undefined],
  ])("takes the plan's memory when the cgroup's limit %s", (_name, limit) => {
    const r = roots();
    if (limit !== undefined) writeFileSync(`${r.cgroup}/memory.max`, limit);
    const result = run(r, {}, nodeMemoryEnv(1024));
    expect(result.stdout).toContain("options:--max-old-space-size=768\n");
    expect(result.stderr).toContain("(the plan)");
  });

  it("leaves Node.js its default without any limit", () => {
    const result = run(roots());
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("options:unset\n");
  });

  it("keeps the app's own NODE_OPTIONS, and its own heap size", () => {
    const r = roots();
    const more = run(r, {}, { ...nodeMemoryEnv(1024), NODE_OPTIONS: "--enable-source-maps" });
    expect(more.stdout).toContain("options:--max-old-space-size=768 --enable-source-maps\n");
    for (const own of ["--max-old-space-size=100", "--max_old_space_size=100"]) {
      const kept = run(r, {}, { ...nodeMemoryEnv(1024), NODE_OPTIONS: own });
      expect(kept.stdout).toContain(`options:${own}\n`);
    }
  });

  it("runs a worker's command as it is, with the heap sized and its exit status passed on", () => {
    const result = run(roots(), {}, nodeMemoryEnv(1024), [
      "sh",
      "-c",
      'echo "$NODE_OPTIONS"; exit 3',
    ]);
    expect(result.stdout.trim()).toBe("--max-old-space-size=768");
    expect(result.status).toBe(3);
  });

  it("makes the server's folders and runs a command that needs a shell", () => {
    const r = roots();
    const result = run(r, {
      runtime: "bun",
      web: "X=1 && ls ../tmp && echo done",
      folders: [`${r.tmp}/next-cache`],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["next-cache", "done"]);
  });

  it("stops with a plain error when /tmp can't be written", () => {
    const r = roots();
    const file = `${r.app}/entrypoint.sh`;
    writeFileSync(
      file,
      jsEntrypointSh(
        { runtime: "deno", folder: r.app, web: ["sh", "./server.sh"] },
        { tmp: `${r.tmp}/missing`, cgroup: r.cgroup },
      ),
    );
    const result = spawnSync(SHELL[0] as string, [...SHELL.slice(1), file], {
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/is not a folder the app's user can write, so the app does not/);
  });
});
