import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { GAME_APP_TMUX_ROOT } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONSOLE_RELAY_PIPE,
  CONSOLE_RELAY_REPLY,
  GAME_RELAY_CONSOLE_DIR,
  renderConsoleRelayScript,
} from "./console-relay-script";

/** A POSIX shell with mkfifo (Git Bash's on Windows), or undefined without one. */
const SHELL = spawnSync("sh", ["-c", "command -v mkfifo"]).status === 0 ? "sh" : undefined;

/**
 * A fake tmux: each call appends `call`, then one `arg <value>` line per argument. It exits
 * `FAKE_TMUX_SESSION_EXIT` for `has-session` and `FAKE_TMUX_EXIT` for anything else (0 when unset).
 */
const FAKE_TMUX = `#!/bin/sh
{ echo call; for arg in "$@"; do printf 'arg %s\\n' "$arg"; done; } >> "$FAKE_TMUX_LOG"
[ "$3" = has-session ] && exit "\${FAKE_TMUX_SESSION_EXIT:-0}"
exit "\${FAKE_TMUX_EXIT:-0}"
`;

let root = "";
let socket = "";
let relay: ChildProcess | undefined;
const at = (path: string) => `${root}/${path}`;

/**
 * The relay script, its folder and the game's tmux folder moved under the test's, started with a
 * fake tmux first on PATH.
 */
function startRelay(env: Record<string, string> = {}): void {
  let script = renderConsoleRelayScript();
  for (const [line, moved] of [
    [`CONSOLE_DIR=${GAME_RELAY_CONSOLE_DIR}\n`, `CONSOLE_DIR=${at("console")}\n`],
    // tmux's own folder for the relay's uid, which is the game's.
    [`sockets="${GAME_APP_TMUX_ROOT}/tmux-$(id -u)"\n`, `sockets=${at("tmux")}\n`],
  ] as const) {
    expect(script).toContain(line);
    script = script.replace(line, moved);
  }
  writeFileSync(at("relay.sh"), script);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  relay = spawn(SHELL as string, [at("relay.sh")], {
    env: {
      ...inherited,
      PATH: `${at("bin")}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
      GAMESERVER: "mcserver",
      FAKE_TMUX_LOG: at("tmux.log"),
      ...env,
    },
    stdio: "ignore",
  });
}

/** Writes `line` to the relay's pipe from a shell, as soon as the pipe is there. */
function send(line: string): void {
  const wrote = spawnSync(
    SHELL as string,
    [
      "-c",
      'i=0; while [ ! -p "$2" ]; do i=$((i+1)); [ "$i" -gt 100 ] && exit 1; sleep 0.1; done; printf "%s\\n" "$1" > "$2"',
      "sh",
      line,
      at(`console/${CONSOLE_RELAY_PIPE}`),
    ],
    { timeout: 20_000 },
  );
  expect(wrote.status).toBe(0);
}

/** The reply for `id` once the relay has written it. */
async function replyFor(id: string): Promise<string> {
  const file = at(`console/${CONSOLE_RELAY_REPLY}`);
  let reply = "";
  await vi.waitFor(
    () => {
      reply = existsSync(file) ? readFileSync(file, "utf8") : "";
      expect(reply.startsWith(`${id} `)).toBe(true);
    },
    { timeout: 15_000, interval: 50 },
  );
  return reply;
}

/** Every tmux call, each as its argv. */
function tmuxCalls(): string[][] {
  if (!existsSync(at("tmux.log"))) return [];
  return readFileSync(at("tmux.log"), "utf8")
    .split("call\n")
    .filter(Boolean)
    .map((call) =>
      call
        .split("\n")
        .filter(Boolean)
        .map((arg) => arg.replace(/^arg /, "")),
    );
}

describe.skipIf(SHELL === undefined)("the console relay (needs sh and mkfifo)", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "opscrew-console-relay-")).replaceAll("\\", "/");
    for (const folder of ["console", "bin", "tmux"]) mkdirSync(at(folder));
    // LinuxGSM's socket, `<session>-<id>`, in the game's tmux folder.
    socket = at("tmux/mcserver-1a2b3c4d");
    writeFileSync(socket, "");
    writeFileSync(at("bin/tmux"), FAKE_TMUX);
    chmodSync(at("bin/tmux"), 0o755);
  });

  afterEach(() => {
    relay?.kill();
    relay = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it("types a line into the game's session as one literal argument, then Enter", async () => {
    startRelay();
    send("a1b2c3 say $(id); rm -rf /");
    expect(await replyFor("a1b2c3")).toBe("a1b2c3 0\n");
    const typed = ["-S", socket, "send-keys", "-t", "mcserver"];
    expect(tmuxCalls()).toEqual([
      ["-S", socket, "has-session", "-t", "mcserver"],
      [...typed, "-l", "--", "say $(id); rm -rf /"],
      [...typed, "Enter"],
    ]);
    // A leading "-" is typed too, never read as one of tmux's options.
    send("a1b2c4 -t other");
    expect(await replyFor("a1b2c4")).toBe("a1b2c4 0\n");
    expect(tmuxCalls()[4]).toEqual([...typed, "-l", "--", "-t other"]);
  });

  it("escapes a trailing semicolon, which tmux would read as the end of its command", async () => {
    startRelay();
    send("e1 say hi;");
    expect(await replyFor("e1")).toBe("e1 0\n");
    send("e2 a\\;");
    expect(await replyFor("e2")).toBe("e2 0\n");
    send("e3 say a; b");
    expect(await replyFor("e3")).toBe("e3 0\n");
    const typed = tmuxCalls().filter((call) => call.includes("-l"));
    // tmux turns a trailing `\;` back into `;`, so the game gets each line as sent.
    expect(typed.map((call) => call.at(-1))).toEqual(["say hi\\;", "a\\\\;", "say a; b"]);
  });

  it("answers tmux's own failure to type the line, and sends no Enter", async () => {
    startRelay({ FAKE_TMUX_EXIT: "1" });
    send("b1 say hello");
    expect(await replyFor("b1")).toBe("b1 1\n");
    expect(tmuxCalls().map((call) => call[2])).toEqual(["has-session", "send-keys"]);
  });

  it("answers 3 without typing when the socket is left from a game that stopped", async () => {
    startRelay({ FAKE_TMUX_SESSION_EXIT: "1" });
    send("b2 say hello");
    expect(await replyFor("b2")).toBe("b2 3\n");
    expect(tmuxCalls().map((call) => call[2])).toEqual(["has-session"]);
  });

  it("answers 3 without calling tmux when the game's socket is missing", async () => {
    rmSync(socket);
    startRelay();
    send("c1 say hello");
    expect(await replyFor("c1")).toBe("c1 3\n");
    expect(tmuxCalls()).toEqual([]);
  });

  it("refuses a line with no command or a control character, and skips one with no valid id", async () => {
    startRelay();
    send("zz-not-hex say hello");
    send("d1");
    expect(await replyFor("d1")).toBe("d1 2\n");
    send("d2 say\thello");
    expect(await replyFor("d2")).toBe("d2 2\n");
    send("d3 say hello");
    expect(await replyFor("d3")).toBe("d3 0\n");
    expect(tmuxCalls().map((call) => call.at(-1))).toEqual(["mcserver", "say hello", "Enter"]);
  });
});
