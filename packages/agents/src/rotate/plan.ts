/**
 * A rotation of services' credentials as a plan (025 plan.md 2.–3., FR-2502, FR-2503): each
 * secret's step from the catalog's recipe in the order `rotate.sh` runs it, the run on each server
 * (on an extra server its `begin` before the app's server's whole run and its `finish` after, split
 * placement), what each step costs the running app, and the hash its approval is bound to.
 */
import { isDeepStrictEqual } from "node:util";
import { CREATED_GIVEN_UP_TEXT } from "@opscrew/connector-ssh-host";
import { canonicalJson, listText, sha256Hex, toPosixRelative } from "@opscrew/core";
import {
  POSTGRES_RUNTIME_SECRET,
  type RotateStep,
  renderRotateScript,
  type SecretRotation,
  type ServiceContext,
  serviceRotation,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  createdCopies,
  type DeployPlan,
  hasRemoteAppCopies,
  linuxGsmOf,
  type PlanService,
  poolerName,
  postgresPooler,
  replicasOn,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { SecretPlace } from "../provision/secrets";
import type { CoveringApproval } from "../provision/server-secrets";
import { APPROVAL_SECONDS, requestApproval } from "../shared/approvals";
import { serverWords } from "../shared/server-address";
import { extraServers, hasExtraServers } from "../shared/servers";
import { passwordKey } from "../vpn/grants";
import {
  appConsequence,
  appFingerprints,
  appSecretLines,
  pairFingerprint,
  serviceFingerprints,
} from "./app-values";
import { credentialsRecordFile } from "./record";
import type { HostWords } from "./services-host";
import { type GrantLogin, replicatorKept } from "./values";
import type { RotationValues, ValuePair } from "./values-pending";

/**
 * About how long the app's switch to the new values takes, which a swap's or a restart's window
 * adds to the service's own seconds (plan, Decisions 2).
 */
export const SWITCH_SECONDS = 30;

/**
 * About how long a PostgreSQL's pooler (050) takes to be created again and pass its health check,
 * which the runtime password's window adds: `rotate.sh` creates it again between the change and the
 * app's switch.
 */
const POOLER_SECONDS = 5;

/** One secret's rotation on its server: the catalog's recipe as `rotate.sh` runs it. */
export interface ServiceStep {
  service: PlanService;
  /** `app`, or the extra server the service runs on. */
  server: string;
  /** The recipe: its secrets, mode, seconds and whether the service is created again. */
  rotation: SecretRotation;
  /**
   * The device whose own login (018's grants) the step rotates, by the service's `rotation.grant`;
   * `rotation` is then that login's: `dual`, of none of the service's secrets.
   */
  device?: string;
  /** The step `rotate.sh` runs. */
  step: RotateStep;
  /**
   * True for the step on a PostgreSQL standby's server (057): its env file only, so the values are
   * there when it becomes the primary; nothing runs or restarts there (the standby replays the
   * primary's change, and a promotion creates its pooler again).
   */
  standby?: true;
}

/**
 * The context the catalog renders `service`'s start command and rotation steps with, as for a
 * rendered file: no secret, since a value reaches the container only as its env.
 */
export function rotationContext(plan: DeployPlan, service: PlanService): ServiceContext {
  return {
    plan,
    service,
    secretRef: (name) => {
      throw new Error(`${service.name}'s secret ${name} cannot appear in a rotation's step`);
    },
  };
}

/**
 * True when `running`, the start of `service`'s container as Docker holds it, is the catalog's
 * (a start from before 025 keeps no copy of the service's value in its container).
 */
export function startsMatch(
  plan: DeployPlan,
  service: PlanService,
  running: { entrypoint?: unknown; command?: unknown },
): boolean {
  const spec = serviceSpec(service.kind);
  const ctx = rotationContext(plan, service);
  const entrypoint = spec.entrypoint?.(ctx);
  const command = spec.command?.(ctx);
  return (
    (entrypoint === undefined || isDeepStrictEqual(running.entrypoint, entrypoint)) &&
    (command === undefined || isDeepStrictEqual(running.command, command))
  );
}

/**
 * The steps of the running ones of `services` (an off service changes on this computer only), in
 * their order, each service's in its recipe's order, then the env file of each one's standby on
 * the standby's server ({@link standbyStep}).
 * @throws OpsCrewError where a recipe refuses the service (Garage's key without a bucket).
 */
export function serviceSteps(plan: DeployPlan, services: readonly PlanService[]): ServiceStep[] {
  const running = services.filter((service) => service.enabled);
  const standbys = [APP_SERVER, ...extraServers(plan)].flatMap((server) =>
    replicasOn(plan, server)
      .filter((service) => running.includes(service))
      .map((service) => standbyStep(service, server)),
  );
  return [
    ...running.flatMap((service) => {
      const ctx = rotationContext(plan, service);
      return serviceRotation(service).secrets.map((rotation) => ({
        service,
        server: service.server ?? APP_SERVER,
        rotation,
        step: {
          service: service.name,
          envFile: `${service.name}.env`,
          mode: rotation.mode,
          secrets: rotation.secrets,
          begin: rotation.begin(ctx),
          finish: rotation.finish(ctx),
          recreate: rotation.recreate,
          ...(rotation.undo === undefined ? {} : { undo: rotation.undo(ctx) }),
        },
      }));
    }),
    ...standbys,
  ];
}

/**
 * The step on `server`, where `service`'s standby runs (057): `rotate.sh` writes its env file with
 * the new values, and nothing else. No command runs in the standby (it replays the primary's
 * change and takes no write), and neither it nor its pooler is created again: a fenced old primary
 * stays stopped, and a promotion creates the pooler again on the new values.
 */
function standbyStep(service: PlanService, server: string): ServiceStep {
  return {
    service,
    server,
    standby: true,
    rotation: {
      secrets: [],
      mode: "dual",
      recreate: false,
      begin: () => [],
      finish: () => [],
    },
    step: {
      service: service.name,
      envFile: `${service.name}.env`,
      mode: "dual",
      secrets: [],
      begin: [],
      finish: [],
      recreate: false,
    },
  };
}

/**
 * The steps that rotate each of `grants` (Valkey's, Redis's and Dragonfly's device logins) on its
 * service's server: the catalog's `rotation.grant`, which adds the new password beside the old one
 * and later drops the old.
 */
export function grantSteps(grants: readonly GrantLogin[]): ServiceStep[] {
  return grants.map(({ device, service }) => {
    const recipe = serviceSpec(service.kind).rotation.grant;
    if (recipe === undefined) throw new Error(`${service.kind} has no device logins to rotate.`);
    const begin = recipe.begin(device);
    const finish = recipe.finish(device);
    return {
      service,
      device,
      server: service.server ?? APP_SERVER,
      rotation: {
        secrets: [],
        mode: "dual",
        recreate: false,
        begin: () => begin,
        finish: () => finish,
      },
      step: {
        service: service.name,
        envFile: `${service.name}.env`,
        mode: "dual",
        begin,
        finish,
        recreate: false,
      },
    };
  });
}

/**
 * The old and the new value `rotate.sh` gets for `step`: a device login's passwords, else none for
 * a step of several secrets.
 */
export function stepValues(step: ServiceStep, values: RotationValues): ValuePair {
  if (step.device !== undefined) {
    return values.grants?.[passwordKey(step.device, step.service.name)] ?? { old: "", new: "" };
  }
  const [secret, ...more] = step.rotation.secrets;
  const pair = secret === undefined ? undefined : values.services[step.service.name]?.[secret];
  return more.length > 0 || pair === undefined ? { old: "", new: "" } : pair;
}

/** One server's part of a rotation: its steps and its `rotate.sh`. */
export interface ServerRun {
  /** `app`, or an extra server's name. */
  server: string;
  steps: ServiceStep[];
  /** The script, rendered for this server and these steps; it holds no value. */
  script: string;
}

/**
 * The servers a rotation of `steps` runs on: the app's server (its settings change with every
 * service's), then each extra server with a step, in the plan's order. None without a step, unless
 * `app`: the app's own secrets change, which only the app's server's run (no step) switches to.
 */
export function serverRuns(
  plan: DeployPlan,
  steps: readonly ServiceStep[],
  app = false,
): ServerRun[] {
  if (steps.length === 0 && !app) return [];
  const copies = new Set(appCopyServers(plan));
  return [APP_SERVER, ...extraServers(plan)]
    .map((server) => ({ server, steps: steps.filter((step) => step.server === server) }))
    .filter((run) => run.server === APP_SERVER || run.steps.length > 0 || copies.has(run.server))
    .map((run) => ({
      ...run,
      script: `${renderRotateScript(
        plan,
        run.steps.map((step) => step.step),
        run.server,
      ).join("\n")}\n`,
    }));
}

/** What a rotation's approval names and its hash binds. */
export interface RotationPlan {
  /** The services rotated, by plan name, in the plan's order. */
  services: readonly PlanService[];
  values: RotationValues;
  runs: readonly ServerRun[];
  /** The deploy secrets replaced. */
  secrets: readonly SecretPlace[];
  /** The repository's Git host; its words are not in the hash. */
  host: HostWords;
  /** That OpsCrew can't see whether a deploy runs, if so. */
  unseen?: readonly string[];
  /**
   * The plan that writes the secrets on the app's server, when this approval covers it too (where the
   * user releases the app, feature 123): its hash and what it shows.
   */
  store?: { hash: string; details: string };
}

/** The hash of an approval for the rotation or undo `hash` that covers the write of `store` too. */
export function approvalHash(hash: string, store: RotationPlan["store"]): string {
  return store === undefined
    ? hash
    : sha256Hex(canonicalJson({ rotation: hash, store: store.hash }));
}

/** What an approval that covers the write of the secrets shows of it. */
const storeLines = (store: RotationPlan["store"]): string[] =>
  store === undefined || store.details === "" ? [] : ["", store.details, ""];

/**
 * The SHA-256 a rotation's approval is bound to: the environment and app, the services, each
 * server's script, the deploy secrets, the servers created on demand, and a fingerprint of each old
 * and new value and device login's password (so each rotation has its own hash, never the values themselves).
 */
export function rotationHash(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  input: Omit<RotationPlan, "host" | "unseen">,
) {
  const created = createdCopies(plan).map((copy) => copy.server);
  return sha256Hex(
    canonicalJson({
      rotation: "services",
      environment: deps.paths.environment,
      app: plan.app.name,
      services: input.services.map((service) => service.name),
      values: serviceFingerprints(input.values.services),
      servers: input.runs.map((run) => ({ server: run.server, script: sha256Hex(run.script) })),
      secrets: input.secrets,
      ...(created.length === 0 ? {} : { created }),
      ...(input.values.grants === undefined
        ? {}
        : {
            grants: Object.entries(input.values.grants).map(([grant, pair]) => ({
              grant,
              ...pairFingerprint(pair),
            })),
          }),
      ...(input.values.app === undefined ? {} : { appValues: appFingerprints(input.values.app) }),
    }),
  );
}

/** The hash an undo of the rotation `hash` is approved by. */
export function undoHash(hash: string): string {
  return sha256Hex(canonicalJson({ undo: hash }));
}

/** What one step costs the running app, in a sentence. */
function costText(plan: DeployPlan, step: ServiceStep): string {
  const { title } = serviceSpec(step.service.kind);
  if (linuxGsmOf(plan) !== undefined) return nativeCostText(step);
  const { mode, seconds = 0, recreate, closesConnections } = step.rotation;
  const pooled =
    postgresPooler(step.service) && step.rotation.secrets.includes(POSTGRES_RUNTIME_SECRET);
  const window = seconds + SWITCH_SECONDS + (pooled ? POOLER_SECONDS : 0);
  switch (mode) {
    case "dual":
      return recreate
        ? `seamless for the app: ${title} restarts with the new value beside the old one (about ${seconds} seconds, answering no one meanwhile), and the old one works until the app runs on the new.`
        : `seamless: ${title} accepts the old and the new value until the app runs on the new one, then only the new one.`;
    case "swap":
      return `a short swap: new connections the running app opens to ${title} fail for about ${window} seconds, from the change until the app's switch; ${pooled ? `its pooler ${poolerName(step.service)} is created again with the new value in between (about ${POOLER_SECONDS} seconds), which closes the app's connections through it` : closesConnections === true ? `its open connections are closed too, and the app's clients reconnect with the new value after the switch` : "open connections stay"}.`;
    case "restart":
      return `a restart: ${title} restarts with the new value (about ${seconds} seconds, answering no one meanwhile), and new connections the running app opens to it fail until its switch, about ${window} seconds in all.`;
  }
}

/** {@link costText} for a native LinuxGSM game (093), whose login OpsCrew never writes into its config. */
function nativeCostText(step: ServiceStep): string {
  const { title } = serviceSpec(step.service.kind);
  const { mode, seconds = 0, recreate, closesConnections } = step.rotation;
  const pooled =
    postgresPooler(step.service) && step.rotation.secrets.includes(POSTGRES_RUNTIME_SECRET);
  const restarts = mode === "restart" || recreate;
  const cost = [
    ...(restarts
      ? [
          `${title} restarts with the new value (about ${seconds} seconds, answering no one meanwhile)`,
        ]
      : []),
    ...(pooled
      ? [
          `its pooler ${poolerName(step.service)} is created again (about ${POOLER_SECONDS} seconds), which closes the game's connections through it`,
        ]
      : closesConnections === true
        ? ["its open connections are closed"]
        : []),
  ];
  return `${cost.length === 0 ? "" : `${cost.join("; ")}; `}the old value stops working, so the game can't open a new connection until you put the new one in its or its plugin's config and restart the game.`;
}

/** The lines naming each credential and what its change costs. */
function credentialLines(plan: DeployPlan, input: RotationPlan): string[] {
  const steps = input.runs.flatMap((run) => run.steps);
  const native = linuxGsmOf(plan) !== undefined;
  const where = (step: ServiceStep) =>
    hasExtraServers(plan) ? ` on ${serverWords(step.server)}` : "";
  const logins = steps.flatMap((step) => {
    if (step.device === undefined) return [];
    const { title } = serviceSpec(step.service.kind);
    return [
      `${step.device}'s login to ${step.service.name} (${title})${where(step)}: seamless for the ${native ? "game" : "app"}: ${title} accepts the old and the new password until ${native ? "the env files are in place" : "the app's switch"}, then only the new one, which OpsCrew shows once at the end.`,
    ];
  });
  return [
    ...input.services.flatMap((service) => {
      const { title } = serviceSpec(service.kind);
      if (!service.enabled) {
        return [
          `${service.name} (${title}) is off: only the values this computer keeps change, and it starts with the new ones.`,
        ];
      }
      const kept = replicatorKept(service);
      const mine = steps.filter(
        (step) => step.service.name === service.name && step.device === undefined,
      );
      return [
        ...mine
          .filter((step) => step.standby !== true)
          .map(
            (step) =>
              `${service.name} (${title})${where(step)}, its ${listText([...step.rotation.secrets])}: ${costText(plan, step)}`,
          ),
        ...mine
          .filter((step) => step.standby === true)
          .map(
            (step) =>
              `${service.name}'s standby on ${serverWords(step.server)}: its env file ${step.step.envFile} gets the new values too, so they are there if it becomes the primary; nothing restarts there.`,
          ),
        ...(kept === undefined ? [] : [kept]),
      ];
    }),
    ...logins,
  ];
}

/** The secrets by name and where they are: at the Git host, or on the app's own server. */
function secretsText({ secrets, host }: RotationPlan): string {
  const names = secrets.map((place) => place.name);
  if (onServer(secrets)) {
    return `The deploy secret${names.length === 1 ? "" : "s"} ${listText(names)} on the app's server`;
  }
  const environment = secrets.find((place) => place.environment !== undefined)?.environment;
  return host.secretsText(names, environment);
}

/** A rotation's secrets are all in one place: it changes none of those the build reads. */
const onServer = (secrets: readonly SecretPlace[]): boolean =>
  secrets.some((place) => place.on === "server");

/** The step that replaces the secrets. */
const replacedText = (input: RotationPlan): string => {
  const how =
    input.store !== undefined
      ? input.store.details === ""
        ? "which the server has already"
        : "by the plan below, under this same approval"
      : onServer(input.secrets)
        ? "by a plan of its own that you approve next, before anything changes"
        : input.host.upload;
  return `${secretsText(input)} ${input.secrets.length === 1 ? "is" : "are"} replaced with the new values, ${how}.`;
};

/** What becomes of the copies on the servers `created` on demand, which only the app's server reaches. */
function createdText(created: readonly string[]): string {
  return `On the servers created on demand (${listText(created)}), through the app's server: each copy there started again with the new env files, one after the other. One that can't be reached doesn't stop the rotation: it gets no requests, and the app's server deletes it ${CREATED_GIVEN_UP_TEXT}.`;
}

/** The app's switch in words, by its deploy strategy. */
function switchText(plan: DeployPlan): string {
  return plan.deploy.strategy === "rolling"
    ? "the app's rolling switch to them with the image that runs (no request fails, nothing is pulled)"
    : "the app restarted with them on the image that runs, as its deploys do (nothing is pulled)";
}

/**
 * Asks the rotation's approval, bound to `hash` (its {@link rotationHash}; `remote-exec`, as 024's
 * restore; `--approve <hash>` in a script), listing each credential and what it costs, then each
 * step in order.
 * With `input.store` it covers the write of the secrets too, which gets what this returns.
 * @throws PlanRefusedError when it is not given.
 */
export async function approveRotation(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: RotationPlan,
  hash: string,
  again: string,
): Promise<CoveringApproval> {
  const approvedAs = approvalHash(hash, input.store);
  const { environment } = deps.paths;
  const names = listText(input.values.names);
  const extras = input.runs.filter((run) => run.server !== APP_SERVER);
  const app = input.runs.find((run) => run.server === APP_SERVER);
  const servicesOf = (run: ServerRun) =>
    listText([...new Set(run.steps.map((step) => step.service.name))]);
  const record = toPosixRelative(deps.paths.root, credentialsRecordFile(deps.paths));
  const copies = appCopyServers(plan);
  const multiCopy = hasRemoteAppCopies(plan);
  const created = createdCopies(plan).map((copy) => copy.server);
  const serviceExtras = extras.filter((run) => run.steps.length > 0);
  const copyRuns = copies
    .map((name) => extras.find((run) => run.server === name))
    .filter((run): run is ServerRun => run !== undefined);
  const native = linuxGsmOf(plan) !== undefined;
  const steps =
    app === undefined
      ? ["No server runs them, so nothing else changes."]
      : multiCopy
        ? [
            input.host.holds,
            replacedText(input),
            ...serviceExtras.map(
              (run) =>
                `On ${serverWords(run.server)} (rotate.sh begin): deploys held there, and ${servicesOf(run)} ${run.steps.length === 1 ? "gets its" : "get their"} new values and env files.`,
            ),
            `On the app's server (rotate.sh begin): deploys held there${app.steps.length === 0 ? "" : `, ${servicesOf(app)} changed to the new values`}, the new env files and ${switchText(plan)}.`,
            ...copyRuns.map(
              (run) =>
                `On ${serverWords(run.server)} (rotate.sh ${run.steps.length > 0 ? "switch" : "begin"}): the new env files and ${switchText(plan)}.`,
            ),
            ...(created.length === 0 ? [] : [createdText(created)]),
            `On the app's server and its extra servers (rotate.sh finish): the old values dropped and deploys released.`,
            `Deploys resume, ${record} records the rotation, and the recovery copy is refreshed.`,
          ].map((line, i) => `${i + 1}. ${line}`)
        : [
            input.host.holds,
            replacedText(input),
            ...extras.map(
              (run) =>
                `On ${serverWords(run.server)} (rotate.sh begin): deploys held there, and ${servicesOf(run)} ${run.steps.length === 1 ? "gets its" : "get their"} new values and env files.`,
            ),
            `On the app's server (rotate.sh): deploys held there${app.steps.length === 0 ? "" : `, ${servicesOf(app)} changed to the new values`}, ${native ? "the new app.env for the game" : `the new env files, ${switchText(plan)}`}, then the old values dropped there.`,
            ...extras.map(
              (run) => `On ${serverWords(run.server)} (rotate.sh finish): the old values dropped.`,
            ),
            `Deploys resume, ${record} records the rotation, and the recovery copy is refreshed.`,
          ].map((line, i) => `${i + 1}. ${line}`);
  const consequence = appConsequence(plan, input.values.app);
  const lines = [
    ...(consequence === undefined ? [] : [consequence.line]),
    `New values made on this computer replace those of ${names} in ${environment}; neither the old nor the new ones are ever shown.`,
    ...credentialLines(plan, input),
    ...appSecretLines(input.values.app),
    ...steps,
    ...(app === undefined || !native
      ? []
      : [
          "OpsCrew doesn't write a login into the game's or a plugin's config, and doesn't restart the game. Afterwards, copy the new values from app.env into that config and restart the game: until then it can't log in.",
        ]),
    ...(app === undefined
      ? []
      : [
          `OpsCrew leaves a one-time approval of each run in the app's folder on its server, valid for ${APPROVAL_SECONDS / 60} minutes. The old values stay on this computer until the rotation is done: if a step fails, \`${again}\` goes on from where it stopped, and \`${again} --undo\` puts the old values back until they are dropped.`,
        ]),
    ...(app === undefined ? [] : [...input.host.notes, ...(input.unseen ?? [])]),
    ...storeLines(input.store),
    `Rotation hash: ${approvedAs}`,
  ];
  const approval = await requestApproval(deps, {
    // The write of the secrets is a plan of the server, and asks for an approval of that kind.
    ...(input.store === undefined ? {} : { kind: "host-apply" as const }),
    title: `Rotate the credentials of ${names} in ${environment}`,
    details: lines.join("\n"),
    hash: approvedAs,
    guard: consequence?.guard,
    refused: {
      plan: `rotation of ${names}`,
      unchanged: `Nothing on the servers or in ${input.host.name} was changed.`,
      again,
    },
  });
  return { approval, approvedAs };
}

/**
 * Asks the approval of the undo of the rotation `hash` (`remote-exec`, bound to {@link undoHash}):
 * on the app's server first, then each extra server, the old values back, and the deploy secrets.
 * @throws PlanRefusedError when it is not given.
 */
export async function approveUndo(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: RotationPlan,
  hash: string,
  again: string,
): Promise<CoveringApproval> {
  const undo = approvalHash(undoHash(hash), input.store);
  const { environment } = deps.paths;
  const names = listText(input.values.names);
  const back = `${secretsText(input)} get the old values back.`;
  const steps =
    input.runs.length === 0
      ? ["No server runs them: the new values are forgotten on this computer."]
      : [
          input.host.holds,
          back,
          ...input.runs.map(
            (run) =>
              `On ${serverWords(run.server)} (rotate.sh --undo): the old env files back, ${run.server === APP_SERVER && linuxGsmOf(plan) === undefined ? "each service's change undone and the app switched back to the old values" : "each service's change undone"}, where the rotation began there.`,
          ),
          "Deploys resume, and the new values are forgotten on this computer.",
        ].map((line, i) => `${i + 1}. ${line}`);
  const approval = await requestApproval(deps, {
    ...(input.store === undefined ? {} : { kind: "host-apply" as const }),
    title: `Put the old values of ${names} back in ${environment}`,
    details: [
      `The rotation ${hash} of ${names} in ${environment} stopped before it finished; its old values come back, and the new ones are dropped.`,
      ...steps,
      ...(input.runs.length === 0 ? [] : [...input.host.notes, ...(input.unseen ?? [])]),
      ...storeLines(input.store),
      `Undo hash: ${undo}`,
    ].join("\n"),
    hash: undo,
    refused: {
      plan: `undo of the rotation of ${names}`,
      unchanged: `Nothing on the servers or in ${input.host.name} was changed.`,
      again: `${again} --undo`,
    },
  });
  return { approval, approvedAs: undo };
}
