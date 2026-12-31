/**
 * What both game agents do for a password or token among the game's start parameters: the game or
 * its launcher can print them on the console, which `console-stream` sends. One rule for every
 * game (the core's `start-secrets.ts`) masks it by its form. The agents mask it by its value too
 * where they already read one: the native agent from the running game's own command line, which
 * every user of the server can read, and the Docker agent from the container's own command.
 */
import { START_SECRET_ARGUMENT, START_SECRET_PATTERN } from "@opscrew/core";

/** Module level in both agents. Console text and RCON's answers only: in JSON the pattern would take too much. */
export const START_SECRETS = String.raw`const START_SECRET = /${START_SECRET_PATTERN}/gi;
const START_SECRET_ARGUMENT = /${START_SECRET_ARGUMENT}/i;
function maskStartSecrets(text) {
  return text.replace(START_SECRET, "$1[REDACTED]");
}
// The values in one command line. One that looks like the next parameter is none.
function startSecretsOf(args) {
  return args.flatMap((arg, at) => {
    const found = typeof arg === "string" && arg.length <= 512 ? START_SECRET_ARGUMENT.exec(arg) : null;
    if (!found) return [];
    const next = found[1] && !/^[-+]/.test(args[at + 1] ?? "-") ? args[at + 1] : undefined;
    const value = found[2] ?? next;
    return typeof value === "string" && value.length >= 8 && value.length <= 256 ? [value] : [];
  });
}`;

/** Module level in the native agent: the values seen, and how a cut text is read. */
export const NATIVE_START_SECRETS = String.raw`
// The secrets the game got as start parameters, as its processes had them: earlier values too,
// which older lines can still hold.
const startSecrets = new Set();
function keepStartSecrets(controlGroup, unit, readKernel) {
  const group = controlGroup.trim();
  if (!/^(?:\/[A-Za-z0-9_.@:-]+)+$/.test(group) || group.split("/").includes("..") || path.posix.basename(group) !== unit) return;
  let pids = [];
  try {
    pids = readKernel("/sys/fs/cgroup" + group + "/cgroup.procs").trim().split("\n").filter((pid) => /^[1-9]\d{0,9}$/.test(pid)).slice(0, 512);
  } catch {}
  for (const pid of pids) {
    try {
      const args = readKernel("/proc/" + pid + "/cmdline", MAX_BYTES).split("\0");
      for (const value of startSecretsOf(args)) startSecrets.add(value);
    } catch {
      // The process just ended, or the server hides other users' processes: its form is masked.
    }
  }
  while (startSecrets.size > 16) startSecrets.delete(startSecrets.values().next().value);
}
// The console's lines can start or end inside a secret, which its whole value doesn't match.
function withoutCutSecret(text) {
  let out = text.trimEnd();
  for (const secret of startSecrets) {
    for (let length = secret.length - 1; length >= 4; length--) {
      if (!out.startsWith(secret.slice(-length))) continue;
      out = "[REDACTED]" + out.slice(length);
      break;
    }
    for (let length = secret.length - 1; length >= 4; length--) {
      if (!out.endsWith(secret.slice(0, length))) continue;
      out = out.slice(0, -length) + "[REDACTED]";
      break;
    }
  }
  return out;
}
`;

/** Inside the native agent's `createAgent`. */
export const START_SECRETS_AGENT = String.raw`  // Before and after the console is read: the game may start again in between.
  async function readStartSecrets() {
    const group = await execute(SYSTEMCTL, ["show", "--property=ControlGroup", "--value", unit], 4000);
    if (group.code === 0) keepStartSecrets(group.stdout, unit, readKernel);
  }
`;
