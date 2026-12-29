// Feature 116: design summary for `environment.encryptedEnvFile` (T11607, FR-11611).
import { describe, expect, it } from "vitest";
import { encryptedEnvSummary } from "./encrypted-env";

describe("encryptedEnvSummary (FR-11611)", () => {
  it("returns nothing when encryptedEnvFile is absent", () => {
    expect(encryptedEnvSummary({ environment: undefined })).toEqual({ lines: [], warnings: [] });
    expect(
      encryptedEnvSummary({ environment: { deploySource: { from: "main" }, runner: "server" } }),
    ).toEqual({
      lines: [],
      warnings: [],
    });
  });

  it("names the encrypted file, the runner, and what the Git host still holds", () => {
    const server = encryptedEnvSummary({
      environment: {
        deploySource: { from: "main" },
        runner: "server",
        encryptedEnvFile: ".env.production",
      },
    });
    expect(server.warnings).toEqual([]);
    expect(server.lines).toHaveLength(1);
    expect(server.lines[0]).toContain(".env.production");
    expect(server.lines[0]).toContain("the server's runner");
    expect(server.lines[0]).toContain("The Git host still holds the values OpsCrew makes itself");
    expect(server.lines[0]).toContain("database's password");

    const host = encryptedEnvSummary({
      environment: {
        deploySource: { from: "main" },
        runner: "host",
        runnerHost: { name: "build-box", arch: "amd64" },
        encryptedEnvFile: "config/prod.env",
      },
    });
    expect(host.lines[0]).toContain("config/prod.env");
    expect(host.lines[0]).toContain("the runner machine build-box");
  });

  it("warns when the repository is public", () => {
    const result = encryptedEnvSummary(
      {
        environment: {
          deploySource: { from: "main" },
          runner: "server",
          encryptedEnvFile: ".env.production",
        },
      },
      { isPublic: true },
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("private repository");
    expect(result.warnings[0]).toContain(".env.production");
  });
});
