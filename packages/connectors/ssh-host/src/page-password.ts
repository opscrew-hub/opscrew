/**
 * Whether the admin page of a game that runs without Docker has a password of the user's (feature
 * 120, D8): one table says where each game keeps it, and the server answers only `set` or
 * `not set`, so the password never leaves it. OpsCrew never writes one here.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { linuxGsmHomeDir } from "./linuxgsm";
import { linesOf } from "./parse";
import { type HostPrivilege, readAsRoot, readFailure } from "./privilege";
import { APT_FUNCTIONS, buildScript } from "./shell";

/** Where a game keeps its admin page's password. */
export interface PagePassword {
  /** The settings file, in the game's `serverfiles` folder. */
  file: string;
  section: string;
  key: string;
  /** The value the game ships with, which counts as not set; without one only an empty value does. */
  shipped?: string;
}

/** The LinuxGSM games whose admin page's password OpsCrew can check (research R9, R10). */
const PAGE_PASSWORDS: Readonly<Record<string, PagePassword>> = {
  kf2server: {
    file: "KFGame/Config/kf2server/LinuxServer-KFGame.ini",
    section: "Engine.AccessControl",
    key: "AdminPassword",
  },
  kfserver: {
    file: "System/kfserver.ini",
    section: "Engine.AccessControl",
    key: "AdminPassword",
    shipped: "ADMINPASSWORD",
  },
  roserver: {
    file: "system/roserver.ini",
    section: "Engine.AccessControl",
    key: "AdminPassword",
    shipped: "ADMINPASSWORD",
  },
  ut99server: {
    file: "System/ut99server.ini",
    section: "UTServerAdmin.UTServerAdmin",
    key: "AdminPassword",
    shipped: "admin",
  },
};

/** Where `game` (its LinuxGSM name) keeps its admin page's password; undefined when unknown. */
export function pagePasswordOf(game: string): PagePassword | undefined {
  return PAGE_PASSWORDS[game];
}

/** The read-only script of {@link readPagePassword}: it prints `password set` or `password not set`. */
export function pagePasswordScript(app: string, at: PagePassword): string {
  return buildScript(
    "page-password.read",
    {
      FILE: `${linuxGsmHomeDir(app)}/serverfiles/${at.file}`,
      SECTION: at.section,
      KEY: at.key,
      SHIPPED: at.shipped ?? "",
    },
    `${APT_FUNCTIONS}
[ -f "$FILE" ] && [ ! -L "$FILE" ] || fail "$FILE, where the game keeps its admin page's password, is not on the server."
awk -v section="[$SECTION]" -v key="$KEY" -v shipped="$SHIPPED" '
{ gsub(/^[ \\t]+|[ \\t\\r]+$/, "") }
/^\\[/ { on = (tolower($0) == tolower(section)); next }
on && (at = index($0, "=")) > 0 {
  name = substr($0, 1, at - 1)
  gsub(/[ \\t]+$/, "", name)
  if (tolower(name) != tolower(key)) next
  value = substr($0, at + 1)
  gsub(/^[ \\t"]+|[ \\t"]+$/, "", value)
  found = 1
  if (value == "" || tolower(value) == tolower(shipped)) unset = 1
}
END { if (found && !unset) print "password set"; else print "password not set" }' "$FILE"`,
  );
}

/**
 * Whether the admin page of `app`'s game has a password that is neither empty nor the one the game
 * ships with, read as root the way `privilege` says. Read-only, and the password stays on the
 * server. Throws COMMAND_FAILED when the server or the game's settings file can't be read.
 */
export async function readPagePassword(
  remote: RemoteExec,
  app: string,
  at: PagePassword,
  privilege: HostPrivilege,
  rootImage?: string,
): Promise<"set" | "not set"> {
  const unread = "OpsCrew could not check the admin page's password on the server.";
  const result = await readAsRoot(
    remote,
    privilege,
    rootImage,
    pagePasswordScript(app, at),
    unread,
  );
  const answer = linesOf(result.stdout).find((line) => line.startsWith("password "));
  if (result.exitCode === 0 && answer === "password set") return "set";
  if (result.exitCode === 0 && answer === "password not set") return "not set";
  throw readFailure(
    result,
    unread,
    "Check that the game is installed and that the server is reachable over SSH, then try again.",
  );
}
