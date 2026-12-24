import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { poolDropInPath } from "@opscrew/connector-ssh-host";
import type {
  CommandResult,
  PoolListing,
  PoolProbeResult,
  PoolResource,
  RemoteExec,
  ServerPoolApi,
} from "@opscrew/contracts";
import type { ProjectPaths } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { recordServerAddress } from "../shared";
import type { PoolRecord } from "../shared/pool-record";

/** The record of the pool `withCreatedCopies` gives a plan (100, T10021). */
export const POOL_RECORD: PoolRecord = {
  version: 1,
  app: "shop",
  environment: "prod",
  provider: "hetzner",
  location: "nbg1",
  servers: [
    { name: "web-9", serverType: "cx23", hourlyPrice: { amount: 0.01, currency: "EUR" } },
    { name: "job-9", serverType: "cx33", hourlyPrice: { amount: 0.02, currency: "EUR" } },
  ],
};

/** {@link POOL_RECORD} for the servers of `plan`'s app. */
export function poolRecordFor(plan: Pick<DeployPlan, "app" | "environment">): PoolRecord {
  return { ...POOL_RECORD, app: plan.app.name, environment: plan.environment?.name ?? "prod" };
}

/** A created server with its address, as a provider lists them. */
export function createdServer(name: string, id: number): PoolResource[] {
  return [
    {
      kind: "server",
      id: `${id}`,
      name,
      serverType: "cx23",
      location: "nbg1",
      createdAt: "2026-12-23T10:00:00.000Z",
      ready: true,
    },
    { kind: "address", id: `${id + 1}`, name },
  ];
}

/** A provider with `resources`; what `keeps` names is still there after its delete. */
export class FakeServerPool implements ServerPoolApi {
  readonly deleted: string[] = [];
  readonly keeps = new Set<string>();
  lists = 0;
  /** What the provider says of the credential. */
  probed: PoolProbeResult = { ok: true };
  /** Runs before each list, given how many there were: it may change `resources` or throw. */
  onList: (count: number) => void = () => undefined;

  constructor(public resources: readonly PoolResource[]) {}

  async list(): Promise<PoolListing> {
    this.onList(this.lists);
    this.lists += 1;
    return { resources: this.resources };
  }

  async delete(name: string): Promise<readonly PoolResource[]> {
    this.deleted.push(name);
    this.resources = this.resources.filter((r) => r.name !== name || this.keeps.has(r.id));
    return this.resources.filter((r) => r.name === name);
  }

  async create(): Promise<never> {
    throw new Error("a deletion never creates");
  }

  async hourlyPrice(): Promise<undefined> {
    return undefined;
  }

  async probe(): Promise<PoolProbeResult> {
    return this.probed;
  }
}

/** `app` as this computer has it on record, answering every command with `result`. */
export async function recordedApp(
  paths: ProjectPaths,
  result: Partial<CommandResult>,
): Promise<{ commands: string[]; remote: (host: string) => RemoteExec }> {
  const commands: string[] = [];
  await mkdir(dirname(paths.files.deployKey), { recursive: true });
  await writeFile(paths.files.deployKey, "a placeholder for the deploy key\n");
  await recordServerAddress(paths, { ipv4: "203.0.113.10" });
  return {
    commands,
    remote: (host) => ({
      host,
      run: async (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: "", stderr: "", ...result };
      },
    }),
  };
}

/**
 * `app` with the program that made `pool`'s servers. It answers the scripts of the real host
 * adapter: the removal deletes at the provider what `pool` doesn't keep, and takes the program and
 * the token away only when nothing is left, as the script does (tested with the script in ssh-host).
 */
export function appWithProgram(pool: FakeServerPool, events: string[] = []) {
  /** `rotation`: a credential rotation that stopped part-way holds the app. */
  const app = { program: true, token: true, rotation: false, scripts: [] as string[] };
  const answer = (name: string): Partial<CommandResult> => {
    if (name === "privilege") return { stdout: "docker\n" };
    if (name === "autoscale.inspect" && app.program) {
      const lines = [
        `pool ${poolDropInPath("shop")} 644 root ${"a".repeat(64)}`,
        "pool-token shop",
        "pool-recipe shop hetzner nbg1 web-9 job-9",
      ];
      return { stdout: `${lines.join("\n")}\n` };
    }
    if (name === "pool.remove.check") {
      return { stdout: app.program ? "state=change\n" : "state=in-place\n" };
    }
    if (name !== "pool.remove.apply") return {};
    pool.resources = pool.resources.filter((resource) => pool.keeps.has(resource.id));
    const left = [...new Set(pool.resources.map((resource) => resource.name))];
    if (left.length > 0) {
      events.push("pool: something is left");
      return {
        exitCode: 1,
        stderr: `The servers on demand aren't all gone: ${left.join(", ")}. Their program and credential stay on app, and it goes on deleting them every minute. The provider said no.\n`,
      };
    }
    events.push("pool: empty");
    app.program = false;
    app.token = false;
    return {};
  };
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      const done = { exitCode: 0, stdout: "", stderr: "" };
      if (command.includes("echo pool_program:")) {
        const lines = app.program
          ? ["pool_program:yes", "pool_token:unknown"]
          : ["pool_program:no", "pool_gone:yes"];
        if (app.rotation) lines.push("pool_held:rotation");
        return { ...done, stdout: `${lines.join("\n")}\n` };
      }
      const script = /# opscrew-host: ([a-z.-]+)/.exec(`${command}\n${options?.input ?? ""}`);
      const name = script?.[1] ?? "";
      if (name !== "") app.scripts.push(name);
      return { ...done, ...answer(name) };
    },
  });
  return { app, remote };
}

/** What `app` answers without the program, made anew. */
export const NO_PROGRAM: Partial<CommandResult> = { stdout: "pool_program:no\n" };

/** What `ssh` gives for a server that is gone. */
export const NO_ANSWER: Partial<CommandResult> = {
  exitCode: 255,
  stderr: "ssh: connect to host 203.0.113.10 port 22: Connection timed out",
};
