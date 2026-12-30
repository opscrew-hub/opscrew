/**
 * The rotation of services' generated secrets that runs from this computer through Docker (025
 * plan.md 4.), shared by the user's Portainer (`./portainer`), this computer (`./localhost`) and
 * the user's own Docker Swarm (`./own-swarm`). It keeps the order of the servers' `rotate.sh`
 * (plan 3.): each service's `begin` in its running container (the values only in the command's
 * environment), the new values where the app reads them and the app switched to them, then each
 * service's `finish`. One plan approved by its hash
 * (`remote-exec`). The values are the server path's: made by `newRotationValues`, kept in the
 * environment's unfinished rotation (`./values-pending`, with this path's progress) until it is
 * done (`completePendingRotation`) or undone, so a run again goes on after the last unit done
 * with the same values and hash.
 *
 * The hash and the approval's text are this path's own: the servers' (`./plan`) bind each
 * server's `rotate.sh` and GitHub's secrets, which neither target has, and name its steps.
 */
import type { ApprovalRecord } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, sha256Hex, upperFirst } from "@opscrew/core";
import {
  hasLogin,
  type RotationCommand,
  type RotationStep,
  type SecretRotation,
  serviceRotation,
  serviceSecrets,
  serviceSpec,
} from "@opscrew/iac-templates";
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { swarmReplaceMinutes } from "../own/swarm-stages";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import { requestApproval } from "../shared/approvals";
import { continued } from "../shared/errors";
import {
  type AppValues,
  appConsequence,
  appFingerprints,
  appSecretLines,
  appSecretNames,
  appSuccessNote,
  isAppName,
  newAppValues,
  serviceFingerprints,
} from "./app-values";
import { rotationContext, SWITCH_SECONDS, startsMatch, undoHash } from "./plan";
import { assertValuesCurrent } from "./record";
import { startsBeforeApp } from "./swarm-switch";
import { completePendingRotation, newRotationValues, recordedGeneration } from "./values";
import {
  ADDON_ROTATION_HASH,
  beganElsewhere,
  dropPendingRotation,
  forgetPlannedRotation,
  keepPendingRotation,
  nothingToUndo,
  type PendingRotation,
  type RotationValues,
  readPendingRotation,
  rotateCommand,
  sameNames,
  unfinishedRotation,
  type ValuePair,
} from "./values-pending";

/** Where a rotation through Docker runs: the user's Portainer, this computer or their own Swarm. */
export type DockerTarget = "portainer" | "localhost" | "own-swarm";

/** One secret rotation of a service, from the catalog, with its commands and its values. */
export interface ServiceStep {
  service: PlanService;
  /** The service's kind in plain text (`PostgreSQL`). */
  title: string;
  rotation: SecretRotation;
  begin: readonly RotationStep[];
  finish: readonly RotationStep[];
  /** The commands that undo it where its swapped `begin` and `finish` would not. */
  undo?: readonly RotationStep[];
  /** `OPSCREW_OLD` and `OPSCREW_NEW`: its one secret's values, both empty for several secrets. */
  values: ValuePair;
  /** False for a service that is off: only its kept values change, nothing runs in it. */
  runs: boolean;
}

/** What a rotation through Docker does on its target; each call but `check` is one unit. */
export interface DockerRotationTarget {
  target: DockerTarget;
  /** Where it runs, after "the services": `in your Portainer`, `on this computer`. */
  where: string;
  /** The plan's line on how the new values reach the app and its services. */
  valuesText: string;
  /**
   * Stops before the approval when the target can't take the rotation of `hash` (with what to
   * do); also before an undo. `step` is how far the rotation got, undefined while it changed
   * nothing yet.
   */
  check(
    steps: readonly ServiceStep[],
    values: RotationValues,
    hash: string,
    step: PendingRotation["step"] | undefined,
  ): Promise<void>;
  /**
   * Runs the rotation's (or its undo's) units under the target's own lock or pause; `rotation`
   * is the command that goes on and the rotation's hash.
   */
  locked<T>(fn: () => Promise<T>, rotation: { command: string; hash: string }): Promise<T>;
  /**
   * The command and entrypoint the running container of `service` started with; `undefined` when
   * none runs.
   */
  startCommand(
    service: string,
  ): Promise<{ command?: readonly string[]; entrypoint?: readonly string[] } | undefined>;
  /** Runs `command` in the running container of `service`, the values only in its environment. */
  exec(service: string, command: RotationCommand, values: ValuePair): Promise<number>;
  /** Holds the app's deploys on the target for the rotation of `hash` (this computer). */
  hold?(hash: string): Promise<void>;
  /** Releases this rotation's hold. */
  release?(hash: string): Promise<void>;
  /**
   * A `restart` step's service created again with its new value (this computer); without it a
   * `restart` step has no unit of its own and changes with the app's switch (Portainer).
   */
  restart?(step: ServiceStep, values: RotationValues): Promise<void>;
  /**
   * The values `which` in place where the app and its services read them; the new ones also in the
   * services created again for them.
   */
  writeValues(which: keyof ValuePair, values: RotationValues): Promise<void>;
  /**
   * An undo's: those services created again from the old values in place (this computer); without
   * it they change with the app's switch (Portainer).
   */
  recreate?(values: RotationValues): Promise<void>;
  /**
   * Records `generation` as the one of `service`'s values that its snapshots name (T2514, as
   * `rotate.sh` does on a server): the new one once its data logs in with the new value, the old
   * one again once an undo puts the old value back (this computer, the user's own Swarm).
   */
  generation?(service: string, generation: number): Promise<void>;
  /**
   * The app (and every service whose step recreates it) switched to the values in place: the new
   * ones under the rotation's `approval`, the old ones (an undo) without one.
   */
  switchApp(which: keyof ValuePair, approval?: ApprovalRecord): Promise<void>;
  /**
   * On a Docker Swarm, the switch in parts instead of {@link switchApp}'s one: each a unit of its
   * own, in this order. An undo's (`old`) are those that take back the first `begun` of the
   * rotation's. `dropped`: the new values are sent again after an old one was dropped, in as many
   * parts, the app's last.
   */
  rounds?(
    which: keyof ValuePair,
    values: RotationValues,
    begun: number,
    dropped: boolean,
  ): DockerRound[];
  /**
   * Plans, shows and keeps what the app's switch to the new values applies (Portainer's stack
   * plan, bound to them), before the approval: its hash is bound into the rotation's
   * (`boundHash(identity, hash)`, `identity` the hash of the rotation's own plan). `untouched`: the
   * switch has not begun, so what it applies must hold nothing else than the rotation's values.
   * `switched`: how many of the {@link rounds} are done, which it applies nothing of; `dropped` as
   * there.
   */
  prepare?(
    values: RotationValues,
    identity: string,
    untouched: boolean,
    switched: number,
    dropped: boolean,
  ): Promise<{ hash: string; what: string }>;
  /**
   * {@link prepare} for an undo whose {@link rounds} take back the first `begun` of the rotation's:
   * its hash is bound into the undo's one approval. Without it each of them asks its own
   * (Portainer).
   */
  prepareUndo?(
    values: RotationValues,
    identity: string,
    begun: number,
  ): Promise<{ hash: string; what: string }>;
  /**
   * Which side of `values` the app's stack has after its switch, which someone may have changed
   * since (Portainer, their own Swarm): `old` when it has old values again, `other` when it has
   * changes that aren't the rotation's.
   */
  switchedTo?(values: RotationValues): Promise<keyof ValuePair | "other">;
}

/** One part of the switch on a Docker Swarm ({@link DockerRotationTarget.rounds}). */
export interface DockerRound {
  /** What it does, for the reporter and a failure. */
  what: string;
  /** Runs it under the `approval` of the rotation or its undo. */
  run(approval?: ApprovalRecord): Promise<void>;
}

/** A finished rotation. */
export interface DockerRotation {
  /** The hash the rotation was approved by. */
  hash: string;
  /** The recovery copy, refreshed with the new values: its files for the caller's pull request. */
  copy: RefreshRecoveryResult;
}

/** An undone rotation. */
export interface DockerUndo {
  /** The hash of the rotation undone. */
  hash: string;
  undone: true;
}

/** What {@link rotateThroughDocker} is given besides the target. */
export interface DockerRotationOptions {
  /** `--undo`: puts the old values back, before the old ones began to be dropped. */
  undo?: boolean;
}

// --- The plan -----------------------------------------------------------------------------------

/**
 * The services `names` of `plan`, refused before anything is made when a name is not a service
 * with a login and generated secrets.
 */
function servicesNamed(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  names: readonly string[],
): PlanService[] {
  const refuse = (message: string) =>
    new OpsCrewError("INVALID_INPUT", `${message} Nothing was changed.`, {
      hint: "Run `opscrew rotate` to list what it can rotate.",
    });
  if (names.length === 0) throw refuse("No service was named to rotate.");
  return names.map((name) => {
    const service = plan.services.find((s) => s.name === name);
    if (service === undefined || serviceSecrets(service).length === 0) {
      throw refuse(
        `${name} is not a service of the ${deps.paths.environment} environment with generated secrets.`,
      );
    }
    if (!hasLogin(service))
      throw refuse(`${name} has no login (019), so it has nothing to rotate.`);
    return service;
  });
}

/** The steps of `services` with `values`, in the catalog's order. */
function stepsOf(
  plan: DeployPlan,
  services: readonly PlanService[],
  values: RotationValues,
): ServiceStep[] {
  return services.flatMap((service) => {
    const spec = serviceSpec(service.kind);
    const ctx = rotationContext(plan, service);
    const kept = values.services[service.name] ?? {};
    return serviceRotation(service).secrets.map((rotation): ServiceStep => {
      const [only, ...more] = rotation.secrets;
      const pair = only === undefined ? undefined : kept[only];
      return {
        service,
        title: spec.title,
        rotation,
        begin: rotation.begin(ctx),
        finish: rotation.finish(ctx),
        ...(rotation.undo !== undefined ? { undo: rotation.undo(ctx) } : {}),
        values: more.length > 0 || pair === undefined ? { old: "", new: "" } : pair,
        runs: service.enabled,
      };
    });
  });
}

/** How the step rotates, in the plan's words. */
function stepText(
  plan: DeployPlan,
  step: ServiceStep,
  { target, rounds }: Pick<DockerRotationTarget, "target" | "rounds">,
): string {
  const head = `${step.service.name} (${step.title}, ${step.rotation.secrets.join(" and ")})`;
  if (!step.runs) return `${head}: off, so only the values this computer keeps change.`;
  const seconds = (step.rotation.seconds ?? 0) + SWITCH_SECONDS;
  if (rounds !== undefined) {
    const when = startsBeforeApp(step.service)
      ? "before the app's copies switch to it"
      : "once every copy of the app runs on it";
    const started = `started again with its new value ${when}, about ${seconds} seconds; its open connections close`;
    const minutes = swarmReplaceMinutes(plan);
    const without = `a copy of the app not yet replaced can't open a new connection to it; replacing every copy takes up to about ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
    switch (step.rotation.mode) {
      case "dual":
        return `${head}: it accepts the old and the new value while the app's copies switch, and is ${started}.`;
      case "swap":
        return `${head}: a short swap; from its change on, ${without}. It is ${started}.`;
      case "restart":
        return `${head}: ${started}. From then on, ${without}.`;
    }
  }
  // In Portainer the stack's env names every service's values, so the stack plan's apply creates
  // each service again (this computer's Compose creates only the app and the `recreate` ones).
  const recreated = `created again with its new value when the stack plan applies, about ${seconds} seconds; its open connections close`;
  if (target === "portainer") {
    switch (step.rotation.mode) {
      case "dual":
        return `${head}: it accepts the old and the new value until then, and is ${recreated}.`;
      case "swap":
        return `${head}: a short swap; new connections the running app opens to it fail from its change until it is ${recreated}.`;
      case "restart":
        return `${head}: ${recreated}, and it answers no one meanwhile.`;
    }
  }
  switch (step.rotation.mode) {
    case "dual":
      return `${head}: seamless; it accepts the old and the new value until the app runs on the new one${step.rotation.recreate ? ` (it is created again with the new value meanwhile, about ${seconds} seconds)` : ""}.`;
    case "swap":
      return `${head}: a short swap; new connections the running app opens to it fail for about ${seconds} seconds, until the app runs on the new value${step.rotation.closesConnections === true ? ", and its open connections close and reconnect" : "; open connections stay"}.`;
    case "restart":
      return `${head}: a restart with the new value; it answers no one for about ${seconds} seconds, until the app runs on the new value.`;
  }
}

/** The plan's own hash: where it runs, what runs, and the old and new values by fingerprints. */
function planHash(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  target: Pick<DockerRotationTarget, "target" | "rounds">,
  values: RotationValues,
  steps: readonly ServiceStep[],
): string {
  const rounds = target.rounds?.("new", values, 0, false).map(({ what }) => what);
  return sha256Hex(
    canonicalJson({
      rotation: "services",
      target: target.target,
      environment: deps.paths.environment,
      app: plan.app.name,
      services: values.names,
      values: serviceFingerprints(values.services),
      steps: steps.map((step) => ({
        service: step.service.name,
        secrets: [...step.rotation.secrets],
        mode: step.rotation.mode,
        recreate: step.rotation.recreate,
        runs: step.runs,
        begin: step.begin,
        finish: step.finish,
        undo: step.undo ?? null,
      })),
      ...(values.app === undefined ? {} : { appValues: appFingerprints(values.app) }),
      ...(rounds === undefined ? {} : { rounds }),
    }),
  );
}

/** The rotation's hash: its plan's, with the hash of the stack plan its switch applies bound in. */
export function boundHash(identity: string, stack: string | undefined): string {
  return stack === undefined ? identity : sha256Hex(canonicalJson({ rotation: identity, stack }));
}

// --- The units ----------------------------------------------------------------------------------

/** One unit of the rotation, done once. */
interface Unit {
  /** What it does, for the reporter and a failure. */
  what: string;
  run(): Promise<void>;
  /** Where the app switches in rounds: one of them, or a `begin` command from before them. */
  part?: "begin" | "round";
}

/** A unit of the undo, run once the rotation's units done reached `after`. */
interface UndoUnit extends Unit {
  after: number;
  /** Only while they are fewer than this: the rotation stopped at its service. */
  before?: number;
  /** The service whose data it changes back, if one. */
  service?: string;
}

/**
 * The `begin` commands among the first `done` of `units`, which run again while the app still has a
 * round to go: a service that has started again since takes the values of its settings alone, not
 * what the command gave it, and has to take that before the app does.
 */
function beginsAgain<U extends Unit>(units: readonly U[], done: number): U[] {
  if (!units.slice(done).some(({ part }) => part === "round")) return [];
  return units.slice(0, done).filter(({ part }) => part === "begin");
}

/** One of a step's commands, as its conditions allow (a failed check is no failure). */
async function runCommand(
  target: DockerRotationTarget,
  step: ServiceStep,
  command: RotationStep,
  swapped: boolean,
): Promise<void> {
  const values = swapped ? { old: step.values.new, new: step.values.old } : step.values;
  const exec = (words: RotationCommand) => target.exec(step.service.name, words, values);
  let words: RotationCommand;
  if ("run" in command) {
    for (const check of command.when ?? []) if ((await exec(check)) !== 0) return;
    for (const check of command.unless ?? []) if ((await exec(check)) === 0) return;
    words = command.run;
  } else {
    words = command;
  }
  const exitCode = await exec(words);
  if (exitCode === 0) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `A command of ${step.service.name}'s rotation exited with code ${exitCode} in its container ${target.where} (its output is not shown: it can quote a value).`,
    { hint: `Check that ${step.service.name} runs and is healthy ${target.where}.` },
  );
}

/**
 * The rotation's units in rotate.sh's order, its undo's units once `done` of them were done,
 * `switching` (the app's switch, or its first round) and `limit`: the unit once done an old value
 * may be gone, so undo is refused. `dropped`: one is gone, as for {@link DockerRotationTarget.rounds}.
 */
function rotationUnits(
  target: DockerRotationTarget,
  steps: readonly ServiceStep[],
  values: RotationValues,
  hash: string,
  done: number,
  dropped: boolean,
  approval?: ApprovalRecord,
  generations?: ReadonlyMap<string, number>,
) {
  const units: Unit[] = [];
  const runs = steps.filter((step) => step.runs);
  const { hold } = target;
  const beginPart = target.rounds === undefined ? {} : { part: "begin" as const };
  if (hold !== undefined) units.push({ what: "holding the app's deploys", run: () => hold(hash) });
  /** Each running step's begin units, in its commands' order. */
  const begun = new Map<ServiceStep, number[]>();
  /** The first unit that changes a container, which the switch back changes again. */
  let firstChange: number | undefined;
  /** Each `restart` step's unit. */
  const restarted = new Map<ServiceStep, number>();
  for (const step of runs) {
    if (step.rotation.mode === "restart") {
      const { restart } = target;
      if (restart === undefined) continue;
      firstChange ??= units.length;
      restarted.set(step, units.length);
      units.push({
        what: `restarting ${step.service.name} with its new value`,
        run: () => restart(step, values),
      });
      continue;
    }
    const mine = step.begin.map((command) => {
      units.push({
        what: `changing ${step.service.name} to its new value`,
        run: () => runCommand(target, step, command, false),
        ...beginPart,
      });
      return units.length - 1;
    });
    if (mine.length > 0) begun.set(step, mine);
  }
  const written = units.length;
  units.push({ what: "writing the new values", run: () => target.writeValues("new", values) });
  const switching = units.length;
  const rounds = target.rounds?.("new", values, 0, dropped);
  units.push(
    ...(rounds?.map(({ what, run }) => ({
      what,
      run: () => run(approval),
      part: "round" as const,
    })) ?? [
      {
        what: "switching the app to the new values",
        run: () => target.switchApp("new", approval),
      },
    ]),
  );
  const limit = units.length;
  units.push({ what: "starting to drop the old values", run: async () => {} });
  for (const step of runs) {
    for (const command of step.finish) {
      units.push({
        what: `dropping the old value of ${step.service.name}`,
        run: () => runCommand(target, step, command, false),
      });
    }
  }

  const reversed = [...runs].reverse();
  /** How many units are done once each service's changes before the new values' write all are. */
  const changed = new Map<string, number>();
  for (const step of runs) {
    const unit = restarted.get(step) ?? begun.get(step)?.at(-1);
    if (unit !== undefined) changed.set(step.service.name, unit + 1);
  }
  type ServiceUndo = UndoUnit & { service: string };
  // As rotate.sh, each service's part of the undo twice: for one whose changes were all done, and
  // after those for the one the rotation stopped at, which may be down.
  const whole = (each: ServiceUndo): UndoUnit => ({
    ...each,
    after: changed.get(each.service) ?? each.after,
  });
  const stopped = (each: ServiceUndo): UndoUnit => ({
    ...each,
    before: changed.get(each.service) ?? each.after,
  });
  // Each `begin` command that may have run, again with the values swapped, the last first.
  const begins = reversed.flatMap((step): ServiceUndo[] =>
    step.undo !== undefined
      ? []
      : (begun.get(step) ?? [])
          .map((unit, i) => ({
            what: `changing ${step.service.name} back to its old value`,
            after: unit,
            run: () => runCommand(target, step, step.begin[i] as RotationStep, true),
            service: step.service.name,
            ...beginPart,
          }))
          .reverse(),
  );
  // Once the app runs on the old values: each begun step's `finish` swapped, or its own undo.
  const finishes = reversed.flatMap((step): ServiceUndo[] => {
    const start = begun.get(step)?.[0];
    if (start === undefined) return [];
    return (step.undo ?? step.finish).map((command) => ({
      what:
        step.undo === undefined
          ? `dropping the new value of ${step.service.name}`
          : `undoing the change of ${step.service.name}`,
      after: start,
      run: () => runCommand(target, step, command, step.undo === undefined),
      service: step.service.name,
    }));
  });
  const restart: UndoUnit[] =
    target.recreate === undefined
      ? []
      : [
          {
            what: "restarting the services that need it with the old values",
            after: 0,
            run: async () => target.recreate?.(values),
          },
        ];
  // The round the rotation stopped at may have run in part, so it is taken back too.
  const begunRounds = Math.max(0, Math.min(limit, done + 1) - switching);
  const back: UndoUnit[] = target
    .rounds?.("old", values, begunRounds, false)
    .map(({ what, run }) => ({
      what,
      after: switching,
      run: () => run(approval),
      part: "round" as const,
    })) ?? [
    {
      what: "switching the app back to the old values",
      after: Math.min(firstChange ?? switching, switching),
      run: () => target.switchApp("old"),
    },
  ];
  const undo: UndoUnit[] = [
    {
      what: "putting the old values back",
      after: 0,
      run: () => target.writeValues("old", values),
    },
    ...begins.map(whole),
    // After the services that need no restart: one of these may not start again.
    ...restart,
    ...begins.map(stopped),
    ...back,
    ...finishes.map(whole),
    ...finishes.map(stopped),
  ];
  if (target.generation !== undefined && generations !== undefined) {
    const restored = restart[0] ?? undo[0];
    recordGenerations(target, runs, generations, {
      units,
      undo,
      restored,
      begun,
      restarted,
      written,
    });
  }
  return { units, undo, limit, switching, begunRounds };
}

/**
 * Adds to `units` and `undo` the generations `target` records (T2514), as `rotate.sh` does: a
 * service's next one once its data logs in with the new value (after its last `begin`, after its
 * restart, with the new values written for a `dual` one created again or one without `begin`), its
 * previous one with the last undo unit that changes its data back (with the old values written for
 * one no `begin` changed).
 */
function recordGenerations(
  target: DockerRotationTarget,
  runs: readonly ServiceStep[],
  generations: ReadonlyMap<string, number>,
  at: {
    units: Unit[];
    undo: UndoUnit[];
    /** The undo's unit after which a service with no command of its own has its old value. */
    restored: UndoUnit | undefined;
    begun: ReadonlyMap<ServiceStep, number[]>;
    restarted: ReadonlyMap<ServiceStep, number>;
    written: number;
  },
): void {
  const record = target.generation as NonNullable<DockerRotationTarget["generation"]>;
  const then = (unit: Unit | undefined, service: string, generation: number) => {
    if (unit === undefined) return;
    const run = unit.run;
    unit.run = async () => {
      await run();
      await record(service, generation);
    };
  };
  const forward = new Map<string, number>();
  for (const step of runs) {
    const unit =
      at.restarted.get(step) ??
      (step.rotation.mode === "dual" && step.rotation.recreate
        ? at.written
        : at.begun.get(step)?.at(-1)) ??
      at.written;
    const name = step.service.name;
    forward.set(name, Math.max(forward.get(name) ?? 0, unit));
  }
  for (const [service, unit] of forward) {
    const next = generations.get(service);
    if (next === undefined) continue;
    then(at.units[unit], service, next);
    // Its last unit in each of the undo's two forms, of which one runs.
    const own = at.undo.filter((each) => each.service === service);
    const backs = [
      own.findLast((each) => each.before === undefined),
      own.findLast((each) => each.before !== undefined),
    ].filter((each) => each !== undefined);
    for (const back of backs.length > 0 ? backs : [at.restored]) then(back, service, next - 1);
  }
}

// --- The run ------------------------------------------------------------------------------------

/**
 * Rotates the generated secrets of the services `names` of `plan`'s environment through `target`,
 * and the app's own secrets they name (`app`, `app:<NAME>`, `./app-values`: no step of their own,
 * the new values written and the app's switch).
 * An unfinished rotation of the same services goes on with its values (one only planned is
 * replaced by a rotation of others); the two-computer guard; new values (`newRotationValues`),
 * registered with the redactor; the target's checks; what the switch applies planned (Portainer's
 * stack plan) and its hash bound into the rotation's; the rotation kept as planned; the plan shown
 * and approved by its hash (`remote-exec`, `--approve <hash>` in a script); then, under the
 * target's lock or pause, its units, each recorded once done: the hold, each service's `begin` (a
 * `restart` service's own restart on this computer), the new values written, the app's switch,
 * each `finish`. Then the stack looked at once more (`switchedTo`), the hold released,
 * the new values made the services' own and the rotation forgotten (`completePendingRotation`), the
 * rotation recorded and the recovery copy refreshed. One resumed after its switch, whose stack has
 * the old values again, first switches once more. A failure says the unit and how to go on or
 * undo. With `options.undo`: a rotation never approved is
 * forgotten; one approved is undone after its own approval, before any old value was dropped.
 * @throws OpsCrewError `INVALID_INPUT` or `PHASE_PRECONDITION` before anything changes;
 * `APPROVAL_REFUSED` when the plan is not approved; the failed unit's error, saying how to go on.
 */
export async function rotateThroughDocker(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  target: DockerRotationTarget,
  options: DockerRotationOptions = {},
): Promise<DockerRotation | DockerUndo> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const serviceNames = names.filter((name) => !isAppName(name));
  const appNames = names.filter(isAppName);
  const services =
    serviceNames.length === 0 && appNames.length > 0 ? [] : servicesNamed(deps, plan, serviceNames);
  // The app's own secrets, as `app:<NAME>` (`app` names each), after the services.
  const appSecrets = appNames.length === 0 ? [] : await appSecretNames(deps, plan, appNames);
  const named = [...services.map((service) => service.name), ...appSecrets];
  const again = rotateCommand(named, flags);
  const existing = await readPendingRotation(deps);
  const same = existing !== undefined && sameNames(existing.names, named);
  // An add-on's rotation (`monitoring`, `beszel`) is another rotation, whatever its name.
  const addon = existing?.hash === ADDON_ROTATION_HASH;
  const reused = same && !addon ? existing : undefined;
  // A rotation only planned changed nothing yet: one of other services replaces it, but never an
  // add-on's of the same name, which this command could not finish.
  if (existing !== undefined && (existing.step !== "planned" || (addon && same))) {
    if (reused === undefined) throw unfinishedRotation(existing, environment, flags);
    if (existing.target !== target.target) throw beganElsewhere(existing, target.target, again);
  }
  const began = reused !== undefined && reused.step !== "planned" ? reused : undefined;
  if (options.undo === true) {
    if (reused === undefined) throw nothingToUndo(named, environment);
    if (began === undefined) {
      await forgetPlannedRotation(deps, reused.names);
      return { hash: reused.hash, undone: true };
    }
    return undoRotation(deps, target, began, stepsOf(plan, services, began), again);
  }
  if (began?.undone !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Undoing the rotation of ${listText(began.names)} in ${environment} is unfinished, so OpsCrew does not rotate them again yet. Nothing was changed.`,
      { hint: `Run \`${again} --undo\` to finish the undo first.` },
    );
  }
  await assertValuesCurrent(deps);
  // A rotation planned before (shown, not approved) keeps its values, so its hash stays the same.
  const values: RotationValues = reused ?? {
    ...(await newRotationValues(deps, services)),
    names: named,
    ...(appSecrets.length === 0 ? {} : { app: await newAppValues(deps, plan, appSecrets) }),
  };
  const steps = stepsOf(plan, services, values);
  const identity = planHash(deps, plan, target, values, steps);
  if (began !== undefined && began.hash !== boundHash(identity, began.stackPlanHash)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The plan of the unfinished rotation of ${listText(began.names)} changed since it was approved (as ${began.hash}), so OpsCrew does not go on with it. Nothing was changed.`,
      { hint: asItBegan(again, began.step) },
    );
  }
  await target.check(steps, values, began?.hash ?? identity, began?.step);
  await requireCurrentStart(target, plan, steps, { again, flags, step: began?.step });
  // What the switch applies, planned now and bound into the hash, unless the switch is done.
  let done = began?.done ?? 0;
  const dropped = began?.step === "switched";
  const { switching, limit } = rotationUnits(target, steps, values, identity, done, dropped);
  // After the switch, the stack may have the old values again: then the app switches once more.
  const has = began !== undefined && done >= limit ? await target.switchedTo?.(values) : undefined;
  if (has === "other") {
    const undo = dropped ? "" : `, or \`${again} --undo\` to put the old values back`;
    throw continued(changedSince(target, has), {
      said: "OpsCrew doesn't end the rotation yet. Nothing was changed.",
      next: `Then run \`${again}\` again to finish it${undo}.`,
    });
  }
  if (has === "old") {
    done = switching;
    const servicesFirst = dropped && target.rounds !== undefined && services.length > 0;
    deps.reporter.warn(
      `The app's stack ${target.where} has the old values again, so the rotation sends the new ones once more${servicesFirst ? ", to its services first and then to the app, since it has begun to drop the old ones" : ""}.`,
    );
  }
  const stack =
    began !== undefined && done >= limit
      ? began.stackPlanHash === undefined
        ? undefined
        : { hash: began.stackPlanHash, what: "" }
      : await target.prepare?.(
          values,
          identity,
          done < switching,
          Math.max(0, done - switching),
          dropped,
        );
  const hash = boundHash(identity, stack?.hash);
  // A rotation not begun is kept before the approval, so a run approved by the hash shown reuses
  // the same values; one that began keeps the hash it began with until its new one is approved.
  const pending: PendingRotation = {
    names: values.names,
    services: values.services,
    ...(values.app === undefined ? {} : { app: values.app }),
    hash,
    // Kept as it is when the switch goes on once more: a dropped value doesn't come back.
    step: began?.step ?? "planned",
    target: target.target,
    ...(stack === undefined ? {} : { stackPlanHash: stack.hash }),
    done,
  };
  if (began === undefined) await keepPendingRotation(deps, pending);
  const approval = await approve(deps, plan, target, steps, {
    hash,
    again,
    names: values.names,
    app: values.app,
    resumed: done > 0,
    dropped,
    ...(stack === undefined ? {} : { stack }),
  });
  const started: PendingRotation = {
    ...pending,
    step: pending.step === "planned" ? "started" : pending.step,
  };
  await keepPendingRotation(deps, started);
  return target.locked(() => runRotation(deps, plan, target, started, steps, { again, approval }), {
    command: again,
    hash,
  });
}

/**
 * How to go on with a rotation that began with another plan or version of OpsCrew and got to
 * `step`: from "switched" on, it can no longer be undone.
 */
export function asItBegan(again: string, step: PendingRotation["step"]): string {
  const undo = step === "switched" ? "" : ` or \`${again} --undo\` to put the old values back`;
  return `Put the plan back as it was when the rotation began and use the same version of OpsCrew, then run \`${again}\` to finish it${undo}.`;
}

/**
 * Refuses, before anything changes, a service a step runs commands in that does not run on the
 * target (the commands run in its container) while the rotation has no `step` yet (one that began
 * goes on, and its switch starts the service again; provision refuses while it is unfinished), or
 * whose container still runs another start command than the catalog's (one from before 025, or a
 * plan change not deployed yet): only the catalog's start writes the container file of its current
 * value, which the rotation's commands read and rewrite. `again` goes on, `flags` are the commands'.
 * @throws OpsCrewError `PHASE_PRECONDITION` saying that a deploy starts it, that provision puts it
 * on the new start command, or for a rotation that began, that its own version of OpsCrew goes on.
 */
async function requireCurrentStart(
  target: DockerRotationTarget,
  plan: DeployPlan,
  steps: readonly ServiceStep[],
  run: { again: string; flags: string; step: PendingRotation["step"] | undefined },
): Promise<void> {
  const { again, flags, step } = run;
  const services = [
    ...new Set(
      steps
        .filter((step) => step.runs && step.begin.length + step.finish.length > 0)
        .map((step) => step.service),
    ),
  ];
  for (const service of services) {
    const running = await target.startCommand(service.name);
    if (running === undefined) {
      if (step !== undefined) continue;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${service.name} (${serviceSpec(service.kind).title}) is not running ${target.where}, so OpsCrew can't change its value. Nothing was changed.`,
        {
          hint: `Start it with a deploy (\`opscrew provision${flags}\`), then run \`${again}\` again.`,
        },
      );
    }
    if (startsMatch(plan, service, running)) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service.name} ${target.where} still runs on a start command from before this version of OpsCrew (or one the plan changed since it was last deployed), so its container has no file of its current value for the rotation to change. Nothing was changed.`,
      {
        // Provision refuses while a rotation is unfinished.
        hint:
          step !== undefined
            ? asItBegan(again, step)
            : `Run \`opscrew provision${flags}\` first: it creates ${service.name} again on the plan's start command. Then run the command again.`,
      },
    );
  }
}

/** Shows the plan and asks its approval, bound to its hash. */
async function approve(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: DockerRotationTarget,
  steps: readonly ServiceStep[],
  input: {
    hash: string;
    again: string;
    /** The credentials, by the names `opscrew rotate` takes. */
    names: readonly string[];
    /** The app's own secrets that change (`./app-values`). */
    app: AppValues | undefined;
    resumed: boolean;
    /** An old value may be gone, so the rotation only goes forward. */
    dropped: boolean;
    /** What the switch applies under this approval, planned and shown before it. */
    stack?: { hash: string; what: string };
  },
): Promise<ApprovalRecord> {
  const { hash, again, stack, app } = input;
  const services = [...new Set(steps.map((step) => step.service.name))];
  const secrets = appSecretLines(app);
  const credentials = [...input.names];
  const consequence = appConsequence(plan, app);
  const resumed = input.resumed
    ? " (this rotation began earlier: it goes on after its last step done, with the same values)"
    : "";
  const back = `\`${again} --undo\` puts the old values back.`;
  const actions = [
    ...(services.length === 0
      ? []
      : [
          `Each service's new value is made valid in its running container through Docker's exec ${target.where}, the values only in the command's environment, never on its command line.`,
        ]),
    `${target.valuesText}${stack === undefined || stack.what === "" ? "" : ` ${stack.what}`}`,
    ...(services.length === 0
      ? []
      : ["Once the app runs on the new values, each service's old value is dropped."]),
  ];
  const undo = input.dropped
    ? ". It has begun to drop the old values, so it can no longer be undone."
    : services.length === 0
      ? `, and ${back}`
      : `, and before step ${actions.length} ${back}`;
  const details = [
    ...(consequence === undefined ? [] : [consequence.line]),
    `New values made on this computer replace ${services.length === 0 ? "" : `the generated secrets of ${listText(services)}${secrets.length === 0 ? "" : " and "}`}${secrets.length === 0 ? "" : "the app's own secrets"} in the ${deps.paths.environment} environment ${target.where}${resumed}:`,
    ...steps.map((step) => `  ${stepText(plan, step, target)}`),
    ...secrets.map((line) => `  ${line}`),
    ...actions.map((line, i) => `${i + 1}. ${line}`),
    `If a step fails, the old and new values stay on this computer: \`${again}\` goes on from that step${undo}`,
    `Rotation hash: ${hash}`,
  ].join("\n");
  return requestApproval(deps, {
    title: `Rotate the ${secrets.length === 0 ? "passwords" : "credentials"} of ${listText(credentials)} in ${deps.paths.environment}`,
    details,
    hash,
    guard: consequence?.guard,
    refused: {
      plan: `rotation of ${listText(credentials)}`,
      unchanged: `Nothing ${target.where} was changed.`,
      again,
    },
  });
}

/** Audits a moment of the rotation `hash` by its credentials' names. */
function audit(
  deps: Pick<PhaseDeps, "audit" | "paths">,
  target: DockerRotationTarget,
  pending: Pick<PendingRotation, "names">,
  hash: string,
  action: string,
  decision: "approved" | "refused",
): Promise<void> {
  return deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action,
    target: `${deps.paths.environment} ${target.target}`,
    decision,
    detail: `rotation ${hash} of ${pending.names.join(", ")}`,
  });
}

/** Each of the services `names`' generation once rotated: the record's, one more (T2514). */
async function nextGenerations(
  deps: PhaseDeps,
  names: readonly string[],
): Promise<Map<string, number>> {
  const generation = await recordedGeneration(deps);
  return new Map(names.map((name) => [name, generation(name) + 1]));
}

/** The units from the first one not done, each recorded once done; then the end. */
async function runRotation(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: DockerRotationTarget,
  pending: PendingRotation,
  steps: readonly ServiceStep[],
  input: { again: string; approval: ApprovalRecord },
): Promise<DockerRotation> {
  const { again, approval } = input;
  const { hash } = pending;
  let done = pending.done ?? 0;
  const { units, limit } = rotationUnits(
    target,
    steps,
    pending,
    hash,
    done,
    pending.step === "switched",
    approval,
    await nextGenerations(deps, pending.names),
  );
  await audit(
    deps,
    target,
    pending,
    hash,
    done === 0 ? "rotation started" : "rotation resumed",
    "approved",
  );
  const run = async (unit: Unit) => {
    deps.reporter.step(`${upperFirst(unit.what)} ${target.where}`);
    try {
      await unit.run();
    } catch (error) {
      await audit(deps, target, pending, hash, `rotation stopped while ${unit.what}`, "refused");
      const undo = pending.step !== "switched" && done <= limit ? `${again} --undo` : undefined;
      throw stopped(error, unit.what, undo, again);
    }
  };
  // Once an old value was dropped, the rounds give every service the new one in its settings
  // before the app, so no `begin` has to run again: a service that takes its login from them at
  // each start (Valkey, Redis, Dragonfly) starts with it, and one that keeps it in its data has it
  // already. For Garage, `begin` would rename the key in use.
  if (pending.step !== "switched") {
    for (const unit of beginsAgain(units, done)) await run(unit);
  }
  for (const unit of units.slice(done)) {
    await run(unit);
    done += 1;
    // Once an old value may be gone, the rotation only goes forward.
    await keepPendingRotation(deps, {
      ...pending,
      done,
      step: done > limit ? "switched" : pending.step,
    });
  }
  // Never recorded as done: no run ends without it.
  if (target.switchedTo !== undefined) {
    await run({
      what: "checking that the app has the new values",
      async run() {
        const has = await target.switchedTo?.(pending);
        if (has === "old" || has === "other") throw changedSince(target, has);
      },
    });
  }
  await target.release?.(hash);
  await completePendingRotation(deps, plan, pending);
  await audit(deps, target, pending, hash, "rotation finished", "approved");
  deps.reporter.success(
    `Rotated the generated secrets of ${listText(pending.names)} ${target.where}: the app runs on the new values, and the old ones no longer work.${appSuccessNote(pending.app)}`,
  );
  return { hash, copy: await refreshRecoveryCopy(deps, plan) };
}

/** Puts the old values back, once approved, before any old value was dropped. */
async function undoRotation(
  deps: PhaseDeps,
  target: DockerRotationTarget,
  pending: PendingRotation,
  steps: readonly ServiceStep[],
  again: string,
): Promise<DockerUndo> {
  const { hash } = pending;
  const done = pending.done ?? 0;
  const { limit, begunRounds } = rotationUnits(target, steps, pending, hash, done, false);
  if (pending.step === "switched" || done > limit) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The rotation of ${listText(pending.names)} has begun to drop the old values, so it can no longer be undone. Nothing was changed.`,
      { hint: `Run \`${again}\` to finish it.` },
    );
  }
  await target.check(steps, pending, hash, pending.step);
  const identity = undoHash(hash);
  const stack =
    begunRounds === 0 ? undefined : await target.prepareUndo?.(pending, identity, begunRounds);
  const undoing = boundHash(identity, stack?.hash);
  const approval = await requestApproval(deps, {
    title: `Put back the old values of ${listText(pending.names)} in ${deps.paths.environment}`,
    details: [
      `The rotation ${hash} stopped before it dropped any old value. Undoing it puts the old values back ${target.where}: where the app and its services read them, in each service that took its new value, and in the app, which switches back to them.`,
      ...(stack === undefined ? [] : [stack.what]),
      `Undo hash: ${undoing}`,
    ].join("\n"),
    hash: undoing,
    refused: {
      plan: `undo of the rotation of ${listText(pending.names)}`,
      unchanged: `Nothing ${target.where} was changed.`,
      again: `${again} --undo`,
    },
  });
  const generations = await nextGenerations(deps, pending.names);
  const { undo } = rotationUnits(target, steps, pending, hash, done, false, approval, generations);
  return target.locked(
    async () => {
      let undone = pending.undone ?? 0;
      await keepPendingRotation(deps, { ...pending, undone });
      const run = async (unit: UndoUnit) => {
        // A unit of the rotation may have run (in part) once the units before it were done.
        if (done < unit.after || done >= (unit.before ?? Number.POSITIVE_INFINITY)) return;
        deps.reporter.step(`${upperFirst(unit.what)} ${target.where}`);
        try {
          await unit.run();
        } catch (error) {
          await audit(deps, target, pending, hash, `undo stopped while ${unit.what}`, "refused");
          throw stopped(error, unit.what, undefined, `${again} --undo`, true);
        }
      };
      for (const unit of beginsAgain(undo, undone)) await run(unit);
      for (const unit of undo.slice(undone)) {
        await run(unit);
        undone += 1;
        await keepPendingRotation(deps, { ...pending, undone });
      }
      await target.release?.(hash);
      await dropPendingRotation(deps);
      await audit(deps, target, pending, hash, "rotation undone", "approved");
      deps.reporter.success(
        `Put the old values of ${listText(pending.names)} back ${target.where}: the app runs on them as before the rotation.`,
      );
      return { hash, undone: true as const };
    },
    { command: `${again} --undo`, hash },
  );
}

/** The app's stack doesn't have the new values that the rotation switched it to, but `has`. */
function changedSince(
  { target, where }: Pick<DockerRotationTarget, "target" | "where">,
  has: "old" | "other",
): OpsCrewError {
  return has === "old"
    ? new OpsCrewError(
        "PHASE_PRECONDITION",
        `The app's stack ${where} got the old values back after its switch to the new ones.`,
        { hint: "Make sure that nobody else changes the stack." },
      )
    : new OpsCrewError(
        "PHASE_PRECONDITION",
        `The app's stack ${where} has changes besides the rotation's${target === "portainer" ? " (the stack plan is shown above)" : ""}.`,
        {
          hint: "Give this computer the values and the plan that the app runs with, or change them back there.",
        },
      );
}

/**
 * `error` with where the rotation stopped and the way on: `again`, or `undo` (a command) while it
 * may still be undone; `undoing` for a stopped undo, whose `again` finishes it.
 */
function stopped(
  error: unknown,
  what: string,
  undo: string | undefined,
  again: string,
  undoing = false,
): unknown {
  return continued(error, {
    said: `${undoing ? "Undoing the rotation" : "The rotation"} stopped while ${what}; the old and new values stay on this computer.`,
    next: undoing
      ? `Then run \`${again}\` again to finish the undo.`
      : undo === undefined
        ? `Then run \`${again}\` again to finish it: it has begun to drop the old values, so it can no longer be undone.`
        : `Then run \`${again}\` again to go on from this step, or \`${undo}\` to put the old values back.`,
  });
}
