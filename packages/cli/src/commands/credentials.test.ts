// Feature 097 (T9703): `opscrew credentials set|remove|list`.
import { mkdir, readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { credentialsFile, resolveOpsCrewHomeDir } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { CREDENTIAL_TOKEN_NAMES } from "../credentials-names";
import {
  CANCEL,
  projectContext,
  run,
  ScriptedPrompts,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";
import { standardInput } from "./credentials";
import type { ValueInput } from "./values";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

const TOKEN = fakeSecret("cloudflare-token", "cli-credentials");
const OTHER = fakeSecret("hcloud-token", "cli-credentials-other");

/** A temp project and its credentials file. */
async function setup() {
  project = await tempProject();
  const file = credentialsFile({ homeDir: resolveOpsCrewHomeDir({ env: project.env }) });
  return { p: project, file };
}

/** A context whose standard input is `input` (with `prompts` for a terminal). */
function context(p: TempProject, input: ValueInput, prompts?: ScriptedPrompts) {
  return projectContext(p, {
    services: { valueInput: input, ...(prompts === undefined ? {} : { prompts }) },
  });
}

/** Standard input that fails the test when it is read. */
const unread: ValueInput = {
  isTTY: false,
  read: async () => {
    throw new Error("standard input was read");
  },
};

/** A pipe holding `text`. */
const piped = (text: string): ValueInput => ({ isTTY: false, read: async () => text });

/** `fstat` results of standard input. */
const kind = (fifo: boolean) => () => ({
  isFIFO: () => fifo,
  isFile: () => false,
  isSocket: () => false,
});

/** Stores `value` for `name` the way a user does, so the file gets OpsCrew's own permissions. */
async function store(p: TempProject, name: string, value: string): Promise<void> {
  const ctx = context(p, piped(value));
  expect(await run(ctx, "credentials", "set", name), ctx.errors).toBe(0);
}

async function fileText(file: string): Promise<string | undefined> {
  return readFile(file, "utf8").catch(() => undefined);
}

describe("opscrew credentials set", () => {
  it("stores one line piped in, and shows the value nowhere", async () => {
    const { p, file } = await setup();
    const ctx = context(p, piped(`${TOKEN}\n`));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(await fileText(file)).toBe(`CLOUDFLARE_API_TOKEN=${TOKEN}\n`);
    expect(ctx.output).toContain("CLOUDFLARE_API_TOKEN");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
  });

  it("warns that a value also set in the environment wins, showing neither", async () => {
    const { p, file } = await setup();
    p.env.CLOUDFLARE_API_TOKEN = OTHER;
    const ctx = context(p, piped(TOKEN));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(await fileText(file)).toBe(`CLOUDFLARE_API_TOKEN=${TOKEN}\n`);
    expect(ctx.errors).toContain("CLOUDFLARE_API_TOKEN is also set in your environment");
    expect(ctx.errors).toContain("only once CLOUDFLARE_API_TOKEN is unset there");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(OTHER);
  });

  it("doesn't warn when the environment lacks the name", async () => {
    const { p } = await setup();
    const ctx = context(p, piped(TOKEN));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(ctx.errors).not.toContain("also set in your environment");
  });

  it("asks at a hidden prompt in a terminal", async () => {
    const { p, file } = await setup();
    const prompts = new ScriptedPrompts([TOKEN]);
    const ctx = context(p, { isTTY: true, read: unread.read }, prompts);
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(prompts.calls.map((call) => call.kind)).toEqual(["password"]);
    expect(prompts.calls[0]?.message).toContain("CLOUDFLARE_API_TOKEN");
    expect(await fileText(file)).toBe(`CLOUDFLARE_API_TOKEN=${TOKEN}\n`);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
  });

  it("saves nothing when the prompt is cancelled", async () => {
    const { p, file } = await setup();
    const ctx = context(p, { isTTY: true, read: unread.read }, new ScriptedPrompts([CANCEL]));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("opscrew credentials set CLOUDFLARE_API_TOKEN");
    expect(await fileText(file)).toBeUndefined();
  });

  it("reads one line from a real pipe on standard input", async () => {
    const { p, file } = await setup();
    const input = standardInput("CLOUDFLARE_API_TOKEN", {
      isTTY: false,
      stat: kind(true),
      stream: Readable.from([`${TOKEN}\r\n`]),
    });
    const ctx = context(p, input);
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(await fileText(file)).toBe(`CLOUDFLARE_API_TOKEN=${TOKEN}\n`);
  });

  it("refuses with neither a terminal nor a pipe, saying what to run instead", async () => {
    const { p, file } = await setup();
    const input = standardInput("CLOUDFLARE_API_TOKEN", {
      isTTY: false,
      stat: kind(false),
      stream: Readable.from([TOKEN]),
    });
    const ctx = context(p, input);
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("no terminal to ask in and nothing piped in");
    expect(ctx.errors).toContain("npx opscrew credentials set CLOUDFLARE_API_TOKEN");
    expect(await fileText(file)).toBeUndefined();
  });

  it("refuses with no standard input at all", async () => {
    const { p } = await setup();
    const input = standardInput("CLOUDFLARE_API_TOKEN", {
      isTTY: false,
      stat: () => {
        throw Object.assign(new Error("bad file descriptor"), { code: "EBADF" });
      },
      stream: Readable.from([]),
    });
    const ctx = context(p, input);
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("nothing piped in");
  });

  it("refuses a name OpsCrew doesn't use before reading anything", async () => {
    const { p, file } = await setup();
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "set", "MY_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("That isn't one of OpsCrew's token names, so nothing changed.");
    expect(ctx.errors).toContain("npx opscrew credentials list");
    expect(await fileText(file)).toBeUndefined();
  });

  it("never echoes a name that isn't shaped like one: it may be a token pasted in its place", async () => {
    const { p, file } = await setup();
    // Some providers' keys are all capitals and digits (Vultr's: 36 of them), shaped like a name.
    const capitals = OTHER.toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 36);
    for (const pasted of [OTHER, capitals]) {
      for (const command of ["set", "remove"]) {
        const ctx = context(p, unread);
        expect(await run(ctx, "credentials", command, pasted)).not.toBe(0);
        expect(ctx.errors).toContain(
          "That isn't one of OpsCrew's token names, so nothing changed.",
        );
        expect(ctx.errors).toContain("npx opscrew credentials list");
        expect(`${ctx.output}${ctx.errors}`).not.toContain(pasted);
      }
    }
    expect(await fileText(file)).toBeUndefined();
  });

  it("refuses an unreadable file (a folder at its path) with what to do, saving nothing", async () => {
    const { p, file } = await setup();
    await mkdir(file, { recursive: true });
    const ctx = context(p, piped(TOKEN));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain(`OpsCrew can't read ${file}.`);
    expect(ctx.errors).toContain("or remove it, then try again");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
    const removing = context(p, unread);
    expect(await run(removing, "credentials", "remove", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(removing.errors).toContain(`OpsCrew can't read ${file}.`);
  });

  it("refuses the settings that aren't tokens", async () => {
    const { p } = await setup();
    for (const name of ["OPSCREW_HOME", "OPSCREW_APP_ENV_FILE"]) {
      const ctx = context(p, unread);
      expect(await run(ctx, "credentials", "set", name)).not.toBe(0);
      expect(ctx.errors).toContain("That isn't one of OpsCrew's token names, so nothing changed.");
    }
  });

  it("refuses a value on the command line without showing it", async () => {
    const { p, file } = await setup();
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "set", `CLOUDFLARE_API_TOKEN=${TOKEN}`)).not.toBe(0);
    expect(ctx.errors).toContain("A token never goes on the command line");
    expect(ctx.errors).toContain("npx opscrew credentials set CLOUDFLARE_API_TOKEN");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
    const extra = context(p, unread);
    expect(await run(extra, "credentials", "set", "CLOUDFLARE_API_TOKEN", TOKEN)).not.toBe(0);
    expect(`${extra.output}${extra.errors}`).not.toContain(TOKEN);
    expect(extra.errors).toContain("OpsCrew saved nothing for CLOUDFLARE_API_TOKEN");
    expect(extra.errors).toContain("npx opscrew credentials set CLOUDFLARE_API_TOKEN");
    // A token typed where the name goes, with another word after it, is never named back.
    const swapped = context(p, unread);
    expect(await run(swapped, "credentials", "set", TOKEN, "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(`${swapped.output}${swapped.errors}`).not.toContain(TOKEN);
    expect(swapped.errors).toContain("npx opscrew credentials set <NAME>");
    expect(await fileText(file)).toBeUndefined();
  });

  it("refuses an empty value", async () => {
    const { p, file } = await setup();
    const ctx = context(p, piped("\n"));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("The value for CLOUDFLARE_API_TOKEN is empty");
    expect(await fileText(file)).toBeUndefined();
  });

  it("refuses more than one line", async () => {
    const { p, file } = await setup();
    const ctx = context(p, piped(`${TOKEN}\n${OTHER}\n`));
    expect(await run(ctx, "credentials", "set", "CLOUDFLARE_API_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("has a line break");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(OTHER);
    expect(await fileText(file)).toBeUndefined();
  });
});

/** The table of `credentials list`: each name and where it comes from. */
function sources(output: string): Map<string, string> {
  return new Map(
    output
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((cells) => cells.length === 2)
      .map(([name, from]) => [name as string, from as string]),
  );
}

describe("opscrew credentials list", () => {
  it("shows every token name with where it comes from, never a value", async () => {
    const { p } = await setup();
    await store(p, "CLOUDFLARE_API_TOKEN", TOKEN);
    await store(p, "HCLOUD_TOKEN", OTHER);
    p.env.HCLOUD_TOKEN = OTHER;
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "list"), ctx.errors).toBe(0);
    const rows = sources(ctx.output);
    expect(rows.get("CLOUDFLARE_API_TOKEN")).toBe("file");
    expect(rows.get("HCLOUD_TOKEN")).toBe("environment");
    expect(rows.get("GITHUB_TOKEN")).toBe("missing");
    for (const name of CREDENTIAL_TOKEN_NAMES) expect(rows.has(name), name).toBe(true);
    expect(rows.has("OPSCREW_HOME")).toBe(false);
    expect(rows.has("OPSCREW_APP_ENV_FILE")).toBe(false);
    expect(rows.has("GITLAB_HOST")).toBe(false);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(OTHER);
  });

  it("lists every name as missing without a file", async () => {
    const { p } = await setup();
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "list"), ctx.errors).toBe(0);
    expect(sources(ctx.output).get("CLOUDFLARE_API_TOKEN")).toBe("missing");
    expect(sources(ctx.output).get("OPSCREW_CONTROLLER_LINODE_TOKEN")).toBe("missing");
  });

  it("stores and lists OPSCREW_CONTROLLER_LINODE_TOKEN without leaking its value", async () => {
    const { p, file } = await setup();
    const linodePoolToken = fakeSecret("hcloud-token", "linode-pool");
    await store(p, "OPSCREW_CONTROLLER_LINODE_TOKEN", linodePoolToken);
    expect(await fileText(file)).toBe(`OPSCREW_CONTROLLER_LINODE_TOKEN=${linodePoolToken}\n`);
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "list"), ctx.errors).toBe(0);
    expect(sources(ctx.output).get("OPSCREW_CONTROLLER_LINODE_TOKEN")).toBe("file");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(linodePoolToken);
  });
});

describe("opscrew credentials remove", () => {
  it("deletes the name from the file and keeps the rest", async () => {
    const { p, file } = await setup();
    await store(p, "CLOUDFLARE_API_TOKEN", TOKEN);
    await store(p, "HCLOUD_TOKEN", OTHER);
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "remove", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(await fileText(file)).toBe(`HCLOUD_TOKEN=${OTHER}\n`);
    expect(ctx.output).toContain("Removed CLOUDFLARE_API_TOKEN");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(TOKEN);
  });

  it("says so when the name isn't stored", async () => {
    const { p, file } = await setup();
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "remove", "CLOUDFLARE_API_TOKEN"), ctx.errors).toBe(0);
    expect(ctx.output).toContain("CLOUDFLARE_API_TOKEN isn't stored");
    expect(await fileText(file)).toBeUndefined();
  });

  it("refuses a name OpsCrew doesn't use", async () => {
    const { p } = await setup();
    const ctx = context(p, unread);
    expect(await run(ctx, "credentials", "remove", "MY_TOKEN")).not.toBe(0);
    expect(ctx.errors).toContain("npx opscrew credentials list");
  });
});
