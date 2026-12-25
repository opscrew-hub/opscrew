/**
 * Advise's rules on what the scaling controllers and a canary left on the app's server (feature
 * 100, T10010): autoscaling at its most copies, never used or refusing for long, and a canary that
 * nobody promoted or aborted. Read-only.
 */
import { plural } from "@opscrew/core";
import { createsServers } from "@opscrew/iac-templates";
import { APP_SERVER, canaryEnabled } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import {
  type AutoscalerReading,
  type Basis,
  type Proposal,
  type ProposalPrice,
  type Readings,
  type Reason,
  THRESHOLDS,
} from "../types";
import { type CopyGroup, copyGroups, oneMoreServer } from "./copies";
import { PLAN, withoutStop } from "./shared";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** One process autoscaling starts and stops copies of, with its policy and state in one shape. */
interface Scaled {
  group: CopyGroup;
  /** Where its policy is in the plan. */
  where: string;
  /** The copies that run, the one on `app` included; undefined when its state doesn't say. */
  running: number | undefined;
  most: number;
  /** What starts a copy: `cpu_percent above 70`. */
  triggers: string;
  /** False when its recipe never lets it stop a copy. */
  stops: boolean;
  lastScaleAt?: string;
}

/** Each process the plan's autoscaling scales, as the autoscaler's state has it. */
function scaledProcesses({ plan }: Readings, { controller }: AutoscalerReading): Scaled[] {
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  return copyGroups(plan).flatMap((group): Scaled[] => {
    if (group.process === APP_SERVER) {
      if (autoscale === undefined) return [];
      const active = controller?.activeCopies;
      return [
        {
          group,
          where: "scaling.autoscale",
          running: active === undefined ? undefined : 1 + active.length,
          most: autoscale.maxCopies,
          triggers: autoscale.triggers
            .map((t) => `${t.metric} above ${t.scaleOutAbove}`)
            .join(" or "),
          stops: autoscale.allowScaleInRemoval,
          ...(controller?.lastScaleAt === undefined ? {} : { lastScaleAt: controller.lastScaleAt }),
        },
      ];
    }
    const policy = workerAutoscale?.workers.find((w) => w.worker === group.process);
    if (policy === undefined) return [];
    const state = controller?.workers?.find((w) => w.worker === group.process);
    return [
      {
        group,
        where: "scaling.workerAutoscale",
        // A copy whose server doesn't answer may run or not.
        running:
          state === undefined || state.silent !== undefined ? undefined : state.activeCopies.length,
        most: policy.maxCopies,
        triggers: `a backlog above ${plural(policy.backlog.scaleOutAbove, policy.backlog.unit.replace(/s$/, ""))}`,
        stops: policy.allowScaleInRemoval,
        ...(state?.lastScaleAt === undefined ? {} : { lastScaleAt: state.lastScaleAt }),
      },
    ];
  });
}

/** `<category>.app.autoscale-<what>`, or `<category>.app.worker-<name>-autoscale-<what>`. */
function idOf(
  category: "size" | "reliability",
  { process }: Pick<CopyGroup, "process">,
  what: string,
): string {
  const of = process === APP_SERVER ? "" : `worker-${process}-`;
  return `${category}.${APP_SERVER}.${of}autoscale-${what}`;
}

/** Autoscaling at its most copies, on the app's servers or at a cloud that scales it itself. */
export interface AtMostCopies {
  id: string;
  /** What the copies are of: `the app`. */
  words: string;
  most: number;
  /** Since when every copy has run, and when that was read (ISO 8601). */
  since: string;
  at: string;
  /** What starts a copy (`cpu_percent above 70`), when the plan says. */
  triggers?: string;
  /** False when its recipe never lets it stop a copy. */
  stops: boolean;
  /** What says so: `` `allowScaleInRemoval: false` in `scaling.autoscale` ``. */
  recipe: string;
  /** What one copy more needs. */
  more?: { reasons: Reason[]; price?: ProposalPrice };
  /** How to let it run more copies, and how to let it stop one. */
  raise: string;
  release: string;
}

/** The proposal for autoscaling that ran every copy it may for `autoscaleAtMostHours`. */
export function atMostProposal(input: AtMostCopies): Omit<Proposal, "server"> | undefined {
  const { words, most, since, at, stops, triggers, more } = input;
  const hours = (Date.parse(at) - Date.parse(since)) / HOUR_MS;
  if (!(hours >= THRESHOLDS.autoscaleAtMostHours)) return undefined;
  const starts = triggers === undefined ? "" : ` (it starts one at ${triggers})`;
  return {
    id: input.id,
    category: "size",
    urgency: stops ? "soon" : "when-convenient",
    title: stops
      ? `Let autoscaling run more than ${most} copies of ${words}`
      : `Let autoscaling stop copies of ${words} again`,
    reasons: [
      {
        text: `Autoscaling runs every copy of ${words} it may (${most}), and hasn't stopped one since ${formatUtc(since)}`,
        figure: `for ${plural(Math.floor(hours), "hour")}`,
        basis: { kind: "one-reading", at },
      },
      stops
        ? {
            text: `So the load never fell far enough to stop one${starts}, and when it rises further autoscaling can do no more`,
            basis: PLAN,
          }
        : {
            text: `The recipe never lets it stop a copy (${input.recipe}), so it stays at its most from the first busy moment on, and this says nothing about the load now`,
            basis: PLAN,
          },
      ...(more?.reasons ?? []),
    ],
    ...(more?.price === undefined ? {} : { price: more.price }),
    apply: { kind: "manual", text: stops ? input.raise : input.release },
  };
}

/** Autoscaling has run every copy it may for `autoscaleAtMostHours`: it can't give more room. */
function atMost(readings: Readings, reading: AutoscalerReading, scaled: Scaled): Proposal[] {
  const { group, running, most, stops, where, triggers } = scaled;
  // Without a first change, every copy has run since it was installed.
  const since = scaled.lastScaleAt ?? reading.installedAt;
  if (running === undefined || running < most || since === undefined) return [];
  const { flags, plan } = readings;
  const found = atMostProposal({
    id: idOf("size", group, "at-most"),
    words: group.words,
    most,
    since,
    at: reading.at,
    triggers,
    stops,
    recipe: `\`allowScaleInRemoval: false\` in \`${where}\``,
    ...(!createsServers(plan) && stops ? { more: oneMoreServer(readings, group) } : {}),
    raise: `Add a server for the copy, raise \`maxCopies\` and, if the price needs it, \`monthlyBudgetCap\` in \`${where}\` of opscrew/plan.yaml, then run \`opscrew design${flags}\` and \`opscrew provision${flags}\``,
    release: `Set \`allowScaleInRemoval: true\` in \`${where}\` of opscrew/plan.yaml, then run \`opscrew provision${flags}\`; if the app needs more copies than these, raise \`maxCopies\` too`,
  });
  return found === undefined ? [] : [{ ...found, server: APP_SERVER }];
}

/**
 * Autoscaling on for `autoscaleUnusedDays` with the same recipe, and it never changed a copy; not
 * while every copy runs, which is {@link atMost}'s.
 */
function neverScaled(readings: Readings, reading: AutoscalerReading, scaled: Scaled): Proposal[] {
  const { group, running, most, lastScaleAt, where, triggers } = scaled;
  const { installedAt } = reading;
  if (running === undefined || running >= most) return [];
  if (lastScaleAt !== undefined || installedAt === undefined) return [];
  const days = (Date.parse(reading.at) - Date.parse(installedAt)) / DAY_MS;
  if (days < THRESHOLDS.autoscaleUnusedDays) return [];
  const { flags, plan } = readings;
  const idle = most - running;
  const kept = !createsServers(plan);
  return [
    {
      id: idOf("size", group, "never-scaled"),
      category: "size",
      urgency: "when-convenient",
      server: APP_SERVER,
      title: `Check the autoscaling of ${group.words}: it has never started or stopped a copy`,
      reasons: [
        {
          text: `Autoscaling has been on with these settings since ${formatUtc(installedAt)}, and the copies that run are the ones it began with`,
          figure: plural(Math.floor(days), "day"),
          basis: { kind: "one-reading", at: reading.at },
        },
        {
          text: `Either the app never needed another copy, or its trigger (${triggers}) is one the app never reaches`,
          basis: PLAN,
        },
        ...(idle > 0 && kept
          ? [
              {
                text: `You pay for ${idle === 1 ? "the server kept for a copy" : `the ${idle} servers kept for copies`} that never ran`,
                basis: PLAN,
              },
            ]
          : []),
      ],
      apply: {
        kind: "manual",
        text: `If the app was slow in that time, lower the trigger in \`${where}\` of opscrew/plan.yaml; if it wasn't, remove the autoscaling with the servers it doesn't use. Then run \`opscrew design${flags}\` and \`opscrew provision${flags}\``,
      },
    },
  ];
}

/** Autoscaling that has refused to act for `autoscaleRefusingMinutes`, for the web copies or a worker. */
function refusing(readings: Readings, reading: AutoscalerReading): Proposal[] {
  const { refusing: since } = reading;
  if (since === undefined) return [];
  const minutes = (Date.parse(reading.at) - Date.parse(since.since)) / 60_000;
  if (minutes < THRESHOLDS.autoscaleRefusingMinutes) return [];
  const basis: Basis = { kind: "one-reading", at: reading.at };
  const { worker } = since;
  return [
    {
      id: idOf("reliability", { process: worker ?? APP_SERVER }, "refusing"),
      category: "reliability",
      urgency: "soon",
      server: APP_SERVER,
      title: `Fix what stops ${worker === undefined ? "autoscaling" : `the autoscaling of worker ${worker}`}: it keeps refusing to act`,
      reasons: [
        {
          text: `The autoscaler has refused to start or stop a copy, time after time, since at least ${formatUtc(since.since)}, so ${worker === undefined ? "the app's" : "its"} copies stay as they are whatever the load`,
          figure:
            minutes < 120
              ? `for ${plural(Math.floor(minutes), "minute")} or more`
              : `for ${plural(Math.floor(minutes / 60), "hour")} or more`,
          basis,
        },
        { text: `It says: ${withoutStop(since.reason)}`, basis },
      ],
      apply: { kind: "command", command: `opscrew status${readings.flags}` },
    },
  ];
}

/** A canary that has taken its share of the visitors for `canaryDays`. */
function canaryLeft({ canary, plan, flags }: Readings): Proposal[] {
  if (canary === undefined || !canaryEnabled(plan)) return [];
  const days = (Date.parse(canary.at) - Date.parse(canary.startedAt)) / DAY_MS;
  if (days < THRESHOLDS.canaryDays) return [];
  const { trouble } = canary;
  const basis: Basis = { kind: "one-reading", at: canary.at };
  return [
    {
      id: `reliability.${APP_SERVER}.canary-left-running`,
      category: "reliability",
      urgency: "soon",
      server: APP_SERVER,
      title:
        trouble === undefined
          ? "Decide on the canary release: it has been left running"
          : "Take the canary release away: it doesn't run properly",
      reasons: [
        {
          text: `A canary has run beside the release since ${formatUtc(canary.startedAt)}, so your visitors get two versions of the app, ${canary.percent}% of them the canary's`,
          figure: plural(Math.floor(days), "day"),
          basis,
        },
        ...(trouble === undefined ? [] : [{ text: `The canary ${trouble}`, basis }]),
      ],
      apply: {
        kind: "manual",
        text:
          trouble === undefined
            ? `Give it to everyone with \`opscrew canary promote${flags}\`, or take it away with \`opscrew canary abort${flags}\`; \`opscrew canary status${flags}\` shows it`
            : `Take it away with \`opscrew canary abort${flags}\`; \`opscrew canary status${flags}\` shows it`,
      },
    },
  ];
}

/** What the autoscaler and a canary left to look at; nothing for an app without either. */
export function autoscalingRules(readings: Readings): Proposal[] {
  const { autoscaler } = readings;
  const found: Proposal[] = [];
  if (autoscaler !== undefined) {
    // A disarmed or paused autoscaler does nothing, so its counts mean nothing; `status` says so.
    if (autoscaler.controller?.state === "armed") {
      for (const scaled of scaledProcesses(readings, autoscaler)) {
        found.push(...atMost(readings, autoscaler, scaled));
        found.push(...neverScaled(readings, autoscaler, scaled));
      }
    }
    found.push(...refusing(readings, autoscaler));
  }
  return [...found, ...canaryLeft(readings)];
}
