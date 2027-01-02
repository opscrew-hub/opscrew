/**
 * The steps a move off a lost main server takes behind a provider's load balancer (feature 126, D8
 * and D9), besides the ones every such move has: the release the other servers run is the one the
 * new server starts with, the new server's side of the provider's private network is set up, its app
 * is proven healthy as the balancer's check sees it, and the other servers are deployed again once
 * they need something on the new one. Each can stop and run again.
 */
import { join } from "node:path";
import type { LoadBalancerHealth, RemoteExec } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import {
  APP_COPY_HEALTH_GATE_PORT,
  APP_COPY_PROXY_PORT,
  allocateLoadBalancerPrivateIps,
  balancerCheck,
  loadBalancerHealthPortActive,
  RELEASE_RECORD,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  BALANCER_CHECK_PATH,
  type DeployPlan,
  requireWebProcess,
  servicesOn,
  webServers,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  applyLoadBalancerPrivateFilters,
  balancerProbeCommand,
  resolveLoadBalancerApi,
} from "../provision/load-balancer";
import { applyPrivateInterfaces, withJoined } from "../provision/private-network";
import {
  extraLostWay,
  type HostPlanOutcome,
  pollUntil,
  readValidJson,
  serverOfProvider,
} from "../shared";
import { reasonOf } from "../shared/errors";
import { loginShell } from "../shared/servers";
import { moveProvider } from "../shared/vps-target";
import { balancedCopies, balancerServes, balancerStage } from "./lost-balancer";
import { sideServer } from "./network";
import { quietly } from "./plans";
import { markMove, readDeployed, serverOps } from "./server-ops";
import {
  auditMove,
  type MoveSession,
  moveOf,
  newServer,
  remoteFor,
  savePlan,
  stateOutputs,
  waitsOf,
} from "./session";
import { deployInputsOf, pendingStop, runDeployWorkflow } from "./steps";
import { RUN_COMMAND } from "./texts";
import type { RetargetResult } from "./types";

/** The release the app's other servers run, and which of them run another one. */
export interface CopiesRelease {
  /** `sha256:…` of the image. */
  digest: string;
  /** The servers that run it. */
  servers: string[];
  /** The servers that run another release. */
  behind: string[];
}

/** What one of the other servers runs, and whether a canary's container is there. */
interface ServerRelease {
  digest: string;
  at: number;
  canary: boolean;
}

const ReleaseSchema = z.looseObject({ digest: z.string(), finishedAtMs: z.number() });

/** What one of the other servers runs: its container's image, or else the one it was given last. */
async function releaseOn(
  remote: RemoteExec,
  plan: DeployPlan,
  redact: (text: string) => string,
): Promise<ServerRelease | undefined> {
  const { folder } = serverOps(plan, { redact });
  const filters = (service: string) =>
    [`project=${plan.app.name}`, `service=${service}`, "oneoff=False"]
      .map((label) => `--filter label=com.docker.compose.${label}`)
      .join(" ");
  const read = await remote.run(
    `cd ${folder} && printf 'image=%s\\nrunning=%s\\nrelease=%s\\ncanary=%s\\n' "$(sed -n 's/^APP_IMAGE=//p' .env 2> /dev/null)" "$(docker ps --no-trunc ${filters("app")} --format '{{.Image}}' | head -n 1)" "$(cat ${RELEASE_RECORD} 2> /dev/null | tr -d '\\n')" "$(docker ps -aq ${filters("canary")} | head -n 1)"`,
    { timeoutMs: 60_000 },
  );
  if (read.exitCode !== 0) throw new Error(`it exited with code ${read.exitCode}`);
  const field = (name: string) =>
    new RegExp(`^${name}=(.*)$`, "m").exec(read.stdout)?.[1]?.trim() ?? "";
  const digest = [field("running"), field("image")]
    .map((image) => /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1])
    .find((each) => each !== undefined);
  if (digest === undefined) return undefined;
  let record: z.infer<typeof ReleaseSchema> | undefined;
  try {
    record = ReleaseSchema.parse(JSON.parse(field("release")));
  } catch {
    // An older deploy wrote none.
  }
  return {
    digest,
    at: record?.digest === digest ? record.finishedAtMs : 0,
    canary: field("canary") !== "",
  };
}

/**
 * The release the other servers behind the balancer run (D9): the new server starts with it, so the
 * replacement never mixes two releases. Of several, the one deployed last. Undefined when no other
 * server runs the app. Read once a run; `unchanged` ends its refusals.
 * @throws OpsCrewError `PHASE_PRECONDITION` when one of them can't be asked.
 */
export async function copiesRelease(
  session: MoveSession,
  unchanged = "Nothing was changed.",
): Promise<CopiesRelease | undefined> {
  const { deps, plan, services } = session;
  const names = plan.retarget?.lost === undefined ? [] : balancedCopies(plan);
  if (names.length === 0) return undefined;
  if (session.copiesRelease !== undefined) return session.copiesRelease;
  deps.reporter.step(`Asking ${listText(names)} which version of ${plan.app.name} runs there`);
  const found: (ServerRelease & { name: string })[] = [];
  for (const name of names) {
    let release: Awaited<ReturnType<typeof releaseOn>>;
    let why = "it has no version of the app";
    try {
      const { remote } = await loginShell(deps, plan, name, services);
      release = await releaseOn(remote, plan, deps.redactor.redact);
    } catch (error) {
      why = deps.redactor.redact(reasonOf(error));
    }
    if (release === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't tell which version of ${plan.app.name} runs on ${name} (${why}), and the new server has to start with the one your other servers run. ${unchanged}`,
        {
          hint: `Check that ${name} runs and that this computer reaches it over SSH, then run the same command again. ${extraLostWay(name)}`,
        },
      );
    }
    found.push({ name, ...release });
  }
  // A deploy would end it, and the new server would start without its part of the visitors.
  const canaries = found.filter(({ canary }) => canary).map(({ name }) => name);
  if (canaries.length > 0) {
    const { root, environment, app } = deps.paths;
    const flags = await commandFlags(root, environment, app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A canary of ${plan.app.name} runs on ${listText(canaries)}, and OpsCrew can't replace the lost server while two versions share the visitors. ${unchanged}`,
      {
        hint: `Run \`opscrew canary abort${flags}\`: your other servers go on with the version they had. It also says that it couldn't reach the lost server, which is right. Then run the same command again.`,
      },
    );
  }
  const newest = found.reduce((best, each) => (each.at > best.at ? each : best));
  const on = (digest: boolean) =>
    found.filter((each) => (each.digest === newest.digest) === digest).map(({ name }) => name);
  session.copiesRelease = { digest: newest.digest, servers: on(true), behind: on(false) };
  return session.copiesRelease;
}

/**
 * Right after the new server was made: its address in the provider's private network, where the
 * provider chose a new one. Recorded before anything is deployed there.
 */
export async function recordPrivateAddress(
  session: MoveSession,
  outputs: Record<string, unknown>,
): Promise<void> {
  const { plan } = session;
  if (plan.retarget?.lost === undefined) return;
  const stage = balancerStage(plan);
  if (stage === undefined && plan.deployment.privateNetwork === undefined) return;
  const next = withJoined(plan, stage ?? "edge", outputs);
  const network = next.deployment.privateNetwork;
  if (network === undefined) return;
  // A join that stopped halfway is over for a server that is gone, and goes on for another one.
  const { joining = plan.deployment.privateNetwork?.joining, ...placed } = network;
  const privateNetwork = {
    ...placed,
    ...(joining === undefined || joining === APP_SERVER ? {} : { joining }),
  };
  if (JSON.stringify(privateNetwork) === JSON.stringify(plan.deployment.privateNetwork)) return;
  await savePlan(session, { ...next, deployment: { ...next.deployment, privateNetwork } });
}

/** One host plan of the new server, approved by its hash, as the move's others are. */
async function hostPlanStep(
  session: MoveSession,
  run: (deps: PhaseDeps, planOnly: boolean) => Promise<HostPlanOutcome[]>,
): Promise<RetargetResult | undefined> {
  const { deps } = session;
  const [planned] = await run(quietly(deps), true);
  if (planned?.plan.steps.some((step) => step.state === "change") !== true) return undefined;
  if (!deps.interactive) {
    if (session.approve !== planned.hash) {
      await run(deps, true);
      return pendingStop(session, planned.hash);
    }
    session.approve = undefined;
  }
  await run(deps, false);
  return undefined;
}

/**
 * Before the new server's first deploy, which publishes the app's port on its private address: that
 * address is set up where the provider leaves it to the server, and only the balancer may use the
 * port. The same host plans provision has, on this server alone.
 */
export async function joinBalancerNetwork(
  session: MoveSession,
): Promise<RetargetResult | undefined> {
  const { plan, services, command } = session;
  if (plan.retarget?.lost === undefined) return undefined;
  const stage = balancerStage(plan);
  if (stage !== "prepare" && stage !== "active") return undefined;
  const address = allocateLoadBalancerPrivateIps(plan)?.[APP_SERVER];
  if (address === undefined) return undefined;
  const servers = { [APP_SERVER]: address };
  const outputs = await stateOutputs(session);
  const input = async (planOnly: boolean) => ({
    plan,
    services,
    ownRun: undefined,
    extraOwn: [],
    command,
    phase: "retarget" as const,
    planOnly,
    only: [APP_SERVER],
    app: await sideServer(session, "new"),
  });
  return (
    (await hostPlanStep(session, async (deps, planOnly) =>
      applyPrivateInterfaces(deps, plan, servers, outputs, await input(planOnly)),
    )) ??
    (await hostPlanStep(session, async (deps, planOnly) =>
      applyLoadBalancerPrivateFilters(deps, plan, "install", servers, await input(planOnly)),
    ))
  );
}

/**
 * While the data comes back onto the new server, no other server may start its copy of the app by
 * itself (feature 112): a start takes the settings the deploy put there, which lead to the new
 * server's database. Copies that run keep running: they still look for the lost one.
 */
export async function holdCopies(session: MoveSession, held: boolean): Promise<void> {
  const { deps, plan, services } = session;
  for (const name of plan.retarget?.lost === undefined ? [] : balancedCopies(plan)) {
    const { remote } = await loginShell(deps, plan, name, services);
    await markMove(remote, held ? "waiting" : undefined, serverOps(plan, deps.redactor));
    await auditMove(session, {
      kind: "remote-exec",
      action: held ? "hold the copy's own start" : "let the copy start by itself again",
      target: `server ${name}`,
      decision: "approved",
    });
  }
}

const HEALTHY_WAIT_MS = 5 * 60_000;
const HEALTHY_INTERVAL_MS = 5_000;

/** Where the balancer asks a server whether it may have visitors. */
function checkedAt(plan: DeployPlan): { port: number; path: string; host: string | undefined } {
  const { healthPath } = requireWebProcess(plan, "the load balancer's check");
  if (balancerCheck(plan) === "traffic") {
    return { port: APP_COPY_PROXY_PORT, path: BALANCER_CHECK_PATH, host: undefined };
  }
  // The port the new server's own files give the check (`balancerRender`).
  const gate = loadBalancerHealthPortActive(
    plan,
    plan.deployment.loadBalancer?.healthGate ?? "prepare",
  );
  return {
    port: gate ? APP_COPY_HEALTH_GATE_PORT : APP_COPY_PROXY_PORT,
    path: healthPath,
    host: plan.dns.domain,
  };
}

/**
 * Whether the provider calls the new server healthy. Each names a target its own way: by the
 * server's id, by its name in the plan, or by its private address, with or without the port. One
 * that names them in no way OpsCrew knows has to call as many healthy as the plan has.
 */
export function newServerHealthy(
  health: Pick<LoadBalancerHealth, "targets" | "allHealthy">,
  server: { id: string | undefined; address: string | undefined },
  servers: number,
): boolean {
  const names = new Set([server.id, server.address, APP_SERVER]);
  const targets = health.targets.filter(
    ({ targetId }) => names.has(targetId) || names.has(targetId.replace(/:\d+$/, "")),
  );
  if (targets.length > 0) return targets.every(({ healthy }) => healthy);
  // A provider that reports the balancer as a whole names no server.
  return health.allHealthy && (health.targets.length === 0 || health.targets.length >= servers);
}

/**
 * Waits until the new server takes its part of the visitors: the app answers there where the
 * balancer's check asks, and the provider calls it healthy, where it says so server by server. The
 * domain alone proves nothing, since the other servers answer there too. Returns what is wrong.
 */
export async function awaitBalanced(session: MoveSession): Promise<string | undefined> {
  const { deps, plan, services } = session;
  if (!balancerServes(plan)) return undefined;
  const id = plan.deployment.loadBalancer?.id ?? "";
  const { port, path, host } = checkedAt(plan);
  const address =
    allocateLoadBalancerPrivateIps(plan)?.[APP_SERVER] ??
    plan.deployment.privateNetwork?.servers[APP_SERVER];
  const server = serverOfProvider(await stateOutputs(session), moveProvider(plan.target));
  const servers = webServers(plan).length;
  const remote = remoteFor(
    deps,
    services,
    session.deployKey.privateKeyFile,
    newServer(session).ipv4,
  );
  const api = resolveLoadBalancerApi(deps, plan, services);
  deps.reporter.step("Checking that the load balancer takes the new server in (up to 5 minutes)");
  let problem = "";
  const done = await pollUntil(
    async () => {
      try {
        const probe = await remote.run(balancerProbeCommand(address ?? "*", port, path, host));
        const status = Number(probe.stdout.trim().split(/\r?\n/).at(-1));
        if (status !== 200) {
          problem = `the app does not answer the load balancer's check on the new server yet (${status > 0 ? `HTTP ${status}` : "no answer"} on port ${port})`;
          return undefined;
        }
        if (api === undefined) return true;
        const health = await api.health(id);
        if (newServerHealthy(health, { id: server?.id, address }, servers)) return true;
        problem = "the load balancer does not call the new server healthy yet";
      } catch (error) {
        problem = `the load balancer's health could not be read (${deps.redactor.redact(errorText(error))})`;
      }
      return undefined;
    },
    { timeoutMs: HEALTHY_WAIT_MS, intervalMs: HEALTHY_INTERVAL_MS, ...waitsOf(services) },
  );
  return done === undefined ? problem : undefined;
}

/** `.opscrew/retarget-copies.json`: the move whose other servers were deployed again. */
const copiesFile = ({ deps }: Pick<MoveSession, "deps">): string =>
  join(deps.paths.stateDir, "retarget-copies.json");

/**
 * Once the new server serves: the other servers' copies are held no more, and they are deployed
 * again with the new server's release when something they use runs there, as they still have the lost
 * server's address, or when one of them ran another release. Done once a move.
 */
export async function deployCopies(session: MoveSession): Promise<void> {
  const { deps, plan, services } = session;
  const names = plan.retarget?.lost === undefined ? [] : balancedCopies(plan);
  const { startedAt } = moveOf(session);
  if (names.length === 0) return;
  if ((await readValidJson(copiesFile(session), z.string())) === startedAt) return;
  await holdCopies(session, false);
  const needed = servicesOn(plan, APP_SERVER).map(({ name }) => name);
  const release = await copiesRelease(session, "The new server serves your visitors.");
  if (needed.length > 0 || (release?.behind.length ?? 0) > 0) {
    const { ipv4 } = newServer(session);
    const remote = remoteFor(deps, services, session.deployKey.privateKeyFile, ipv4);
    const { image } = await readDeployed(remote, serverOps(plan, deps.redactor));
    if (image === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't tell which version of ${plan.app.name} runs on the new server, so it did not deploy it to ${listText(names)}.`,
        { hint: `Run \`${RUN_COMMAND}\` again.` },
      );
    }
    const why =
      needed.length > 0
        ? `They still look for ${listText(needed)} on the lost server.`
        : "They don't all run the same version.";
    await runDeployWorkflow(session, {
      inputs: await deployInputsOf(session, image, `${listText(names)} were not changed.`),
      purpose: `for ${listText(names)} too`,
      still: `The new server serves your visitors, but ${listText(names)} didn't get this deploy. ${why}`,
      hint: `Open the run to see what failed, then run \`${RUN_COMMAND}\` again: it deploys again.`,
    });
  }
  await writeFileAtomic(copiesFile(session), `${JSON.stringify(startedAt)}\n`);
}
