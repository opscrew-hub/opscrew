/** Servers with kernel settings OpsCrew tunes (feature 106), for tests: no real one is read. */
import {
  type ApplyOptions,
  type ApplyResult,
  type HostPlan,
  hostPlanHash,
  isTuningStep,
  type NetworkCounts,
  type TuningFacts,
  type TuningLook,
  type TuningLookContainer,
  tuningOutcome,
  tuningWishes,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";

/** A server where `app` asked for tuning, with a setting that only a newer OpsCrew knows. */
export const newerTuning = (app: string): TuningFacts => ({
  ...freshTuning({ "vm.swappiness": "10" }),
  apps: [{ app, settings: { "vm.swappiness": "10" } }],
  state: [{ key: "vm.swappiness", before: "60", set: ["10"] }],
  unknown: ["net.core.busy_poll in /etc/opscrew/tuning/state"],
});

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
    ...(facts.others === undefined ? {} : { others: facts.others }),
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
    ...(facts.unknown ?? []).map((name) => `unknown ${name}`),
    ...(facts.others ?? []).map(({ when, key, value, file }) =>
      ["other", when, key, value, file].join(" "),
    ),
    "done",
    "",
  ].join("\n");
}

/** A network in which nothing was lost. */
export const quietNetwork = (over: Partial<NetworkCounts> = {}): NetworkCounts => ({
  udpReceive: 0,
  udpSend: 0,
  listenOverflows: 0,
  sent: 5000,
  resent: 0,
  ...over,
});

/** A virtual server with nothing to tune, but for `over`. */
export function quietLook(over: Partial<TuningLook> = {}): TuningLook {
  return {
    virtualization: "kvm",
    memoryFree: 0.6,
    swappedPages: 0,
    compressedSwap: false,
    packetsDropped: 0,
    conntrack: { used: 100, max: 65_536 },
    bbr: true,
    apps: ["shop"],
    outside: [],
    host: { counts: quietNetwork() },
    containers: [],
    ...over,
  };
}

/** What the server prints for a look that finds `look`. */
export function tuningLookOutput(look: TuningLook): string {
  const network = (
    id: string,
    { counts, limits }: Pick<TuningLookContainer, "counts" | "limits">,
  ) => [
    ...(counts === undefined
      ? []
      : [
          `counts first ${id} 0 0 0 0 0 0 0`,
          `counts last ${id} ${counts.udpReceive} 0 ${counts.udpSend} 0 ${counts.listenOverflows} ${counts.sent} ${counts.resent}`,
        ]),
    ...(limits === undefined
      ? []
      : [
          `limits ${id} ${limits.somaxconn} ${limits.synBacklog} ${limits.ports.low} ${limits.ports.high} ${limits.ports.used} ${limits.longestQueue ?? 0}`,
        ]),
  ];
  return [
    ...look.containers.flatMap((container, i) => {
      const id = String(i).repeat(12);
      const {
        project = null,
        service = null,
        image,
        memoryBytes: memory,
        files,
        hugePages,
      } = container;
      return [
        `container ${JSON.stringify({ id, pid: 100 + i, project, service, image, memory })}`,
        ...network(id, container),
        ...(files === undefined ? [] : [`files ${id} ${files.used} ${files.limit}`]),
        ...(hugePages === undefined ? [] : [`thp ${id} ${hugePages ? 1 : 0}`]),
      ];
    }),
    ...network("host", look.host),
    "softnet first 0",
    `softnet last ${look.packetsDropped.toString(16)}`,
    "memory first 10000 0 0 0",
    `memory last 10000 ${Math.round(look.memoryFree * 10_000)} 0 ${look.swappedPages}`,
    ...look.outside.map((name) => `outside ${name === "mongodb" ? "mongod" : name}`),
    ...look.apps.map((name) => `app ${name}`),
    `virtualization ${look.virtualization}`,
    `conntrack ${look.conntrack === undefined ? "" : `${look.conntrack.used} ${look.conntrack.max}`}`,
    ...(look.compressedSwap ? ["compressed"] : []),
    ...(look.bbr ? ["bbr"] : []),
    "done",
    "",
  ].join("\n");
}

/**
 * What a server whose login becomes root through Docker prints for the scripts that read its
 * kernel settings and counters; none for another script.
 */
export function tuningAnswer(
  text: string,
  { facts, look = quietLook() }: { facts: TuningFacts; look?: TuningLook },
): string | undefined {
  switch (/# opscrew-host: ([a-z.-]+)/.exec(text)?.[1]) {
    case "privilege":
      return "docker\n";
    case "benchmark-image":
      return "there\n";
    case "tuning.inspect":
      return tuningOutput(facts);
    case "tuning.look":
      return tuningLookOutput(look);
    default:
      return undefined;
  }
}

/** Servers by address, whose deploy login is root through Docker, as on one OpsCrew created. */
export class FakeTunedServers {
  readonly applies: { host: string; plan: HostPlan }[] = [];
  /** `true`: the image their login becomes root in isn't there before OpsCrew brings it. */
  imageMissing = false;
  /** How often that image was removed again. */
  imagesDropped = 0;
  constructor(
    readonly servers: Record<string, TuningFacts>,
    /** Everything else the shell is asked. */
    private readonly base?: (host: string) => RemoteExec,
  ) {}

  readonly remote = (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      const text = `${command}\n${options?.input ?? ""}`;
      if (this.imageMissing && text.includes("# opscrew-host: benchmark-image")) {
        const drop = text.includes("benchmark-image-drop");
        if (drop) this.imagesDropped += 1;
        return { exitCode: 0, stdout: drop ? "gone\n" : "missing\n", stderr: "" };
      }
      const facts = this.servers[host];
      const stdout = facts === undefined ? undefined : tuningAnswer(text, { facts });
      if (stdout !== undefined) return { exitCode: 0, stdout, stderr: "" };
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
