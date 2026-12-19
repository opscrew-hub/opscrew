import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { eventPrompts } from "./prompts";
import type { EventLine } from "./protocol";
import { EventSession } from "./session";

const sessions: EventSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** A scripted client: answers each `ask` it reads with the next line of `script`. */
function client(script: unknown[]) {
  const lines: EventLine[] = [];
  const input = new PassThrough();
  const session = new EventSession({
    output: {
      write: (text: string) => {
        const line = JSON.parse(text) as EventLine;
        lines.push(line);
        if (line.type === "ask" && script.length > 0) {
          const next = script.shift();
          setImmediate(() => input.write(`${JSON.stringify(next)}\n`));
        }
      },
    },
    input,
    version: "0.2.18",
    client: "opscrew-vscode",
    timeoutMs: 60_000,
    setTimer: () => () => {},
  });
  sessions.push(session);
  return { prompts: eventPrompts(session), asks: () => lines.filter((l) => l.type !== "hello") };
}

const choices = [
  { value: "prod", label: "prod" },
  { value: "staging", label: "staging", hint: "previews" },
];

describe("eventPrompts", () => {
  it("select: sends its options and initial value, and returns the chosen value", async () => {
    const { prompts, asks } = client([{ id: 1, value: "staging" }]);
    const answer = await prompts.select({
      message: "Which environment?",
      options: choices,
      initialValue: "prod",
    });
    expect(answer).toBe("staging");
    expect(asks()).toEqual([
      {
        type: "ask",
        id: 1,
        kind: "select",
        message: "Which environment?",
        options: choices,
        initial: "prod",
      },
    ]);
  });

  it("select: refuses a value that is not one of the options, and asks again", async () => {
    const { prompts, asks } = client([
      { id: 1, value: "dev" },
      { id: 1, value: true },
      { id: 1, value: "prod" },
    ]);
    expect(await prompts.select({ message: "Which?", options: choices })).toBe("prod");
    expect(asks().map((l) => [l.type, "id" in l ? l.id : undefined])).toEqual([
      ["ask", 1],
      ["invalid", 1],
      ["ask", 1],
      ["invalid", 1],
      ["ask", 1],
    ]);
  });

  it("multiselect: sends required (on by default, as in the terminal) and returns the values", async () => {
    const { prompts, asks } = client([
      { id: 1, value: [] },
      { id: 1, value: ["prod", "nope"] },
      { id: 1, value: ["prod", "staging"] },
    ]);
    const answer = await prompts.multiselect({
      message: "Which environments?",
      options: choices,
      initialValues: ["prod"],
    });
    expect(answer).toEqual(["prod", "staging"]);
    expect(asks()[0]).toEqual({
      type: "ask",
      id: 1,
      kind: "multiselect",
      message: "Which environments?",
      options: choices,
      initial: ["prod"],
      required: true,
    });
    expect(asks().filter((l) => l.type === "invalid")).toHaveLength(2);
  });

  it("multiselect: accepts no choice when not required", async () => {
    const { prompts } = client([{ id: 1, value: [] }]);
    const answer = await prompts.multiselect({
      message: "Which?",
      options: choices,
      required: false,
    });
    expect(answer).toEqual([]);
  });

  it("text: sends its placeholder and initial value, and runs validate in the CLI", async () => {
    const { prompts, asks } = client([
      { id: 1, value: ["shop"] },
      { id: 1, value: "Shop!" },
      { id: 1, value: "shop" },
    ]);
    const answer = await prompts.text({
      message: "The app's name",
      placeholder: "shop",
      initialValue: "sh",
      validate: (value) => (value === "shop" ? undefined : 'Type exactly "shop".'),
    });
    expect(answer).toBe("shop");
    expect(asks()).toEqual([
      {
        type: "ask",
        id: 1,
        kind: "text",
        message: "The app's name",
        placeholder: "shop",
        initial: "sh",
      },
      { type: "invalid", id: 1, message: "Answer with text." },
      expect.objectContaining({ type: "ask", id: 1 }),
      { type: "invalid", id: 1, message: 'Type exactly "shop".' },
      expect.objectContaining({ type: "ask", id: 1 }),
    ]);
  });

  it("confirm: sends its initial value and returns the boolean", async () => {
    const { prompts, asks } = client([
      { id: 1, value: "yes" },
      { id: 1, value: false },
    ]);
    expect(await prompts.confirm({ message: "Use this server?", initialValue: true })).toBe(false);
    expect(asks()[0]).toEqual({
      type: "ask",
      id: 1,
      kind: "confirm",
      message: "Use this server?",
      initial: true,
    });
    expect(asks()[1]).toEqual({ type: "invalid", id: 1, message: "Answer with true or false." });
  });

  it("password: sends only its message and returns the typed value", async () => {
    const { prompts, asks } = client([{ id: 1, value: "typed in the client" }]);
    expect(await prompts.password({ message: "The panel's password" })).toBe("typed in the client");
    expect(asks()).toEqual([
      { type: "ask", id: 1, kind: "password", message: "The panel's password" },
    ]);
  });

  it("returns a symbol isCancel recognises when the person cancels, for every kind", async () => {
    const { prompts } = client([
      { id: 1, cancel: true },
      { id: 2, cancel: true },
      { id: 3, cancel: true },
      { id: 4, cancel: true },
      { id: 5, cancel: true },
    ]);
    const answers = [
      await prompts.select({ message: "Which?", options: choices }),
      await prompts.multiselect({ message: "Which?", options: choices }),
      await prompts.text({ message: "Name?" }),
      await prompts.confirm({ message: "Sure?" }),
      await prompts.password({ message: "Password?" }),
    ];
    for (const answer of answers) expect(prompts.isCancel(answer)).toBe(true);
    expect(prompts.isCancel("prod")).toBe(false);
    expect(prompts.isCancel(false)).toBe(false);
  });
});
