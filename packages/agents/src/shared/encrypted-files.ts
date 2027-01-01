/**
 * The encrypted files of the repository that an environment's deploys decrypt (feature 127):
 * the values (`environment.encryptedEnvFile`) and the files the app reads
 * (`environment.encryptedFiles`), each as its tool encrypted it. Read without ever decrypting.
 */
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  ENCRYPTION_TOOLS,
  type EncryptedFile,
  type EncryptionTool,
  encryptedFile,
  gitBytesSync,
  listText,
  OpsCrewError,
  orText,
} from "@opscrew/core";
import { MAX_ENCRYPTED_FILE_BYTES } from "@opscrew/iac-templates";
import type { DeployPlan, EncryptedFileMount } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readEncryptedEnvFile } from "./values-file";

type Deps = Pick<PhaseDeps, "paths">;
type Plan = Pick<DeployPlan, "environment">;

/** The encrypted files that `plan`'s deploys decrypt, from the repository's root. */
export function decryptedFilesOf(plan: Plan): string[] {
  const { encryptedEnvFile, encryptedFiles = [] } = plan.environment ?? {};
  const files = encryptedFiles.map(({ file }) => file);
  return encryptedEnvFile === undefined ? files : [encryptedEnvFile, ...files];
}

/** The settings of {@link decryptedFilesOf}, for a message; undefined when the plan has neither. */
export function decryptedFilesSetting(plan: Plan): string | undefined {
  const { encryptedEnvFile, encryptedFiles } = plan.environment ?? {};
  const settings = [
    ...(encryptedEnvFile === undefined ? [] : ["environment.encryptedEnvFile"]),
    ...(encryptedFiles === undefined ? [] : ["environment.encryptedFiles"]),
  ];
  return settings.length === 0 ? undefined : listText(settings);
}

/** What the last commit stores at `file`, which is what a deploy reads; undefined for nothing. */
function storedFile(
  root: string,
  file: string,
): { link: boolean; bytes: number; text: string } | undefined {
  const git = (...args: string[]) =>
    gitBytesSync(["-C", root, ...args], {
      timeout: 10_000,
      maxBuffer: 2 * MAX_ENCRYPTED_FILE_BYTES,
    }).toString("utf8");
  try {
    const entry = /^(\d+) (\w+) \w+ +(\d+|-)\t/.exec(
      git("ls-tree", "-l", "HEAD", "--", `./${file}`),
    );
    if (entry === null || entry[2] !== "blob") return undefined;
    const bytes = Number(entry[3]);
    return {
      link: !/^100(?:644|755)$/.test(entry[1] ?? ""),
      bytes,
      text: bytes > MAX_ENCRYPTED_FILE_BYTES ? "" : git("cat-file", "blob", `HEAD:./${file}`),
    };
  } catch {
    return undefined;
  }
}

/** One file of `environment.encryptedFiles` as the last commit has it, and what encrypted it. */
export interface AppFile extends EncryptedFileMount {
  found?: EncryptedFile;
}

/** The files the app reads; empty without the setting. */
export function readAppFiles(deps: Deps, plan: Plan): AppFile[] {
  return (plan.environment?.encryptedFiles ?? []).map((entry) => {
    const stored = storedFile(deps.paths.root, entry.file);
    const found =
      stored === undefined || stored.link ? undefined : encryptedFile(entry.file, stored.text);
    return { ...entry, ...(found === undefined ? {} : { found }) };
  });
}

/** Each of {@link decryptedFilesOf} and its tool; a file that isn't there or is plain has none. */
export async function toolsByFile(
  deps: Deps,
  plan: Plan,
): Promise<{ file: string; tool?: EncryptionTool }[]> {
  const values = plan.environment?.encryptedEnvFile;
  const tool = (await readEncryptedEnvFile(deps, plan))?.tool;
  return [
    ...(values === undefined ? [] : [{ file: values, ...(tool === undefined ? {} : { tool }) }]),
    ...readAppFiles(deps, plan).map(({ file, found }) => ({
      file,
      ...(found === undefined ? {} : { tool: found.tool }),
    })),
  ];
}

/** The tools of {@link toolsByFile}, each once. */
export async function decryptedFileTools(deps: Deps, plan: Plan): Promise<EncryptionTool[]> {
  const tools = (await toolsByFile(deps, plan)).map(({ tool }) => tool);
  return [...new Set(tools)].filter((tool) => tool !== undefined);
}

/** Tools whose files one key of the runner's opens: SOPS opens its files with the runner's age key. */
const AGE_KEY: readonly EncryptionTool[] = ["SOPS", "age"];

/**
 * The tool whose key the runner needs for all of `tools`; undefined for none, and `mixed` when no
 * one key opens the files of them all. SOPS for SOPS and age together: the runner's age key opens
 * both, and only SOPS needs a program too.
 */
export function runnerKeyTool(
  tools: readonly EncryptionTool[],
): EncryptionTool | "mixed" | undefined {
  if (tools.length <= 1) return tools[0];
  return tools.every((tool) => AGE_KEY.includes(tool)) ? "SOPS" : "mixed";
}

/** The stop for `mixed` of {@link runnerKeyTool}. */
export function mixedToolsStop(plan: Plan, tools: readonly EncryptionTool[]): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `The encrypted files of ${decryptedFilesSetting(plan)} are of ${listText(tools)}, and an environment's runner has one key, which can't open them all. Nothing was changed.`,
    {
      hint: "Encrypt them all with one tool, or with SOPS and age, which use the same key, then run the command again.",
    },
  );
}

/**
 * What the first boot of a server OpsCrew creates installs so that its runner opens the encrypted
 * files: the login `deploy` can't install it later. Undefined for none.
 */
export async function firstBootPackages(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<readonly string[] | undefined> {
  if (plan.environment?.runner !== "server") return undefined;
  const packages = (await decryptedFileTools(deps, plan)).flatMap(
    (tool) => ENCRYPTION_TOOLS[tool].packages ?? [],
  );
  return packages.length === 0 ? undefined : packages;
}

/**
 * Checks each file of `environment.encryptedFiles` as the last commit has it: it is there, is
 * encrypted as a file the app can read, and is whole. Nothing without the setting.
 * @throws OpsCrewError `INVALID_INPUT` for the first that isn't.
 */
export async function requireAppFiles(deps: Deps, plan: Plan): Promise<void> {
  const tools = Object.entries(ENCRYPTION_TOOLS).flatMap(([tool, { anyFile }]) =>
    anyFile ? [tool] : [],
  );
  for (const { file, mountPath } of plan.environment?.encryptedFiles ?? []) {
    const refuse = (message: string, hint: string) =>
      new OpsCrewError("INVALID_INPUT", `${message} Nothing was changed.`, { hint });
    const named = "opscrew/plan.yaml names it in environment.encryptedFiles";
    const stored = storedFile(deps.paths.root, file);
    if (stored === undefined) {
      const here = await lstat(join(deps.paths.root, file)).catch(() => undefined);
      throw here === undefined
        ? refuse(
            `${file} does not exist, and ${named}.`,
            `Create, encrypt and commit ${file}, or correct its path.`,
          )
        : refuse(
            `${file} isn't committed at that path, and a deploy reads it from Git (${named}).`,
            `Commit ${file}, encrypted, then run the command again.`,
          );
    }
    if (stored.link) {
      throw refuse(
        `${file} is a symbolic link, and ${named}: a deploy reads only files of the repository itself.`,
        "Name the file that the link leads to.",
      );
    }
    if (stored.bytes > MAX_ENCRYPTED_FILE_BYTES) {
      throw refuse(
        `${file} is larger than ${MAX_ENCRYPTED_FILE_BYTES / 1024 / 1024} MiB, the most a file of environment.encryptedFiles can have.`,
        "Keep only the app's secrets in it, and the rest in a plain file or the app's storage.",
      );
    }
    const found = encryptedFile(file, stored.text);
    if (found === undefined) {
      throw refuse(
        `${file} isn't encrypted with ${orText(tools)} in the last commit, and ${named}.`,
        `Encrypt it with one of them and commit it. If it is plain text, replace every secret that was in it: Git keeps the earlier version.`,
      );
    }
    if (!ENCRYPTION_TOOLS[found.tool].anyFile) {
      throw refuse(
        `${found.tool} encrypts the values of a dotenv file, and ${file} would stay a file of encrypted values for the app.`,
        `Name ${file} with \`opscrew env set <name> --encrypted-env-file ${file}\`, and the app gets its values as environment variables, or encrypt the file for ${mountPath} with ${orText(tools)}.`,
      );
    }
    if (found.damage !== undefined) {
      throw refuse(
        `${file} is damaged (${found.damage}).`,
        `Fix or re-encrypt ${file} with ${found.tool}, commit it, then run the command again.`,
      );
    }
    const plain = [
      ...new Set(found.plain.filter((entry) => !entry.onPurpose).map(({ name }) => name)),
    ].filter((name) => name !== "");
    if (plain.length > 0) {
      throw refuse(
        `${file} has plain (unencrypted) values for ${listText(plain)}.`,
        `Encrypt them ${ENCRYPTION_TOOLS[found.tool].change(file)}, commit the file, and replace every secret that was plain.`,
      );
    }
  }
}
