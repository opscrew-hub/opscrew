import { createInterface, emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";
import { text } from "@clack/prompts";
import { afterEach, describe, expect, it } from "vitest";
import { withEditableTerm } from "./prompts";

/** A readline line editor on fake streams, as clack makes one for each prompt. */
function lineEditor() {
  const input = new PassThrough();
  const output = new PassThrough();
  emitKeypressEvents(input);
  const rl = createInterface({ input, output, terminal: true, prompt: "" });
  return {
    rl,
    /** Types `keys`, then waits until readline has read them. */
    type: async (keys: string) => {
      input.write(keys);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const saved = process.env.TERM;
afterEach(() => {
  if (saved === undefined) delete process.env.TERM;
  else process.env.TERM = saved;
});

// Backspace, Delete and the arrow keys as a terminal sends them.
const BACKSPACE = "\x7f";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const DELETE = "\x1b[3~";
const KEYS = `C:\\ax${BACKSPACE}bd${LEFT}c${RIGHT}x${LEFT}${DELETE}`;

describe("withEditableTerm (#495)", () => {
  it("lets a prompt's line editor use Backspace, Delete and the arrows under an inherited TERM=dumb", async () => {
    process.env.TERM = "dumb";
    const editor = withEditableTerm(lineEditor, { interactive: true });
    await editor.type(KEYS);
    expect(editor.rl.line).toBe("C:\\abcd");
    editor.rl.close();
    // The user's TERM is back for everything else, child processes included.
    expect(process.env.TERM).toBe("dumb");
  });

  it("is what goes wrong without it: under TERM=dumb readline only appends", async () => {
    process.env.TERM = "dumb";
    const editor = lineEditor();
    await editor.type(`C:\\ax${BACKSPACE}bd`);
    expect(editor.rl.line).toBe(`C:\\ax${BACKSPACE}bd`);
    editor.rl.close();
  });

  it("lets a real clack prompt edit under an inherited TERM=dumb", async () => {
    // Guards clack making its line editor before withEditableTerm puts TERM back: an await before
    // it, in a later clack, would bring #495 back.
    process.env.TERM = "dumb";
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = withEditableTerm(() => text({ message: "Path", input, output }), {
      interactive: true,
    });
    input.write(`${KEYS}\r`);
    expect(await answer).toBe("C:\\abcd");
    expect(process.env.TERM).toBe("dumb");
  });

  it("leaves TERM alone when it isn't dumb, or when no terminal is attached", () => {
    process.env.TERM = "xterm-256color";
    expect(withEditableTerm(() => process.env.TERM, { interactive: true })).toBe("xterm-256color");
    process.env.TERM = "dumb";
    expect(withEditableTerm(() => process.env.TERM, { interactive: false })).toBe("dumb");
  });

  it("restores TERM when making the prompt throws", () => {
    process.env.TERM = "dumb";
    expect(() =>
      withEditableTerm(
        () => {
          throw new Error("no prompt");
        },
        { interactive: true },
      ),
    ).toThrow("no prompt");
    expect(process.env.TERM).toBe("dumb");
  });
});
