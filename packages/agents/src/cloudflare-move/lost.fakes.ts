/**
 * Test helpers for a move whose app server is gone for good (feature 105): everything that would
 * reach that server throws and is listed in `touched`; what the look for it asks finds silence; and
 * rclone runs in this computer's Docker, against the fake R2.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { IMAGES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { LostProbe } from "../retarget/lost-check";
import { ScriptedRunner } from "../testing";
import type { FakeR2 } from "./buckets.fakes";
import type { MoveServices } from "./types";

/** rclone's configuration file as its `RCLONE_CONFIG_<REMOTE>_<KEY>` variables say it. */
function configOf(env: Readonly<Record<string, string | undefined>>): string {
  const remotes = new Map<string, string[]>();
  for (const [name, value] of Object.entries(env)) {
    const [, remote, key] = /^RCLONE_CONFIG_([A-Z]+)_(.+)$/.exec(name) ?? [];
    if (remote === undefined || key === undefined) continue;
    const lines = remotes.get(remote.toLowerCase()) ?? [];
    lines.push(`${key.toLowerCase()} = ${value}`);
    remotes.set(remote.toLowerCase(), lines);
  }
  return [...remotes].flatMap(([remote, lines]) => [`[${remote}]`, ...lines]).join("\n");
}

export interface LostServer {
  /** Every call that reached for the lost server, other than the look for it. */
  touched: string[];
  /** What the app's domain answers: nobody behind Cloudflare, until a test says otherwise. */
  domain: { status: number };
  /** The command lines of rclone's runs on this computer. */
  commands: string[];
}

/** The deps and services of a run while `plan`'s server is gone; other servers answer as before. */
export function withoutServer(
  deps: PhaseDeps,
  services: MoveServices,
  plan: DeployPlan,
  { r2, others = [] }: { r2?: FakeR2 | undefined; others?: readonly string[] } = {},
): { deps: PhaseDeps; services: MoveServices; lost: LostServer } {
  const lost: LostServer = { touched: [], domain: { status: 522 }, commands: [] };
  const reach = (what: string): never => {
    lost.touched.push(what);
    throw new Error(`${what}: the lost server was asked`);
  };
  const inner = services.remote;
  const remote = (host: string): RemoteExec =>
    inner !== undefined && others.includes(host)
      ? inner(host)
      : { host, run: async (command) => reach(command) };
  const lostProbe: LostProbe = {
    port: async (host) => (host === "github.com" ? "open" : "silent"),
    web: async () => ({ kind: "silent" }),
  };
  const run = deps.runner;
  const runner = new ScriptedRunner(async (command, args, options): Promise<CommandResult> => {
    if (command === "docker" && args[0] === "version") {
      return { exitCode: 0, stdout: "27.0.0\n", stderr: "" };
    }
    const image = args.indexOf(IMAGES.rclone.ref);
    if (command === "docker" && image > 0 && r2 !== undefined) {
      lost.commands.push(args.join(" "));
      const [config, none, ...rest] = args.slice(image + 1);
      if (config !== "--config" || none !== "") throw new Error("rclone would read a file");
      return r2.run("docker", rest, configOf(options?.env ?? {}));
    }
    if (["ssh", "scp", "ssh-keyscan"].includes(command)) return reach(command);
    return run.run(command, args, options);
  });
  const { fetch } = deps;
  return {
    lost,
    deps: {
      ...deps,
      runner,
      fetch: async (input, init) =>
        new URL(String(input)).hostname === plan.dns.domain
          ? new Response("", { status: lost.domain.status })
          : fetch(input, init),
    },
    services: {
      ...services,
      remote,
      lostProbe,
      docker: () => reach("its Docker"),
    },
  };
}
