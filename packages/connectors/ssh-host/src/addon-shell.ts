// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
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
 * server, fails closed if any checked directory or `.owner` file cannot be read, and refuses if a
 * container for `project` already exists (or Docker cannot be queried) while `$DIR/.owner` is
 * absent.
 */
export function ownerGuardLines(
  dir: string,
  owner: string,
  addon: {
    title: string;
    noun: string;
    /** Optional CLI subcommand name (e.g. `"headscale"`) for the refusal's next-step hint. */
    command?: string;
    otherDirs?: readonly string[];
    activeFiles?: readonly string[];
    project?: string;
  },
): string[] {
  const dirs = [dir, ...(addon.otherDirs ?? [])];
  const activeFiles = addon.activeFiles ?? [];
  const activeCondition =
    activeFiles.length > 0
      ? activeFiles.map((file) => `[ -f "$_owner_dir/${file}" ]`).join(" || ")
      : undefined;
  const disableHint =
    addon.command !== undefined
      ? `opscrew addon disable ${addon.command}`
      : `disable ${addon.title}`;

  const lines: string[] = [
    `for _owner_dir in ${dirs.map((d) => shellQuote(d)).join(" ")}; do`,
    '  _owner_parent="${_owner_dir%/*}"',
    '  if [ -d "$_owner_parent" ] && [ ! -x "$_owner_parent" ]; then',
    `    echo "Could not inspect $_owner_dir to check ${addon.title} ownership (parent $_owner_parent is not readable). Check permissions on the server, then run again." >&2`,
    "    exit 1",
    "  fi",
    '  if [ -d "$_owner_dir" ] && { [ ! -r "$_owner_dir" ] || [ ! -x "$_owner_dir" ]; }; then',
    `    echo "Could not read $_owner_dir to check ${addon.title} ownership; it may belong to another app that runs as root on this server. Turn ${addon.title} off from that app first (${disableHint} in its folder), or check the folder's permissions on the server, then run again." >&2`,
    "    exit 1",
    "  fi",
    '  OWNER_FILE="$_owner_dir/.owner"',
    '  if [ -f "$OWNER_FILE" ]; then',
    '    CUR_OWNER="$(cat "$OWNER_FILE" 2>/dev/null)" || { echo "Could not read $OWNER_FILE; check its permissions on the server, then run again." >&2; exit 1; }',
    `    if [ "$CUR_OWNER" != ${shellQuote(owner)} ]; then`,
    `      echo "${addon.title} on this server is owned by app \\"$CUR_OWNER\\", not ${shellQuote(owner)}. Turn ${addon.title} off from app \\"$CUR_OWNER\\" first (${disableHint} in that app's folder; without keeping data if you want another app to take over). If that app is gone, remove $OWNER_FILE on the server and run again." >&2`,
    "      exit 1",
    "    fi",
    ...(activeCondition !== undefined
      ? [
          `  elif ${activeCondition}; then`,
          `    echo "${addon.title} on this server already exists at \\"$_owner_dir\\" without an owner marker for ${shellQuote(owner)}. Remove \\"$_owner_dir\\" on the server (or create $OWNER_FILE naming ${shellQuote(owner)} if it belongs to this app), then run again." >&2`,
          "    exit 1",
        ]
      : []),
    "  fi",
    "done",
  ];

  if (addon.project !== undefined) {
    lines.push(
      `if [ ! -f ${shellQuote(`${dir}/.owner`)} ]; then`,
      `  _owner_cids="$(docker compose -p ${shellQuote(addon.project)} ps -aq 2>/dev/null)" || { echo "Could not check running containers for project ${addon.project}; check Docker on the server, then run again." >&2; exit 1; }`,
      '  if [ -n "$_owner_cids" ]; then',
      `    echo "${addon.title} on this server is already running under project ${addon.project} without an owner marker for ${shellQuote(owner)}. Stop and remove project ${addon.project} on the server (or run ${disableHint} from the owning app first), then run again." >&2`,
      "    exit 1",
      "  fi",
      "fi",
    );
  }

  return lines;
}
