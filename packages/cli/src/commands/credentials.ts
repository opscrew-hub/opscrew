import { fstatSync } from "node:fs";
import {
  type CredentialsIo,
  credentialsFile,
  OpsCrewError,
  readStoredTokens,
  removeStoredToken,
  resolveOpsCrewHomeDir,
  writeStoredToken,
} from "@opscrew/core";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { CREDENTIAL_TOKEN_NAMES } from "../credentials-names";
import { promptsOf, servicesOf } from "../deps";
import { textTable } from "../ui/output";
import { cancelled } from "../ui/prompts";
import type { ValueInput } from "./values";

/** What {@link standardInput} reads: the process's standard input unless a test gives its own. */
interface Stdin {
  isTTY: boolean;
  /** `fstat` of standard input; throws when there is none. */
  stat(): { isFIFO(): boolean; isFile(): boolean; isSocket(): boolean };
  stream: AsyncIterable<string | Buffer>;
}

const processStdin = (): Stdin => ({
  isTTY: process.stdin.isTTY === true,
  stat: () => fstatSync(0),
  stream: process.stdin,
});

/** The command that stores `name`'s token, as the user types it. */
const setCommand = (name: string) => `npx opscrew credentials set ${name}`;

/**
 * Standard input for `credentials set <name>`: a terminal (a hidden prompt asks) or a pipe or file
 * read whole. Reading refuses when standard input is neither, so a run with nothing to read never
 * waits forever.
 */
export function standardInput(name: string, stdin: Stdin = processStdin()): ValueInput {
  return {
    isTTY: stdin.isTTY,
    read: async () => {
      let piped: boolean;
      try {
        const stat = stdin.stat();
        piped = stat.isFIFO() || stat.isFile() || stat.isSocket();
      } catch {
        piped = false;
      }
      if (!piped) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `OpsCrew has no terminal to ask in and nothing piped in to read ${name} from, so it saved nothing.`,
          {
            hint: `Run \`${setCommand(name)}\` in your own terminal and paste the token when asked, or pipe it in: \`<command that prints it> | ${setCommand(name)}\`.`,
          },
        );
      }
      const chunks: Buffer[] = [];
      for await (const chunk of stdin.stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

/** The credentials file of this run's OpsCrew home, holding OpsCrew's token names only. */
function storeOf(ctx: CliContext): CredentialsIo {
  return {
    file: credentialsFile({ homeDir: resolveOpsCrewHomeDir({ env: ctx.env }) }),
    allowed: CREDENTIAL_TOKEN_NAMES,
  };
}

/**
 * Refuses `NAME=value` (registering the value with the redactor first) and a name that isn't one
 * of OpsCrew's tokens, before any value is asked for or read.
 */
function checkName(ctx: CliContext, given: string): void {
  const equals = given.indexOf("=");
  if (equals >= 0) {
    ctx.redactor.addLiteral(given.slice(equals + 1));
    const name = given.slice(0, equals);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `A token never goes on the command line, where your shell's history keeps it, so OpsCrew saved nothing for ${name}.`,
      {
        hint: `Run \`${setCommand(name)}\` and paste the token when asked, or pipe it in.`,
      },
    );
  }
  if (!CREDENTIAL_TOKEN_NAMES.includes(given)) {
    // It may be a token pasted in place of the name (some are all capitals): never echo it.
    throw new OpsCrewError(
      "INVALID_INPUT",
      "That isn't one of OpsCrew's token names, so nothing changed.",
      {
        hint: "Run `npx opscrew credentials list` to see the names OpsCrew accepts.",
      },
    );
  }
}

/** `credentials set <name>`: the token from a hidden prompt or a pipe, stored owner-only. */
async function set(ctx: CliContext, name: string, extra: readonly string[] = []): Promise<void> {
  if (extra.length > 0) {
    // Only a known token name is named back: anything else typed there may be a value too.
    const given = name.split("=")[0] ?? name;
    const known = CREDENTIAL_TOKEN_NAMES.includes(given) ? given : undefined;
    for (const value of [...extra, name.slice(given.length + 1)]) {
      if (value !== "") ctx.redactor.addLiteral(value);
    }
    if (known === undefined) ctx.redactor.addLiteral(name);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `A token never goes on the command line, where your shell's history keeps it, so OpsCrew saved nothing${known === undefined ? "" : ` for ${known}`}.`,
      {
        hint: `Run \`${setCommand(known ?? "<NAME>")}\` and paste the token when asked, or pipe it in.`,
      },
    );
  }
  checkName(ctx, name);
  const input = servicesOf(ctx).valueInput ?? standardInput(name);
  let value: string;
  // In event mode standard input carries the client's answers, so the client asks for the token.
  if (input.isTTY || ctx.ui === "events") {
    const prompts = promptsOf(ctx);
    const answer = await prompts.password({
      message: `Paste the token for ${name} (it isn't shown)`,
    });
    if (prompts.isCancel(answer)) throw cancelled("saving the token", setCommand(name));
    value = answer;
  } else {
    value = await input.read();
  }
  ctx.redactor.addLiteral(value.trim(), name);
  const store = storeOf(ctx);
  await writeStoredToken(store, name, value);
  ctx.stdout(`Saved ${name} in ${store.file}.\n`);
  if (ctx.env[name]?.trim()) {
    ctx.stderr(
      `${name} is also set in your environment, and that value wins: OpsCrew uses the stored one only once ${name} is unset there.\n`,
    );
  }
}

/** `credentials remove <name>`: the name's lines taken out of the file. */
async function remove(ctx: CliContext, name: string): Promise<void> {
  checkName(ctx, name);
  const store = storeOf(ctx);
  ctx.stdout(
    (await removeStoredToken(store, name))
      ? `Removed ${name} from ${store.file}.\n`
      : `${name} isn't stored in ${store.file}, so nothing changed.\n`,
  );
}

/** `credentials list`: each token name and where it comes from, never a value. */
async function list(ctx: CliContext): Promise<void> {
  const { tokens, warnings } = await readStoredTokens(storeOf(ctx), ctx.redactor);
  for (const warning of warnings) ctx.stderr(`${warning}\n`);
  const source = (name: string) =>
    ctx.env[name]?.trim() ? "environment" : tokens[name] !== undefined ? "file" : "missing";
  const rows = CREDENTIAL_TOKEN_NAMES.map((name) => [name, source(name)]);
  ctx.stdout(`${textTable([["Name", "From"], ...rows])}\n`);
}

/**
 * `opscrew credentials set|remove|list`: OpsCrew's tokens in the owner-only credentials file
 * (`<OPSCREW_HOME>/credentials.env`), which the CLI and the MCP server read when the environment
 * lacks a token. A value comes only from a hidden prompt or a pipe, never the command line, and is
 * never shown.
 */
export function register(program: Command, ctx: CliContext): void {
  const credentials = program
    .command("credentials")
    .description(
      "Store, remove or list OpsCrew's tokens in your own credentials file (values come from a hidden prompt or a pipe, never the command line)",
    );
  credentials
    .command("set")
    .description(
      "Store a token from a hidden prompt in a terminal, or one line piped in (`… | opscrew credentials set NAME`)",
    )
    .argument("<name>", "The token's name, such as CLOUDFLARE_API_TOKEN")
    // A value typed after the name is refused by set(), never echoed in Commander's own error.
    .allowExcessArguments(true)
    .action((name: string, _options: unknown, command: Command) =>
      set(ctx, name, command.args.slice(1)),
    );
  credentials
    .command("remove")
    .description("Remove a token from the credentials file")
    .argument("<name>", "The token's name")
    .action((name: string) => remove(ctx, name));
  credentials
    .command("list")
    .description(
      "List every token name OpsCrew uses and where it comes from: environment, file or missing",
    )
    .action(() => list(ctx));
}
