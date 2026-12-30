/**
 * `opscrew vpn grant --login-file` (#736): a device's read-only login in a file only the user can
 * read, in the form the database's own client reads, so an AI agent on this computer can run a
 * query without the password ever reaching the chat, a command line or a log.
 */
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import type { PlanService } from "@opscrew/plan-schema";

/** A login's file and the command that signs in with it, which holds no password. */
export interface VpnLoginFile {
  file: string;
  command: string;
}

/** `<the project's OpsCrew folder>/vpn/<env>.<device>.<service>.login`, outside the repository. */
export function loginFilePath(
  paths: Pick<ProjectPaths, "projectHomeDir" | "environment">,
  device: string,
  service: string,
): string {
  return join(paths.projectHomeDir, "vpn", `${paths.environment}.${device}.${service}.login`);
}

/** The file's text and the client's command for `login` on `service` at `host:port`. */
function loginFileFor(
  service: Pick<PlanService, "kind">,
  file: string,
  { login, password, host, port }: { login: string; password: string; host: string; port: number },
): { text: string; command: string } {
  // Every client takes forward slashes on Windows, and no shell reads them as escapes.
  const path = file.split(sep).join("/");
  switch (service.kind) {
    case "postgres":
      // libpq's password file; `passfile` in the URL works the same in every shell.
      return {
        text: `${host}:${port}:app:${login}:${password}\n`,
        command: `psql -w "postgresql://${login}@${host}:${port}/app?passfile=${encodeURIComponent(path)}"`,
      };
    case "mysql":
    case "mariadb":
      return {
        text: `[client]\nhost=${host}\nport=${port}\nuser=${login}\npassword=${password}\n`,
        command: `mysql --defaults-extra-file="${path}" app`,
      };
    case "mongodb": {
      const url = `mongodb://${login}:${password}@${host}:${port}/app?authSource=admin&directConnection=true`;
      return {
        text: `db = connect(${JSON.stringify(url)});\n`,
        command: `mongosh --nodb --file "${path}" --file <query.js>`,
      };
    }
    default:
      return {
        text: `${password}\n`,
        command: `REDISCLI_AUTH="$(cat "${path}")" redis-cli -h ${host} -p ${port} --user ${login}`,
      };
  }
}

/** Writes the login's file (0600, in a folder of 0700) and returns it with its command. */
export async function writeLoginFile(
  paths: Pick<ProjectPaths, "projectHomeDir" | "environment">,
  service: Pick<PlanService, "kind" | "name">,
  login: { login: string; password: string; host: string; port: number },
): Promise<VpnLoginFile> {
  const file = loginFilePath(paths, login.login, service.name);
  const { text, command } = loginFileFor(service, file, login);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, text);
  return { file, command };
}

/** Removes the login's file, when there is one. */
export async function removeLoginFile(
  paths: Pick<ProjectPaths, "projectHomeDir" | "environment">,
  device: string,
  service: string,
): Promise<void> {
  await rm(loginFilePath(paths, device, service), { force: true });
}
