/**
 * `opscrew vpn grant --login-file` (#736): a device's read-only login in a file only the user can
 * read, in the form the database's own client reads, so an AI agent on this computer can run a
 * query without the password ever reaching the chat, a command line or a log.
 */
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { exists, OpsCrewError, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import type { PlanService } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { reasonOf } from "../shared/errors";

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
      // libpq's password file; `passfile` in the URL works the same in every shell. The URL follows
      // `-d`: up to version 16, psql on Windows ignores every option after a plain argument, so also
      // the query's `-c`.
      return {
        text: `${host}:${port}:app:${login}:${password}\n`,
        command: `psql -w -d "postgresql://${login}@${host}:${port}/app?passfile=${encodeURIComponent(path)}"`,
      };
    case "mysql":
    case "mariadb": {
      // `--defaults-file` reads no other option file, and the server is named: a host, user or
      // password in ~/.my.cnf would otherwise win, and the query run on another database.
      // MariaDB's client is `mariadb`: its newer packages have no `mysql`.
      const client = service.kind === "mariadb" ? "mariadb" : "mysql";
      return {
        text: `[client]\nhost=${host}\nport=${port}\nuser=${login}\npassword=${password}\n`,
        command: `${client} --defaults-file="${path}" -h ${host} -P ${port} -u ${login} app`,
      };
    }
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

/**
 * Removes the login's file, if there is one, and says so at once: the user may still refuse the change
 * that follows. Call it before the first change: a file that can't be deleted (Windows refuses while a
 * program has it open) stops the command there. `flags` are the command's `--app` and `--env`.
 */
export async function removeLoginFile(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  device: string,
  service: string,
  flags: string,
): Promise<void> {
  const file = loginFilePath(deps.paths, device, service);
  if (!(await exists(file))) return;
  try {
    await rm(file);
  } catch (error) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not delete ${file}, the file with device ${device}'s login to ${service}. Nothing was changed.`,
      { hint: "Close the program that has it open, then run the command again.", cause: error },
    );
  }
  deps.reporter.info(
    `Removed ${file}, the file with device ${device}'s login to ${service}. While the device has a read-only login there, \`opscrew vpn grant ${device} ${service}${flags} --login-file\` writes a new one.`,
  );
}

/**
 * Removes every login file of the environment, whose app is gone (`opscrew destroy`). One that can't be
 * deleted is only named: its login no longer works, and nothing else may stop here.
 */
export async function removeLoginFiles(deps: Pick<PhaseDeps, "paths" | "reporter">): Promise<void> {
  const { projectHomeDir, environment } = deps.paths;
  const folder = join(projectHomeDir, "vpn");
  for (const name of await readdir(folder).catch(() => [])) {
    if (!name.startsWith(`${environment}.`) || !name.endsWith(".login")) continue;
    const file = join(folder, name);
    try {
      await rm(file, { force: true });
    } catch (error) {
      deps.reporter.warn(
        `OpsCrew could not delete ${file} (${reasonOf(error)}). Its login no longer works; close the program that has the file open and delete it yourself.`,
      );
    }
  }
}
