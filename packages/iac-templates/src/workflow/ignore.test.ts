import { spawnSync } from "node:child_process";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { serverPlan, withBuild } from "./__fixtures__/plans";
import { shWorks } from "./__fixtures__/sh";
import { dockerIgnoreRules, type IgnoreRule, imageRules } from "./ignore";

/**
 * Reads the rules (`E` or `I`, a space, the expression) and then, after a `--` line, the paths
 * as one input, and prints for each path the kind of the last rule whose expression matches it,
 * or `none`. The expressions reach awk as data: dynamic regular expressions, POSIX ERE.
 */
const LAST_MATCH = [
  '!paths && $0 == "--" { paths = 1; next }',
  "!paths { kind[++n] = substr($0, 1, 1); re[n] = substr($0, 3); next }",
  '{ d = "none"; for (i = 1; i <= n; i++) if ($0 ~ re[i]) d = kind[i]; print d }',
].join("\n");

/** What awk decides for each of `paths` under `rules`: `E` (excluded), `I` (included) or `none`. */
function decide(rules: readonly IgnoreRule[], paths: readonly string[]): Record<string, string> {
  const input = [...rules.map((r) => `${r.exclude ? "E" : "I"} ${r.re}`), "--", ...paths, ""];
  const result = spawnSync("sh", ["-c", `awk '${LAST_MATCH}'`], {
    input: input.join("\n"),
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  const out = result.stdout.trimEnd().split("\n");
  return Object.fromEntries(paths.map((path, i) => [path, out[i] ?? ""]));
}

/** The paths of `paths` that `.dockerignore` text `text` in `context` leaves out of the image. */
function excluded(text: string, context: string, paths: readonly string[]): string[] {
  const rules = dockerIgnoreRules(text, context);
  if (rules === undefined) throw new Error(`no rules for ${JSON.stringify(text)}`);
  const decisions = decide(rules, paths);
  return paths.filter((path) => decisions[path] === "E");
}

describe.skipIf(!shWorks())("dockerIgnoreRules, run by awk", () => {
  it.each([
    {
      text: "*/temp*",
      paths: ["somedir/temporary.txt", "somedir/temp/x.txt", "temp.txt", "a/b/temp.txt"],
      out: ["somedir/temporary.txt", "somedir/temp/x.txt"],
    },
    {
      text: "*/*/temp*",
      paths: ["somedir/subdir/temporary.txt", "a/b/temp/c", "somedir/temp.txt", "temp"],
      out: ["somedir/subdir/temporary.txt", "a/b/temp/c"],
    },
    {
      text: "temp?",
      paths: ["tempa", "tempb/x.txt", "temp", "tempab", "a/tempa"],
      out: ["tempa", "tempb/x.txt"],
    },
    {
      text: "**/*.go",
      paths: ["main.go", "cmd/a/main.go", "main.go.txt", "go"],
      out: ["main.go", "cmd/a/main.go"],
    },
    {
      text: "*.md\n!README.md",
      paths: ["CHANGELOG.md", "README.md", "docs/guide.md", "README.md.bak"],
      out: ["CHANGELOG.md"],
    },
    {
      text: "cache",
      paths: ["cache", "cache/a/b", "cached", "a/cache"],
      out: ["cache", "cache/a/b"],
    },
    {
      text: "cache/",
      paths: ["cache", "cache/a/b", "cached", "a/cache"],
      out: ["cache", "cache/a/b"],
    },
  ])("$text", ({ text, paths, out }) => {
    expect(excluded(text, ".", paths)).toEqual(out);
  });

  it("roots every rule at the build context", () => {
    const paths = [
      "apps/web/temp1",
      "apps/web/sub/temp1",
      "temp1",
      "apps/temp1",
      "apps/web2/temp1",
    ];
    expect(excluded("temp?\n**/temp?", "apps/web", paths)).toEqual([
      "apps/web/temp1",
      "apps/web/sub/temp1",
    ]);
    expect(excluded("temp?", ".", paths)).toEqual(["temp1"]);
  });

  it("drops a byte order mark at the start", () => {
    const bom = String.fromCharCode(0xfeff);
    expect(excluded(`${bom}dist\n`, ".", ["dist/a", "b"])).toEqual(["dist/a"]);
  });

  it("skips comments in column 1 and blank lines, and trims each line", () => {
    const text = "# notes\n\n   \n  docs  \n\t!docs/keep.md\r\n  # not a comment\n";
    const paths = ["docs/a.md", "docs/keep.md", "# not a comment", "# notes", "notes"];
    expect(excluded(text, ".", paths)).toEqual(["docs/a.md", "# not a comment"]);
  });

  it("drops leading and trailing slashes and cleans each pattern like filepath.Clean", () => {
    const text = "/dist/\n//build//out/\na/./b/../c\n! /a/c/keep";
    const paths = ["dist/x", "build/out/y", "a/c/z", "a/b/c", "a/c/keep", "build/x"];
    expect(excluded(text, ".", paths)).toEqual(["dist/x", "build/out/y", "a/c/z"]);
  });

  it("matches literal characters a regular expression would read otherwise", () => {
    const text = "a.b\nc+d\n(e)\n{f}|$g\nh.*";
    const paths = ["a.b", "axb", "c+d", "ccd", "(e)", "e", "{f}|$g", "f", "h.y", "hay"];
    expect(excluded(text, ".", paths)).toEqual(["a.b", "c+d", "(e)", "{f}|$g", "h.y"]);
  });

  it("keeps a simple character class and its negation", () => {
    const text = "file[0-9]\nx[^ab]y\nk[.]z";
    const paths = ["file1", "filea", "xcy", "xay", "x/y", "k.z", "kaz"];
    expect(excluded(text, ".", paths)).toEqual(["file1", "xcy", "x/y", "k.z"]);
  });

  it("follows patternmatcher's prefix and suffix matches for `**`", () => {
    const paths = ["foo", "foo/a", "foobar", "a/foo", "barfoo", "a/xfoo", "a/foo/b"];
    expect(excluded("foo/**", ".", paths)).toEqual(["foo/a"]);
    expect(excluded("foo**", ".", paths)).toEqual(["foo", "foo/a", "foobar"]);
    expect(excluded("**/foo", ".", paths)).toEqual(["foo", "foo/a", "a/foo", "a/foo/b"]);
    expect(excluded("**foo", ".", paths)).toEqual([
      "foo",
      "foo/a",
      "a/foo",
      "barfoo",
      "a/xfoo",
      "a/foo/b",
    ]);
    expect(excluded("**", ".", paths)).toEqual(paths);
    expect(excluded("a/**/b", ".", ["a/b", "a/x/y/b", "a/foo/b", "ab"])).toEqual([
      "a/b",
      "a/x/y/b",
      "a/foo/b",
    ]);
  });
});

describe("dockerIgnoreRules", () => {
  it("gives no rules for an empty file", () => {
    expect(dockerIgnoreRules("# only a comment\n\n", ".")).toEqual([]);
  });

  it.each([
    ["a \\* escape", "foo\\*"],
    ["an unterminated [", "file[0-9"],
    ["a range between a letter and a digit", "file[0-z]"],
    ["a range from a lowercase to an uppercase letter", "file[a-Z]"],
    ["a reversed range", "file[z-a]"],
    ["a - at the start of a class", "file[-a]"],
    ["a - at the end of a class", "file[a-]"],
    ["an empty class", "file[]"],
    ["a ] outside a class", "file]"],
    ["a ^ outside a class", "^file"],
    ["a lone !", "!"],
    // Each would break the workflow's YAML or end a line of its rules.
    ["a control character", "fi\u0007le"],
    ["a tab inside a pattern", "fi\tle"],
    ["U+0085", "fi\u0085le"],
    ["U+2028", "fi\u2028le"],
    ["U+2029", "fi\u2029le"],
  ])("gives undefined for %s", (_, line) => {
    expect(dockerIgnoreRules(`dist\n${line}\n`, ".")).toBeUndefined();
  });
});

describe.skipIf(!shWorks())("imageRules", () => {
  const ignore = (text: string, path = ".dockerignore") => ({ path, text });
  const inFolder = (plan: DeployPlan, buildContext: string, dockerfile: string) => ({
    ...plan,
    app: { ...plan.app, buildContext, dockerfile },
  });

  it("includes the context, applies the ignore file, then includes the Dockerfile and the ignore file again", () => {
    const plan = inFolder(serverPlan(), "apps/web", "apps/web/Dockerfile");
    const rules = imageRules(plan, ignore("*\n!src", "apps/web/.dockerignore"), false);
    const paths = [
      "apps/web/src/main.ts",
      "apps/web/README.md",
      "apps/web/Dockerfile",
      "apps/web/.dockerignore",
      "apps/web/Dockerfile.dockerignore",
      "docs/guide.md",
      "apps/api/main.ts",
    ];
    // The Dockerfile's own ignore file too: one added later replaces the context's.
    expect(decide(rules, paths)).toEqual({
      "apps/web/src/main.ts": "I",
      "apps/web/README.md": "E",
      "apps/web/Dockerfile": "I",
      "apps/web/.dockerignore": "I",
      "apps/web/Dockerfile.dockerignore": "I",
      "docs/guide.md": "none",
      "apps/api/main.ts": "none",
    });
  });

  it("includes a Dockerfile and a per-Dockerfile ignore file outside the context", () => {
    const plan = withBuild(
      inFolder(serverPlan(), "apps/web", "docker/web.Dockerfile"),
      "own-dockerfile",
    );
    const rules = imageRules(plan, ignore("**", "docker/web.Dockerfile.dockerignore"), false);
    const paths = ["apps/web/a", "docker/web.Dockerfile", "docker/web.Dockerfile.dockerignore"];
    expect(decide(rules, paths)).toEqual({
      "apps/web/a": "E",
      "docker/web.Dockerfile": "I",
      "docker/web.Dockerfile.dockerignore": "I",
    });
  });

  it("includes the whole repository for a root context", () => {
    const rules = imageRules(serverPlan(), ignore("docs\n*.md"), false);
    expect(decide(rules, ["src/a.ts", "docs/a", "README.md", "Dockerfile"])).toEqual({
      "src/a.ts": "I",
      "docs/a": "E",
      "README.md": "E",
      Dockerfile: "I",
    });
  });

  it("includes the ignore file's path when there is none", () => {
    const plan = inFolder(serverPlan(), "apps/web", "apps/web/Dockerfile");
    const rules = imageRules(plan, { path: "apps/web/.dockerignore", absent: true }, false);
    expect(rules.map((rule) => rule.exclude)).toEqual([false, false, false, false]);
    expect(decide(rules, ["apps/web/a", "apps/web/.dockerignore", "b"])).toEqual({
      "apps/web/a": "I",
      "apps/web/.dockerignore": "I",
      b: "none",
    });
  });

  it("applies the ignore file for Railpack, with no Dockerfile", () => {
    const plan = withBuild(inFolder(serverPlan(), "apps/web", "Dockerfile"), "railpack");
    const rules = imageRules(plan, ignore("docs", "apps/web/.dockerignore"), false);
    expect(decide(rules, ["apps/web/docs/a", "apps/web/a", "Dockerfile"])).toEqual({
      "apps/web/docs/a": "E",
      "apps/web/a": "I",
      Dockerfile: "none",
    });
  });

  const contextOnly = (rules: readonly IgnoreRule[]) =>
    decide(rules, ["apps/web/docs/a", "apps/web/.dockerignore", "docs/a"]);
  const CONTEXT_ONLY = {
    "apps/web/docs/a": "I",
    "apps/web/.dockerignore": "I",
    "docs/a": "none",
  };

  it("gives only the context include for buildpacks", () => {
    const plan = withBuild(inFolder(serverPlan(), "apps/web", "Dockerfile"), "buildpacks");
    const rules = imageRules(plan, ignore("docs", "apps/web/.dockerignore"), false);
    expect(rules).toHaveLength(1);
    expect(contextOnly(rules)).toEqual(CONTEXT_ONLY);
  });

  it("gives only the context include for a Railpack app with railpack.json", () => {
    const plan = withBuild(inFolder(serverPlan(), "apps/web", "Dockerfile"), "railpack");
    const rules = imageRules(plan, ignore("docs", "apps/web/.dockerignore"), true);
    expect(rules).toHaveLength(1);
    expect(contextOnly(rules)).toEqual(CONTEXT_ONLY);
  });

  it("gives only the context include when the matcher can't translate the ignore file", () => {
    const plan = inFolder(serverPlan(), "apps/web", "apps/web/Dockerfile");
    const rules = imageRules(plan, ignore("docs\nfoo\\*", "apps/web/.dockerignore"), false);
    expect(rules).toHaveLength(1);
    expect(contextOnly(rules)).toEqual(CONTEXT_ONLY);
  });

  it("gives only the context include when the ignore file wasn't read", () => {
    const plan = inFolder(serverPlan(), "apps/web", "apps/web/Dockerfile");
    expect(contextOnly(imageRules(plan, undefined, false))).toEqual(CONTEXT_ONLY);
  });

  it("matches a context path's characters literally", () => {
    const plan = inFolder(serverPlan(), "apps/web.v2", "apps/web.v2/Dockerfile");
    const rules = imageRules(plan, undefined, false);
    expect(decide(rules, ["apps/web.v2/a", "apps/webxv2/a"])).toEqual({
      "apps/web.v2/a": "I",
      "apps/webxv2/a": "none",
    });
  });
});
