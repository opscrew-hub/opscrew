/** The kernel settings of a whole server that OpsCrew tunes, and its rule for each (feature 106). */
import { z } from "zod";

export interface HostSetting {
  readonly rule: "at least" | "exactly";
  /** For `exactly`: the kernel's and distributions' usual values, which OpsCrew may replace. */
  readonly from?: readonly string[];
  /** Under `/sys`, which no file in `/etc/sysctl.d` keeps after a restart. */
  readonly sys?: true;
}

/** The settings of a whole server OpsCrew tunes, in the order they are applied. */
export const HOST_TUNING = {
  "vm.overcommit_memory": { rule: "exactly", from: ["0"] },
  "vm.swappiness": { rule: "exactly", from: ["60"] },
  "transparent-hugepages": { rule: "exactly", from: ["always"], sys: true },
  "net.core.rmem_max": { rule: "at least" },
  "net.core.wmem_max": { rule: "at least" },
  "net.core.netdev_max_backlog": { rule: "at least" },
  "net.core.somaxconn": { rule: "at least" },
  "net.ipv4.tcp_max_syn_backlog": { rule: "at least" },
  "net.netfilter.nf_conntrack_max": { rule: "at least" },
  "net.core.default_qdisc": { rule: "exactly", from: ["fq_codel", "pfifo_fast"] },
  "net.ipv4.tcp_congestion_control": { rule: "exactly", from: ["cubic", "reno"] },
  "cpu-governor": {
    rule: "exactly",
    from: ["powersave", "ondemand", "conservative", "schedutil"],
    sys: true,
  },
} as const satisfies Record<string, HostSetting>;

export type HostTuningKey = keyof typeof HOST_TUNING;
export const HOST_TUNING_KEYS = Object.keys(HOST_TUNING) as HostTuningKey[];
export const isHostTuningKey = (key: string): key is HostTuningKey =>
  Object.hasOwn(HOST_TUNING, key);

/** A value: one lower-case word or number. */
export const TUNING_VALUE = /^[a-z0-9_]{1,32}$/;

/** What an app asks for on a server (`DesiredHost.tuning`), by setting. */
export const DesiredTuningSchema = z.partialRecord(
  z.enum(HOST_TUNING_KEYS as [HostTuningKey, ...HostTuningKey[]]),
  z.string().regex(TUNING_VALUE),
);
export type DesiredTuning = z.infer<typeof DesiredTuningSchema>;
