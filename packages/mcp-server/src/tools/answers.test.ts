import { describe, expect, it } from "vitest";
import { bareAnswerNames } from "./answers";

describe("bareAnswerNames", () => {
  it("drops one pair of matching quotes and the spaces around a name", () => {
    expect(
      bareAnswerNames({
        '"server.shares"': "../shop",
        "'server.shares-app'": ".",
        "`server.shares-env`": "prod",
        " provider ": "own",
        region: "eu-central",
      }),
    ).toEqual({
      "server.shares": "../shop",
      "server.shares-app": ".",
      "server.shares-env": "prod",
      provider: "own",
      region: "eu-central",
    });
  });

  it("keeps quotes that don't match, or that are only on one side", () => {
    expect(Object.keys(bareAnswerNames({ "\"domain'": 1, '"domain': 2 }))).toEqual([
      "\"domain'",
      '"domain',
    ]);
  });

  it("refuses a name given twice, once quoted, naming both forms", () => {
    expect(() => bareAnswerNames({ provider: "own", '"provider"': "hetzner" })).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: 'The answer provider is given twice, as "provider" and "\\"provider\\"".',
      }),
    );
  });
});
