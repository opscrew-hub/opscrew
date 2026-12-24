import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createDefaultContext } from "./context";

afterEach(() => vi.restoreAllMocks());

it("writes nothing of a text it could not mask", () => {
  const secret = fakeSecret("github-token", "context");
  const written: unknown[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((text) => {
      written.push(text);
      return true;
    });
  }
  const ctx = createDefaultContext();
  Object.assign(ctx.redactor, {
    redact: () => {
      throw new Error("could not mask it");
    },
  });
  for (const write of [ctx.stdout, ctx.stderr, (text: string) => ctx.reporter.info(text)]) {
    expect(() => write(`token ${secret}`)).toThrow("could not mask it");
  }
  expect(written).toEqual([]);
});
