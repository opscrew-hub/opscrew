/**
 * The last part of `opscrew provision --plan-only`: the plans a run that applies makes once the
 * infrastructure is applied and the servers answer. Each is made here as that run makes it, only
 * reading the servers and the providers; one that can't be made yet says why (`Unplanned.later`),
 * and one OpsCrew could not look at is named (`Unplanned.notChecked`).
 */
import { readTextIfExists, upperFirst } from "@opscrew/core";
import { allocateLoadBalancerPrivateIps } from "@opscrew/iac-templates";
import { APP_SERVER, appCopyServers, type DeployPlan, webServers } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { applyPreviewsHostPlan, type PreviewsHostInput } from "../previews/setup";
import { readServerAddresses } from "../shared";
import type { HostPlanOutcome, TypedApproval } from "../shared/host-plan";
import { privateReach } from "../shared/server-address";
import { extraCloudServers } from "../shared/servers";
import { keysFor, knownHostsName } from "../shared/wait";
import { deployShell } from "../status/certificates";
import { readApprovedControllerHashes } from "../status/controllers";
import { tuneCreatedServers } from "../tuning";
import { applyAutoscaleController, controlledCopies } from "./autoscale";
import { applyMultiServerCrashLoop, crashLoopKeptCopies } from "./crash-loop";
import { keepsUnlockKey } from "./data-encryption";
import { type EdgeOriginStepInput, edgeOriginStep } from "./edge-origin-step";
import { type DataEncryptionStepInput, dataEncryptionStep } from "./encryption-step";
import {
  applyLoadBalancerPrivateFilters,
  hasPrivateFilters,
  type LoadBalancerHealthGateStage,
  type LoadBalancerStage,
} from "./load-balancer";
import { type ExtraOwnServerRun, extraOwnReach } from "./own";
import { follows, planStep, type Unplanned } from "./plan-steps";
import { preparePool } from "./pool-install";
import { applyPrivateInterfaces, setsUpInterface } from "./private-network";
import type { ServerReach } from "./secrets";
import type { ServerHostPlansInput } from "./servers";
import type { ProvisionResult } from "./types";

/** What {@link planAfterInfrastructure} needs of the run. */
export interface AfterInfrastructureInput {
  plan: DeployPlan;
  /** The infrastructure plan shown before has changes to apply. */
  pending: boolean;
  /** The app's server doesn't exist yet, or its own setup has changes to apply first. */
  serverPending: boolean;
  /** The servers this run's plan makes: anew, or in the place of one that is gone or replaced. */
  unmade: ReadonlySet<string>;
  /** The run creates the app's server. */
  creating: boolean;
  servers: Omit<ServerHostPlansInput, "plan" | "appPending" | "planOnly" | "later">;
  edge: Omit<EdgeOriginStepInput, "plan" | "planOnly" | "pending" | "later">;
  encryption: Omit<DataEncryptionStepInput, "plan" | "planOnly">;
  loadBalancer: {
    stage: LoadBalancerStage | undefined;
    managed: boolean;
    healthGate?: LoadBalancerHealthGateStage | undefined;
  };
  hadAutoscale: boolean;
  hadCrashLoop: boolean;
  /** A preview environment's recipe, for its server. */
  previews?: {
    input: Omit<PreviewsHostInput, "server" | "planOnly">;
    server: () => Promise<PreviewsHostInput["server"]>;
    /** The Cloudflare plan shown before makes the certificate the previews are served with. */
    certificatePending: boolean;
  };
}

/** The host plans among them, and the fields of the result for the others. */
export interface AfterInfrastructurePlans {
  outcomes: HostPlanOutcome[];
  fields: Pick<
    ProvisionResult,
    "originHeaderPlanHash" | "originMtlsPlanHash" | "dataMovePlanHash" | "previewsHostPlanHash"
  >;
  /** What approving a plan that is no host plan of `outcomes` needs typed, by its hash. */
  typed: Record<string, TypedApproval>;
}

/** See the file's comment. Nothing is changed or approved. */
export async function planAfterInfrastructure(
  deps: PhaseDeps,
  input: AfterInfrastructureInput,
  unplanned: Unplanned,
): Promise<AfterInfrastructurePlans> {
  const { plan, serverPending } = input;
  const { command, phase, services } = input.servers;
  const { later } = unplanned;
  const plans: AfterInfrastructurePlans = { outcomes: [], fields: {}, typed: {} };
  if (plan.target.provider === "kubernetes") return plans;
  const step = <T>(what: string, run: () => Promise<T>) => planStep(deps, unplanned, what, run);
  const add = (outcomes: readonly HostPlanOutcome[] | undefined) =>
    plans.outcomes.push(...(outcomes ?? []));
  const fresh = input.creating || input.unmade.has(APP_SERVER);
  /** `setUp`: a server that stays has it already, so only a change of it makes a plan. */
  const afterServer = (what: string, verb: "follow" | "follows", setUp: boolean) =>
    follows(deps, later, {
      plan: what,
      ...(setUp && !fresh
        ? { when: verb === "follow" ? "if they need a change" : "if it needs a change" }
        : {}),
      why: `${upperFirst(what)} ${verb} once the app's server exists and is set up: the run that applies the plans above shows what it needs then and asks for that approval separately.`,
    });

  const edge = await step(
    "The plan for how the edge provider proves itself to your server",
    async () =>
      edgeOriginStep(deps, { ...input.edge, plan, planOnly: true, pending: input.pending, later }),
  );
  Object.assign(plans.fields, edge?.hashes);

  if (plan.dataEncryption !== undefined && serverPending) {
    afterServer("the host plans for encryption at rest", "follow", await keepsUnlockKey(deps));
  } else if (!input.creating) {
    await step("The host plans for encryption at rest", async () => {
      if (
        plan.dataEncryption?.backing === "volume" &&
        input.pending &&
        (await input.encryption.outputs()).crypt_volume === undefined
      ) {
        follows(deps, later, {
          plan: "the host plans for encryption at rest",
          why: "The host plans for encryption at rest follow once the infrastructure plan is applied, because they need the volume it creates: applying it shows each and asks for its approval separately.",
        });
        return;
      }
      const { hostPlans, move } = await dataEncryptionStep(deps, {
        ...input.encryption,
        plan,
        planOnly: true,
        later,
      });
      add(hostPlans);
      if (move !== undefined) {
        plans.fields.dataMovePlanHash = move.planHash;
        plans.typed[move.planHash] = {
          phrase: move.plan.confirmPhrase,
          deletes: move.plan.direction === "out",
        };
      }
    });
  }

  add(
    await step("The host plan for the server's tuning", () =>
      tuneCreatedServers(deps, { plan, services, phase, command, planOnly: true, later }),
    ),
  );

  const { stage, managed } = input.loadBalancer;
  const previous = plan.deployment.loadBalancer;
  const filters = { ...input.servers, plan, planOnly: true };
  const missing = webServers(plan).some((name) => input.unmade.has(name));
  if (managed && stage === "active" && missing) {
    afterServer("the host plans for the load balancer's private network", "follow", false);
  } else if (managed && stage === "prepare" && input.pending) {
    follows(deps, later, {
      plan: "the host plans for the load balancer's private network",
      why: "The host plans that let only the load balancer reach the app's servers follow once the infrastructure plan is applied, because they filter the private network it creates: applying it shows each and asks for its approval separately.",
    });
  } else if (managed && stage === "join" && setsUpInterface(plan)) {
    follows(deps, later, {
      plan: "the host plan for the server's private network",
      why: "The host plan that sets up the server's address in the private network follows once the infrastructure plan is applied, because it needs the interface that plan adds: applying it shows it and asks for its approval separately.",
    });
  } else if (managed && (stage === "prepare" || stage === "active")) {
    add(
      await step("The host plans for the servers' private network", async () =>
        applyPrivateInterfaces(
          deps,
          plan,
          setsUpInterface(plan) ? (allocateLoadBalancerPrivateIps(plan) ?? {}) : {},
          setsUpInterface(plan) ? await input.encryption.outputs() : {},
          filters,
        ),
      ),
    );
    add(
      await step("The host plans for the load balancer's private network", () =>
        applyLoadBalancerPrivateFilters(
          deps,
          plan,
          "install",
          allocateLoadBalancerPrivateIps(plan) ?? {},
          filters,
        ),
      ),
    );
  } else if (managed && stage === "edge" && hasPrivateFilters(previous)) {
    add(
      await step("The host plans for the load balancer's private network", () =>
        applyLoadBalancerPrivateFilters(
          deps,
          plan,
          "remove",
          previous?.serverPrivateIps ?? {},
          filters,
        ),
      ),
    );
  }

  const scales =
    plan.scaling?.autoscale !== undefined || plan.scaling?.workerAutoscale !== undefined;
  if (serverPending) {
    // The credential for servers on demand and its project, which wait for no server.
    await planStep(
      deps,
      unplanned,
      "The servers on demand",
      () =>
        preparePool(deps, {
          plan,
          command,
          remote: () => deployShell(deps, plan, services),
          pool: services.serverPool,
        }),
      true,
    );
    if (scales) {
      const { autoscale } = await readApprovedControllerHashes(deps.paths);
      afterServer("the autoscaling controller's host plans", "follow", autoscale !== undefined);
    } else if (input.hadAutoscale && !fresh) {
      afterServer("the host plan that removes the autoscaling controller", "follows", false);
    }
  } else if (input.loadBalancer.healthGate === "prepare") {
    follows(deps, later, {
      plan: "the autoscaling controller's host plans",
      why: `The autoscaling controller follows on the next \`${command}\` once the deploy publishes the health gate on port 18091 and the active load balancer switches to it.`,
    });
  } else {
    add(
      await step("The autoscaling controller's host plans", async () => {
        const serverReach = await pinnedReach(deps, plan, input.servers.extraOwn);
        const unknown = controlledCopies(plan)
          .map(({ name }) => name)
          .filter((name) => !serverReach.some((reach) => reach.name === name));
        if (unknown.length > 0) {
          follows(deps, later, {
            plan: "the autoscaling controller's host plans",
            why: `The autoscaling controller's host plans follow once each server it starts and stops is set up (${unknown.join(", ")}): \`${command}\` shows them then and asks for each approval separately.`,
          });
          return [];
        }
        const willRunMultiCrashLoop =
          (plan.scaling?.crashLoopRollback !== undefined || input.hadCrashLoop) &&
          (appCopyServers(plan).length > 0 || (plan.servers?.length ?? 0) > 0) &&
          !(
            input.loadBalancer.healthGate === "prepare" &&
            plan.scaling?.crashLoopRollback !== undefined
          );
        return applyAutoscaleController(deps, {
          plan,
          services,
          phase,
          command,
          hadAutoscale: input.hadAutoscale,
          deferLeftCopyKeys: willRunMultiCrashLoop,
          serverReach,
          planOnly: true,
          later,
        });
      }),
    );
  }

  const hasCrashLoop = plan.scaling?.crashLoopRollback !== undefined;
  const runMultiCrashLoop =
    appCopyServers(plan).length > 0 ||
    ((hasCrashLoop || input.hadCrashLoop) && (plan.servers?.length ?? 0) > 0);
  if (runMultiCrashLoop) {
    if (serverPending) {
      if (hasCrashLoop) {
        const hashes = await readApprovedControllerHashes(deps.paths);
        afterServer(
          "the crash-loop controller's host plans",
          "follow",
          hashes["crash-loop"] !== undefined,
        );
      } else if (input.hadCrashLoop && !fresh) {
        afterServer("the host plan that removes the crash-loop controller", "follows", false);
      }
    } else if (input.loadBalancer.healthGate === "prepare" && hasCrashLoop) {
      follows(deps, later, {
        plan: "the crash-loop controller's host plans",
        why: `The crash-loop rollback controller follows on the next \`${command}\` once the deploy publishes the health gate on port 18091 and the active load balancer switches to it.`,
      });
    } else {
      add(
        await step("The crash-loop controller's host plans", async () => {
          const serverReach = await pinnedReach(deps, plan, input.servers.extraOwn);
          if (hasCrashLoop) {
            const unknown = crashLoopKeptCopies(plan)
              .map(({ name }) => name)
              .filter((name) => !serverReach.some((reach) => reach.name === name));
            if (unknown.length > 0) {
              follows(deps, later, {
                plan: "the crash-loop controller's host plans",
                why: `The crash-loop rollback controller's host plans follow once each kept copy server is set up (${unknown.join(", ")}): \`${command}\` shows them then and asks for each approval separately.`,
              });
              return [];
            }
          }
          return applyMultiServerCrashLoop(deps, {
            plan,
            services,
            phase,
            command,
            hadCrashLoop: input.hadCrashLoop,
            serverReach,
            planOnly: true,
            later,
          });
        }),
      );
    }
  }

  const { previews } = input;
  if (previews !== undefined && serverPending) {
    afterServer("the previews' host plan", "follows", input.encryption.hadDeployment);
  } else if (previews?.certificatePending === true) {
    follows(deps, later, {
      plan: "the previews' host plan",
      why: "The previews' host plan follows once the Cloudflare plan is applied, because it installs the certificate that one makes: applying it shows the host plan and asks for its approval separately.",
    });
  } else if (previews !== undefined) {
    const host = await step("The previews' host plan", async () =>
      applyPreviewsHostPlan(deps, plan, {
        ...previews.input,
        server: await previews.server(),
        planOnly: true,
      }),
    );
    if (host !== undefined) {
      if (host.tls !== undefined) add([host.tls]);
      plans.fields.previewsHostPlanHash = host.hash;
      if (host.typed !== undefined) plans.typed[host.hash] = host.typed;
    }
  }
  return plans;
}

/**
 * How the controller reaches the app's extra servers, from what this computer already knows: the
 * recorded addresses and the host keys pinned for them, without connecting to one or pinning a key.
 * A server that isn't known yet is left out.
 */
async function pinnedReach(
  deps: PhaseDeps,
  plan: DeployPlan,
  extraOwn: readonly ExtraOwnServerRun[],
): Promise<ServerReach[]> {
  const addresses = (await readServerAddresses(deps.paths)).servers ?? {};
  const pinned = (await readTextIfExists(deps.paths.files.knownHosts)) ?? "";
  const reach: ServerReach[] = [];
  for (const { name } of extraCloudServers(plan)) {
    const address = addresses[name];
    if (address === undefined) continue;
    const inside = await privateReach(deps, plan, name, { port: 22, own: false });
    const host = inside?.host ?? address.ipv4;
    const hostName = knownHostsName(host, inside?.port ?? 22);
    const keys = [hostName, knownHostsName(address.ipv4)]
      .map((known) => keysFor(pinned, known))
      .find((found) => found.length > 0);
    if (keys === undefined) continue;
    reach.push({
      name,
      host,
      knownHosts: `${keys.map((key) => `${hostName} ${key}`).join("\n")}\n`,
    });
  }
  for (const run of extraOwn) reach.push(await extraOwnReach(deps, run));
  return reach;
}
