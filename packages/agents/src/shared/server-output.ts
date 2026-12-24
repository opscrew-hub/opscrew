/** Running a fixed read-only command on a server, and reading what it prints under its marks. */
import { shellQuote } from "@opscrew/iac-templates";

/**
 * `command` as root where the admin login of the user's own server can be (it is root, or has
 * passwordless sudo), else as the login itself, as the host adapter's inspection runs it.
 */
export function asAdmin(command: string): string {
  const quoted = shellQuote(command);
  return `if [ "$(id -u)" = 0 ]; then sh -c ${quoted}; elif sudo -n true 2>/dev/null </dev/null; then sudo -n sh -c ${quoted}; else sh -c ${quoted}; fi`;
}

/** The output's non-empty lines under each mark (such as `==opscrew-figures:<part>`), by part. */
export function sections(stdout: string, mark: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith(mark)) {
      current = [];
      found.set(line.slice(mark.length), current);
    } else if (line !== "") {
      current?.push(line);
    }
  }
  return found;
}
