/**
 * How a deploy to AWS, Azure or Google Cloud runs the app's release command (`app.releaseCommand`,
 * feature 104, plan.md decision 12): once, in the new image, before the new version goes live. The
 * clouds' packages start the container; what is the same in all of them is here.
 */
import { plainWords } from "../runtime/components";

/**
 * Runs its arguments and prints what they print, without the app's secrets, then a last line with
 * their exit status, and ends with it: `sh -c <this> opscrew "<names of the secrets>" <words…>`.
 * It runs in the app's own container, the only place that has the values, so none of them is ever
 * in the cloud's logs or in the deploy's. A database quotes rows in its errors, and they go too.
 */
const CLEANED = String.raw`names=$1
shift
{
  "$@" 2>&1
  printf '\nopscrew-release ended %s\n' "$?"
} | LC_ALL=C awk -F '\n' -v names="$names" '
function hide(text, at) {
  if (length(text) < 4) return
  for (at = ++count; at > 1 && length(secret[at - 1]) < length(text); at--) secret[at] = secret[at - 1]
  secret[at] = text
}
function decoded(text, out, at) {
  while ((at = index(text, "%")) > 0) {
    out = out substr(text, 1, at - 1) char[toupper(substr(text, at, 3))]
    text = substr(text, at + 3)
  }
  return out text
}
function hide_password(text, at, end) {
  if ((at = index(text, "://")) == 0) return
  text = substr(text, at + 3)
  for (at = 1; at <= length(text); at++) if (substr(text, at, 1) == "@") end = at
  if ((at = index(text, ":")) == 0 || at > end) return
  text = substr(text, at + 1, end - at - 1)
  hide(text)
  if (index(text, "%") > 0) hide(decoded(text))
}
function clean(line, one, at, out) {
  for (one = 1; one <= count; one++) {
    out = ""
    while ((at = index(line, secret[one])) > 0) {
      out = out substr(line, 1, at - 1) "***"
      line = substr(line, at + length(secret[one]))
    }
    line = out line
  }
  gsub("://[^/@ ]*@", "://***@", line)
  gsub("[)]=[(][^)]*[)]", ")=(***)", line)
  gsub("row contains [(].*", "row contains (***)", line)
  gsub("Duplicate entry \047.*\047 for", "Duplicate entry \047***\047 for", line)
  gsub("[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*[.][A-Za-z][A-Za-z]+", "***", line)
  return line
}
BEGIN {
  for (one = 1; one < 256; one++) char["%" sprintf("%02X", one)] = sprintf("%c", one)
  many = split(names, name, " ")
  for (one = 1; one <= many; one++) {
    value = ENVIRON[name[one]]
    hide(value)
    hide_password(value)
    rows = split(value, row, "\n")
    for (at = 1; rows > 1 && at <= rows; at++) hide(row[at])
  }
  status = 1
}
/^opscrew-release ended [0-9]+$/ { status = substr($0, 23) + 0; last = $0; next }
$0 != "" { print clean($0); fflush() }
END { print last; exit status }'
`;

/** The name of the command's container, job or task, and of what OpsCrew makes for it. */
export const RELEASE_TASK_NAME = "release";

/**
 * What each cloud's deploy has in front of its own program, in Python 3.8 or newer:
 *
 * - `MINUTES`: how long the command may take;
 * - `release_words(image, command, names)`: the words a container of the local `image` runs, with
 *   the image's own entrypoint, as on a server, and whether their output is clean of the values of
 *   the variables `names`: an image without a shell or awk can't clean it;
 * - `until(done, minutes)`: what `done()` answers once that is something, or None when it doesn't;
 * - `show(lines)`: prints the last of the command's lines, where GitHub reads none as its own;
 * - `gathered(lines, minutes)`: what `lines()` answers once the command's end is among them, or
 *   the last of it: a cloud's logs come later than the container's end;
 * - `stop(text, ran)`: ends a job on GitHub that way, with what it means for the app;
 * - `in_compose(...)`: runs it on a server, in a container of a Compose service, `app` by default.
 */
const PRELUDE = `import json
import os
import subprocess
import sys
import time

MINUTES = 30
UNCHANGED = "The new version was not started, and what ran before it still runs."
RELEASE_FAILED = UNCHANGED + " A migration that stopped halfway may have changed a part of the database, and that stays. Fix it and push again."
UNCLEAN = "The app's image has no shell with awk, so OpsCrew can't take the app's secrets out of what the command wrote, and doesn't show it here."
LATE = f"The release command (app.releaseCommand) took longer than {MINUTES} minutes, so it was stopped."
CLEANED = ${JSON.stringify(CLEANED)}


def release_words(image, command, names):
    form = "{{json .Config.Entrypoint}}"
    asked = subprocess.run(
        ["docker", "image", "inspect", "--format", form, image], stdout=subprocess.PIPE, text=True, check=True
    )
    words = [*(json.loads(asked.stdout) or []), *command]
    probe = ["docker", "run", "--rm", "--network", "none", "--entrypoint", "sh", image, "-c", "command -v awk"]
    if subprocess.run(probe, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
        return words, False
    return ["sh", "-c", CLEANED, "opscrew", " ".join(names), *words], True


def until(done, minutes=MINUTES, seconds=10):
    end = time.monotonic() + minutes * 60
    while True:
        found = done()
        if found or time.monotonic() > end:
            return found
        time.sleep(seconds)


def ended(lines):
    return any(line.startswith("opscrew-release ended ") for line in lines)


def show(lines):
    lines = [line[:500] for line in lines if line.strip() and not ended([line])][-40:]
    while sum(len(line.encode()) + 1 for line in lines) > 3000:
        lines.pop(0)
    if lines:
        quiet = os.urandom(8).hex()
        print("The last lines of the release command, without the app's secrets:")
        print("\\n".join([f"::stop-commands::{quiet}", *lines, f"::{quiet}::"]), flush=True)


def gathered(lines, minutes):
    last = []

    def whole():
        last[:] = lines() or []
        return ended(last)

    until(whole, minutes)
    return last


def stop(text, ran=True):
    title = "The release command failed" if ran else "The release command did not run"
    print(f"::error title={title}::{text} {RELEASE_FAILED if ran else UNCHANGED}", flush=True)
    sys.exit(1)


def in_compose(compose, image, command, names, log, env=None, service="app", name="opscrew-release"):
    """How the command ended (its exit status, or None when it took too long). What it wrote is in
    the file log, for its owner only, and its last lines are shown when they are clean."""
    quiet = {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    # One that a cancelled deploy left ends first: two never run at once.
    try:
        subprocess.run(["docker", "wait", name], timeout=MINUTES * 60, **quiet)
    except subprocess.TimeoutExpired:
        pass
    subprocess.run(["docker", "rm", "--force", name], **quiet)
    words, clean = release_words(image, command, names)
    start = ["run", "--rm", "--no-deps", "-T", "--name", name, "--entrypoint", words[0], service, *words[1:]]
    status = None
    with open(os.open(log, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600), "w+", errors="replace") as file:
        try:
            both = {"stdin": subprocess.DEVNULL, "stdout": file, "stderr": subprocess.STDOUT}
            status = subprocess.run([*compose, *start], env=env, timeout=MINUTES * 60, **both).returncode
        except subprocess.TimeoutExpired:
            pass
        subprocess.run(["docker", "rm", "--force", name], **quiet)
        file.seek(0)
        if status == 0:
            print("The release command (app.releaseCommand) finished.", flush=True)
        elif clean:
            show(file.read().splitlines())
        else:
            print(UNCLEAN, flush=True)
    return status
`;

/** The release command for a cloud's package: the command's own words, and {@link PRELUDE}. */
export function releaseTask(command: string): {
  command: readonly string[];
  program: string;
} {
  // As on a server: plain words go to the image's own entrypoint, anything else to a shell.
  return { command: plainWords(command) ?? ["sh", "-c", command], program: PRELUDE };
}
