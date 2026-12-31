import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { docker } from "../../__fixtures__/docker";
import { DATA_TASK_MARK, type DataTaskEngine, dataTask } from "../index";

/** The databases' password: with what an address, SQL and a shell would each change. */
export const PASSWORD = `p'a/s\\s w%${randomBytes(6).toString("hex")}$x"&`;

const KILL = '  kill -9 "$$"; sleep 60';
/** `script`, killed the first time it comes to the line `at`; a part of a pipe does no more either. */
export function cut(script: string, at: string): string {
  const [line = ""] = at.split("\n");
  if (!script.includes(at)) throw new Error(`The script has no ${at}`);
  // A function's first line keeps its place: the kill goes after it.
  return line.endsWith("{")
    ? script.replace(at, () => `${at}\n${KILL}`)
    : script.replace(at, () => `${KILL}\n${at}`);
}

/** Databases on a network of their own, and the data task's program run beside them. */
export class DataTaskWorld {
  readonly script: string;
  readonly #image: string;
  readonly #id: string;
  readonly #containers: string[] = [];
  readonly #pulled: string[] = [];

  constructor(engine: DataTaskEngine, label: string) {
    const task = dataTask(engine);
    this.script = task.script;
    this.#image = task.image;
    this.#id = `opscrew-data-${label}-${randomBytes(3).toString("hex")}`;
    this.#made = false;
  }
  #made: boolean;

  pull(images: readonly string[]): void {
    for (const image of new Set(images)) {
      docker(["pull", image]);
      this.#pulled.push(image);
    }
  }

  /** The container of `host`. */
  name(host: string): string {
    return `${this.#id}-${host}`;
  }

  /** Starts `image` as `host` and waits until `ready` succeeds in it. */
  async start(
    host: string,
    image: string,
    env: Record<string, string>,
    ready: readonly string[],
    command: readonly string[] = [],
  ): Promise<void> {
    if (!this.#made) {
      docker(["network", "create", this.#id]);
      docker(["volume", "create", this.#id]);
      this.#made = true;
    }
    const name = this.name(host);
    this.#containers.push(name);
    const names = Object.keys(env).flatMap((one) => ["-e", one]);
    docker(
      ["run", "-d", "--name", name, "--network", this.#id, "--network-alias", host, ...names, image, ...command],
      { env: { ...dockerEnv(), ...env } },
    );
    const end = Date.now() + 180_000;
    for (;;) {
      const asked = this.attempt(["exec", name, ...ready]);
      if (asked.status === 0) break;
      const runs = this.attempt(["inspect", "-f", "{{.State.Running}}", name]).output.trim();
      if (runs !== "true" || Date.now() > end) {
        const log = this.attempt(["logs", "--tail", "40", name]).output;
        throw new Error(
          `${name} ${runs === "true" ? "did not get ready" : "has ended"}. Asked, it said:\n${asked.output}\nIts log:\n${log}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  attempt(args: readonly string[], env: Record<string, string> = {}) {
    const { status, stdout, stderr } = spawnSync("docker", args, {
      env: { ...dockerEnv(), ...env },
      encoding: "utf8",
      input: "",
      timeout: 300_000,
    });
    return { status, output: `${stdout}${stderr}` };
  }

  exec(host: string, command: readonly string[], input: string, env: Record<string, string> = {}) {
    const names = Object.keys(env).flatMap((one) => ["-e", one]);
    return docker(["exec", "-i", ...names, this.name(host), ...command], {
      input,
      env: { ...dockerEnv(), ...env },
    });
  }

  background(host: string, command: readonly string[], env: Record<string, string> = {}): ChildProcess {
    const names = Object.keys(env).flatMap((one) => ["-e", one]);
    return spawn("docker", ["exec", ...names, this.name(host), ...command], {
      env: { ...dockerEnv(), ...env },
      stdio: "ignore",
    });
  }

  /** The program, as a cloud runs it; `last` is the last line it has for OpsCrew. */
  task(env: Record<string, string>, script = this.script) {
    const { args, all } = this.#task(env, script);
    const { status, output } = this.attempt(args, all);
    return { status, output, last: last(output) };
  }

  /** The program beside this test; the answer is its last line. */
  taskBeside(env: Record<string, string>, script = this.script): Promise<string> {
    const { args, all } = this.#task(env, script);
    const its = spawn("docker", args, {
      env: { ...dockerEnv(), ...all },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [its.stdout, its.stderr]) {
      stream.on("data", (part) => {
        output += part;
      });
    }
    return new Promise((resolve) => its.on("close", () => resolve(last(output))));
  }

  #task(env: Record<string, string>, script: string) {
    // In a variable: with its quoting, a long script is over what Windows takes as a command line.
    const all = { DATA_USER: "opscrew", DATA_PASSWORD: PASSWORD, ...env, DATA_PROGRAM: script };
    const names = Object.keys(all).flatMap((one) => ["-e", one]);
    // With --init, or a script that is process 1 would survive its own kill -9.
    const args = ["run", "--rm", "--init", "--network", this.#id, "-v", `${this.#id}:/data`, ...names, "--entrypoint", "sh", this.#image, "-c", 'eval "$DATA_PROGRAM"'];
    return { args, all };
  }

  remove(): void {
    for (const name of this.#containers) this.attempt(["rm", "-fv", name]);
    if (this.#made) {
      this.attempt(["network", "rm", this.#id]);
      this.attempt(["volume", "rm", this.#id]);
    }
    for (const image of this.#pulled) this.attempt(["rmi", image]);
  }
}

/** The last line of `output` for OpsCrew, or all of it without one. */
function last(output: string): string {
  const lines = output.split("\n").filter((line) => line.startsWith(`${DATA_TASK_MARK} `));
  return lines.at(-1)?.slice(DATA_TASK_MARK.length + 1) ?? output;
}

/** `script` with `more` before the one place that is `at`. */
export function inject(script: string, at: string, more: string): string {
  if (script.split(at).length !== 2) throw new Error(`The script has not one ${at}`);
  return script.replace(at, () => `${more}${at}`);
}

/** `script`, saying only which word it has for each of the errors `texts`. */
export function words(script: string, texts: readonly string[]): string {
  const each = texts.map(
    (text) => `printf '%s\\n' '${text.replaceAll("'", `'\\''`)}' > "$work/text"; reason "$work/text"\n`,
  );
  const [start = "", ...rest] = script.split('say "start job=$DATA_JOB"');
  if (rest.length !== 1) throw new Error("The script starts elsewhere.");
  return `${start}${each.join("")}`;
}

/** Waits until `holds` does. */
export async function until(holds: () => boolean): Promise<void> {
  const end = Date.now() + 60_000;
  while (!holds()) {
    if (Date.now() > end) throw new Error("It never came to that.");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** This process's environment, without Git Bash's changes to paths. */
function dockerEnv(): NodeJS.ProcessEnv {
  return { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
}
