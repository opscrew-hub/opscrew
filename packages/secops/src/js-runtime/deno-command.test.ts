// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables, not JavaScript.
import { describe, expect, it } from "vitest";
import { checkJsRuntimeConfig } from "./config";
import { type DenoTasks, hidesProgram, namesDeno, unreadDenoCommand } from "./deno-command";

const NONE: DenoTasks = { tasks: {}, dependencies: {}, folder: "." };
const why = (command: string, known: Partial<DenoTasks> = {}) =>
  unreadDenoCommand(command, { ...NONE, ...known });

/** The rules of the plan's findings for `command` that make design refuse it. */
const refusing = (command: string, tasks: Record<string, string> = {}) =>
  checkJsRuntimeConfig({ runtime: "deno", commands: [{ name: "The worker", command }], tasks })
    .filter((f) => f.severity === "high" || f.ruleId === "js-runtime/deno-sandbox-escape")
    .map((finding) => finding.ruleId);

describe("a plan's command that names Deno", () => {
  it("is refused in every form the review of #521 found", () => {
    const tasks = { w: "deno run --cached-only w.ts" };
    for (const command of [
      "deno x npm:prisma migrate deploy",
      "deno run -P --cached-only w.ts",
      "deno run --permission-set=prod --cached-only w.ts",
      "timeout 300 deno run -A w.ts",
      "time deno run -A w.ts",
      "nice -n 10 deno run -A w.ts",
      "env -u FOO deno run -A w.ts",
      "xargs deno run -A w.ts",
      "exec -a x deno run -A w.ts",
      "cd jobs&&deno run -A w.ts",
      "true;deno run -A w.ts",
      "(deno run -A w.ts)",
      "if true; then deno run -A w.ts; fi",
      "while true; do deno run -A w.ts; done",
      "! deno run -A w.ts",
      "deno run --cached-only w.ts\ndeno run -A w.ts",
      "deno -A ./worker",
      "deno task --cwd jobs w",
      "deno task -c deno.json w",
      "deno task 'w*'",
      "deno repl -A",
      "deno test -A",
      "deno run --allow-all=true w.ts",
    ]) {
      expect(refusing(command, tasks), command).not.toEqual([]);
    }
  });

  it("is refused in any other form that isn't read in full, harmful or not", () => {
    for (const command of [
      "exec deno run --cached-only w.ts",
      "timeout 300 deno run --cached-only w.ts",
      "sh -c 'deno run --cached-only w.ts'",
      "deno run --cached-only w.ts | tee log",
      "deno run --cached-only w.ts > log 2>&1",
      "deno run --cached-only w.ts # note",
      "deno run --cached-only w.ts && echo done",
      "deno run $FLAGS w.ts",
      'deno run "$FLAGS" w.ts',
      'deno run "$(cat flags)" w.ts',
      "deno run `cat flags` w.ts",
      "deno run --cached-only w.ts $(deno eval 1)",
      "deno run -\\A w.ts",
      "de'n'o run -A w.ts",
      "'deno' $X w.ts",
      "deno run",
      "deno run --cached-only",
      "deno run --cached-only $FILE",
      "deno run --cached-only -",
      "deno run --cached-only -- w.ts",
      "deno w.ts",
      "deno --quiet run w.ts",
      "deno eval 1",
      "deno --version",
      "dx prisma",
      "./deno run w.ts",
      "deno run --config",
      "deno run --config $FILE w.ts",
      "deno run --lock deno.lock -A w.ts",
      "deno run --inspect w.ts",
      "deno run --allow-scripts w.ts",
      "deno run --allow-import w.ts",
      "deno run --unknown w.ts",
      "deno run -NA w.ts",
      "deno run -NS w.ts",
      "deno run --allow-run=git w.ts",
      "DENO_DIR=/tmp/x deno run w.ts",
      "DENO_PERMISSION_BROKER_PATH=/tmp/x deno run w.ts",
      "LD_PRELOAD=/app/x.so deno run w.ts",
      "PATH=/app/bin deno run w.ts",
      "export A=1 && deno run w.ts",
      "A=1 && deno run w.ts",
      "cd && deno run w.ts",
      "cd $DIR && deno run w.ts",
      "deno run w.ts &&",
      "node deno.js",
    ]) {
      expect(refusing(command), command).not.toEqual([]);
    }
  });

  it("is accepted in the forms the message names", () => {
    const tasks = {
      mail: "deno run --cached-only --allow-net mail.ts",
      all: "cd jobs && MODE=all deno run --cached-only all.ts",
      again: "deno task mail",
    };
    for (const command of [
      "deno run --cached-only --frozen --allow-net --allow-env=PORT,DATABASE_URL w.ts",
      "deno run --cached-only -NRE=PORT w.ts",
      "deno run --cached-only -c deno.json --import-map=map.json w.ts -A --allow-all",
      'deno run --cached-only --allow-read="/app/my data" --deny-net w.ts "$ARG" \'* *\' "\\"a\\""',
      "deno run --cached-only --unstable-kv --v8-flags=--max-old-space-size=256 jobs/w",
      "deno serve --cached-only --port 3001 --host=0.0.0.0 w.ts",
      "deno run --cached-only --allow-read npm:prisma@7 migrate deploy",
      "cd jobs && deno run --cached-only w.ts",
      'cd jobs&&A=1 B="$HOME" DENO_NO_PROMPT=1 /usr/local/bin/deno run --cached-only w.ts',
      "deno run --cached-only a.ts && deno run --cached-only b.ts",
      "deno task mail",
      "deno task mail --now",
      "deno task all",
      "deno task again",
      " deno task mail\n",
    ]) {
      expect(why(command, { tasks }), command).toBeUndefined();
      expect(refusing(command, tasks), command).toEqual([]);
    }
  });

  it("takes a flag only for the command of Deno's that has it, with a value it takes", () => {
    for (const [verb, flags] of [
      ["run", ["--env=.env", "--use-env-proxy", "--ext=ts", "--seed 7", "--vendor=true"]],
      [
        "serve",
        ["--parallel", "--port=3001", "--host 0.0.0.0", "--env-file=.env", "--unstable-kv"],
      ],
    ] as const) {
      for (const flag of flags) expect(why(`deno ${verb} ${flag} w.ts`), flag).toBeUndefined();
    }
    for (const [verb, flags] of [
      ["run", ["--parallel", "--host=0.0.0.0", "--port 3001"]],
      ["serve", ["--env=.env", "--env", "--use-env-proxy", "--no-use-env-proxy"]],
    ] as const) {
      for (const flag of flags) {
        const name = flag.replace(/[= ].*/, "");
        expect(why(`deno ${verb} ${flag} w.ts`)).toBe(`deno ${verb} has no ${name}`);
      }
    }
    for (const flag of ["--unstable-hmr", "--unstable-made-up"]) {
      expect(why(`deno run ${flag} w.ts`)).toBe(`it gives Deno ${flag}`);
    }
    for (const flag of ["--ext=php", "--seed x", "--vendor=no", "--node-modules-dir=web"]) {
      expect(why(`deno run ${flag} w.ts`), flag).toContain("Deno doesn't take the value of --");
    }
  });

  it("is a warning in Deno's image when its program's name isn't written in it", () => {
    for (const command of [
      "$RUN w.ts",
      '"$RUN" w.ts',
      "den? run w.ts",
      "/usr/local/bin/den* run w.ts",
      "$(cat run) w.ts",
      "`cat run` w.ts",
      "cd jobs && MODE=x exec $RUN w.ts",
      "true; $RUN w.ts",
      "timeout 300 $RUN w.ts",
      "timeout -k 5 --signal=INT 300 $RUN w.ts",
      "/usr/bin/timeout $LIMIT $RUN w.ts",
      "exec -a worker $RUN w.ts",
      "env -u FOO MODE=x $RUN w.ts",
      "nice -n 10 $RUN w.ts",
      "echo w.ts | xargs $RUN",
      "xargs -n 1 -I {} $RUN {}",
      "nohup setsid $RUN w.ts",
      'sh -c "$RUN w.ts"',
      "sh -c '$RUN w.ts'",
      "/bin/bash -eo pipefail -c 'cd jobs; exec $RUN w.ts'",
      'sh -c "$CMD"',
      "timeout 5 sh -ec 'timeout 3 $RUN w.ts'",
      "eval $CMD",
    ]) {
      expect(hidesProgram(command), command).toBe(true);
      const commands = [{ name: "The worker", command }];
      expect(checkJsRuntimeConfig({ runtime: "deno", commands })).toEqual([
        expect.objectContaining({ ruleId: "js-runtime/hidden-program", severity: "medium" }),
      ]);
      expect(checkJsRuntimeConfig({ runtime: "bun", commands })).toEqual([]);
    }
    for (const command of [
      "node old.js $FLAGS",
      "sh -c \"a; b\" '$RUN'",
      "echo 'x; $RUN'",
      "[ -f x ] && node *.js",
      'A="$B" node a.js',
      "timeout $LIMIT node a.js $FLAGS",
      "exec -a $NAME node a.js",
      "xargs -n $N node a.js",
      "xargs",
      "sh -c 'node a.js $FLAGS'",
      'sh -c "node \"$FILE\""',
      "sh $SCRIPT",
      "env -u $NAME node a.js",
      "eval 'node a.js'",
      "constructor $X",
    ]) {
      expect(hidesProgram(command), command).toBe(false);
    }
  });

  it("reads a task with those that run around it, in the app's own folder", () => {
    const tasks = {
      w: "deno run w.ts",
      loop: "deno task loop",
      build: "vite build",
      migrate: "deno run m.ts",
      premigrate: "deno run -A before.ts",
    };
    expect(why("deno task w", { tasks })).toBeUndefined();
    expect(why("deno task w", { tasks, dependencies: { w: ["build"] } })).toContain("else than");
    expect(why("deno task w", { tasks, dependencies: { w: ["gone"] } })).toContain("doesn't have");
    expect(why("deno task all", { tasks, dependencies: { all: ["w"] } })).toBeUndefined();
    expect(why("deno task all", { tasks, dependencies: { all: ["migrate"] } })).toContain("-A");
    expect(why("deno task loop", { tasks })).toBe("a task runs itself");
    expect(why("deno task gone", { tasks })).toContain("doesn't have");
    expect(why("deno task constructor", { tasks })).toContain("doesn't have");
    expect(why("deno task migrate", { tasks })).toBe("it gives Deno -A");
    // `deno run` runs a task when it finds no such file.
    expect(why("deno run w", { tasks })).toContain("could be a task");
    const named = { tasks: { ...tasks, "w.ts": "deno run -A other.ts" } };
    expect(why("deno run w.ts", named)).toContain("could be a task");
    expect(why("deno task w", named)).toContain("could be a task");
    const api = { tasks: { w: "deno run --cached-only w.js" }, folder: "api" };
    expect(why("cd api && deno task w", api)).toBeUndefined();
    expect(why("cd /app/api && deno task w", api)).toBeUndefined();
    expect(why("deno task w", api)).toContain("outside the app's folder");
  });

  it("says why and shows the form to write, without the command's other text", () => {
    const [finding] = checkJsRuntimeConfig({
      commands: [{ name: "The worker", command: "deno run --permission-set=hidden-name w.ts" }],
    });
    expect(finding).toMatchObject({ ruleId: "js-runtime/deno-command", severity: "high" });
    expect(finding?.description).toContain("The worker runs Deno in a form OpsCrew doesn't read");
    expect(finding?.description).toContain("it gives Deno --permission-set");
    expect(finding?.remediation).toContain("deno run --cached-only --frozen --allow-net");
    expect(JSON.stringify(finding)).not.toContain("hidden-name");
  });

  it("is told by the word alone, and only on Deno", () => {
    for (const command of ["/x/deno a", "a 'deno'", 'de"no" a', "dx a", "cat deno.json"]) {
      expect(namesDeno(command), command).toBe(true);
    }
    for (const command of ["node deno-worker.js", "my-deno", "denote", "bun w.ts --dx"]) {
      expect(namesDeno(command), command).toBe(false);
    }
    const commands = [{ name: "The worker", command: "cat deno.json" }];
    expect(checkJsRuntimeConfig({ runtime: "bun", commands })).toEqual([]);
  });
});
