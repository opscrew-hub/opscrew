/**
 * What a promotion that stopped part way left (feature 100, ADR 0042's "one hold"): the app held on
 * its servers and its deploys paused. While the old primary still runs as before, the promotion can
 * end without being finished: `opscrew db promote` offers that, behind an approval of its own, once
 * its plan was not approved. Once OpsCrew began to stop the old primary, only finishing the
 * promotion ends it.
 */

import { STOPPED_MARKER } from "@opscrew/connector-ssh-host";
import { canonicalJson, HOLD_FILE, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { checkEnvironmentKey, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import type { MoveShell } from "../move/shells";
import type { GitHubSetup } from "../provision/credentials";
import { planFile } from "../runners/words";
import { serverWords } from "../shared";
import { type Holder, holdsApp } from "../shared/app-hold";
import { clearDeployPause, type DeployPause, restoreDeployPause } from "../shared/deploy-pause";
import { restartPolicy } from "./commands";

/** What an earlier run of the same promotion left. */
export interface LeftPromotion {
  /** The servers it still holds the app on. */
  servers: string[];
  /** The old primary runs as before, so the promotion can end without being finished. */
  endable: boolean;
}

/** What {@link leftPromotion} and {@link endPause} look at: the database, its servers, GitHub. */
export interface PromotionAt {
  plan: DeployPlan;
  db: string;
  /** The primary's server as the plan has it, and the standby's. */
  from: string;
  to: string;
  github: GitHubSetup;
  /** The deploys' pause of a promotion, as it was before this run. */
  pause: DeployPause | undefined;
}

const PublishedPlanSchema = z.looseObject({
  services: z.array(z.looseObject({ name: z.string(), server: z.string().optional() })),
});

/**
 * True when the plan on the deploys' branch has the database on its primary's server: a deploy from
 * there points the app where it points now. False too when GitHub can't say.
 */
async function deploysAsNow(at: PromotionAt): Promise<boolean> {
  const { github, plan } = at;
  try {
    const text = await github.api.fileText?.(
      github.owner,
      github.repo,
      planFile(plan),
      plan.cicd.branch,
    );
    if (text === undefined) return false;
    const published = PublishedPlanSchema.safeParse(parseYaml(text));
    const service = published.data?.services.find((each) => each.name === at.db);
    return service !== undefined && (service.server ?? APP_SERVER) === at.from;
  } catch {
    return false;
  }
}

/** False only when the database on `primary` still starts by itself: no fence has begun there. */
export async function fenceBegan(primary: MoveShell, at: PromotionAt): Promise<boolean> {
  const { command } = restartPolicy({ app: at.plan.app.name, db: at.db });
  const read = await primary.remote.run(command, { timeoutMs: 60_000 });
  const policy = read.stdout.trim();
  return read.exitCode !== 0 || policy === "" || policy === "no";
}

/**
 * What an earlier run of `holder`'s promotion left, read-only: its holds on `servers`, or only the
 * pause of the deploys, when it stopped before it held the app. `asBefore` says whether the old
 * primary still runs as before that promotion. `undefined` when no earlier run stopped part way.
 */
export async function leftPromotion(
  at: PromotionAt,
  holder: Holder,
  shell: (server: string) => Promise<MoveShell>,
  o: { servers: readonly string[]; asBefore: () => Promise<boolean> },
): Promise<LeftPromotion | undefined> {
  const servers: string[] = [];
  for (const server of o.servers) {
    if (await holdsApp(await shell(server), at.plan, holder)) servers.push(server);
  }
  if (servers.length === 0 && (at.pause === undefined || !(await deploysAsNow(at)))) {
    return undefined;
  }
  return { servers, endable: await o.asBefore() };
}

/**
 * Ends the deploys' pause of a promotion that ends before it changed anything. A pause that was
 * there before this run stays while the deploys' branch has the database on another server: a
 * deploy from there would point the app away from it. A failure is a warning that says how to go
 * on by hand. Returns whether the deploys are as they were before the promotion.
 */
export async function endPause(
  deps: Pick<PhaseDeps, "audit" | "reporter" | "redactor">,
  at: PromotionAt,
): Promise<boolean> {
  const { github, plan, pause, db } = at;
  const key = checkEnvironmentKey(plan);
  const byHand = `remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables)`;
  try {
    if (pause === undefined || (await deploysAsNow(at))) {
      await clearDeployPause(deps, github, plan, "promote");
      return true;
    }
    await restoreDeployPause(deps, github, plan, pause);
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not resume the deploys of ${key} (${failureReason(error)}). Once GitHub answers, ${byHand}, or the deploys stay paused.`,
      ),
    );
    return false;
  }
  deps.reporter.warn(
    `The deploys of ${key} stay paused, as they were since ${pause.since}: OpsCrew did not find ${db} on ${serverWords(at.from)} in ${planFile(plan)} on ${plan.cicd.branch}, so a deploy from there could point the app at another server. Once ${plan.cicd.branch} holds this computer's files, ${byHand}.`,
  );
  return true;
}

/**
 * Asks whether to end the promotion that `left` says stopped part way, without promoting, after
 * its plan was refused with `refused`; then ends it: each hold with `release`, the app's own server
 * last, and the pause. A server that fails is a warning, and its hold is offered again by the next
 * run.
 * @throws OpsCrewError `refused`, with how to end it in a script, when that is not approved either;
 * `COMMAND_FAILED` when a hold is left.
 */
export async function endLeftPromotion(
  deps: PhaseDeps,
  at: PromotionAt,
  left: LeftPromotion,
  o: {
    again: string;
    refused: OpsCrewError;
    /** Asked again once approved: another run may have gone on meanwhile. */
    asBefore: () => Promise<boolean>;
    release: (server: string) => Promise<void>;
  },
): Promise<void> {
  const { plan, db, from, to } = at;
  const key = checkEnvironmentKey(plan);
  const hash = sha256Hex(
    canonicalJson({
      endPromotion: db,
      app: plan.app.name,
      environment: deps.paths.environment,
      from,
      to,
      servers: left.servers,
    }),
  );
  const where = listText(left.servers.map(serverWords));
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `End the promotion of ${db} that stopped part way, without promoting it`,
    details: [
      `An earlier run of \`${o.again}\` stopped before it changed ${db}: ${db} still runs on ${serverWords(from)} as the primary, and the app uses it.`,
      ...(left.servers.length === 0
        ? []
        : [
            `OpsCrew removes that run's hold of the app on ${where} (${HOLD_FILE} in its folder, and ${STOPPED_MARKER} on the app's server when that run wrote it), so deploys, restores and the autoscaler work again. Nothing is started or stopped.`,
          ]),
      `The app's deploys resume, when they are paused for that promotion (the repository variable ${DEPLOY_PAUSED_VARIABLE}).`,
      `Approve this only when no \`${o.again}\` still runs, here or on another computer.`,
      `Ending hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
  });
  if (!approval.approved) {
    throw new OpsCrewError(o.refused.code, o.refused.message, {
      hint: `${o.refused.hint ?? ""} To end the promotion that stopped part way instead, run \`${o.again}\` again and approve that (in a script: --approve ${hash}).`.trim(),
    });
  }
  if (!(await o.asBefore())) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${db} on ${serverWords(from)} no longer runs as before, so the promotion can't end without being finished. Nothing was changed.`,
      { hint: `Run \`${o.again}\` again to finish it, unless it still runs somewhere.` },
    );
  }
  const failed: string[] = [];
  for (const server of [...left.servers].reverse()) {
    try {
      await o.release(server);
    } catch (error) {
      failed.push(server);
      deps.reporter.warn(`${failureReason(error)}.`);
    }
  }
  if (failed.length > 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The app is still held on ${listText(failed.map(serverWords))} by the promotion of ${db} that stopped part way.`,
      { hint: `Run \`${o.again}\` again once it answers: it offers to end that again.` },
    );
  }
  await endPause(deps, at);
  deps.reporter.success(
    `The promotion of ${db} that stopped part way is ended, and nothing was promoted: ${db} still runs on ${serverWords(from)}, and nothing holds ${plan.app.name} (${key}).`,
  );
}
