import type { RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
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

/**
 * The manager of the user's own Docker Swarm, with no stack on it: it answers OpsCrew's reads and
 * keeps what each script got on its input. `access` is how it answers whether it can read the image.
 */
export class FakeSwarmManager {
  access = "ok";
  readonly calls: { command: string; input: string }[] = [];
  readonly remote: RemoteExec = {
    host: OWN_IPV4,
    run: async (command, options) => {
      this.calls.push({ command, input: String(options?.input ?? "") });
      return { exitCode: 0, stdout: this.#answer(command), stderr: "", timedOut: false };
    },
  };

  /** What each script whose name is `name` got on its input. */
  inputs(name: string): string[] {
    return this.calls.filter(({ command }) => command.includes(name)).map(({ input }) => input);
  }

  #answer(command: string): string {
    if (command.includes("swarm-image-access")) return `${this.access}\n`;
    if (command.includes("id -u")) return "0\n";
    if (!command.includes("swarm-inspect")) return "";
    const swarm = {
      LocalNodeState: "active",
      ControlAvailable: true,
      NodeID: "a".repeat(25),
      Nodes: 1,
      Managers: 1,
      Cluster: { ID: "cluster-11111111111111111" },
    };
    return `---OPSCREW_SWARM_INFO---\n${JSON.stringify(swarm)}\n---OPSCREW_SWARM_STACKS---\n---OPSCREW_SWARM_SERVICES---\n`;
  }
}
