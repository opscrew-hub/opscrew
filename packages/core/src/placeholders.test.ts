import { describe, expect, it } from "vitest";
import { placeholderProblem } from "./placeholders";

const MARK = "[REDACTED:github-token]";
const problem = (tool: string, input: unknown, file?: string) =>
  placeholderProblem(tool, input, async () => file);

describe("placeholderProblem", () => {
  it("says to leave the masked line out of an Edit's old_string", async () => {
    const input = { old_string: `one\ntoken ${MARK}`, new_string: "two" };
    const said = await problem("Edit", input, "one\ntoken x\n");
    expect(said).toContain("old_string");
    expect(said).toContain(MARK);
    expect(await problem("Edit", input, `one\ntoken ${MARK}\n`)).toBeUndefined();
    expect(await problem("Edit", input)).toBeUndefined();
  });

  it("says how to write a new file without a placeholder", async () => {
    const said = await problem("Write", { content: `token ${MARK}` });
    expect(said).toContain("new file");
    expect(said).not.toContain("Leave that line as it is");
    expect(await problem("Write", { content: `a ${MARK}` }, "token x")).toContain(
      "Leave that line as it is",
    );
  });

  it("takes well under a second on a long text", async () => {
    const texts = [
      "[REDACTED:".repeat(100_000),
      Array.from({ length: 40_000 }, (_, i) => `[REDACTED:${i}]`).join("\n"),
    ];
    for (const content of texts) {
      const start = performance.now();
      await problem("Write", { content }, content);
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});
