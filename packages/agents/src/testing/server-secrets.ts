/**
 * A server that keeps an app's deploy secrets in memory (`environment.secrets: server`, feature 122),
 * as `readDeploySecrets` reads it and the `deploy-secrets` step of a host plan writes it.
 */
import type { ApplyOptions, HostPlan } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { exists, writeFileAtomic } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  approveServerSecrets,
  type ServerSecretsResult,
  type ServerSecretsServices,
  type ServerSecretsWrite,
} from "../provision/server-secrets";
import { ensureDeployKey, recordServerAddress } from "../shared";
import { keepStoreVersion } from "../shared/secret-dates";
import { SERVER_IPV4 } from "./deploy";

/** The version id of the set that is there at first. */
export const FIRST_STORE_VERSION = "a".repeat(16);

/** `plan` with its deploy secrets on the app's own server. */
export function withServerSecrets(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    environment: {
      deploySource: { from: "main" },
      ...plan.environment,
      runner: "server",
      secrets: "server",
    },
  });
}

/** Writes the store at once: `approveServerSecrets`, then its first write. */
export async function storeServerSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  write: Omit<ServerSecretsWrite, "afterwards">,
): Promise<ServerSecretsResult> {
  return (await approveServerSecrets(deps, plan, write)).first.write();
}

export class FakeSecretStore {
  version = FIRST_STORE_VERSION;
  /** The version the last deploy that worked read: of a set that is there at first, its own. */
  used: string | undefined;
  damaged = false;
  /** A cut-off write left another set's folder. */
  left = false;
  /** Called before each write. */
  onApply: () => void = () => {};
  readonly commands: string[] = [];
  readonly applied: { plan: HostPlan; sent: Readonly<Record<string, string>> }[] = [];
  #seed = 0;

  constructor(
    public secrets?: Record<string, string>,
    /** Every other command on the server. */
    private readonly otherwise?: RemoteExec,
  ) {
    if (secrets !== undefined) this.used = FIRST_STORE_VERSION;
  }

  /**
   * This computer's access to the server, and its record that it wrote the set there last. With a set
   * there at first, the Git host has no copy any more unless the test has recorded one.
   */
  async reach(deps: PhaseDeps, options: { byOther?: true } = {}): Promise<void> {
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    if (this.secrets === undefined) return;
    const record = deps.paths.files.deploySecrets;
    if (!(await exists(record))) {
      await writeFileAtomic(record, JSON.stringify({ repo: "acme/shop", names: [] }));
    }
    if (options.byOther === true) return;
    await keepStoreVersion(deps.paths, {
      version: this.version,
      updatedAt: "2026-12-01T10:00:00Z",
    });
  }

  readonly remote = (): RemoteExec =>
    ({
      run: async (command: string, options: { input?: string } = {}) => {
        this.commands.push(command);
        if (!command.includes("state=whole")) {
          if (this.otherwise !== undefined) return this.otherwise.run(command, options);
          throw new Error(`The store doesn't answer: ${command.slice(0, 80)}`);
        }
        return {
          exitCode: 0,
          stdout: `${this.#look(options.input ?? "").join("\n")}\n`,
          stderr: "",
        };
      },
    }) as unknown as RemoteExec;

  #look(input: string): string[] {
    const used = this.used === undefined ? [] : [`used=${this.used}`];
    if (this.damaged) return [...used, "state=damaged"];
    const { secrets } = this;
    const left = this.left ? ["left=yes"] : [];
    if (secrets === undefined) return [...used, "state=none", ...left];
    const given = Object.fromEntries(
      input
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" ")),
    );
    const names = Object.keys(secrets);
    return [
      ...used,
      "state=whole",
      ...left,
      `version=${this.version}`,
      ...names.map((name) => `name=${name}`),
      ...names
        .filter((name) => given[name] === Buffer.from(secrets[name] ?? "").toString("base64"))
        .map((name) => `same=${name}`),
    ];
  }

  readonly apply = async (_remote: RemoteExec, plan: HostPlan, options: ApplyOptions) => {
    const params = plan.steps[0]?.params as { version: string; keep: string };
    const sent = options.secrets?.deploySecrets ?? {};
    this.onApply();
    this.applied.push({ plan, sent });
    this.left = false;
    if (params.version === "") {
      this.secrets = undefined;
      this.used = undefined;
    } else {
      const before = this.secrets ?? {};
      const kept = params.keep.split(" ").filter(Boolean);
      this.secrets = {
        ...Object.fromEntries(kept.map((name) => [name, before[name] ?? ""])),
        ...sent,
      };
      this.version = params.version;
    }
    return { applied: ["deploy-secrets" as const], skipped: [], stillRegistered: [], notes: [] };
  };

  /** What a command gets to reach it. */
  get services(): ServerSecretsServices {
    return {
      remote: this.remote,
      host: {
        apply: this.apply,
        inspect: async () => {
          throw new Error("The store needs no inspection.");
        },
      },
      randomBytes: (size) => new Uint8Array(size).fill(++this.#seed),
    };
  }
}
