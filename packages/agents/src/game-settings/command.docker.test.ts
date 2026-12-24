import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commandWord } from "./command";

/**
 * A printed command through a real `npx`: the owner's shell reads it once, and `npx` starts the
 * program through a second shell with quotes of its own. A stand-in for `opscrew` prints what it got.
 */
const enabled =
  process.env.OPSCREW_DOCKER_TESTS === "1" &&
  spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;

const IMAGE =
  "node:24-trixie@sha256:016f604a11c4c725f0a4c62e29ff11adab153d297bf97046c9bf2ddb9f1011d3";
const HOST = `opscrew-game-command-${randomBytes(4).toString("hex")}`;

function run(args: readonly string[], input = ""): string {
  const result = spawnSync("docker", args, { input, encoding: "utf8", timeout: 300_000 });
  if (result.status !== 0) throw new Error((result.stderr ?? "").slice(-700));
  return result.stdout;
}

/** What `opscrew` gets when the owner pastes the command into bash. */
function received(words: readonly string[]): string[] {
  const command = `npx --no opscrew game settings Game.ini ${words.map((word) => `--allow ${word}`).join(" ")}`;
  const env = ["-w", "/app", "-e", "npm_config_script_shell=/bin/bash"];
  return JSON.parse(run(["exec", "-i", ...env, HOST, "bash", "-s"], `${command}\n`));
}

const expected = (names: readonly string[]): string[] => [
  ...["game", "settings", "Game.ini"],
  ...names.flatMap((name) => ["--allow", name]),
];

describe.skipIf(!enabled)("a printed command through npx", () => {
  beforeAll(() => {
    run(["run", "-d", "--network", "none", "--name", HOST, IMAGE, "sleep", "3600"]);
    run(
      ["exec", "-i", HOST, "bash", "-eu"],
      `mkdir -p /app/node_modules/.bin /app/node_modules/opscrew /app/S/list1 && cd /app
echo '{"name":"app","private":true}' > package.json
echo '{"name":"opscrew","version":"1.0.0","bin":"cli.js"}' > node_modules/opscrew/package.json
printf '#!/usr/bin/env node\\nconsole.log(JSON.stringify(process.argv.slice(2)))\\n' > node_modules/opscrew/cli.js
chmod +x node_modules/opscrew/cli.js && ln -s ../opscrew/cli.js node_modules/.bin/opscrew
touch list1 list2 S/list1/a
`,
    );
  }, 600_000);

  afterAll(() => {
    spawnSync("docker", ["rm", "-f", "-v", HOST], { stdio: "ignore" });
  });

  it("would change names that OpsCrew puts in no command", () => {
    const names = ["{x,--allow,ServerSettings/AdminLevel}", "list[12]", "S/list[1]/a"];
    const got = received(names.map((name) => `"${name}"`));
    expect(got).toEqual([
      ...expected(["x"]),
      ...["--allow", "ServerSettings/AdminLevel"],
      ...["--allow", "list1", "list2", "--allow", "S/list1/a"],
    ]);
    for (const name of names) expect(commandWord(name), name).toBeUndefined();
  }, 120_000);

  it("brings every name that OpsCrew prints as it is", () => {
    const ascii = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index));
    const names = [
      "~1Script~1Mode/Clamps[1]",
      "S/property[@name=Slots]/@value",
      "S/list[1]/a b",
      ...ascii.flatMap((one) => [
        ...[`${one}ab`, `a${one}b`, `ab${one}`, `a/${one}/b`, `a/${one}b`, `a${one}/b`],
        ...[`a b${one}c`, `list[${one}1]`, `S/list[1${one}]/a`, `{a,${one}b}`, `${one}{1..3}`],
      ]),
    ].filter((name) => commandWord(name) !== undefined);
    expect(names.length).toBeGreaterThan(400);
    expect(received(names.map((name) => commandWord(name) ?? ""))).toEqual(expected(names));
  }, 120_000);
});
