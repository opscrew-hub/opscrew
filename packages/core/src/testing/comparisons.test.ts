import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { comparisonsUnder } from "./comparisons";
import { tempDir } from "./temp-dir";

const IDS = { ids: ["aws", "github-actions"], ownIds: ["github"] };

/** What the guard finds in a file `a.ts` of these lines: the numbers of its lines. */
async function linesFound(...lines: string[]): Promise<number[]> {
  const dir = await tempDir("comparisons-");
  writeFileSync(join(dir, "a.ts"), lines.join("\n"));
  return comparisonsUnder(dir, IDS, () => false).map((hit) => Number(hit.split(":")[1]));
}

describe("comparisonsUnder", () => {
  it.each([
    'if (provider === "aws") run();',
    'if (provider !== "aws") run();',
    'if ("aws" === provider) run();',
    'switch (provider) { case "aws": run(); }',
    'const host = provider ?? "github-actions";',
    'if (["aws", "azure"].includes(provider)) run();',
    'if (["azure", "aws"].includes(provider)) run();',
    'if ((["azure", "aws"] as string[]).includes(provider)) run();',
    'const both = ["azure", "aws",].includes(provider);',
    'if (platform.id === "github") run();',
    'if (platform?.id !== "github") run();',
    'if ("github" === setup.platform.id) run();',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the code of a template
    'const text = `a ${provider === "aws" ? "b" : `c`} d`;',
  ])("finds %s", async (line) => {
    expect(await linesFound("const first = 1;", line)).toEqual([2]);
  });

  it.each([
    '// provider === "aws"',
    '/* provider === "aws" */',
    '/**\n * `provider === "aws"`\n */',
    'const at = "https://x"; // case "aws":',
    'const quote = /["`]/; // provider === "aws"',
    'const names = { aws: "AWS" };',
    'const all = ["aws", "azure"];',
    'type Aws = Extract<Target, { provider: "aws" }>;',
    'if (provider === "awsome") run();',
    'if (runner === "github") run();',
  ])("leaves %s", async (line) => {
    expect(await linesFound(line)).toEqual([]);
  });

  it("reads on after a comment, a regular expression and a template that hold quotes", async () => {
    expect(
      await linesFound(
        "// it's a comment with a ` in it",
        "const quote = /[\"'`]/.test(text);",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the code of a template
        'const url = `https://${"`"}`;',
        'const same = provider === "aws";',
      ),
    ).toEqual([4]);
  });

  it("names the file and the line of an id a formatter put on the next one, once", async () => {
    const dir = await tempDir("comparisons-");
    mkdirSync(join(dir, "clouds"));
    writeFileSync(
      join(dir, "clouds", "b.ts"),
      'const a =\n  provider ===\n  "aws";\nif (a === "aws" || b === "aws") run();\n',
    );
    writeFileSync(join(dir, "own.ts"), 'if (a === "aws") run();\n');
    writeFileSync(join(dir, "notes.md"), 'a === "aws"\n');
    expect(comparisonsUnder(dir, IDS, (file) => file === "own.ts")).toEqual([
      'clouds/b.ts:3: "aws";',
      'clouds/b.ts:4: if (a === "aws" || b === "aws") run();',
    ]);
  });

  it("finds nothing without ids", async () => {
    const dir = await tempDir("comparisons-");
    writeFileSync(join(dir, "a.ts"), 'if (a === "") run();\n');
    expect(comparisonsUnder(dir, { ids: [] }, () => false)).toEqual([]);
  });
});
