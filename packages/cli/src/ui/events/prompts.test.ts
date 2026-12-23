import { PassThrough } from "node:stream";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { eventPrompts } from "./prompts";
import type { EventLine } from "./protocol";
import { EventSession, type PasswordsPolicy } from "./session";

const sessions: EventSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** A scripted client: answers each `ask` it reads with the next line of `script`. */
function client(script: unknown[], passwords?: PasswordsPolicy) {
  const chunks: string[] = [];
  const lines: EventLine[] = [];
  const input = new PassThrough();
  const session = new EventSession({
    output: {
      write: (text: string) => {
        chunks.push(text);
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
    ...(passwords === undefined ? {} : { passwords }),
  });
  sessions.push(session);
  const redactor = new Redactor();
  return {
    prompts: eventPrompts(session, redactor),
    redactor,
    chunks,
    asks: () => lines.filter((l) => l.type !== "hello"),
  };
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

  it("password: sends only its message, and returns the typed value once the redactor masks it", async () => {
    const typed = fakeSecret("generic-password", "events-prompt");
    const { prompts, asks, redactor, chunks } = client([
      { id: 1, value: [typed] },
      { id: 1, value: typed },
    ]);
    expect(await prompts.password({ message: "The panel's password" })).toBe(typed);
    expect(asks()).toEqual([
      { type: "ask", id: 1, kind: "password", message: "The panel's password" },
      { type: "invalid", id: 1, message: "Answer with text." },
      { type: "ask", id: 1, kind: "password", message: "The panel's password" },
    ]);
    expect(redactor.redact(`login ${typed}`)).toBe("login [REDACTED:password]");
    // Never written back, not even in the refusal of an answer that holds it.
    expect(chunks.join("")).not.toContain(typed);
  });

  it("password: an empty answer is returned as it is, for the questions where empty means skip", async () => {
    const { prompts, asks } = client([{ id: 1, value: "" }]);
    const answer = await prompts.password({ message: "STRIPE_KEY for prod (leave empty to skip)" });
    expect(answer).toBe("");
    expect(asks().map((line) => line.type)).toEqual(["ask"]);
  });

  it("masks secrets in what each question shows, never in a value or an initial value", async () => {
    const secret = fakeSecret("generic-password", "events-shown");
    const { prompts, asks, redactor } = client([
      { id: 1, value: secret },
      { id: 2, value: [secret] },
      { id: 3, value: secret },
      { id: 4, value: true },
      { id: 5, decline: true },
    ]);
    redactor.addLiteral(secret, "PANEL_PASSWORD");
    const masked = "[REDACTED:PANEL_PASSWORD]";
    const options = [{ value: secret, label: `Key ${secret}`, hint: `From ${secret}` }];
    const shown = [{ value: secret, label: `Key ${masked}`, hint: `From ${masked}` }];
    await prompts.select({ message: `Use ${secret}?`, options, initialValue: secret });
    await prompts.multiselect({ message: `Use ${secret}?`, options, initialValues: [secret] });
    await prompts.text({ message: `Name ${secret}`, placeholder: secret, initialValue: secret });
    await prompts.confirm({ message: `Keep ${secret}?` });
    await prompts.password({ message: `Password for ${secret}` }).catch(() => undefined);
    expect(asks()).toEqual([
      {
        type: "ask",
        id: 1,
        kind: "select",
        message: `Use ${masked}?`,
        options: shown,
        initial: secret,
      },
      {
        type: "ask",
        id: 2,
        kind: "multiselect",
        message: `Use ${masked}?`,
        options: shown,
        initial: [secret],
        required: true,
      },
      {
        type: "ask",
        id: 3,
        kind: "text",
        message: `Name ${masked}`,
        placeholder: masked,
        initial: secret,
      },
      { type: "ask", id: 4, kind: "confirm", message: `Keep ${masked}?` },
      { type: "ask", id: 5, kind: "password", message: `Password for ${masked}` },
    ]);
  });

  it("password: a declined question throws INTERACTIVE_REQUIRED, naming the terminal", async () => {
    const { prompts, asks } = client([{ id: 1, decline: true }]);
    const error = await prompts.password({ message: "The panel's password" }).catch((e) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error).toMatchObject({
      code: "INTERACTIVE_REQUIRED",
      message:
        'opscrew-vscode declined the password question "The panel\'s password", so OpsCrew stopped there.',
      hint: "Run the same command in a terminal: it asks for the password there.",
    });
    expect(asks()).toEqual([
      { type: "ask", id: 1, kind: "password", message: "The panel's password" },
    ]);
  });

  it("password: with --ui-passwords decline, throws INTERACTIVE_REQUIRED without asking", async () => {
    const { prompts, asks } = client([], "decline");
    await expect(prompts.password({ message: "The panel's password" })).rejects.toMatchObject({
      code: "INTERACTIVE_REQUIRED",
    });
    expect(asks()).toEqual([]);
    // Every other kind still asks.
    const other = client([{ id: 1, value: true }], "decline");
    expect(await other.prompts.confirm({ message: "Sure?" })).toBe(true);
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
