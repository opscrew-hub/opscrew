/**
 * The secrets of a mail server (feature 103, FR-10305): mailcow's database, Redis and API secrets
 * and the admin password that replaces its published one. OpsCrew makes them on this computer and
 * keeps them in `~/.opscrew/projects/<id>/mailcow_secrets.json` (0600), which the recovery copy
 * holds; they reach the server on standard input only, and are never printed.
 */
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApplySecrets } from "@opscrew/connector-ssh-host";
import {
  OpsCrewError,
  type ProjectPaths,
  type Redactor,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import { z } from "zod";
import { randomPassword } from "../shared/ssh-keys";

const SecretSchema = z.string().regex(/^[A-Za-z0-9]{20,128}$/);

const MailcowSecretsSchema = z.strictObject({
  adminPassword: SecretSchema,
  /** Absent when this computer did not install the mailcow on the server. */
  dbPassword: SecretSchema.optional(),
  dbRootPassword: SecretSchema.optional(),
  redisPassword: SecretSchema.optional(),
  apiKey: SecretSchema.optional(),
});
export type MailcowSecrets = z.infer<typeof MailcowSecretsSchema>;

interface SecretsDeps {
  paths: Pick<ProjectPaths, "projectHomeDir">;
  redactor: Pick<Redactor, "addLiteral">;
}

/** `~/.opscrew/projects/<id>/mailcow_secrets.json`. */
export function mailcowSecretsFile(paths: Pick<ProjectPaths, "projectHomeDir">): string {
  return join(paths.projectHomeDir, "mailcow_secrets.json");
}

/** The secrets on this computer, each masked in every output from now on; none without the file. */
export async function readMailcowSecrets(deps: SecretsDeps): Promise<MailcowSecrets | undefined> {
  const file = mailcowSecretsFile(deps.paths);
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  let parsed: MailcowSecrets | undefined;
  try {
    parsed = MailcowSecretsSchema.safeParse(JSON.parse(text)).data;
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The file with the mail server's passwords (${file}) is damaged, so OpsCrew stopped instead of making new ones: mailcow may already use them. Nothing was changed.`,
      {
        hint: "Put the file back from a backup (`opscrew secrets restore`), then run the command again.",
      },
    );
  }
  for (const value of Object.values(parsed)) deps.redactor.addLiteral(value, "mailcow-secret");
  return parsed;
}

async function write(deps: SecretsDeps, secrets: MailcowSecrets): Promise<void> {
  const file = mailcowSecretsFile(deps.paths);
  for (const value of Object.values(secrets)) deps.redactor.addLiteral(value, "mailcow-secret");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
}

/** Removes them, once mailcow and its mail are deleted. */
export async function removeMailcowSecrets(
  paths: Pick<ProjectPaths, "projectHomeDir">,
): Promise<void> {
  await rm(mailcowSecretsFile(paths), { force: true });
}

/** What the mailcow on the server says of its secrets. */
interface ServerSide {
  /** mailcow is there, with the secrets in its own `mailcow.conf`. */
  there: boolean;
  /** Its published admin password is already replaced. */
  secured: boolean;
}

/**
 * What the host steps `steps` send, made and kept on this computer before the server gets it, so a
 * run that stops never leaves the server with a password nobody has. A mailcow that is already
 * there keeps the secrets in its own `mailcow.conf`, so without the file no database secret is
 * recorded; and one whose admin password is replaced gets none, since OpsCrew doesn't know it.
 */
export async function mailcowApplySecrets(
  deps: SecretsDeps,
  steps: readonly { id: string }[],
  server: ServerSide,
): Promise<ApplySecrets> {
  let secrets = await readMailcowSecrets(deps);
  if (secrets === undefined && !(server.there && server.secured)) {
    secrets = {
      adminPassword: randomPassword(32),
      ...(server.there
        ? {}
        : {
            dbPassword: randomPassword(32),
            dbRootPassword: randomPassword(32),
            redisPassword: randomPassword(32),
            apiKey: randomPassword(40),
          }),
    };
    await write(deps, secrets);
  }
  const installs = steps.some((step) => step.id === "mailcow-install");
  // The install step always takes them; a mailcow that is there never reads these.
  const sent = (value: string | undefined): string => {
    if (value !== undefined) return value;
    if (server.there) return randomPassword(32);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The file with the mail server's passwords (${mailcowSecretsFile(deps.paths)}) has only its admin password, because another mailcow was on the server when it was made. Nothing was changed.`,
      {
        hint: "Move that file away if that mail server is gone, then run the command again: OpsCrew makes new passwords.",
      },
    );
  };
  return {
    ...(installs
      ? {
          mailcowDbPassword: sent(secrets?.dbPassword),
          mailcowDbRootPassword: sent(secrets?.dbRootPassword),
          mailcowRedisPassword: sent(secrets?.redisPassword),
          mailcowApiKey: sent(secrets?.apiKey),
        }
      : {}),
    ...(steps.some((step) => step.id === "mailcow-admin") && secrets !== undefined
      ? { mailcowAdminPassword: secrets.adminPassword }
      : {}),
  };
}
