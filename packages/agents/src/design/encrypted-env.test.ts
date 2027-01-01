// Features 116 and 127: design summary for `environment.encryptedEnvFile` (T11607, FR-11611; T12701).
import { ENCRYPTION_TOOLS, type EncryptedFile, type EncryptionTool } from "@opscrew/core";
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

describe("encryptedEnvSummary for each tool (127, FR-12701, FR-12705)", () => {
  const FILE = "config/prod.env";
  const plan = {
    environment: {
      deploySource: { from: "main" as const },
      runner: "server" as const,
      encryptedEnvFile: FILE,
    },
  };
  const of = (tool: EncryptionTool): EncryptedFile => ({ tool, names: [], plain: [] });
  const tools = Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[];

  it("is the same for SOPS as before", () => {
    expect(encryptedEnvSummary(plan, { encrypted: of("SOPS") })).toEqual(encryptedEnvSummary(plan));
  });

  it.each(tools.filter((tool) => !ENCRYPTION_TOOLS[tool].deploys))(
    "says that deploys don't decrypt a file of %s yet, and whose key it has",
    (tool) => {
      const { lines, warnings } = encryptedEnvSummary(plan, { encrypted: of(tool) });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`don't decrypt files encrypted with ${tool} yet`);
      expect(warnings[0]).toContain("`opscrew provision` stops");
      expect(lines[0]).toContain(`${FILE}, encrypted with ${tool}`);
      expect(lines[0]).toContain(
        ENCRYPTION_TOOLS[tool].key === "shared" ? "a copy of that key" : "never leaves it",
      );
      // Nothing may read as if the runner decrypted it today.
      expect(lines.join(" ")).not.toContain("decrypted on");
    },
  );

  it.each(tools)("says whether it can tell the variables of a file of %s", (tool) => {
    const text = encryptedEnvSummary(plan, { encrypted: of(tool) }).lines.join(" ");
    expect(text.includes("can't tell which variables it has")).toBe(
      ENCRYPTION_TOOLS[tool].readable === undefined,
    );
  });

  it.each(tools)("warns about a public repository for a file of %s", (tool) => {
    const { warnings } = encryptedEnvSummary(plan, { isPublic: true, encrypted: of(tool) });
    expect(warnings.at(-1)).toContain("requires a private repository");
  });
});
