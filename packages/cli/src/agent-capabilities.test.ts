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
const TABLE = readFileSync(path.join(ROOT, "plugin/skills/opscrew-capabilities/SKILL.md"), "utf8");

/** The commands no user asks for. */
const COMMANDS_LEFT_OUT: Record<string, string> = {
  "k8s check": "only the scheduled check OpsCrew writes for a Kubernetes cluster runs it",
  "k8s ci-deploy": "only the deploy workflow OpsCrew writes for a Kubernetes cluster runs it",
  mcp: "the AI app starts it; `mcp install` adds it to one",
};

/** The pages that tell an agent nothing a user would ask of it. */
const GUIDES_LEFT_OUT: Record<string, string> = {
  "cli-events": "for programs that drive the CLI, not for a user or an agent",
  "provider-packages": "for contributors who add a provider",
};

/**
 * `command`'s runnable commands by full name: those without subcommands, and a group with an
 * action of its own, such as `snapshot`. A group that only holds others, such as `vpn`, is none.
 */
function commandsOf(command: Command, prefix = ""): [string, Command][] {
  return command.commands.flatMap((sub) => {
    const name = `${prefix}${sub.name()}`;
    const inner = commandsOf(sub, `${name} `);
    // Commander keeps a command's action in `_actionHandler` and has no public way to ask for it.
    const runs = (sub as unknown as { _actionHandler?: unknown })._actionHandler != null;
    return sub.commands.length === 0 || runs ? [[name, sub], ...inner] : inner;
  });
}

/** The long flags `command` takes, those of the groups above it and `--help` included. */
function flagsOf(command: Command | null): (string | null | undefined)[] {
  if (command === null) return ["--help"];
  return [...command.options.map((option) => option.long), ...flagsOf(command.parent)];
}

/**
 * The commands `text` writes as `npx opscrew …`, each as the longest name in `commands` that its words
 * start with, so `snapshot list` isn't also `snapshot`; and the unknown ones: those that start with no
 * name, and each flag up to the closing backtick or the line's end that its command doesn't take.
 */
function commandsIn(text: string, commands: ReadonlyMap<string, Command>) {
  const known = new Set<string>();
  const unknown: string[] = [];
  for (const [, words = "", rest = ""] of text.matchAll(
    /npx opscrew ([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)*)([^`\n]*)/g,
  )) {
    const name = [...commands.keys()]
      .filter((one) => `${words} `.startsWith(`${one} `))
      .sort((a, b) => b.length - a.length)[0];
    if (name === undefined) {
      unknown.push(words);
      continue;
    }
    known.add(name);
    const flags = flagsOf(commands.get(name) ?? null);
    for (const [flag] of rest.matchAll(/(?<=[ [|])--[a-z][a-z0-9-]*/g)) {
      if (!flags.includes(flag)) unknown.push(`${name} ${flag}`);
    }
  }
  return { known, unknown };
}

/** The table's rows without their headings: what is asked, how, and the guides. */
const ROWS = TABLE.split("\n")
  .filter((line) => line.startsWith("| ") && !line.startsWith("| The user asks"))
  .map((line) => line.slice(2, -2).split(" | "));

/** The pages of the guide by name. */
const GUIDES = readdirSync(path.join(ROOT, "docs/guide"))
  .filter((name) => name.endsWith(".md"))
  .map((name) => name.slice(0, -3));

describe("what the skills say OpsCrew can do", () => {
  const commands = new Map(commandsOf(createProgram(createTestContext())));
  const names = [...commands.keys()];

  it("names every CLI command, or leaves it out with a reason", () => {
    expect(names.length).toBeGreaterThan(80);
    const { known } = commandsIn(TABLE, commands);
    const missing = names.filter((name) => !known.has(name) && !(name in COMMANDS_LEFT_OUT));
    expect(missing, "add each to the skill's table, with what a user would ask").toEqual([]);
    for (const left of Object.keys(COMMANDS_LEFT_OUT)) {
      expect(names, `${left} is no command any more`).toContain(left);
      expect(known.has(left), `${left} is in the table`).toBe(false);
    }
  });

  it("tells a command from its group, from a name that isn't one and from another's flag", () => {
    expect(names).toContain("snapshot");
    expect(names).not.toContain("vpn");
    const read = (text: string) => {
      const { known, unknown } = commandsIn(text, commands);
      return { known: [...known], unknown };
    };
    expect(read("`npx opscrew vpn nonsense`")).toEqual({ known: [], unknown: ["vpn nonsense"] });
    expect(read("`npx opscrew snapshot list`")).toEqual({ known: ["snapshot list"], unknown: [] });
    expect(read("`npx opscrew snapshot --server`")).toEqual({ known: ["snapshot"], unknown: [] });
    expect(read("`npx opscrew stop [--nonsense]`, not `--server`")).toEqual({
      known: ["stop"],
      unknown: ["stop --nonsense"],
    });
  });

  it("names no command or flag that doesn't exist, in the table or in any skill", () => {
    const skills = path.join(ROOT, "plugin/skills");
    const files = readdirSync(skills, { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".md"),
    );
    expect(files.length).toBeGreaterThan(8);
    for (const file of files) {
      const text = readFileSync(path.join(skills, file), "utf8");
      expect(commandsIn(text, commands).unknown, file).toEqual([]);
    }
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
    expect(missing, "add each to the skill's table, with what a user would ask").toEqual([]);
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
