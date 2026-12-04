import { copyFile, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { type ResolveHomeDirOptions, readTextIfExists, resolveOpsCrewHomeDir } from "../paths";

/** Valid GitHub.com username (1–39 alphanumeric or single-hyphen characters, never leading/trailing hyphen). */
export const GITHUB_USERNAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

export const UserSettingsSchema = z.looseObject({
  schemaVersion: z.literal(1).default(1),
  bugReport: z
    .object({
      githubAccount: z.string().regex(GITHUB_USERNAME_PATTERN).optional(),
    })
    .strict()
    .optional(),
});

export type UserSettings = z.infer<typeof UserSettingsSchema>;

export type UserSettingsOptions = ResolveHomeDirOptions;

/** Local per-user OpsCrew settings file shared across plugins on this machine (`<homeDir>/settings.json`). */
export function userSettingsFile(options: UserSettingsOptions = {}): string {
  return path.join(resolveOpsCrewHomeDir(options), "settings.json");
}

function parseUserSettings(raw: string): UserSettings | undefined {
  try {
    const parsed = UserSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads per-user OpsCrew settings.
 *
 * When `settings.json` is missing or malformed (invalid JSON or failed schema validation), it is
 * treated as empty default settings (`{ schemaVersion: 1 }`). On the next write, any existing
 * malformed file is backed up to `settings.json.bak` before being replaced.
 */
export async function readUserSettings(options: UserSettingsOptions = {}): Promise<UserSettings> {
  const raw = await readTextIfExists(userSettingsFile(options));
  if (raw === undefined) return { schemaVersion: 1 };
  return parseUserSettings(raw) ?? { schemaVersion: 1 };
}

/**
 * Atomically writes validated per-user OpsCrew settings (never stores credentials or tokens).
 * If an existing `settings.json` is malformed, it is copied to `settings.json.bak` first.
 */
export async function writeUserSettings(
  settings: UserSettings,
  options: UserSettingsOptions = {},
): Promise<string> {
  const validated = UserSettingsSchema.parse(settings);
  const file = userSettingsFile(options);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const existing = await readTextIfExists(file);
  if (existing !== undefined && parseUserSettings(existing) === undefined) {
    await copyFile(file, `${file}.bak`).catch(() => {});
  }
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temp, file);
  return file;
}

/** Reads the remembered GitHub.com bug-reporting username, or `undefined` when none is saved. */
export async function readSavedBugReportAccount(
  options: UserSettingsOptions = {},
): Promise<string | undefined> {
  const settings = await readUserSettings(options);
  return settings.bugReport?.githubAccount;
}

/** Saves only the GitHub.com posting username in local per-user OpsCrew settings. */
export async function saveBugReportAccount(
  username: string,
  options: UserSettingsOptions = {},
): Promise<string> {
  const clean = username.trim();
  if (!GITHUB_USERNAME_PATTERN.test(clean)) {
    throw new Error(`Invalid GitHub.com username "${clean}".`);
  }
  const current = await readUserSettings(options);
  return writeUserSettings(
    {
      ...current,
      schemaVersion: 1,
      bugReport: {
        ...current.bugReport,
        githubAccount: clean,
      },
    },
    options,
  );
}
