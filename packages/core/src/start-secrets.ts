/**
 * Passwords and tokens among a game server's start parameters, for the consoles and logs that can
 * print its start command. One rule for every game and everything that shows its lines: both game
 * agents, the read-only agent and `opscrew logs`. At LinuxGSM's pinned release 30 of its games
 * get one that way (`-password x`, `+sv_setsteamaccount x`, `adminpwd='x'`, `-PSW='x'`), and an
 * owner's own parameters can add more.
 */

/** The end of a parameter's name that says its value is a secret. */
const NAME =
  "[\\w.-]{0,64}?(?:passw(?:or)?d|psw|pwd|pw|token|secret|auth[-_]?key|api[-_]?key|gslt|steamaccount)";

/** What stands before a parameter: a line's start, a colour code, or anything but a word. */
const before = (word: string) => `(?<=^|[^${word}]|\\x1b\\[[\\d;]*m)`;

/**
 * The source of a pattern (flags `gi`) for such a parameter in a text: its name, kept in the first
 * group, then the rest of its line, which may be the line after it. The rest goes too, since
 * quoting makes the value's end a guess. Without a leading `-` or `+`, only `name=` counts. For
 * plain text alone: in JSON, the rest of the line is more than the value.
 */
export const START_SECRET_PATTERN = `(${before("\\w.+-")}[-+]{1,2}${NAME}(?:[\\\\"',\\]]*\\s+|[\\\\"',]+|\\s*[:=]\\s*)|${before("\\w.-")}${NAME}=)[^\\r\\n]+`;

/**
 * The source of a pattern (flag `i`) for one argument of a process: the first group is the dash or
 * plus before the name, the second the value after an equals sign, if it has one.
 */
export const START_SECRET_ARGUMENT = `^([-+]{0,2})${NAME}(?:=([\\s\\S]*))?$`;

/** `text` without the secrets among a game's start parameters. */
export function maskStartSecrets(text: string): string {
  return text.replace(new RegExp(START_SECRET_PATTERN, "gi"), "$1[REDACTED]");
}
