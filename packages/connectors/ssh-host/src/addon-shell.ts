/**
 * Shared shell helpers for server-wide add-on host steps (Gitea and Headscale): edge proxy reload
 * commands and `.owner` ownership guard lines.
 */
import { z } from "zod";
import { CADDY_RELOAD } from "./constants";
import { shellQuote } from "./shell";

/** Supported server edge proxies for server-wide add-on site installation and reload. */
export const ServerAddonEdgeProxySchema = z.enum(["caddy", "nginx", "openlitespeed"]);
export type ServerAddonEdgeProxy = z.infer<typeof ServerAddonEdgeProxySchema>;

/** Reloads the shared OpsCrew edge proxy container after installing or removing an add-on site. */
export function reloadEdgeCommand(proxy: ServerAddonEdgeProxy): string {
  if (proxy === "caddy") {
    return `docker compose -p opscrew-edge exec -T caddy ${CADDY_RELOAD} >/dev/null 2>&1 || true`;
  }
  if (proxy === "nginx") {
    return "docker compose -p opscrew-edge exec -T nginx sh -c 'nginx -t && nginx -s reload' >/dev/null 2>&1 || true";
  }
  return "docker compose -p opscrew-edge exec -T openlitespeed sh /etc/opscrew/reload.sh >/dev/null 2>&1 || true";
}

/**
 * Shell guard that refuses to modify or remove a server-wide add-on installation owned by another
 * OpsCrew app (`$DIR/.owner` mismatch). Runs before any check decision or mutation.
 *
 * When `otherDirs`, `activeFiles`, or `project` are provided, the guard is server-scoped: it checks
 * `.owner` (and any unowned active files) across every directory the add-on can live in on the
 * server, and refuses if a container for `project` already exists while `$DIR/.owner` is absent.
 */
export function ownerGuardLines(
  dir: string,
  owner: string,
  addon: {
    title: string;
    noun: string;
    otherDirs?: readonly string[];
    activeFiles?: readonly string[];
    project?: string;
  },
): string[] {
  const dirs = [...new Set([dir, ...(addon.otherDirs ?? [])])];
  const activeFiles = addon.activeFiles ?? [];
  const activeCondition =
    activeFiles.length > 0
      ? activeFiles.map((file) => `[ -f "$_owner_dir/${file}" ]`).join(" || ")
      : undefined;

  const lines: string[] = [];
  if (dirs.length === 1 && activeCondition === undefined) {
    lines.push(
      `OWNER_FILE=${shellQuote(`${dir}/.owner`)}`,
      'if [ -f "$OWNER_FILE" ]; then',
      '  CUR_OWNER="$(cat "$OWNER_FILE")"',
      `  if [ "$CUR_OWNER" != ${shellQuote(owner)} ]; then`,
      `    echo "${addon.title} on this server is owned by app \\"$CUR_OWNER\\", not ${shellQuote(owner)}. Refusing to modify or remove another app's ${addon.noun}." >&2`,
      "    exit 1",
      "  fi",
      "fi",
    );
  } else {
    lines.push(
      `for _owner_dir in ${dirs.map((d) => shellQuote(d)).join(" ")}; do`,
      '  OWNER_FILE="$_owner_dir/.owner"',
      '  if [ -f "$OWNER_FILE" ]; then',
      '    CUR_OWNER="$(cat "$OWNER_FILE")"',
      `    if [ "$CUR_OWNER" != ${shellQuote(owner)} ]; then`,
      `      echo "${addon.title} on this server is owned by app \\"$CUR_OWNER\\", not ${shellQuote(owner)}. Refusing to modify or remove another app's ${addon.noun}." >&2`,
      "      exit 1",
      "    fi",
      ...(activeCondition !== undefined
        ? [
            `  elif ${activeCondition}; then`,
            `    echo "${addon.title} on this server already exists at \\"$_owner_dir\\" without an owner marker for ${shellQuote(owner)}. Refusing to modify or remove an unowned ${addon.noun}." >&2`,
            "    exit 1",
          ]
        : []),
      "  fi",
      "done",
    );
  }

  if (addon.project !== undefined) {
    lines.push(
      `if [ ! -f ${shellQuote(`${dir}/.owner`)} ] && [ -n "$(docker compose -p ${shellQuote(addon.project)} ps -aq 2>/dev/null || true)" ]; then`,
      `  echo "${addon.title} on this server is already running under project ${addon.project} without an owner marker for ${shellQuote(owner)}. Refusing to modify or remove another installation's ${addon.noun}." >&2`,
      "  exit 1",
      "fi",
    );
  }

  return lines;
}
