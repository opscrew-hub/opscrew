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

/** The id of the one task the fake manager has for the service `name`. */
const taskId = (name: string) => name.replaceAll(/[^a-z0-9]/g, "0").padEnd(25, "0");

/** What the fake manager runs for one service of the stack. */
export interface FakeSwarmService {
  image: string;
  /** Its environment with the values the deploy was given. */
  env: Record<string, string>;
  replicas: string;
  /** Swarm's `UpdateStatus.State`; undefined as after a create. */
  update?: string;
  /** The Docker volumes it writes to. */
  writes?: string[];
  /** The names of its own labels. */
  labels?: string[];
  /** For a service that runs once: how its task ended. */
  ended?: { state: string; exit: number; error?: string };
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
  /**
   * How the task of a service that runs once ends, by its name: `complete` unless a test says
   * otherwise; `running` for one that never ends.
   */
  readonly ends = new Map<string, { state: string; exit: number; error?: string }>();
  /** The services whose container ends and starts again all the time: another task at each look. */
  readonly restarting = new Set<string>();
  #looks = 0;
  /** What `docker service logs` answers for the task of a service, by the service's name. */
  readonly output = new Map<string, string>();
  /** Simulated Own Swarm autoscaler state on the fake manager. */
  autoscale: {
    hasDropIn: boolean;
    hasTimer: boolean;
    hasHelper: boolean;
    installedRecipeSha256?: string;
    installedGateSha256?: string;
  } = { hasDropIn: false, hasTimer: false, hasHelper: false };
  /** True while the timers of the scheduled snapshots and restore drills are on the manager. */
  schedule = false;
  /** Extra stack names reported alongside the app stack (e.g. previews or runners). */
  extraStacks: { name: string; services: number }[] = [];
  /**
   * Called with the name of each stack file that was deployed, for what happens on the Swarm right
   * then; an answer is an error the deploy ends with all the same.
   */
  onDeploy: ((file: string) => string | undefined) | undefined;
  readonly remote: RemoteExec = {
    host: OWN_IPV4,
    run: async (command, options) => {
      const input = String(options?.input ?? "");
      const script = command.replaceAll("'\\''", "'");
      const refused = this.#refused(script);
      if (refused !== 0) return { exitCode: refused, stdout: "", stderr: "", timedOut: false };
      this.calls.push({ command, input });
      const stdout = this.#answer(command, input);
      const file = /^STACK_FILE='[^']*\/([^'/]+)'$/m.exec(script)?.[1] ?? "";
      const error = script.includes("swarm-deploy") ? this.onDeploy?.(file) : undefined;
      return {
        exitCode: error === undefined ? 0 : 1,
        stdout,
        stderr: error ?? "",
        timedOut: false,
      };
    },
  };

  /** The exit status of a script that finds another deploy at work (the connector's guard). */
  #refused(script: string): number {
    const param = (name: string) => new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1];
    const last = param("LAST_RUN");
    if (last === undefined) return 0;
    const all = [...this.services.values()];
    const works = all.some(
      ({ env, ended }) => env.OPSCREW_RELEASE === "run" && ended?.state === "running",
    );
    if (param("STARTED") === "false" && works) return 5;
    return Math.max(0, ...all.map(({ env }) => Number(env.OPSCREW_RUN ?? 0))) === Number(last)
      ? 0
      : 4;
  }

  /** What each script whose name is `name` got on its input. */
  inputs(name: string): string[] {
    return this.calls.filter(({ command }) => command.includes(name)).map(({ input }) => input);
  }

  #answer(command: string, input: string): string {
    const script = command.replaceAll("'\\''", "'");
    const param = (name: string) => new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1] ?? "";
    const stack = "opscrew-shop";
    if (script.includes("---SWARM---")) {
      return [
        "---SWARM---",
        `active true cluster-11111111111111111 ${"a".repeat(25)}`,
        "---FILES---",
        `RECIPE_SHA=${this.autoscale.installedRecipeSha256 ?? ""}`,
        `GATE_SHA=${this.autoscale.installedGateSha256 ?? ""}`,
        `DROPIN=${this.autoscale.hasDropIn ? "1" : "0"}`,
        `TIMER=${this.autoscale.hasTimer ? "1" : "0"}`,
        `HELPER=${this.autoscale.hasHelper ? "1" : "0"}`,
      ].join("\n");
    }
    if (script.includes("systemctl enable --now 'opscrew-swarm-autoscale@")) {
      this.autoscale.hasDropIn = true;
      this.autoscale.hasTimer = true;
      this.autoscale.hasHelper = true;
      const dropInText = Buffer.from(
        /printf '%s' '([^']+)' \| base64 -d \| sudo tee '\/etc\/systemd\/system\/opscrew-swarm-autoscale@/.exec(
          script,
        )?.[1] ?? "",
        "base64",
      ).toString("utf8");
      const shaMatch = /OPSCREW_RECIPE_SHA256=([0-9a-f]{64})/.exec(dropInText);
      const gateShaMatch = /OPSCREW_GATE_SHA256=([0-9a-f]{64})/.exec(dropInText);
      if (shaMatch?.[1]) this.autoscale.installedRecipeSha256 = shaMatch[1];
      if (gateShaMatch?.[1]) this.autoscale.installedGateSha256 = gateShaMatch[1];
      return "";
    }
    if (script.includes("systemctl disable --now 'opscrew-swarm-autoscale@")) {
      this.autoscale = { hasDropIn: false, hasTimer: false, hasHelper: false };
      return "";
    }
    if (script.includes('echo "HAS_SNAPSHOT=1"')) {
      const there = this.schedule ? "1" : "0";
      return `HAS_SNAPSHOT=${there}\nHAS_DRILL=${there}\n`;
    }
    if (script.includes("systemctl disable --now 'opscrew-swarm-snapshot-")) {
      this.schedule = false;
      return "";
    }
    if (script.includes("swarm-replicas")) {
      return [...this.services]
        .map(([name, { replicas }]) => `${stack}_${name} ${replicas.split("/")[1] ?? "1"}`)
        .join("\n");
    }
    if (script.includes("swarm-image-access")) return `${this.access}\n`;
    if (script.includes("id -u")) return "0\n";
    if (script.includes("swarm-write-file")) this.files.set(param("FILE"), input);
    if (script.includes("swarm-deploy")) {
      this.#deploy(param("STACK_FILE"), input, script.includes("--prune"));
    }
    const logs = /^docker service logs --raw --tail \d+ (\w+) /.exec(script)?.[1];
    if (logs !== undefined) {
      const name = [...this.services.keys()].find((one) => taskId(one) === logs) ?? "";
      return this.output.get(name) ?? "";
    }
    if (script.includes("swarm-state")) return this.#state(stack);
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
    if (script.includes("swarm-uses")) {
      return [...this.services]
        .map(([name, { image, replicas, writes = [], labels = [] }]) =>
          JSON.stringify({
            name: `${stack}_${name}`,
            image,
            replicas: Number(replicas.split("/")[1]),
            writes: writes.map((volume) => `${stack}_${volume} `).join(""),
            labels: ["com.docker.stack.namespace", ...labels].map((label) => `${label} `).join(""),
          }),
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
      ...this.extraStacks.map((s) => JSON.stringify({ Name: s.name, Services: s.services })),
      "---OPSCREW_SWARM_SERVICES---",
      ...[...this.services].map(([name, { replicas }]) =>
        JSON.stringify({ ID: name, Name: `${stack}_${name}`, Replicas: replicas, Ports: "" }),
      ),
      "",
    ].join("\n");
  }

  /** Each service with its running tasks of its present settings. */
  #state(stack: string): string {
    this.#looks += 1;
    const lines = [...this.services].flatMap(([name, { env, update, ended, replicas }]) => {
      const desired = Number(replicas.split("/")[1]);
      const taskCount = Math.max(1, Number.isFinite(desired) ? desired : 1);
      const tasks = Array.from({ length: taskCount }, (_, i) => [
        `task ${JSON.stringify({
          id: taskId(
            this.restarting.has(name)
              ? `${name}${this.#looks}${i}`
              : i === 0
                ? name
                : `${name}${i}`,
          ),
          state: ended?.state ?? "running",
          exit: ended === undefined || ended.state === "running" ? null : ended.exit,
          error: ended?.error ?? "",
        })}`,
        "made now",
      ]).flat();
      return [
        `service ${JSON.stringify({
          name: `${stack}_${name}`,
          replicas: desired,
          update: update ?? "",
          run: env.OPSCREW_RUN ?? "",
          release: env.OPSCREW_RELEASE ?? "",
        })}`,
        "spec now",
        ...tasks,
      ];
    });
    return [...lines, "end"].join("\n");
  }

  /** `docker stack deploy` of the file `path` with the values on `input`. */
  #deploy(path: string, input: string, prune: boolean): void {
    const values = new Map(
      input
        .split("\n")
        .filter((line) => line.includes("\t"))
        .map((line): [string, string] => {
          const [name = "", value = ""] = line.split("\t");
          return [name, Buffer.from(value, "base64").toString("utf8")];
        }),
    );
    const { services } = parse(this.files.get(path) ?? "") as {
      services: Record<
        string,
        {
          image: string;
          environment?: Record<string, string | null>;
          volumes?: (string | object)[];
          deploy: {
            replicas: number | string;
            restart_policy: { condition: string };
            labels?: Record<string, string>;
          };
        }
      >;
    };
    if (prune) this.services.clear();
    for (const [name, { image, environment, volumes = [], deploy }] of Object.entries(services)) {
      const env = Object.entries(environment ?? {}).flatMap(([key, text]): [string, string][] => {
        const value =
          text === null
            ? values.get(key)
            : text.replaceAll(/\$\{(\w+)\}/g, (_, variable) => values.get(variable) ?? "");
        return value === undefined ? [] : [[key, value]];
      });
      const { replicas: rawReplicas, restart_policy, labels = {} } = deploy;
      const replicas =
        typeof rawReplicas === "string"
          ? Number(
              rawReplicas.replaceAll(/\$\{(\w+)\}/g, (_, variable) => values.get(variable) ?? "1"),
            )
          : rawReplicas;
      const once = restart_policy.condition === "none";
      const idle = Object.fromEntries(env).OPSCREW_RELEASE === "skip";
      const complete = { state: "complete", exit: 0 };
      this.services.set(name, {
        image,
        env: Object.fromEntries(env),
        replicas: `${once ? 0 : replicas}/${replicas}`,
        writes: volumes.flatMap(
          (mount) => /^(vol_[^:]+):(?!.*:ro$)/.exec(String(mount))?.[1] ?? [],
        ),
        labels: Object.keys(labels),
        ...(once ? { ended: idle ? complete : (this.ends.get(name) ?? complete) } : {}),
      });
    }
  }
}
