/**
 * `plan.tuning` (feature 106, FR-10612 to FR-10616): the kernel settings and limits the user
 * accepted for a server or for one of its containers. A setting without `service` is the server's,
 * applied by provision's host plan; one with `service` is that container's alone, applied by the
 * next deploy.
 */
import { listText, orText } from "@opscrew/core";
import { z } from "zod";
import { APP_SERVER, poolerName, postgresPooler } from "./components";
import { onOneServer } from "./enums";
import { targetName } from "./placement";
import type { DeployPlan } from "./plan";

interface TuningSettingSpec {
  /** Where it can be set: on the server, in one container, or on either. */
  readonly on: readonly ("server" | "service")[];
  /** What a person calls it. */
  readonly title: string;
  /** The values OpsCrew sets, for a setting that takes words. */
  readonly words?: readonly string[];
  /** The numbers OpsCrew sets. */
  readonly range?: readonly [min: number, max: number];
}

/** Every setting OpsCrew tunes. The host's rules for them are `connector-ssh-host`'s `tuning.ts`. */
export const TUNING_SETTINGS = {
  "vm.overcommit_memory": {
    on: ["server"],
    title: "memory promised beyond what is free",
    range: [1, 1],
  },
  "vm.swappiness": { on: ["server"], title: "how early the server swaps", range: [1, 100] },
  "transparent-hugepages": {
    on: ["server"],
    title: "transparent huge pages",
    words: ["madvise", "never"],
  },
  "net.core.rmem_max": {
    on: ["server"],
    title: "largest receive buffer",
    range: [4096, 8_388_608],
  },
  "net.core.wmem_max": { on: ["server"], title: "largest send buffer", range: [4096, 8_388_608] },
  "net.core.netdev_max_backlog": {
    on: ["server"],
    title: "packets waiting for the CPU",
    range: [100, 8000],
  },
  "net.core.somaxconn": {
    on: ["server", "service"],
    title: "connections waiting to be accepted",
    range: [128, 65_535],
  },
  "net.ipv4.tcp_max_syn_backlog": {
    on: ["server", "service"],
    title: "connections being opened",
    range: [128, 65_535],
  },
  "net.netfilter.nf_conntrack_max": {
    on: ["server"],
    title: "connections the firewall follows",
    range: [1024, 4_194_304],
  },
  "net.ipv4.tcp_congestion_control": {
    on: ["server"],
    title: "TCP congestion control",
    words: ["bbr"],
  },
  "net.core.default_qdisc": { on: ["server"], title: "default packet scheduler", words: ["fq"] },
  "cpu-governor": { on: ["server"], title: "CPU frequency governor", words: ["performance"] },
  "net.ipv4.ip_local_port_range": {
    on: ["service"],
    title: "ports for outgoing connections",
  },
  "open-files": { on: ["service"], title: "open files", range: [1024, 1_048_576] },
} as const satisfies Record<string, TuningSettingSpec>;

export type TuningSetting = keyof typeof TUNING_SETTINGS;

const SETTING_NAMES = Object.keys(TUNING_SETTINGS) as [TuningSetting, ...TuningSetting[]];

export const TuningSettingSchema = z.enum(SETTING_NAMES);

/** One setting the user accepted (`plan.tuning[]`). */
export const TuningEntrySchema = z.strictObject({
  setting: TuningSettingSchema.describe("The kernel setting or limit."),
  value: z
    .union([
      z.int().nonnegative(),
      z.string().regex(/^[a-z0-9]+( [0-9]+)?$/, { message: "must be a number, a word or a range" }),
    ])
    .describe(
      'Its value: a number, a word such as "madvise", or a port range such as "15000 64999".',
    ),
  server: z
    .string()
    .optional()
    .describe(
      "The server it is set on: an extra server's name; absent for the app's own (\"app\").",
    ),
  service: z
    .string()
    .optional()
    .describe("The one container it is set for, instead of the whole server."),
});
export type TuningEntry = z.output<typeof TuningEntrySchema>;

/** The most settings a plan can hold: every one on every server and service of a large app. */
export const TuningSchema = z.array(TuningEntrySchema).min(1).max(200);

/** The value as the kernel and Compose write it. */
export function tuningValue(entry: Pick<TuningEntry, "value">): string {
  return String(entry.value);
}

/** The host-wide settings of `server`, by name. */
export function hostTuning(
  plan: Pick<DeployPlan, "tuning">,
  server: string = APP_SERVER,
): Partial<Record<TuningSetting, string>> {
  return Object.fromEntries(
    (plan.tuning ?? [])
      .filter((entry) => entry.service === undefined && (entry.server ?? APP_SERVER) === server)
      .map((entry) => [entry.setting, tuningValue(entry)]),
  );
}

/** The settings of the one container `service`, by name. */
export function serviceTuning(
  plan: Pick<DeployPlan, "tuning">,
  service: string,
): Partial<Record<TuningSetting, string>> {
  return Object.fromEntries(
    (plan.tuning ?? [])
      .filter((entry) => entry.service === service)
      .map((entry) => [entry.setting, tuningValue(entry)]),
  );
}

/** The servers of the app with a setting of their own. */
export function tunedServers(plan: Pick<DeployPlan, "tuning">): string[] {
  const names = (plan.tuning ?? [])
    .filter((entry) => entry.service === undefined)
    .map((entry) => entry.server ?? APP_SERVER);
  return [...new Set(names)].sort();
}

/** The parts of a plan these rules read, before its defaults or after. */
type TunedPlan = Pick<DeployPlan, "tuning" | "services" | "processes"> & {
  target: { provider: string; swarm?: true | undefined };
  servers?: readonly { name: string }[] | undefined;
  environment?: { previews?: unknown } | undefined;
  gameServer?: { runtime?: string | undefined } | undefined;
  mailServer?: unknown;
};

/** The containers of the app a setting can be given to. */
export function tunableServices(plan: TunedPlan): string[] {
  // A LinuxGSM game and mailcow are no container of OpsCrew's.
  const container = plan.gameServer?.runtime !== "linuxgsm" && plan.mailServer === undefined;
  return [
    ...(container ? ["app"] : []),
    ...plan.processes.workers.filter((worker) => worker.enabled).map((worker) => worker.name),
    ...plan.services.flatMap((service) => [
      service.name,
      ...(postgresPooler(service) ? [poolerName(service)] : []),
    ]),
  ];
}

/** Why `value` can't be `setting`'s, or undefined. */
function valueIssue(setting: TuningSetting, value: TuningEntry["value"]): string | undefined {
  const spec: TuningSettingSpec = TUNING_SETTINGS[setting];
  if (setting === "net.ipv4.ip_local_port_range") {
    const match = /^(\d{4,5}) (\d{4,5})$/.exec(String(value));
    const [low, high] = [Number(match?.[1]), Number(match?.[2])];
    return low >= 1024 && high <= 65_535 && low < high
      ? undefined
      : 'must be two ports from 1024 to 65535, the lower first, such as "15000 64999"';
  }
  if (spec.words !== undefined) {
    return spec.words.includes(String(value)) ? undefined : `must be ${orText([...spec.words])}`;
  }
  const [min, max] = spec.range ?? [0, Number.MAX_SAFE_INTEGER];
  const number = typeof value === "number" ? value : Number.NaN;
  if (number >= min && number <= max) return undefined;
  return min === max ? `must be ${min}` : `must be a whole number from ${min} to ${max}`;
}

/** What is wrong with `plan.tuning`, each with its path in the plan. */
export function tuningIssues(plan: TunedPlan): { path: (string | number)[]; message: string }[] {
  const { tuning } = plan;
  if (tuning === undefined) return [];
  const { provider, swarm } = plan.target;
  if (!onOneServer(provider) || swarm === true) {
    const where =
      provider === "localhost"
        ? "on this computer"
        : swarm === true && provider === "own"
          ? "with your own Docker Swarm"
          : `with ${targetName(provider)}`;
    return [
      {
        path: ["tuning"],
        message: `is refused ${where}: OpsCrew changes kernel settings only on a server it created or one you gave it that runs the app in Docker Compose; remove tuning`,
      },
    ];
  }
  if (plan.environment?.previews !== undefined) {
    return [
      {
        path: ["tuning"],
        message:
          "is refused for a preview environment: its apps come and go on a shared server; put the settings in the plan of an app that stays there, or remove tuning",
      },
    ];
  }
  const issues: { path: (string | number)[]; message: string }[] = [];
  const servers = [APP_SERVER, ...(plan.servers ?? []).map((server) => server.name)];
  const services = tunableServices(plan);
  const seen = new Set<string>();
  for (const [i, entry] of tuning.entries()) {
    const spec: TuningSettingSpec = TUNING_SETTINGS[entry.setting];
    const issue = (field: keyof TuningEntry, message: string) =>
      issues.push({ path: ["tuning", i, field], message });
    const wrong = valueIssue(entry.setting, entry.value);
    if (wrong !== undefined) issue("value", `${wrong} for ${entry.setting}`);
    if (entry.service !== undefined) {
      if (entry.server !== undefined) {
        issue("server", "can't be together with service: a container's setting goes where it runs");
      }
      if (!spec.on.includes("service")) {
        issue("service", `can't be set for ${entry.setting}: it is the whole server's`);
      } else if (!services.includes(entry.service)) {
        issue(
          "service",
          services.length === 0
            ? "names no container of this app: it runs in none"
            : `must be a container of this app: ${listText(services)}`,
        );
      }
    } else if (!spec.on.includes("server")) {
      issue("service", `is needed for ${entry.setting}: it is set for one container`);
    } else if (!servers.includes(entry.server ?? APP_SERVER)) {
      issue("server", `must be a server of this app: ${listText(servers)}`);
    }
    const key = `${entry.setting} ${entry.service === undefined ? `server ${entry.server ?? APP_SERVER}` : `service ${entry.service}`}`;
    if (seen.has(key)) issue("setting", `repeats ${entry.setting} for the same place`);
    seen.add(key);
  }
  return issues;
}

/**
 * `tuning` as it still fits `plan`, whose target, servers or containers changed: `kept`, and
 * `dropped`, whose server or container is gone. A wrong value stays, for the plan's own error.
 */
export function tuningThatFits(
  plan: TunedPlan,
  tuning: readonly TuningEntry[] | undefined,
): { kept?: TuningEntry[]; dropped: TuningEntry[] } {
  const fits = (entry: TuningEntry) =>
    tuningIssues({ ...plan, tuning: [entry] }).every(({ path }) => path[2] === "value");
  const kept = (tuning ?? []).filter(fits);
  return {
    ...(kept.length === 0 ? {} : { kept }),
    dropped: (tuning ?? []).filter((entry) => !fits(entry)),
  };
}

/** `vm.swappiness on server app`, for a sentence. */
export function tuningPlace(entry: TuningEntry): string {
  return entry.service === undefined
    ? `${entry.setting} on server ${entry.server ?? APP_SERVER}`
    : `${entry.setting} of ${entry.service}`;
}
