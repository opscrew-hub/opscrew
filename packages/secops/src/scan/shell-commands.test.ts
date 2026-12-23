// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables, not JavaScript.
import { describe, expect, it } from "vitest";
import { splitCommands, startedCommands } from "./shell-commands";

describe("splitCommands", () => {
  it("splits at the shell's operators, with or without spaces, and not inside quotes", () => {
    expect(splitCommands("cd jobs&&deno run w.ts;true|cat &\nls")).toEqual([
      ["cd", "jobs"],
      ["deno", "run", "w.ts"],
      ["true"],
      ["cat"],
      ["ls"],
    ]);
    expect(splitCommands(`echo 'a && b' "c; \\"d\\"" e\\ f # g && h`)).toEqual([
      ["echo", "a && b", 'c; "d"', "e f"],
    ]);
    expect(splitCommands("(a; b)")).toEqual([["a"], ["b"]]);
  });

  it("keeps a redirection and a command substitution in their words", () => {
    expect(splitCommands('a 2>&1 &>log b="$(c "d e"; f)" $(g; h)`i; j`')).toEqual([
      ["a", "2>&1", "&>log", 'b=$(c "d e"; f)', "$(g; h)`i; j`"],
    ]);
  });
});

describe("startedCommands", () => {
  const programs = (text: string) => startedCommands(text).map((words) => words.join(" "));

  it("finds the program behind wrappers with their options, assignments and keywords", () => {
    for (const text of [
      "deno run w.ts",
      "PORT=3000 deno run w.ts",
      "timeout 300 deno run w.ts",
      "timeout -s KILL --kill-after=5 300 deno run w.ts",
      "time deno run w.ts",
      "nice -n 10 deno run w.ts",
      "nice -n10 deno run w.ts",
      "env -u FOO -i BAR=1 deno run w.ts",
      "env -S 'BAR=1 deno run' w.ts",
      "xargs -n 1 deno run w.ts",
      "exec -a x deno run w.ts",
      "/usr/bin/env tini -- deno run w.ts",
      "gosu app deno run w.ts",
      "! deno run w.ts",
      "( { deno run w.ts; } )",
    ]) {
      expect(programs(text), text).toEqual(["deno run w.ts"]);
    }
    expect(programs("if test -f x; then deno run w.ts; fi")).toEqual([
      "test -f x",
      "deno run w.ts",
    ]);
  });

  it("reads the script of a shell and of eval", () => {
    expect(programs("sh -c 'cd /app&&deno run w.ts'")).toContain("deno run w.ts");
    expect(programs("timeout 9 bash -ec \"sh -c 'deno run w.ts'\"")).toContain("deno run w.ts");
    expect(programs('eval "deno run" w.ts')).toContain("deno run w.ts");
  });

  it("takes a program named in an argument for no command", () => {
    expect(programs("echo deno run w.ts")).toEqual(["echo deno run w.ts"]);
    expect(programs("x=$(deno --version)")).toEqual([]);
  });
});
