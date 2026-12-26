import type { RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { testPlan } from "./deploy";
import { OWN_IPV4 } from "./own";

/** `testPlan()` on the user's own Docker Swarm over SSH, with a password only in `DATABASE_URL`. */
export function ownSwarmPlan() {
  const base = testPlan({ userSecret: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    deploy: { ...base.deploy, snapshots: false },
  });
}

/** What the fake manager runs for one service of the stack. */
export interface FakeSwarmService {
  image: string;
  /** Its environment with the values the deploy was given. */
  env: Record<string, string>;
  replicas: string;
  /** Swarm's `UpdateStatus.State`; undefined as after a create. */
  update?: string;
}

/**
 * The manager of the user's own Docker Swarm: it answers OpsCrew's reads, keeps what each script
 * got on its input, and runs what `docker stack deploy` was last given ({@link FakeSwarmManager.services},
 * which a test may change). `access` is how it answers whether it can read the image.
 */
export class FakeSwarmManager {
  access = "ok";
  readonly calls: { command: string; input: string }[] = [];
  /** The files OpsCrew wrote, by path. */
  readonly files = new Map<string, string>();
  /** The stack's services by their name in the stack; empty without a stack. */
  readonly services = new Map<string, FakeSwarmService>();
  readonly remote: RemoteExec = {
    host: OWN_IPV4,
    run: async (command, options) => {
      const input = String(options?.input ?? "");
      this.calls.push({ command, input });
      return { exitCode: 0, stdout: this.#answer(command, input), stderr: "", timedOut: false };
    },
  };

  /** What each script whose name is `name` got on its input. */
  inputs(name: string): string[] {
    return this.calls.filter(({ command }) => command.includes(name)).map(({ input }) => input);
  }

  #answer(command: string, input: string): string {
    const script = command.replaceAll("'\\''", "'");
    const param = (name: string) => new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1] ?? "";
    const stack = "opscrew-shop";
    if (script.includes("swarm-image-access")) return `${this.access}\n`;
    if (script.includes("id -u")) return "0\n";
    if (script.includes("swarm-write-file")) this.files.set(param("FILE"), input);
    if (script.includes("swarm-deploy")) this.#deploy(param("STACK_FILE"), input);
    if (script.includes("swarm-remove")) {
      this.services.clear();
      this.files.clear();
    }
    if (script.includes("swarm-service-env")) {
      return [...this.services]
        .map(([name, { env }]) =>
          JSON.stringify({
            name: `${stack}_${name}`,
            env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
          }),
        )
        .join("\n");
    }
    if (script.includes("swarm-versions")) {
      return [...this.services]
        .map(([name, { image, update }]) =>
          JSON.stringify({ name: `${stack}_${name}`, image, update: update ?? "" }),
        )
        .join("\n");
    }
    if (!script.includes("swarm-inspect")) return "";
    const swarm = {
      LocalNodeState: "active",
      ControlAvailable: true,
      NodeID: "a".repeat(25),
      Nodes: 1,
      Managers: 1,
      Cluster: { ID: "cluster-11111111111111111" },
    };
    return [
      "---OPSCREW_SWARM_INFO---",
      JSON.stringify(swarm),
      "---OPSCREW_SWARM_STACKS---",
      ...(this.services.size === 0
        ? []
        : [JSON.stringify({ Name: stack, Services: this.services.size })]),
      "---OPSCREW_SWARM_SERVICES---",
      ...[...this.services].map(([name, { replicas }]) =>
        JSON.stringify({ ID: name, Name: `${stack}_${name}`, Replicas: replicas, Ports: "" }),
      ),
      "",
    ].join("\n");
  }

  /** `docker stack deploy --prune` of the file `path` with the values on `input`. */
  #deploy(path: string, input: string): void {
    const values = new Map(
      input
        .split("\n")
        .filter((line) => line !== "")
        .map((line): [string, string] => {
          const [name = "", value = ""] = line.split("\t");
          return [name, Buffer.from(value, "base64").toString("utf8")];
        }),
    );
    const { services } = parse(this.files.get(path) ?? "") as {
      services: Record<
        string,
        { image: string; environment?: Record<string, string | null>; deploy: { replicas: number } }
      >;
    };
    this.services.clear();
    for (const [name, { image, environment, deploy }] of Object.entries(services)) {
      const env = Object.entries(environment ?? {}).flatMap(([key, text]): [string, string][] => {
        const value =
          text === null
            ? values.get(key)
            : text.replaceAll(/\$\{(\w+)\}/g, (_, variable) => values.get(variable) ?? "");
        return value === undefined ? [] : [[key, value]];
      });
      const { replicas } = deploy;
      this.services.set(name, {
        image,
        env: Object.fromEntries(env),
        replicas: `${replicas}/${replicas}`,
      });
    }
  }
}
