/**
 * How a deploy to AWS, Azure or Google Cloud runs the app's release command (`app.releaseCommand`,
 * feature 104, plan.md decision 12): once, in the new image, before the new version goes live. The
 * clouds' packages start the container; what is the same in all of them is here.
 */
import { plainWords } from "../runtime/components";

export * from "./limit";

/**
 * Runs its arguments and prints what they print, without the app's secrets, then a last line with
 * their exit status, and ends with it:
 * `sh -c <this> opscrew "<names of the secrets>" <word nobody can guess> <words…>`. It runs in the
 * app's own container, the only place that has the values, so none of them is ever in the cloud's
 * logs or in the deploy's. A database quotes rows in its errors, and they go too.
 *
 * - The command's end is the line with that word, which the command isn't given: what it prints
 *   doesn't look like its end by chance, and a process that it leaves in the background holds up
 *   nothing. It could read the word from the arguments of the shell above it. That gives it nothing:
 *   a command that wants to look finished can end with 0 just as well.
 * - Known values are taken out as they are and with the escapes of JSON and of a quoted text; in a
 *   JSON value also each text of eight characters or more.
 * - A line is cut to 1000 characters, only after the values in that part are out of it, and
 *   before the patterns, whose time grows with the square of a line's length in mawk (Debian).
 */
const CLEANED = String.raw`opscrew_names=$1 opscrew_end=$2 opscrew_read=
shift 2
# mawk waits for a whole block of input otherwise, and a command that hangs would show nothing.
case $(awk -W version 2>&1 </dev/null) in mawk*) opscrew_read='-W interactive' ;; esac
{
  "$@" 2>&1
  printf '\n%s ended %s\n' "$opscrew_end" "$?"
} | LC_ALL=C awk $opscrew_read -F '\n' -v names="$opscrew_names" -v end="$opscrew_end" '
function put(text) {
  if (length(text) < 4 || (text in known)) return
  known[text] = 1
  secret[++count] = text
  if (length(text) > longest) longest = length(text)
}
function escaped(text, one, out, at) {
  while ((at = index(text, one)) > 0) {
    out = out substr(text, 1, at - 1) "\\" one
    text = substr(text, at + 1)
  }
  return out text
}
function hide(text, plain, json) {
  sub(/\r$/, "", text)
  put(text)
  plain = escaped(text, "\\")
  json = escaped(plain, "\"")
  put(json)
  put(escaped(json, "/"))
  put(escaped(plain, "\047"))
}
function decoded(text, out, at) {
  while ((at = index(text, "%")) > 0) {
    out = out substr(text, 1, at - 1) char[toupper(substr(text, at + 1, 2))]
    text = substr(text, at + 3)
  }
  return out text
}
function hide_word(text) {
  hide(text)
  if (index(text, "%") > 0) hide(decoded(text))
}
function hide_password(text, at, last, rest) {
  if ((at = index(text, "://")) == 0) return
  text = substr(text, at + 3)
  if ((at = index(text, ":")) == 0) return
  text = substr(text, at + 1)
  if ((last = index(text, "@")) == 0) return
  hide_word(substr(text, 1, last - 1))
  rest = substr(text, last + 1)
  while ((at = index(rest, "@")) > 0) {
    last += at
    rest = substr(rest, at + 1)
  }
  hide_word(substr(text, 1, last - 1))
}
function hide_rows(text, least, rows, row, at) {
  rows = split(text, row, "\n")
  for (at = 1; at <= rows; at++) {
    if (length(row[at]) < least) continue
    hide(row[at])
    hide_password(row[at])
  }
}
function unescaped(text, out, at, one) {
  while ((at = index(text, "\\")) > 0) {
    one = substr(text, at + 1, 1)
    out = out substr(text, 1, at - 1)
    if (one == "u" && substr(text, at + 2, 2) == "00") {
      out = out char[toupper(substr(text, at + 4, 2))]
      at += 4
    } else if (one == "n") out = out "\n"
    else if (one == "t") out = out "\t"
    else if (one != "r") out = out one
    text = substr(text, at + 2)
  }
  return out text
}
function hide_json(text, at, one) {
  while ((at = index(text, "\"")) > 0) {
    text = substr(text, at + 1)
    if (match(text, /^([^"\\]|\\.)*"/) == 0) return
    one = substr(text, 1, RLENGTH - 1)
    text = substr(text, RLENGTH + 1)
    if (length(one) < 8 || text ~ /^[ \t\r\n]*:/) continue
    put(one)
    hide_rows(unescaped(one), 8)
  }
}
function clean(line, all, out, seen, one, at, from, to, size, more, cut) {
  all = length(line)
  while (line != "" && length(out) < limit) {
    # A value that starts before the limit is all in this part, so none is ever cut in two.
    seen = substr(line, 1, limit + longest)
    from = 0
    for (one = 1; one <= count; one++) {
      at = index(seen, secret[one])
      if (at == 0 || (from > 0 && at > from)) continue
      if (at != from || length(secret[one]) > size) size = length(secret[one])
      from = at
    }
    if (from == 0 || from > limit) {
      out = out substr(line, 1, limit)
      line = substr(line, limit + 1)
      continue
    }
    # Another value can start in this one and end after it.
    to = from + size
    do {
      more = 0
      for (one = 1; one <= count; one++) {
        size = length(secret[one])
        seen = substr(line, from + 1, to - from - 2 + size)
        at = index(seen, secret[one])
        if (at > 0 && from + at + size > to) {
          to = from + at + size
          more = 1
        }
      }
    } while (more)
    out = out substr(line, 1, from - 1) "***"
    line = substr(line, to)
  }
  cut = line != "" || length(out) > limit
  line = substr(out, 1, limit)
  gsub("://[^/ ]*@", "://***@", line)
  gsub("[)]=[(][^)]*[)]", ")=(***)", line)
  gsub("row contains [(].*", "row contains (***)", line)
  gsub("Duplicate entry \047.*\047 for", "Duplicate entry \047***\047 for", line)
  gsub("[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*[.][A-Za-z][A-Za-z]+", "***", line)
  if (cut) {
    # What the patterns would have found with the rest of the line.
    sub("://[^/ ]*$", "://***", line)
    sub("[)]=[(][^)]*$", ")=(***", line)
    sub("Duplicate entry \047[^\047]*$", "Duplicate entry \047***", line)
    sub("[^ ]+@[^ ]*$", "***", line)
    line = line " [cut: the line has " all " characters]"
  }
  if (index(line, "opscrew-release ended ") == 1) line = " " line
  return line
}
BEGIN {
  limit = 1000
  status = 1
  for (one = 1; one < 256; one++) char[sprintf("%02X", one)] = sprintf("%c", one)
  many = split(names, name, " ")
  for (one = 1; one <= many; one++) {
    value = ENVIRON[name[one]]
    hide_rows(value, 4)
    if (value ~ /^[ \t\r\n]*[[{]/) hide_json(value)
  }
}
index($0, end " ended ") == 1 {
  status = substr($0, length(end) + 8) + 0
  exit
}
$0 != "" { print clean($0); fflush() }
END { print "opscrew-release ended " status; exit status }'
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
 * - `EXITS`: what to check of a command that didn't end in time;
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
TOO_LONG = f"The release command (app.releaseCommand) didn't finish within {MINUTES} minutes"
EXITS = "Check that it exits when its work is done."
LATE = f"{TOO_LONG}, so it was stopped. {EXITS}"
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
    return ["sh", "-c", CLEANED, "opscrew", " ".join(names), os.urandom(16).hex(), *words], True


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
    lines = [line for line in lines if line.strip() and not ended([line])][-40:]
    lines = [line if len(line) <= 500 else line[:500] + " [cut]" for line in lines]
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
    # One that a cancelled deploy left ends first: two never run at once. By its id, as the name can
    # be another deploy's by then.
    known = ["docker", "container", "inspect", "--format", "{{.Id}}", name]
    left = subprocess.run(known, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    for one in left.stdout.split():
        try:
            subprocess.run(["docker", "wait", one], timeout=MINUTES * 60, **quiet)
        except subprocess.TimeoutExpired:
            pass
        subprocess.run(["docker", "rm", "--force", one], **quiet)
    words, clean = release_words(image, command, names)
    start = ["run", "--rm", "--no-deps", "-T", "--name", name, "--entrypoint", words[0], service, *words[1:]]
    status = None
    with open(os.open(log, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600), "w+", errors="replace") as file:
        try:
            both = {"stdin": subprocess.DEVNULL, "stdout": file, "stderr": subprocess.STDOUT}
            status = subprocess.run([*compose, *start], env=env, timeout=MINUTES * 60, **both).returncode
        except subprocess.TimeoutExpired:
            # Until now it runs, so the name is still its own.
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
