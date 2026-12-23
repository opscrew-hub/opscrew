import { describe, expect, it } from "vitest";
import { AnswerLineSchema, EventLineSchema } from "./protocol";

const HASH = "ab".repeat(32);

describe("EventLineSchema", () => {
  it("accepts every line the contract shows the CLI sending", () => {
    const lines = [
      { type: "hello", protocol: 1, version: "0.2.18", client: "opscrew-vscode" },
      { type: "progress", stream: "stdout", text: "Planning the server for shop (prod)…" },
      { type: "progress", stream: "stderr", text: "warning" },
      {
        type: "ask",
        id: 1,
        kind: "select",
        message: "Which environment?",
        options: [
          { value: "prod", label: "prod" },
          { value: "staging", label: "staging", hint: "previews" },
        ],
        initial: "prod",
      },
      {
        type: "ask",
        id: 2,
        kind: "multiselect",
        message: "Which add-ons?",
        options: [{ value: "a", label: "A" }],
        initial: ["a"],
        required: true,
      },
      { type: "ask", id: 3, kind: "text", message: "Type the app's name", placeholder: "shop" },
      { type: "ask", id: 4, kind: "confirm", message: "Use this server?", initial: false },
      { type: "ask", id: 5, kind: "password", message: "The panel's password" },
      {
        type: "ask",
        id: 6,
        kind: "approval",
        title: "Roll back shop (prod)",
        lines: ["Returns to release 41."],
        planHash: HASH,
        phrase: "shop",
      },
      { type: "invalid", id: 3, message: 'Type exactly "shop".' },
      { type: "invalid", message: "That line is not valid JSON." },
      {
        type: "result",
        ok: false,
        exitCode: 1,
        code: "APPROVAL_REFUSED",
        message: "You cancelled.",
        hint: "Run it again.",
      },
      { type: "result", ok: true, exitCode: 0 },
      {
        type: "result",
        ok: true,
        exitCode: 0,
        plans: [{ label: "infrastructure", hash: HASH }],
        approve: `opscrew provision --approve ${HASH}`,
      },
    ];
    for (const line of lines) expect(EventLineSchema.safeParse(line).success).toBe(true);
  });

  it("takes a plan hash only as the bare 64-character lowercase hex that --approve takes", () => {
    const approval = (planHash: string) => ({
      type: "ask",
      id: 6,
      kind: "approval",
      title: "Roll back shop (prod)",
      lines: [],
      planHash,
    });
    const planned = (hash: string) => ({
      type: "result",
      ok: true,
      exitCode: 0,
      plans: [{ label: "infrastructure", hash }],
    });
    for (const hash of [`sha256:${HASH}`, HASH.toUpperCase(), HASH.slice(1), `${HASH}0`]) {
      expect(EventLineSchema.safeParse(approval(hash)).success, hash).toBe(false);
      expect(EventLineSchema.safeParse(planned(hash)).success, hash).toBe(false);
    }
    expect(EventLineSchema.safeParse(approval(HASH)).success).toBe(true);
    expect(EventLineSchema.safeParse(planned(HASH)).success).toBe(true);
  });

  it("refuses a multiselect ask without required, which is always sent", () => {
    const line = {
      type: "ask",
      id: 2,
      kind: "multiselect",
      message: "Which add-ons?",
      options: [{ value: "a", label: "A" }],
    };
    expect(EventLineSchema.safeParse(line).success).toBe(false);
    expect(EventLineSchema.safeParse({ ...line, required: false }).success).toBe(true);
  });

  it("refuses a password ask that carries anything beyond its message", () => {
    const line = { type: "ask", id: 1, kind: "password", message: "Password", initial: "x" };
    expect(EventLineSchema.safeParse(line).success).toBe(false);
  });

  it("refuses an ask whose id is not a positive integer", () => {
    for (const id of [0, -1, 1.5]) {
      const line = { type: "ask", id, kind: "confirm", message: "Sure?" };
      expect(EventLineSchema.safeParse(line).success).toBe(false);
    }
  });
});

describe("AnswerLineSchema", () => {
  it("accepts every answer the contract shows the client sending", () => {
    const answers = [
      { id: 1, value: "prod" },
      { id: 2, value: ["a", "b"] },
      { id: 4, value: true },
      { id: 6, value: "shop" },
      { id: 3, cancel: true },
      { id: 5, decline: true },
    ];
    for (const answer of answers) expect(AnswerLineSchema.safeParse(answer).success).toBe(true);
  });

  it("refuses an id that is not a positive integer", () => {
    for (const id of [0, -1, 1.5, "1", null]) {
      expect(AnswerLineSchema.safeParse({ id, value: "x" }).success).toBe(false);
    }
    expect(AnswerLineSchema.safeParse({ value: "x" }).success).toBe(false);
  });

  it("is strict: extra fields, mixed forms and other value types are refused", () => {
    const refused = [
      { id: 1, value: "x", approve: true },
      { id: 1, value: "x", cancel: true },
      { id: 1, cancel: false },
      { id: 1, decline: false },
      { id: 1, value: 3 },
      { id: 1, value: null },
      { id: 1, value: [1] },
      { id: 1 },
    ];
    for (const answer of refused) expect(AnswerLineSchema.safeParse(answer).success).toBe(false);
  });
});
