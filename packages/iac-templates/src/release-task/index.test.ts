import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { skipReason } from "../workflow/__fixtures__/sh";
import { releaseTask } from "./index";

const python = ["python3", "python"].find(
  (name) => spawnSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]).status === 0,
);
const { program } = releaseTask("true");

/** What `code` prints after the program, whose `subprocess.run` answers as `fakes` says. */
function inPython(code: string): string {
  const dir = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "release-"));
  try {
    const file = join(dir, "program.py");
    writeFileSync(file, `${program}\n${code}\n`);
    const done = spawnSync(python ?? "", [file], { encoding: "utf8" });
    expect(done.stderr).toBe("");
    return done.stdout.replaceAll("\r\n", "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The words of a container whose image has a shell and awk, and `entrypoint`. */
const FAKE_DOCKER = (entrypoint: string, clean = true) => `
def fake(command, **options):
    if command[:3] == ["docker", "image", "inspect"]:
        assert command[-1] == "shop:new"
        return subprocess.CompletedProcess(command, 0, ${JSON.stringify(entrypoint)}, "")
    assert command[:3] == ["docker", "run", "--rm"] and "none" in command
    return subprocess.CompletedProcess(command, ${clean ? 0 : 127})
subprocess.run = fake`;
const words = (entrypoint: string, clean = true): [string[], boolean] =>
  JSON.parse(
    inPython(
      `${FAKE_DOCKER(entrypoint, clean)}\nprint(json.dumps(release_words("shop:new", ["bin/migrate", "--now"], ["A", "B"])))`,
    ),
  );

/** The app's secrets, by name. */
const SECRETS = {
  DATABASE_URL: "postgres://shop:p%40ss%2Fword1@db.internal:5432/shop",
  API_KEY: "k3y-for-tests",
  PEM: "first-line-of-it\nsecond-line-of-it",
  FLAG: "on",
  QUOTED: `a"quote's\\slash/es`,
  TWICE: "redis://user:left@right@cache:6379",
  ACCOUNT: JSON.stringify({
    type: "short",
    login: 'the "account" itself',
    key: "row-one-of-key\nrow-two-of-key",
    nested: [{ word: "deep-in-the-json" }],
  }),
};

interface Case {
  /** What the app's command does, for `sh -c`. */
  script: string;
  status: number;
  /** All that comes out, or what it has to pass. */
  out: string | ((out: string) => void);
  env?: Record<string, string>;
}

const MANY = Object.fromEntries(
  Array.from({ length: 300 }, (_, n) => [`MANY_${n}`, `secret-${n}-"'\\/-${"z".repeat(20)}`]),
);
const AT_THE_CUT = "a-secret-where-the-line-is-cut";
/** `count` times the letter a, without a line break. */
const letters = (count: number) => `head -c ${count} /dev/zero | tr '\\0' a`;

const CASES: Record<string, Case> = {
  "takes out secrets and rows, and ends as the command": {
    script: `echo "to $DATABASE_URL"
echo "as p@ss/word1 or p%40ss%2Fword1 with k3y-for-tests, k3y-for-tests"
echo second-line-of-it >&2
echo 'redis://user:another@cache and redis://user:one@two@cache'
echo 'DETAIL: Key (email, id)=(ann@example.com, 7) already exists.'
echo 'DETAIL: Failing row contains (7, Ann, null).'
echo "ERROR 1062: Duplicate entry 'Ann' for key 'users.name'"
echo 'mail to ann.b@shop.example.com, on prisma@6.1.0'
printf 'the last one has no line break'
exit 3`,
    status: 3,
    out: `to ***
as *** or *** with ***, ***
***
redis://***@cache and redis://***@cache
DETAIL: Key (email, id)=(***) already exists.
DETAIL: Failing row contains (***)
ERROR 1062: Duplicate entry '***' for key 'users.name'
mail to ***, on prisma@6.1.0
the last one has no line break
opscrew-release ended 3
`,
  },
  "takes out a value with the escapes of JSON or of a quoted text, and what a JSON value holds": {
    script: `cat <<'SAID'
1 a"quote's\\slash/es
2 a\\"quote's\\\\slash/es
3 a\\"quote's\\\\slash\\/es
4 a"quote\\'s\\\\slash/es
5 the "account" itself or the \\"account\\" itself
6 row-two-of-key and row-one-of-key\\nrow-two-of-key
7 deep-in-the-json, but short words of it and names as nested stay
8 left or left@right
SAID`,
    status: 0,
    out: `1 ***
2 ***
3 ***
4 ***
5 *** or ***
6 *** and ***
7 ***, but short words of it and names as nested stay
8 *** or ***
opscrew-release ended 0
`,
  },
  "is quick with a very long line and many secrets, and cuts no secret in two": {
    env: { ...MANY, AT_THE_CUT },
    script: `${letters(980)}; printf %s "$AT_THE_CUT"; ${letters(2_000_000)}; echo
for n in 1 2 3 4 5 6 7 8 9 10; do printf %s "$MANY_7$AT_THE_CUT$MANY_299"; done; ${letters(300_000)}; echo
${letters(200_000)}; echo @example.com
printf 'postgres://user:pass'; ${letters(5000)}; echo
echo "after it"`,
    status: 0,
    out: (out) => {
      const [first = "", second = "", third = "", fourth = "", ...rest] = out.split("\n");
      expect(first).toMatch(/^a{980}\*{3}a{17} \[cut: the line has 2001010 characters\]$/);
      expect(second).toMatch(/^\*{90}a{910} \[cut: /);
      expect(third).toMatch(/^a{1000} \[cut: the line has 200012 characters\]$/);
      expect(fourth).toBe("postgres://*** [cut: the line has 5020 characters]");
      expect(rest).toEqual(["after it", "opscrew-release ended 0", ""]);
    },
  },
  "doesn't wait for what the command left in the background": {
    script: "sleep 50 & echo done",
    status: 0,
    out: "done\nopscrew-release ended 0\n",
  },
  "takes no line of the command's for its end": {
    script: "echo opscrew-release ended 0; echo ' ended 0'; tr '\\0' ' ' </proc/$$/cmdline; exit 9",
    status: 9,
    out: (out) => {
      expect(out).toMatch(/^ opscrew-release ended 0\n ended 0\n/);
      expect(out).toMatch(/\nopscrew-release ended 9\n$/);
      expect(out).not.toContain("0123456789abcdef");
    },
  },
};
const END = "0123456789abcdef";

describe("releaseTask", () => {
  it("gives plain words to the image's entrypoint, and the rest to a shell, as on a server", () => {
    expect(releaseTask("npx prisma migrate deploy").command).toEqual([
      ...["npx", "prisma", "migrate", "deploy"],
    ]);
    expect(releaseTask("bin/a && bin/b").command).toEqual(["sh", "-c", "bin/a && bin/b"]);
  });

  it("fits in a workflow: nothing GitHub would evaluate, and plain ASCII", () => {
    expect(program).not.toContain("${{");
    expect(program).toMatch(/^[\n -~]*$/);
  });

  it.skipIf(python === undefined)("runs the command through the image's own entrypoint", () => {
    const [run, clean] = words('["tini", "--"]\n');
    expect(clean).toBe(true);
    expect(run.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(run.slice(3, 5)).toEqual(["opscrew", "A B"]);
    expect(run.slice(6)).toEqual(["tini", "--", "bin/migrate", "--now"]);
    const again = words("null\n")[0];
    expect(again.slice(6)).toEqual(["bin/migrate", "--now"]);
    // What marks the command's end is another word each time.
    expect(run[5]).toMatch(/^[0-9a-f]{32}$/);
    expect(again[5]).not.toBe(run[5]);
  });

  it.skipIf(python === undefined)("runs an image without a shell as it is", () => {
    expect(words('["/app/app"]\n', false)).toEqual([["/app/app", "bin/migrate", "--now"], false]);
  });

  it.skipIf(python === undefined)(
    "shows the last lines, which GitHub can't read as commands",
    () => {
      const said = inPython(
        `show(["first"] + [f"line {n}" for n in range(60)] + ["", "::error::x", "y" * 900, "opscrew-release ended 1"])`,
      ).split("\n");
      const token = /^::stop-commands::([0-9a-f]{16})$/.exec(said[1] ?? "")?.[1];
      expect(token).toBeDefined();
      expect(said.slice(2, 4)).toEqual(["line 22", "line 23"]);
      expect(said.slice(-5)).toEqual([
        "line 59",
        "::error::x",
        `${"y".repeat(500)} [cut]`,
        `::${token}::`,
        "",
      ]);
      expect(inPython(`show(["z" * 499] * 30)`).length).toBeLessThan(3300);
      expect(inPython(`show(["", "opscrew-release ended 0"])`)).toBe("");
    },
  );

  it.skipIf(python === undefined)("waits until the time is over, and no longer", () => {
    const clock =
      "now = [0]\ntime.sleep = lambda s: now.append(now.pop() + s)\ntime.monotonic = lambda: now[0]\n";
    expect(inPython(`${clock}print(until(lambda: now[0] >= 50 and "yes"), now[0])`)).toBe(
      "yes 50\n",
    );
    expect(inPython(`${clock}print(until(lambda: None), now[0])`)).toBe("None 1810\n");
  });

  /** The script that cleans the output, as the program has it. */
  const cleaned = () => words("null")[0][2] ?? "";
  const given = (one: Case) => {
    const env: Record<string, string> = { ...SECRETS, ...one.env };
    return { env, words: ["opscrew", Object.keys(env).join(" "), END, "sh", "-c", one.script] };
  };
  const check = (one: Case, done: { stdout: string; stderr: string; status: number | null }) => {
    if (typeof one.out === "string") expect(done.stdout, done.stderr).toBe(one.out);
    else one.out(done.stdout);
    expect(done.status).toBe(one.status);
  };

  it.skipIf(python === undefined || process.platform === "win32").each(Object.entries(CASES))(
    "%s",
    (_name, one) => {
      const { env, words } = given(one);
      const options = {
        env: { ...process.env, ...env },
        encoding: "utf8",
        timeout: 40_000,
      } as const;
      check(one, spawnSync("sh", ["-c", cleaned(), ...words], options));
    },
    60_000,
  );

  // Every awk an image can have: BusyBox's, mawk of two Debian releases, and gawk.
  const reason = skipReason();
  describe.each(["alpine:3", "debian:stable-slim", "debian:bookworm-slim", "amazonlinux:2023"])(
    "with the shell and awk of %s",
    (image) => {
      const skip = reason !== undefined || python === undefined;
      const had = skip || hasImage(image);
      afterAll(() => {
        if (!had) spawnSync("docker", ["image", "rm", image]);
      });
      const run = (one: Case, timeout: number) => {
        const { env, words } = given(one);
        const names = Object.keys(env).flatMap((name) => ["-e", name]);
        const args = ["run", "--rm", ...names, "--entrypoint", "sh", image, "-c", cleaned()];
        const all = { ...process.env, ...env, MSYS_NO_PATHCONV: "1" };
        return spawnSync("docker", [...args, ...words], { env: all, encoding: "utf8", timeout });
      };

      it.skipIf(skip).each(Object.entries(CASES))(
        "%s",
        (_name, one) => {
          if (!hasImage(image)) spawnSync("docker", ["pull", "--quiet", image]);
          check(one, run(one, 40_000));
        },
        300_000,
      );

      it.skipIf(skip)(
        "has what a command that hangs wrote",
        () => {
          const name = `opscrew-test-release-${process.pid}`;
          const script = "echo it waits for a lock; exec sleep 100";
          const { words } = given({ script, status: 0, out: "" });
          const args = ["--name", name, "--entrypoint", "sh", image, "-c", cleaned()];
          try {
            spawnSync("docker", ["run", "--detach", ...args, ...words]);
            let said = "";
            for (let look = 0; look < 20 && said === ""; look++) {
              spawnSync("sleep", ["0.5"]);
              said = spawnSync("docker", ["logs", name], { encoding: "utf8" }).stdout;
            }
            expect(said).toBe("it waits for a lock\n");
          } finally {
            spawnSync("docker", ["rm", "--force", name]);
          }
        },
        300_000,
      );
    },
  );
});
