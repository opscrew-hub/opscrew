import { describe, expect, it } from "vitest";
import { imageReleaseCommand } from "../docker";
import { facts } from "./__fixtures__/facts";
import { bunCommand, missingJsProgram, runsPackageTool } from "./commands";

describe("missingJsProgram", () => {
  it("names the program a Bun or Deno image lacks, wherever the command runs it", () => {
    expect(missingJsProgram("bun", "npx prisma migrate deploy")).toBe("npx");
    expect(missingJsProgram("bun", "cd api && NODE_ENV=production pnpm run migrate")).toBe("pnpm");
    expect(missingJsProgram("deno", "node dist/worker.js")).toBe("node");
    expect(missingJsProgram("deno", "exec bun worker.ts")).toBe("bun");
  });

  it("looks behind wrappers, keywords, groups and the shells a command starts", () => {
    for (const command of [
      "sh -c 'npm run migrate'",
      "timeout 300 npm run migrate",
      "nice -n 10 npm run migrate",
      "env -u FOO npm run migrate",
      "exec -a jobs npm run migrate",
      "cd jobs&&npm run migrate",
      "true;npm run migrate",
      "(npm run migrate)",
      "if test -f x; then npm run migrate; fi",
      "! npm run migrate",
      "bun run a.ts\nnpm run migrate",
      "/usr/local/bin/npm run migrate",
    ]) {
      expect(missingJsProgram("bun", command), command).toBe("npm");
      expect(missingJsProgram("deno", command), command).toMatch(/^(?:npm|bun)$/);
    }
  });

  it("passes what the image runs, and every command on Node.js", () => {
    expect(missingJsProgram("bun", "bunx --no-install prisma migrate deploy")).toBeUndefined();
    expect(missingJsProgram("bun", "node dist/worker.js")).toBeUndefined();
    expect(missingJsProgram("deno", "deno run --allow-net worker.ts node")).toBeUndefined();
    expect(missingJsProgram("bun", "timeout 300 bun run npm.ts; echo npm")).toBeUndefined();
    expect(missingJsProgram("bun", "./npm run migrate")).toBeUndefined();
    expect(missingJsProgram("node", "npx prisma migrate deploy")).toBeUndefined();
  });
});

describe("bunCommand", () => {
  it("runs a package's tool and a package script with Bun, downloading nothing", () => {
    expect(bunCommand("npx prisma migrate deploy")).toBe("bunx --no-install prisma migrate deploy");
    expect(bunCommand("cd api && npm run db:migrate")).toBe("cd api && bun run db:migrate");
    expect(bunCommand("bun run migrate.ts")).toBe("bun run migrate.ts");
  });
});

describe("runsPackageTool", () => {
  it("tells a package's tool and a package script from the app's own file", () => {
    for (const command of ["bunx --no-install drizzle-kit migrate", "bun run db:migrate"]) {
      expect(runsPackageTool(command), command).toBe(true);
    }
    for (const command of ["bun run src/migrate.ts", "bun src/migrate.ts", undefined]) {
      expect(runsPackageTool(command), command).toBe(false);
    }
  });
});

describe("the release command detection found", () => {
  const f = facts({ build: { releaseCommand: "npx prisma migrate deploy" } });
  const on = (jsRuntime?: "bun" | "deno" | "node") =>
    imageReleaseCommand(f, undefined, { builder: "generated-dockerfile", jsRuntime });

  it("is changed for Bun, left out with what to do for Deno, and as it was for others", () => {
    expect(on("bun")).toEqual({ command: "bunx --no-install prisma migrate deploy" });
    expect(on("deno").command).toBeUndefined();
    expect(on("deno").notRun).toMatch(/Deno image has no `npx`.*opscrew\/plan\.yaml/);
    expect(on("node")).toEqual({ command: "npx prisma migrate deploy" });
    expect(on()).toEqual({ command: "npx prisma migrate deploy" });
  });
});
