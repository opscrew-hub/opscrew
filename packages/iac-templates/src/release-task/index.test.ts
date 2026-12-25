import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { shWorks, skipReason } from "../workflow/__fixtures__/sh";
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

/** The names of the app's secrets, and what a failing migration prints of them. */
const SECRETS = {
  DATABASE_URL: "postgres://shop:p%40ss%2Fword1@db.internal:5432/shop",
  API_KEY: "k3y-for-tests",
  PEM: "first-line-of-it\nsecond-line-of-it",
  FLAG: "on",
};
const PRINTS = `echo "to $DATABASE_URL"
echo "as p@ss/word1 or p%40ss%2Fword1 with k3y-for-tests, k3y-for-tests"
echo second-line-of-it >&2
echo 'redis://user:another@cache'
echo 'DETAIL: Key (email, id)=(ann@example.com, 7) already exists.'
echo 'DETAIL: Failing row contains (7, Ann, null).'
echo "ERROR 1062: Duplicate entry 'Ann' for key 'users.name'"
echo 'mail to ann.b@shop.example.com, on prisma@6.1.0'
printf 'the last one has no line break'
exit 3`;
const CLEAN = `to ***
as *** or *** with ***, ***
***
redis://***@cache
DETAIL: Key (email, id)=(***) already exists.
DETAIL: Failing row contains (***)
ERROR 1062: Duplicate entry '***' for key 'users.name'
mail to ***, on prisma@6.1.0
the last one has no line break
opscrew-release ended 3
`;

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
    expect(run.slice(3)).toEqual(["opscrew", "A B", "tini", "--", "bin/migrate", "--now"]);
    expect(words("null\n")[0].slice(5)).toEqual(["bin/migrate", "--now"]);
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
        "y".repeat(500),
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

  it.skipIf(python === undefined || !shWorks())(
    "prints no secret and no row, and ends as the command",
    () => {
      const run = (...command: string[]) =>
        spawnSync("sh", ["-c", cleaned(), "opscrew", Object.keys(SECRETS).join(" "), ...command], {
          env: { ...process.env, ...SECRETS },
          encoding: "utf8",
        });
      const failed = run("sh", "-c", PRINTS);
      expect(failed.stdout).toBe(CLEAN);
      expect(failed.stderr).toBe("");
      expect(failed.status).toBe(3);
      const well = run("true");
      expect([well.status, well.stdout]).toEqual([0, "opscrew-release ended 0\n"]);
      const missing = run("no-such-program");
      expect(missing.status).toBe(127);
      expect(missing.stdout).toMatch(/not found[\s\S]*\nopscrew-release ended 127\n$/);
    },
  );

  // Every awk an image can have: BusyBox's, mawk (Debian) and gawk.
  const reason = skipReason();
  it.skipIf(reason !== undefined || python === undefined)(
    "does so with the shell and awk of Alpine, Debian and a gawk image",
    () => {
      const script = cleaned();
      for (const image of ["alpine:3", "debian:stable-slim", "amazonlinux:2023"]) {
        const had = hasImage(image);
        const env = Object.keys(SECRETS).flatMap((name) => ["-e", name]);
        const args = ["run", "--rm", ...env, "--entrypoint", "sh", image, "-c", script, "opscrew"];
        const done = spawnSync(
          "docker",
          [...args, Object.keys(SECRETS).join(" "), "sh", "-c", PRINTS],
          { env: { ...process.env, ...SECRETS, MSYS_NO_PATHCONV: "1" }, encoding: "utf8" },
        );
        if (!had) spawnSync("docker", ["image", "rm", image]);
        expect(done.stdout, `${image}: ${done.stderr}`).toBe(CLEAN);
        expect(done.status, image).toBe(3);
      }
    },
    600_000,
  );
});
