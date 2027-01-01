/**
 * Which server's runner takes the environment's jobs at GitHub (#774, D10). Every server of an
 * environment with `runner: server` has the same label, `opscrew-<app>-<env>`, so a move between two
 * of them moves the label: off the other runner first, so that two never have it.
 */
import type { RunnerInfo } from "@opscrew/connector-github";
import type { PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { runnerLabel } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { RunnerRepository } from "./github";
import { runnerSuffix } from "./words";

/** One of the two servers: in words, and its runner's name where its login's host is known. */
export interface LabelSide {
  words: string;
  name?: string | undefined;
  /**
   * The old server's runner may have another name: an earlier command installed it, maybe over a
   * private address, and the name is made from the address.
   */
  installedEarlier?: boolean;
}

/** A change of the label, as GitHub lists the runners now. */
export interface LabelMove {
  /** The runners that lose it. */
  take: RunnerInfo[];
  /** The one that gets it back, where it is listed without it. */
  give?: RunnerInfo;
  /** The runner of each side, where GitHub lists it. */
  from?: RunnerInfo;
  to?: RunnerInfo;
}

const has = (runner: RunnerInfo, label: string) => runner.labels.includes(label);

/**
 * The runner of `side` among those GitHub lists, by its name. For the old server without one, it is
 * the only other runner named as a server's of this environment.
 * @throws OpsCrewError `PHASE_PRECONDITION` when several are, naming them: none is guessed.
 */
export function runnerOfSide(
  listed: readonly RunnerInfo[],
  plan: DeployPlan,
  side: LabelSide,
  other: LabelSide,
): RunnerInfo | undefined {
  const exact = listed.find((runner) => runner.name === side.name);
  if (exact !== undefined || side.installedEarlier !== true) return exact;
  const suffix = `-${runnerSuffix(plan)}`;
  const rest = listed.filter(
    ({ name }) =>
      name !== other.name &&
      name.endsWith(suffix) &&
      /^[0-9a-f]{8}$/.test(name.slice(0, -suffix.length)),
  );
  if (rest.length < 2) return rest[0];
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `GitHub lists ${rest.length} self-hosted runners that could be the one on ${side.words}: ${listText(rest.map(({ name }) => name))}. OpsCrew doesn't guess which one it is, so it changed none of them.`,
    {
      hint: "Under the repository's Settings → Actions → Runners, remove those whose server is gone or no longer deploys this app, then run the command again.",
    },
  );
}

/**
 * What gives the label to `to`'s runner alone, as GitHub lists them now.
 * @throws OpsCrewError `PHASE_PRECONDITION` as {@link runnerOfSide} does.
 */
export async function planLabelMove(
  repository: RunnerRepository,
  plan: DeployPlan,
  sides: { from: LabelSide; to: LabelSide },
): Promise<LabelMove & { listed: RunnerInfo[] }> {
  const label = runnerLabel(plan);
  const listed = await repository.api.listRunners(repository.owner, repository.repo);
  const to = runnerOfSide(listed, plan, sides.to, sides.from);
  // Stops when several could be the old server's: none of them loses its label by a guess.
  const from = runnerOfSide(listed, plan, sides.from, sides.to);
  return {
    listed,
    // Back to an old server whose runner isn't found: only the new one's loses it.
    take: listed.filter(
      (runner) =>
        has(runner, label) &&
        runner.id !== to?.id &&
        (to !== undefined || sides.to.installedEarlier !== true || runner.name === sides.from.name),
    ),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(to === undefined || has(to, label) ? {} : { give: to }),
  };
}

/**
 * The `github-settings` approval of `move`, which names both runners, both servers and what pushes
 * do meanwhile. Nothing is asked when it changes nothing. `after` says what follows; `installs` when
 * the command installs the runner of `to` next.
 * @throws OpsCrewError `APPROVAL_REFUSED`, with nothing changed.
 */
export async function approveLabelMove(
  deps: Pick<PhaseDeps, "approvals">,
  plan: DeployPlan,
  move: LabelMove,
  run: { from: LabelSide; to: LabelSide; installs: boolean; command: string; after: string },
): Promise<void> {
  const { take, give } = move;
  if (take.length === 0 && give === undefined) return;
  const label = runnerLabel(plan);
  const { from, to } = run;
  const old = take.find((runner) => runner.id === move.from?.id);
  const others = take.filter((runner) => runner !== old);
  const found =
    old === undefined || old.name === from.name
      ? ""
      : " (found by its name, as the only other runner of this app and environment)";
  const also = old === undefined ? "" : " too";
  const off = [
    ...(old === undefined ? [] : [`the runner ${old.name} on ${from.words}${found}`]),
    ...(others.length === 0
      ? []
      : [
          `the ${others.length === 1 ? "runner" : "runners"} ${listText(others.map(({ name }) => name))}, which ${others.length === 1 ? "has" : "have"} it${also}`,
        ]),
  ];
  const name = move.to?.name ?? to.name;
  const gets = `The runner${name === undefined ? "" : ` ${name}`} on ${to.words}`;
  const waits =
    "a push then waits at GitHub, for up to 24 hours, and deploys once a runner has it again. The app keeps running.";
  const then =
    give !== undefined
      ? [`${gets} gets it, so pushes deploy there.`, `In between no runner has it: ${waits}`]
      : move.to !== undefined
        ? [`${gets} has it already, so pushes deploy there.`]
        : run.installs
          ? [
              `${gets} gets it when it is installed, so pushes deploy there.`,
              `In between no runner has it: ${waits}`,
            ]
          : [`GitHub lists no runner of ${to.words}, so no runner has it then: ${waits}`];
  const approval = await deps.approvals.request({
    kind: "github-settings",
    title: `Move the deploys of ${plan.app.name} from ${from.words} to ${to.words} at GitHub`,
    details: [
      `GitHub gives the deploy job to the self-hosted runner with the label ${label}.`,
      take.length === 0
        ? `No runner of ${from.words} has it.`
        : `OpsCrew takes it off ${listText(off)}.`,
      ...then,
      run.after,
    ].join("\n"),
  });
  if (approval.approved) return;
  throw new OpsCrewError(
    "APPROVAL_REFUSED",
    `The label ${label} was not moved at GitHub, so nothing about the runners was changed.`,
    { hint: `Run \`${run.command}\` again when you are ready.` },
  );
}

/** One change of a runner's label at GitHub, audited by the runner's name. */
async function change(
  deps: Pick<PhaseDeps, "audit">,
  repository: RunnerRepository,
  what: { runner: RunnerInfo; label: string; give: boolean; phase: PhaseName },
): Promise<void> {
  const { runner, label, give } = what;
  const { api, owner, repo } = repository;
  await (give
    ? api.addRunnerLabel(owner, repo, runner.id, label)
    : api.removeRunnerLabel(owner, repo, runner.id, label));
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: give
      ? `give the self-hosted runner ${runner.name} the label ${label}`
      : `take the label ${label} off the self-hosted runner ${runner.name}`,
    phase: what.phase,
    target: `${owner}/${repo}`,
    decision: "approved",
  });
}

/** Takes the label off every runner that loses it: the approved {@link LabelMove}'s first half. */
export async function takeLabel(
  deps: Pick<PhaseDeps, "audit">,
  repository: RunnerRepository,
  plan: DeployPlan,
  move: LabelMove,
  phase: PhaseName,
): Promise<void> {
  const label = runnerLabel(plan);
  for (const runner of move.take) {
    await change(deps, repository, { runner, label, give: false, phase });
  }
}

/** Gives the label to the runner that gets it back: the approved {@link LabelMove}'s second half. */
export async function giveLabel(
  deps: Pick<PhaseDeps, "audit">,
  repository: RunnerRepository,
  plan: DeployPlan,
  move: LabelMove,
  phase: PhaseName,
): Promise<void> {
  if (move.give === undefined) return;
  await change(deps, repository, {
    runner: move.give,
    label: runnerLabel(plan),
    give: true,
    phase,
  });
}
