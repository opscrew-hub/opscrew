/**
 * The key an environment's own runner opens the repository's encrypted files with
 * (`environment.encryptedEnvFile` and `environment.encryptedFiles`, feature 127, FR-12703, D3, D5),
 * as the host plan's `runner-sops` step gets it: one key, which opens them all. SOPS, age and git-secret: the
 * runner makes a key of its own. dotenvx and git-crypt: everyone who reads the file holds the same
 * key, so the user gives it; it is checked against the file before any approval, and goes to the
 * runner on standard input alone. The plan names it, and OpsCrew keeps it nowhere.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ApplySecrets, DesiredRunnerKey, RunnerFact } from "@opscrew/connector-ssh-host";
import {
  ENCRYPTION_TOOLS,
  gitBytesSync,
  isSharedKeyTool,
  KEY_FILE_VARIABLE,
  namedKeyIds,
  OpsCrewError,
  orText,
  type SharedKey,
  type SharedKeyTool,
  sharedKeyFor,
} from "@opscrew/core";
import { MAX_ENCRYPTED_FILE_BYTES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  decryptedFilesOf,
  decryptedFileTools,
  mixedToolsStop,
  requireAppFiles,
  runnerKeyTool,
} from "../shared/encrypted-files";
import { readEncryptedEnvNames } from "../shared/values-file";
import { desiredRunnerSops } from "./server";

export { KEY_FILE_VARIABLE } from "@opscrew/core";

/** What `askEncryptedKey` asks with. */
export interface EncryptedKeyQuestion {
  /** The encrypted file, from the project's folder. */
  file: string;
  /** What encrypted it, and what it calls its key. */
  tool: string;
  keyName: string;
  /** Whether the key itself can be typed; otherwise only its file can be named. */
  text: boolean;
}

/** The services that give the key of an encrypted file. */
export interface EncryptedKeyServices {
  /**
   * Interactive question for the key of an encrypted file, or the path of its key file (CLI prompt,
   * hidden input). Never logged.
   */
  askEncryptedKey?: (question: EncryptedKeyQuestion) => Promise<string>;
}

type KeyDeps = Pick<PhaseDeps, "paths" | "env" | "interactive" | "redactor">;

/** The step's input, and for a key the user gave, what goes with the apply. */
export interface RunnerKey {
  desired: DesiredRunnerKey;
  /** The key file as base64. */
  secret?: string;
}

/**
 * What the runner of `plan`'s environment opens the encrypted file with; undefined without the
 * setting. `found` is the app's runner as inspection read it. Without `ask` nobody is asked for a
 * key and no key is read: one the user gives stays as the runner has it.
 * @throws OpsCrewError with `ask`: a file that is damaged or has a plain value, no
 * key, or one that doesn't open the file.
 */
export async function runnerKey(
  deps: KeyDeps,
  plan: DeployPlan,
  runner: {
    arch: "amd64" | "arm64";
    found: RunnerFact | undefined;
    ask?: EncryptedKeyServices;
  },
): Promise<RunnerKey | undefined> {
  const sops = desiredRunnerSops(plan, runner.arch);
  if (sops === undefined) return undefined;
  if (runner.ask !== undefined) await requireAppFiles(deps, plan);
  const tools = await decryptedFileTools(deps, plan);
  const tool = runnerKeyTool(tools);
  if (tool === undefined) return { desired: sops };
  if (tool === "mixed") {
    if (runner.ask === undefined) return { desired: { kind: "keep" } };
    throw mixedToolsStop(plan, tools);
  }
  const { key, opensWith } = ENCRYPTION_TOOLS[tool];
  if (opensWith === "sops") return { desired: sops };
  // Says what is wrong with the file.
  if (runner.ask !== undefined) await readEncryptedEnvNames(deps, plan);
  else if (key === "shared") return { desired: { kind: "keep" } };
  if (!isSharedKeyTool(tool)) return { desired: { kind: opensWith === "gpg" ? "gpg" : "age" } };

  const inputs = await committed(deps, plan, tool);
  const [input] = inputs;
  if (input === undefined) return { desired: sops };
  const given = await givenKey(deps, input);
  if (given !== undefined) return toRunner(tool, await checked(deps, inputs, given));
  const there = (runner.found?.sops?.given ?? []).filter((k) => k.tool === tool && k.whole);
  const named = namedKeyIds(tool, input.file, input.content);
  const id = named?.find((one) => there.some((k) => k.id === one));
  if (id !== undefined) return { desired: { kind: "given", tool, id } };
  // A file that doesn't say which key opens it: the next deploy tells.
  if (named === undefined && there.length > 0) return { desired: { kind: "keep" } };
  const ask = deps.interactive ? runner.ask?.askEncryptedKey : undefined;
  if (ask === undefined) throw noKey(input);
  return toRunner(tool, await checked(deps, inputs, await typedKey(deps, input, ask)));
}

/**
 * Checks the encrypted files the app reads, that one key can open all the plan names, and a key given
 * in the environment against them, before anything changes: on a
 * server OpsCrew is about to create, the runner's own plan comes only after it. `created` are the
 * services of a run that creates that server: its runner has no key yet, so one that can't be asked
 * for later has to be given now.
 * @throws OpsCrewError for a file that can't be deployed, for a key that doesn't open the files, and
 * with `created` for none.
 */
export async function requireKeyOpensFile(
  deps: KeyDeps,
  plan: DeployPlan,
  created?: EncryptedKeyServices,
): Promise<void> {
  await requireAppFiles(deps, plan);
  const tools = await decryptedFileTools(deps, plan);
  const tool = runnerKeyTool(tools);
  if (tool === "mixed") throw mixedToolsStop(plan, tools);
  if (tool === undefined || !isSharedKeyTool(tool)) return;
  const inputs = await committed(deps, plan, tool);
  const [input] = inputs;
  if (input === undefined) return;
  const given = await givenKey(deps, input);
  if (given !== undefined) await checked(deps, inputs, given);
  else if (created !== undefined && !(deps.interactive && created.askEncryptedKey !== undefined)) {
    throw noKey(input);
  }
}

/** The secret of a host plan's apply: the key, when one of `steps` writes it. */
export function runnerKeySecret(
  key: RunnerKey | undefined,
  steps: readonly { id: string; params: Readonly<Record<string, unknown>> }[],
): Pick<ApplySecrets, "runnerKey"> {
  const writes = steps.some(({ id, params }) => id === "runner-sops" && params.kind === "given");
  return writes && key?.secret !== undefined ? { runnerKey: key.secret } : {};
}

const toRunner = (tool: SharedKeyTool, { id, key }: SharedKey): RunnerKey => ({
  desired: { kind: "given", tool, id },
  secret: key.toString("base64"),
});

interface KeyedFile {
  tool: SharedKeyTool;
  file: string;
  content: Buffer;
  /** The last commit has another version than the folder. */
  older: boolean;
}

/** Each encrypted file as the last commit has it, which is what a deploy reads; else as it is here. */
function committed(deps: KeyDeps, plan: DeployPlan, tool: SharedKeyTool): Promise<KeyedFile[]> {
  const { opensInPlace } = ENCRYPTION_TOOLS[tool];
  return Promise.all(
    decryptedFilesOf(plan).map(async (file) => {
      const here = await readFile(join(deps.paths.root, file)).catch(() => undefined);
      try {
        const content = gitBytesSync(
          ["-C", deps.paths.root, "cat-file", "blob", `HEAD:./${file}`],
          { timeout: 10_000, maxBuffer: 2 * MAX_ENCRYPTED_FILE_BYTES },
        );
        const older = opensInPlace === undefined && here !== undefined && !content.equals(here);
        return { tool, file, content, older };
      } catch {
        return { tool, file, content: here ?? Buffer.alloc(0), older: false };
      }
    }),
  );
}

const variablesOf = ({ tool, content }: KeyedFile): readonly string[] =>
  ENCRYPTION_TOOLS[tool].keyVariables?.(content.toString("utf8")) ?? [];

/** The key from the variable the tool itself reads, or from the file the environment names. */
async function givenKey(deps: KeyDeps, input: KeyedFile): Promise<Buffer | undefined> {
  for (const name of variablesOf(input)) {
    const value = deps.env[name]?.trim();
    if (value) return Buffer.from(value);
  }
  const named = deps.env[KEY_FILE_VARIABLE]?.trim();
  if (!named) return undefined;
  const key = await keyFile(deps, named);
  if (key !== undefined) return key;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${KEY_FILE_VARIABLE} names a file that OpsCrew can't read. Nothing was changed.`,
    { hint: `Set it to the ${input.tool} key file of ${input.file}, then run the command again.` },
  );
}

const keyFile = (deps: KeyDeps, path: string): Promise<Buffer | undefined> =>
  readFile(isAbsolute(path) ? path : join(deps.paths.root, path)).catch(() => undefined);

async function typedKey(
  deps: KeyDeps,
  { tool, file, content }: KeyedFile,
  ask: NonNullable<EncryptedKeyServices["askEncryptedKey"]>,
): Promise<Buffer> {
  const { keyName, keyVariables } = ENCRYPTION_TOOLS[tool];
  const text = keyVariables?.(content.toString("utf8")) !== undefined;
  const answer = (await ask({ file, tool, keyName, text })).trim();
  const key = await keyFile(deps, answer.replace(/^(["'])(.*)\1$/, "$2"));
  if (key !== undefined) return key;
  // Maybe the key itself: no line names it.
  if (answer !== "") deps.redactor.addLiteral(answer, "runner-key");
  if (text) return Buffer.from(answer);
  throw new OpsCrewError(
    "INVALID_INPUT",
    "There is no file at the path you gave. Nothing was changed.",
    { hint: `Give the path of the ${tool} ${keyName}, from the project's folder or absolute.` },
  );
}

/** The one key in `key` that opens every file, known to the redactor in each form it could appear. */
async function checked(
  deps: KeyDeps,
  inputs: readonly KeyedFile[],
  key: Buffer,
): Promise<SharedKey> {
  const hide = (bytes: Buffer) => {
    const text = bytes.toString("utf8");
    const lines = text.split(/\r?\n/);
    for (const part of [
      bytes.toString("base64"),
      bytes.toString("hex"),
      ...lines.flatMap((line) => [line, line.slice(line.indexOf("=") + 1).replace(/["'`]/g, "")]),
      ...(text.match(/[0-9a-f]{64}/gi) ?? []),
    ]) {
      // A shorter part is no key, and would hide ordinary words.
      if (part.trim().length >= 32) deps.redactor.addLiteral(part.trim(), "runner-key");
    }
  };
  hide(key);
  let shared: SharedKey | undefined;
  for (const input of inputs) {
    try {
      const opens = await sharedKeyFor(input.tool, { ...input, key });
      hide(opens.key);
      shared ??= opens;
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      throw new OpsCrewError(error.code, `${error.message} Nothing was changed.`, {
        hint: `${error.hint ?? ""}${input.older ? ` OpsCrew checked ${input.file} as the last commit has it, and it differs in your folder: commit your change first.` : ""}`.trim(),
      });
    }
  }
  if (shared === undefined) throw new Error("no encrypted file to check the key against");
  return shared;
}

function noKey(input: KeyedFile): OpsCrewError {
  const { tool, file } = input;
  const { addKey } = ENCRYPTION_TOOLS[tool];
  const ways = [
    ...variablesOf(input).slice(0, 1),
    `${KEY_FILE_VARIABLE} to the path of the key file`,
  ];
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The environment's runner needs the ${tool} key that opens ${file}, and it has none. Nothing was changed.`,
    {
      hint: `${addKey(file)}: set ${orText(ways)}, or run the command in a terminal, where OpsCrew asks for it.`,
    },
  );
}
