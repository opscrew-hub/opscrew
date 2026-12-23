import { PassThrough } from "node:stream";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { progressWriter } from "./output";
import { EventLineSchema } from "./protocol";
import { EventSession } from "./session";

const sessions: EventSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

function setup() {
  const chunks: string[] = [];
  const session = new EventSession({
    output: { write: (text: string) => chunks.push(text) },
    input: new PassThrough(),
    version: "0.2.18",
    client: "opscrew-vscode",
    timeoutMs: 60_000,
    setTimer: () => () => {},
  });
  sessions.push(session);
  const redactor = new Redactor();
  const stdout = progressWriter(session, "stdout", redactor.redact);
  const stderr = progressWriter(session, "stderr", redactor.redact);
  /** Every line after `hello`, each checked against the protocol. */
  const lines = () => chunks.slice(1).map((chunk) => EventLineSchema.parse(JSON.parse(chunk)));
  return { chunks, redactor, stdout, stderr, lines };
}

describe("progressWriter", () => {
  it("sends each line of the text as one progress line on its stream, blank lines included", () => {
    const { chunks, stdout, stderr, lines } = setup();
    stdout('Planning "shop"\n\nNext: opscrew provision\n');
    stderr("▲ The provider answered slowly\r\n");
    expect(lines()).toEqual([
      { type: "progress", stream: "stdout", text: 'Planning "shop"' },
      { type: "progress", stream: "stdout", text: "" },
      { type: "progress", stream: "stdout", text: "Next: opscrew provision" },
      { type: "progress", stream: "stderr", text: "▲ The provider answered slowly" },
    ]);
    for (const chunk of chunks) expect(chunk.indexOf("\n")).toBe(chunk.length - 1);
  });

  it("sends text without a final newline as a line, and nothing for an empty text", () => {
    const { stdout, lines } = setup();
    stdout("");
    stdout("Waiting for the server");
    expect(lines()).toEqual([
      { type: "progress", stream: "stdout", text: "Waiting for the server" },
    ]);
  });

  it("leaves out colours and other terminal control codes", () => {
    const { stdout, lines } = setup();
    stdout("\u001b[36m◆\u001b[39m \u001b[1mPlan\u001b[22m\n\u001b[2K\u001b[1GDone\n");
    expect(lines().map((line) => ("text" in line ? line.text : undefined))).toEqual([
      "◆ Plan",
      "Done",
    ]);
  });

  it("masks secrets, also one that colour codes split", () => {
    const { redactor, stdout, stderr, chunks } = setup();
    const password = fakeSecret("generic-password");
    redactor.addLiteral(password, "PANEL_PASSWORD");
    stdout(`The panel's password is ${password}\n`);
    stderr(`Refused: ${password.slice(0, 4)}\u001b[1m${password.slice(4)}\u001b[22m\n`);
    const written = chunks.join("");
    expect(written).not.toContain(password);
    expect(written.match(/\[REDACTED:PANEL_PASSWORD\]/g)).toHaveLength(2);
  });
});
