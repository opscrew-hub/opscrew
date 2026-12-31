import {
  cloudflareMoveStatus,
  componentStatusReport,
  createdCopiesLine,
  formatServerAddress,
  givenUpServer,
  imageStatusLines,
  isCloudHost,
  managedCloudName,
  type PhaseDeps,
  phaseStatusLines,
  renewalStatusReport,
  type ServerAddress,
  serverAddress,
  serverAddressesFile,
  tlsStatusReport,
} from "@opscrew/agents";
import { errorText, isUserFacingError, OpsCrewError, toPosixRelative } from "@opscrew/core";
import {
  cicdHost,
  type DeployPlan,
  hasRemoteAppCopies,
  isServerlessProvider,
  readDeployedPlan,
  webServers,
  workerServers,
} from "@opscrew/plan-schema";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { quietReporter } from "../reporter";
import { addEnvOption, chooseEnvironment } from "../ui/environment";
import { retargetStatusLine } from "../ui/retarget";
import { addHostKeyOption, checkApproveFlags } from "./provision";

interface StatusFlags {
  ip?: boolean;
  json?: boolean;
  hostKey?: string;
  /** `--app <key>`: the repository's app. */
  app?: string;
  /** `--env <name>`: the app's environment. */
  env?: string;
}

/**
 * The server's address from OpsCrew's local state (or the infrastructure state), never from the
 * repository; `undefined` without a plan or a known server.
 */
async function addressOf(
  deps: PhaseDeps,
  plan: DeployPlan | undefined,
): Promise<ServerAddress | undefined> {
  return plan === undefined ? undefined : serverAddress(deps, plan);
}

/**
 * The lines that show the server's address on this computer. A damaged `.opscrew/server.json`
 * (`ARTIFACT_INVALID`) does not stop `opscrew status`: the phases are still shown, with a note
 * that says what to do.
 */
async function addressLines(deps: PhaseDeps, plan: DeployPlan | undefined): Promise<string[]> {
  let address: ServerAddress | undefined;
  try {
    address = await addressOf(deps, plan);
  } catch (error) {
    if (!isUserFacingError(error) || error.code !== "ARTIFACT_INVALID") throw error;
    const note = `Server address: unknown. ${errorText(error)}`;
    return ["", deps.redactor.redact(note)];
  }
  if (address === undefined) return [];
  const kept =
    plan !== undefined && cicdHost(plan.cicd.provider)?.addressInWorkflow === true
      ? `also in ${plan.cicd.workflowPath}, where everyone who can read the repository sees it`
      : "kept on this computer only, never in the repository";
  const heading =
    plan !== undefined && hasRemoteAppCopies(plan)
      ? `Front server address (app; ${kept}):`
      : `Server address (${kept}):`;
  return ["", heading, `  ${formatServerAddress(address)}`];
}

/**
 * Plain-English summary of multi-server web/worker copies when `plan` runs remote copies (033).
 * Empty for single-copy plans so single-server status output stays unchanged.
 */
function scalingStatusLines(plan: DeployPlan): string[] {
  const stage = plan.deployment.loadBalancer?.stage;
  if (!hasRemoteAppCopies(plan) && stage === undefined) return [];
  const webs = webServers(plan);
  const kind = plan.scaling?.loadBalancer?.kind ?? "edge";
  const size = plan.scaling?.loadBalancer?.size ?? plan.deployment.loadBalancer?.size;
  const policy = plan.scaling?.loadBalancer?.policy ?? "round_robin";
  const lbLabel =
    kind === "provider"
      ? `provider load balancer${size ? ` (${size})` : ""}${stage ? `, ${stage}` : ""}: ${policy}`
      : stage !== undefined
        ? `edge load balancer (provider load balancer ${stage}): ${policy}`
        : `edge load balancer: ${policy}`;
  const lines = [
    webs.length > 1 || stage !== undefined
      ? `Scaling: ${webs.length} ${webs.length === 1 ? "web server" : "web servers"} (${webs.join(", ")}; ${lbLabel}).`
      : `Scaling: 1 web server (${webs.join(", ")}).`,
  ];
  const workers = plan.processes.workers.filter(
    (worker) => worker.enabled && (worker.servers?.length ?? 0) > 0,
  );
  if (workers.length > 0) {
    const summary = workers
      .map((worker) => `${worker.name} on ${workerServers(worker).join(", ")}`)
      .join("; ");
    lines.push(`Worker copies: ${summary}.`);
  }
  const onDemand = createdCopiesLine(plan);
  if (onDemand !== undefined) lines.push(onDemand);
  return lines;
}

/**
 * The plan's components and, once the app was deployed, whether each runs (FR-1331): a server
 * the user owns is read with its pinned host key, or `--host-key` on the first connection. With a
 * private network (feature 018), each server's own, then the network's links, devices, grants and
 * public SSH.
 */
async function componentLines(
  ctx: CliContext,
  deps: PhaseDeps,
  plan: DeployPlan,
  hostKey: string | undefined,
): Promise<string[]> {
  const { provision, vpn } = servicesOf(ctx);
  const { lines } = await componentStatusReport(deps, plan, {
    ...(hostKey === undefined ? {} : { hostKey }),
    services: provision ?? {},
    ...(vpn === undefined ? {} : { network: vpn }),
  });
  return ["", ...lines];
}

/**
 * The server's proxy, each certificate OpsCrew manages with its expiry, and the recovery copy's
 * last update, key count and whether it is behind (FR-1462).
 */
async function tlsLines(ctx: CliContext, deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const { verify, provision } = servicesOf(ctx);
  const { lines } = await tlsStatusReport(deps, plan, {
    ...(verify?.tlsConnect !== undefined ? { tlsConnect: verify.tlsConnect } : {}),
    ...(provision !== undefined ? { services: provision } : {}),
  });
  return ["", ...lines];
}

/**
 * The renewals of the domains OpsCrew bought, once one is due (FR-3113): a renewal the registrar
 * charged recorded in the plan, a warning when auto-renew is off; nothing before then.
 */
async function renewalLines(ctx: CliContext, deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const lines = await renewalStatusReport(deps, plan, servicesOf(ctx).domain);
  return lines.length === 0 ? [] : ["", ...lines];
}

/**
 * `opscrew status`: which phases have run in this project, with their result and time, the
 * image builder and the deploy strategy with their reasons, the supply-chain settings (signing,
 * deploy tags, image retention), the app's components and whether each runs, the server's proxy,
 * the certificates OpsCrew manages with their expiry, the recovery copy's state, a due renewal of a
 * domain OpsCrew bought (recorded in the plan, with a warning when auto-renew is off), with self-hosted
 * monitoring a line on whether every server sent to its stack within the last 5 minutes, the server's
 * address (from OpsCrew's local state; it is never committed) and a `retarget` line while a move
 * of the app is in progress (from → to, last completed step, the next command), or a `cloudflare`
 * line while the app moves to another Cloudflare account (each environment's step, the apps
 * prepared in the new account when its token is set, the next command).
 * `--ip` prints only the server's IPv4 address, for scripts such as
 * `ssh deploy@$(opscrew status --ip)`.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("status")
    .description(
      "Show which OpsCrew phases have run, the app's components and whether they run on each server, the private network, whether the servers send to self-hosted monitoring, and where a move of the app (to another provider, your own server, your Portainer or the other site host, or to another Cloudflare account) stands",
    )
    .option(
      "--ip",
      "Print only the server's IPv4 address (for scripts, e.g. ssh deploy@$(opscrew status --ip))",
    )
    .option("--json", "Print the status as JSON");
  addEnvOption(command);
  addHostKeyOption(command).action(async (flags: StatusFlags) => {
    checkApproveFlags("status", flags);
    if (flags.ip === true && flags.json === true) {
      throw new OpsCrewError("INVALID_INPUT", "--json does not go with --ip.", {
        hint: "Run `opscrew status --json` for the JSON report, or `opscrew status --ip` for the IPv4 address.",
      });
    }
    const json = flags.json === true;
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "status");
    const deps = createPhaseDeps(ctx, {
      ai: false,
      app,
      environment: name,
      ...(json ? { reporter: quietReporter(ctx.reporter) } : {}),
    });
    const { paths } = deps;
    // A missing or unreadable plan simply means nothing is deployed and no move is recorded.
    const read = await readDeployedPlan(paths.files.plan).catch(() => undefined);
    const plan = read?.plan;
    if (read?.notice !== undefined) ctx.reporter.warn(read.notice);
    if (flags.ip === true) {
      if (plan?.target.provider === "hosting") {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "The app runs on your hosting account, which has no server of OpsCrew's, so there is no server address to print.",
          {
            hint: `Run \`opscrew status${flag}\` to see the release the account runs and its certificate.`,
          },
        );
      }
      if (plan?.target.provider === "kubernetes") {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "The app runs in your Kubernetes cluster, which has no single OpsCrew server address to print.",
          {
            hint: `Run \`opscrew status${flag}\` to see Deployments, Pods, HPA, CronJobs and events.`,
          },
        );
      }
      if (plan !== undefined && isServerlessProvider(plan.target.provider)) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `A site on ${plan.target.provider === "github-pages" ? "GitHub Pages" : "Cloudflare's hosting"} has no server, so it has no server address.`,
          { hint: `Run \`opscrew status${flag}\` to see the version it runs and its domains.` },
        );
      }
      const cloud = plan === undefined ? undefined : managedCloudName(plan.target.provider);
      if (plan !== undefined && cloud !== undefined && !isCloudHost(plan)) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `The app runs on ${cloud}'s managed services, so it has no server of OpsCrew's and no server address.`,
          { hint: `Run \`opscrew status${flag}\` to see the app's address there.` },
        );
      }
      const address = await addressOf(deps, plan);
      if (address === undefined) {
        const record = toPosixRelative(paths.root, serverAddressesFile(paths));
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "OpsCrew does not know the server's address on this computer.",
          {
            hint: `Run \`opscrew status${flag} --ip\` on the computer that ran \`opscrew provision${flag}\` (the address is kept there, in ${record}), or run \`opscrew provision${flag}\` here first.`,
          },
        );
      }
      ctx.stdout(`${address.ipv4}\n`);
      return;
    }
    const state = await deps.state.read();
    const line = plan === undefined ? undefined : retargetStatusLine(plan);
    const givenUp = plan === undefined ? undefined : await givenUpServer(deps, plan);
    const move = givenUp === undefined ? line : `${line} ${givenUp}`;
    // A move to another Cloudflare account: each environment's step, and B's prepared apps.
    const cloudflareMove = await cloudflareMoveStatus(deps);
    if (json) {
      const { provision, vpn } = servicesOf(ctx);
      const components =
        plan === undefined
          ? undefined
          : await componentStatusReport(deps, plan, {
              ...(flags.hostKey?.trim() === undefined ? {} : { hostKey: flags.hostKey.trim() }),
              services: provision ?? {},
              ...(vpn === undefined ? {} : { network: vpn }),
            });
      const tls =
        plan === undefined ||
        plan.target.provider === "hosting" ||
        plan.target.provider === "kubernetes"
          ? undefined
          : await tlsStatusReport(deps, plan, {
              ...(servicesOf(ctx).verify?.tlsConnect !== undefined
                ? { tlsConnect: servicesOf(ctx).verify?.tlsConnect }
                : {}),
              ...(provision !== undefined ? { services: provision } : {}),
            });
      ctx.stdout(
        `${JSON.stringify(
          {
            projectDir: paths.root,
            phases: state.phases,
            ...(components?.status !== undefined ? { components: components.status } : {}),
            ...(components?.kubernetes !== undefined ? { kubernetes: components.kubernetes } : {}),
            ...(components?.stopped !== undefined ? { stopped: components.stopped } : {}),
            ...(components?.closed !== undefined ? { closed: components.closed } : {}),
            ...(components?.canary !== undefined ? { canary: components.canary } : {}),
            ...(components?.unfinishedPromotion !== undefined
              ? { unfinishedPromotion: components.unfinishedPromotion }
              : {}),
            ...(components?.cloud !== undefined ? { cloud: components.cloud } : {}),
            ...(components?.resources !== undefined ? { resources: components.resources } : {}),
            ...(components?.deploys !== undefined ? { deploys: components.deploys } : {}),
            ...(components?.snapshot !== undefined ? { snapshot: components.snapshot } : {}),
            ...(components?.controllers !== undefined
              ? { controllers: components.controllers }
              : {}),
            ...(components?.check !== undefined ? { check: components.check } : {}),
            ...(components?.servers !== undefined ? { servers: components.servers } : {}),
            ...(components?.links !== undefined ? { links: components.links } : {}),
            ...(components?.devices !== undefined ? { devices: components.devices } : {}),
            ...(components?.grants !== undefined ? { grants: components.grants } : {}),
            ...(components?.monitoring !== undefined ? { monitoring: components.monitoring } : {}),
            ...(tls !== undefined ? { tls: tls.lines } : {}),
            ...(move !== undefined ? { move } : {}),
            ...(cloudflareMove !== undefined ? { cloudflareMove } : {}),
          },
          null,
          2,
        )}\n`,
      );
      return;
    }
    const moves = [...(move === undefined ? [] : [move]), ...(cloudflareMove?.lines ?? [])];
    const moveLines = moves.length === 0 ? [] : ["", "Move in progress:", ...moves];
    const serverLines =
      plan?.target.provider === "kubernetes" ? [] : await addressLines(deps, plan);
    const imageLines =
      plan === undefined ? [] : [...imageStatusLines(plan), ...scalingStatusLines(plan)];
    const buildLines =
      plan === undefined
        ? []
        : [
            "",
            ...imageLines,
            ...(await componentLines(ctx, deps, plan, flags.hostKey?.trim())),
            // A hosting account or Kubernetes cluster manages its own certificates; no OpsCrew server proxy runs.
            ...(plan.target.provider === "hosting" || plan.target.provider === "kubernetes"
              ? []
              : await tlsLines(ctx, deps, plan)),
            ...(await renewalLines(ctx, deps, plan)),
          ];
    if (Object.keys(state.phases).length === 0) {
      ctx.stdout("No phases have run yet. Start with `opscrew scan`.\n");
      const extra = [...buildLines, ...serverLines, ...moveLines];
      if (extra.length > 0) ctx.stdout(`${extra.join("\n")}\n`);
      return;
    }
    const lines = [
      `OpsCrew phases in ${paths.root}`,
      "",
      ...phaseStatusLines(state.phases),
      ...buildLines,
      ...serverLines,
      ...moveLines,
    ];
    ctx.stdout(`${lines.join("\n")}\n`);
  });
}
