/**
 * What the pool's wrapper on `app` gives {@link runPoolRound} and what it gets back, both as plain
 * lines (feature 100, T10019; ADR 0042, amendment of 2026-12-23, point 4). `scripts/gen-pool-bundle.ts`
 * bundles it with the providers that can have a pool.
 *
 * The credential and the first-boot data, which holds a private key, come in on stdin and nowhere
 * else, and nothing that goes out has them.
 */
import { createHash } from "node:crypto";
import type { ServerPoolApi, ServerPoolOptions } from "@opscrew/contracts";
import { isUserFacingError, Redactor } from "@opscrew/core";
import { z } from "zod";
import { type PoolRecipe, PoolRecipeSchema, runPoolRound } from "./pool";

/** A provider's definition, as far as the pool needs it. */
export interface PoolProvider {
  readonly id: string;
  readonly displayName?: string | undefined;
  serverPool?(options: ServerPoolOptions): ServerPoolApi;
}

/** What one round of the program is given. */
export interface PoolProgramInput {
  /** `pool.json` as it is on the server, and the hash in root's drop-in. */
  recipe: string;
  recipeSha256: string;
  /** Which start of `app` this is (`bootIdOf`). */
  boot: string;
  /** `pool.wanted` and `pool.slots`; undefined when they are missing, which isn't empty. */
  wanted: string | undefined;
  slots: string | undefined;
  /** This run of the wrapper. */
  run: string;
  /** The pool's credential file: one line of JSON, by variable name. */
  credential: string;
  /** First-boot data by server name. */
  firstBoot: Readonly<Record<string, string>>;
}

const base64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
const plain = (value: string) => Buffer.from(value, "base64").toString("utf8");

/** The program's stdin, as the wrapper writes it. */
export function poolProgramInput(input: PoolProgramInput): string {
  const file = (value: string | undefined) => (value === undefined ? "-" : base64(value));
  return [
    `recipe ${base64(input.recipe)}`,
    `recipe-sha256 ${input.recipeSha256}`,
    `boot ${input.boot}`,
    `wanted ${file(input.wanted)}`,
    `slots ${file(input.slots)}`,
    `run ${input.run}`,
    `credential ${input.credential}`,
    ...Object.entries(input.firstBoot).map(([name, data]) => `first-boot ${name} ${base64(data)}`),
    "end",
    "",
  ].join("\n");
}

const CredentialSchema = z.record(z.string(), z.string().min(1));

/**
 * One round, from the wrapper's lines to the lines it acts on:
 * - `file <line>`: a line of the new `pool.slots`; none when it stays as it is;
 * - `trouble <key> <action> <reason>` and `still <key>`: what is wrong or unfinished;
 * - `note <action> <reason>`: what was made or deleted;
 * - `again`: another round has something to do at once;
 * - `result ok` or `result refused`, always last: without it the program was stopped.
 * @throws when the input isn't whole. Nobody was asked anything then.
 */
export async function poolProgram(
  stdin: string,
  providers: readonly PoolProvider[],
): Promise<string[]> {
  const lines = stdin.split("\n");
  if (lines.at(-1) !== "" || lines.at(-2) !== "end") throw new Error("The input was cut short.");
  const given = (key: string) =>
    lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
  const file = (key: string) => {
    const value = given(key);
    return value === undefined || value === "-" ? undefined : plain(value);
  };

  const redactor = new Redactor();
  const say = (value: string) =>
    redactor
      .redact(value)
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim();
  const refused = (key: string, action: string, reason: string) => [
    `trouble ${key} ${action} ${say(reason)}`,
    "result refused",
  ];

  // The approved bounds come first: before the credential is read, and before any call.
  const recipe = approvedRecipe(file("recipe") ?? "", given("recipe-sha256"));
  if (recipe === undefined) {
    return refused(
      "recipe",
      "recipe-changed",
      "The recipe of the pool's servers (.controllers/pool.json) isn't the one you approved, so none is made or deleted. Run `npx opscrew provision` to put the approved one back.",
    );
  }
  const boots = new Map(
    lines.flatMap((line) => {
      const [key, name, data] = line.split(" ");
      return key === "first-boot" && name && data ? [[name, plain(data)] as const] : [];
    }),
  );
  for (const data of boots.values()) {
    for (const part of [data, base64(data), ...data.split("\n")]) {
      redactor.addLiteral(part.trim(), "first-boot data");
    }
  }
  const credentials = credentialOf(given("credential"));
  for (const [name, value] of Object.entries(credentials ?? {})) redactor.addLiteral(value, name);
  if (credentials === undefined) {
    return refused(
      "credential",
      "refused-state",
      "The credential of the pool's servers can't be read on app, so none is made or deleted. Run `npx opscrew rotate controller-token` to put it there again.",
    );
  }
  const provider = providers.find((item) => item.id === recipe.provider);
  if (provider?.serverPool === undefined) {
    return refused(
      "provider",
      "refused-state",
      `This version of OpsCrew's pool program can't make servers at ${recipe.provider}. Run \`npx opscrew provision\` with the newest OpsCrew, which updates it.`,
    );
  }
  let api: ServerPoolApi;
  try {
    const { app, environment, poolId, location } = recipe;
    api = provider.serverPool({ credentials, app, environment, poolId, location, redactor });
  } catch (error) {
    return refused(
      "credential",
      "refused-state",
      `The credential of the pool's servers can't be used: ${isUserFacingError(error) ? error.message : "it isn't complete."} Run \`npx opscrew rotate controller-token\`.`,
    );
  }

  const round = await runPoolRound({
    providerName: provider.displayName,
    recipe,
    api,
    boot: given("boot") ?? "-",
    wanted: file("wanted"),
    slots: file("slots"),
    run: given("run") ?? "",
    firstBoot: async (name) => boots.get(name),
  });
  return [
    ...(round.slots?.trimEnd().split("\n") ?? []).map((line) => `file ${line}`),
    ...round.troubles.map(({ key, action, reason }) => `trouble ${key} ${action} ${say(reason)}`),
    ...round.still.map((key) => `still ${key}`),
    ...round.notes.map(({ action, reason }) => `note ${action} ${say(reason)}`),
    ...(round.again ? ["again"] : []),
    `result ${round.refused ? "refused" : "ok"}`,
  ];
}

/** The recipe, only when its bytes have the approved hash. */
function approvedRecipe(file: string, sha256: string | undefined): PoolRecipe | undefined {
  if (createHash("sha256").update(file, "utf8").digest("hex") !== sha256) return undefined;
  const parsed = PoolRecipeSchema.safeParse(json(file));
  return parsed.success ? parsed.data : undefined;
}

function credentialOf(line: string | undefined): Record<string, string> | undefined {
  const parsed = CredentialSchema.safeParse(json(line ?? ""));
  return parsed.success && Object.keys(parsed.data).length > 0 ? parsed.data : undefined;
}

function json(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
