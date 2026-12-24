/** Servers with kernel settings OpsCrew tunes (feature 106), for tests: no real one is read. */
import {
  type ApplyOptions,
  type ApplyResult,
  type HostPlan,
  hostPlanHash,
  isTuningStep,
  type TuningFacts,
  tuningOutcome,
  tuningWishes,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";

/** The settings of a new Ubuntu server, before OpsCrew. */
export function freshTuning(live: Record<string, string> = {}): TuningFacts {
  return {
    live: {
      "vm.overcommit_memory": "0",
      "vm.swappiness": "60",
      "transparent-hugepages": "always",
      "net.core.rmem_max": "212992",
      "net.core.wmem_max": "212992",
      "net.core.netdev_max_backlog": "1000",
      "net.core.somaxconn": "4096",
      "net.ipv4.tcp_max_syn_backlog": "512",
      "net.core.default_qdisc": "fq_codel",
      "net.ipv4.tcp_congestion_control": "cubic",
      ...live,
    },
    apps: [],
    state: [],
    files: { sysctl: null, modules: null, unit: null },
    enabled: false,
  };
}

/** The settings once `plan`'s tuning step ran, by the rules the plan itself is made with. */
export function tunedFacts(facts: TuningFacts, plan: HostPlan): TuningFacts {
  const step = plan.steps.find((item) => isTuningStep(item) && item.state === "change");
  if (step === undefined) return facts;
  const app = step.params.app === "" ? null : String(step.params.app);
  const desired = tuningWishes(step);
  const { changes, texts } = tuningOutcome(facts, app, desired);
  const live = { ...facts.live };
  for (const { key, outcome, want, before } of changes) {
    const value = outcome === "set" ? want : outcome === "back" ? before : undefined;
    if (value !== undefined && live[key] !== undefined) live[key] = value;
  }
  const hash = (text: string | null) => (text === null ? null : sha256Hex(text));
  return {
    live,
    apps: [
      ...(app === null ? [] : facts.apps.filter((entry) => entry.app !== app)),
      ...(app === null || desired === undefined ? [] : [{ app, settings: { ...desired } }]),
    ],
    state: texts.state
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [key = "", before = "", set = ""] = line.split(" ");
        return { key, before, set: set.split(",") };
      }),
    files: { sysctl: hash(texts.sysctl), modules: hash(texts.modules), unit: hash(texts.unit) },
    enabled: texts.unit !== null,
  };
}

/** What the server prints for the read of `facts`. */
function tuningOutput(facts: TuningFacts): string {
  const files = Object.entries(facts.files).filter(([, hash]) => hash !== null);
  return [
    ...Object.entries(facts.live).map(([key, value]) => `live ${key} ${value}`),
    ...facts.apps.flatMap(({ app, settings }) =>
      Object.entries(settings).map(([key, value]) => `app ${app} ${key} ${value}`),
    ),
    ...facts.state.map(({ key, before, set }) => `state ${key} ${before} ${set.join(",")}`),
    ...files.map(([name, hash]) => `file ${name} ${hash}`),
    ...(facts.enabled ? ["enabled"] : []),
    "done",
    "",
  ].join("\n");
}

/** Servers by address, whose deploy login is root through Docker, as on one OpsCrew created. */
export class FakeTunedServers {
  readonly applies: { host: string; plan: HostPlan }[] = [];
  constructor(
    readonly servers: Record<string, TuningFacts>,
    /** Everything else the shell is asked. */
    private readonly base?: (host: string) => RemoteExec,
  ) {}

  readonly remote = (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      const text = `${command}\n${options?.input ?? ""}`;
      const facts = this.servers[host];
      if (facts !== undefined && text.includes("# opscrew-host: privilege")) {
        return { exitCode: 0, stdout: "docker\n", stderr: "" };
      }
      if (facts !== undefined && text.includes("# opscrew-host: tuning.inspect")) {
        return { exitCode: 0, stdout: tuningOutput(facts), stderr: "" };
      }
      if (this.base !== undefined) return this.base(host).run(command, options);
      return { exitCode: 255, stdout: "", stderr: "ssh: connect timed out" };
    },
  });

  readonly apply = async (
    remote: RemoteExec,
    plan: HostPlan,
    options: ApplyOptions,
  ): Promise<ApplyResult> => {
    if (options.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
    this.applies.push({ host: remote.host, plan });
    const facts = this.servers[remote.host];
    if (facts !== undefined) this.servers[remote.host] = tunedFacts(facts, plan);
    const changed = plan.steps.filter((step) => step.state === "change").map((step) => step.id);
    return { applied: changed, skipped: [] };
  };
}
