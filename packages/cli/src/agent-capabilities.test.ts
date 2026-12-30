import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ScriptedRunner } from "@opscrew/agents/testing";
import { createOpscrewMcpServer } from "@opscrew/mcp-server";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { createProgram } from "./program";
import { createTestContext } from "./test-context";

/**
 * An agent with only the plugin learns every feature from the skills (#736): each CLI command, each
 * tool and each page of the guide is in the table of what a user asks, or here with the reason why not.
 */

/** The repository's root. */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The table, one row per thing a user asks. */
const TABLE = readFileSync(
  path.join(ROOT, "plugin/skills/opscrew-deploy/references/capabilities.md"),
  "utf8",
);

/** The commands no user asks for. */
const COMMANDS_LEFT_OUT: Record<string, string> = {
  "k8s ci-deploy": "only the deploy workflow OpsCrew writes for a Kubernetes cluster runs it",
};

/** The pages that tell an agent nothing a user would ask of it. */
const GUIDES_LEFT_OUT: Record<string, string> = {
  "cli-events": "for programs that drive the CLI, not for a user or an agent",
  "provider-packages": "for contributors who add a provider",
};

/** The full names of `command`'s runnable commands: one without subcommands, or with its own action. */
function commandNames(command: Command, prefix = ""): string[] {
  return command.commands.flatMap((sub) => {
    const name = `${prefix}${sub.name()}`;
    return sub.commands.length === 0 ? [name] : [name, ...commandNames(sub, `${name} `)];
  });
}

/** True when the table has `npx opscrew <name>` as whole words. */
const tableHasCommand = (name: string) =>
  new RegExp(`npx opscrew ${name}(?![\\w-])`).test(TABLE);

/** The table's rows without their headings: what is asked, how, and the guides. */
const ROWS = TABLE.split("\n")
  .filter((line) => line.startsWith("| ") && !line.startsWith("| The user asks"))
  .map((line) => line.slice(2, -2).split(" | "));

/** The pages of the guide by name. */
const GUIDES = readdirSync(path.join(ROOT, "docs/guide"))
  .filter((name) => name.endsWith(".md"))
  .map((name) => name.slice(0, -3));

describe("what the skills say OpsCrew can do", () => {
  const names = commandNames(createProgram(createTestContext()));

  it("names every CLI command, or leaves it out with a reason", () => {
    expect(names.length).toBeGreaterThan(80);
    const missing = names.filter(
      // A group such as `k8s` is there when one of its commands is.
      (name) =>
        !tableHasCommand(name) &&
        !Object.keys(COMMANDS_LEFT_OUT).some((left) => `${left} `.startsWith(`${name} `)),
    );
    expect(missing, "add each to capabilities.md, with what a user would ask").toEqual([]);
    for (const left of Object.keys(COMMANDS_LEFT_OUT)) {
      expect(names, `${left} is no command any more`).toContain(left);
      expect(tableHasCommand(left), `${left} is in the table`).toBe(false);
    }
  });

  it("names no command that doesn't exist", () => {
    const written = [...TABLE.matchAll(/npx opscrew ([a-z][a-z0-9 -]*[a-z0-9])/g)].map(
      ([, words = ""]) => words.split(" --")[0] as string,
    );
    // Words after the command are its arguments, such as `snapshot schedule on`.
    const unknown = written.filter(
      (words) => !names.some((name) => `${words} `.startsWith(`${name} `)),
    );
    expect(unknown).toEqual([]);
  });

  it("names every tool, and no other", async () => {
    const server = createOpscrewMcpServer({
      version: "0.0.0-test",
      env: {},
      fetch: async () => {
        throw new Error("no network in this test");
      },
      runner: new ScriptedRunner(),
      cwd: process.cwd(),
    });
    const client = new Client({ name: "opscrew-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const { tools } = await client.listTools();
      const named = new Set(TABLE.match(/\bopscrew_[a-z_]+/g));
      expect([...named].sort()).toEqual(tools.map((tool) => tool.name).sort());
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("gives each row what a user asks, a way and existing guides, and covers every page", () => {
    expect(ROWS.length).toBeGreaterThan(50);
    const linked = new Set<string>();
    for (const [asked = "", how = "", guides = "", ...rest] of ROWS) {
      expect(rest, asked).toEqual([]);
      expect(asked).toMatch(/^".+"$/);
      expect(how, asked).not.toBe("");
      const pages = [...guides.matchAll(/`([a-z0-9-]+)`/g)].map(([, page = ""]) => page);
      expect(pages, asked).not.toEqual([]);
      for (const page of pages) {
        expect(GUIDES, asked).toContain(page);
        linked.add(page);
      }
    }
    // `npx opscrew providers` lists the cloud server providers, each with a page of its own.
    const providers = new Set(CLOUD_PROVIDERS.map(({ id }) => id));
    const missing = GUIDES.filter(
      (page) => !linked.has(page) && !providers.has(page) && !(page in GUIDES_LEFT_OUT),
    );
    expect(missing, "add each to capabilities.md, with what a user would ask").toEqual([]);
    for (const page of Object.keys(GUIDES_LEFT_OUT)) {
      expect(GUIDES).toContain(page);
      expect(linked.has(page), page).toBe(false);
    }
  });

  it("answers the production database question in a skill's own description", () => {
    const skill = readFileSync(
      path.join(ROOT, "plugin/skills/opscrew-database-access/SKILL.md"),
      "utf8",
    );
    const description = /^description: (.*)$/m.exec(skill)?.[1] ?? "";
    for (const asked of ["production database", "run a query in production", "connect DBeaver"]) {
      expect(description).toContain(asked);
    }
    for (const command of [
      "npx opscrew vpn add laptop --this-computer",
      "npx opscrew vpn grant laptop db --login-file",
      "npx opscrew provision",
      "npx opscrew vpn revoke laptop db",
    ]) {
      expect(skill).toContain(command);
    }
  });
});
