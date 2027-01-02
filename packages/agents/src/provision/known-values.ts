/**
 * The app's values on a second computer (#580). OpsCrew makes an app's passwords and secrets once
 * and keeps them on the computer that did, since GitHub gives a secret's value back to nobody. So a
 * computer without them would make new ones, and one with older ones would put those back: both are
 * stopped here, before anything is asked or changed. One function decides it for each value and
 * every road, {@link valueState}; the roads differ in what they can see ({@link Seen}):
 * {@link requireNewestValues} GitHub's date of each secret, {@link requireKnownValues} only that the
 * app is there (the other Git hosts), and {@link requireSameValues} the values themselves (a
 * Portainer, a hosting account, the user's own Swarm, a Kubernetes cluster). {@link settle} then asks once, or stops.
 *
 * Nobody is left without a way on: in a terminal the user may confirm, by typing the app's name, that
 * the app gets this computer's values or new ones, told what that breaks. Not for a service whose
 * data keeps its password, which OpsCrew can't change there: the user is told where the value is and
 * how to bring it here. Scripts and MCP clients stop.
 */
import { isAbsolute, join } from "node:path";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import { exists, isForbidden, listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  isBuildValue,
  k8sAppSecretName,
  k8sDatabaseName,
  onSwarm,
  portainerSecretVariables,
  portainerStackName,
  secretVariables,
  serviceEnvSecret,
  serviceSpec,
  siteEnvSecret,
  swarmAppVariable,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isHostingTarget,
  isManagedCloudTarget,
  isServerlessTarget,
} from "@opscrew/plan-schema";
import type { z } from "zod";
import type { PhaseDeps } from "../context";
import { isOwnSwarmPlan } from "../own/swarm";
import { restoreCommand } from "../secrets/store";
import { parseDotenv } from "../shared/app-env";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import {
  type DatedRepository,
  keptSecretDate,
  keptStoreVersion,
  readSecretDates,
  secretUpdatedAt,
} from "../shared/secret-dates";
import { hasDeployment } from "../shared/server-address";
import { readAppValues } from "../values/record";
import type { GitHubSetup } from "./credentials";
import type { GitPlatformSetup } from "./git-platform";
import { platformSecretsScope } from "./platform-environment";
import { deploySecretPlace, placeText, readSecretsRecord, type SecretPlace } from "./secrets";
import {
  acceptServerSecrets,
  lookAtServerSecrets,
  type ServerSecretsServices,
} from "./server-secrets";

const NOTHING = "Nothing was changed.";

/**
 * Whether the app is set up; `unchecked` when the token may not look (the refusal's message): only
 * for a plan (`mayRefuse`), which then counts an app that was applied before as set up.
 */
export type SetUp = boolean | { unchecked: string };

/** Whether a run changes nothing whatever happens: only then may a token be refused a look. */
export const onlyPlans = (options: {
  planOnly?: boolean | undefined;
  approveHashes?: readonly string[] | undefined;
}): boolean => options.planOnly === true && (options.approveHashes ?? []).length === 0;

/** The Git host that refused the look at the app's values, and its message. */
interface Unchecked {
  host: string;
  refusal: string;
}

/** What a stop says when nothing but an earlier apply says that the app is set up. */
const uncheckedText = (unchecked: Unchecked | undefined) =>
  unchecked === undefined
    ? ""
    : ` The token couldn't check whether ${unchecked.host} has them: ${unchecked.refusal.replace(/\.$/, "")}. The app was applied before, so this plan counts its values as there.`;

/** `hint` of such a stop, after the other way on: the values may never have got to the Git host. */
const uncheckedHint = (unchecked: Unchecked | undefined, hint: string) =>
  unchecked === undefined
    ? hint
    : `Plan with a token that may read them: the plan goes on if ${unchecked.host} has none. Otherwise, ${hint.charAt(0).toLowerCase()}${hint.slice(1)}`;

const passwordOf = (service: string) => `the password of ${service}`;

/** Generated values of the app: its own variables, and the services with theirs, by name. */
interface Values {
  app: readonly string[];
  services: readonly string[];
}

/** `values` as messages name them. */
const labels = ({ app, services }: Values): string[] => [...app, ...services.map(passwordOf)];

/** The names in the values file a script gives (`OPSCREW_APP_ENV_FILE`); none in a terminal. */
async function givenNames(
  deps: PhaseDeps,
  options: { terminalToo?: true } = {},
): Promise<ReadonlySet<string>> {
  const file = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  if ((deps.interactive && options.terminalToo !== true) || !file) return new Set();
  const text = await readTextIfExists(isAbsolute(file) ? file : join(deps.paths.root, file));
  const values = parseDotenv(text ?? "");
  return new Set([...values].filter(([, value]) => value !== "").map(([name]) => name));
}

/** What OpsCrew generated for the plan's app and something reads; `given` variables left out. */
function generatedNames(plan: DeployPlan, given: ReadonlySet<string>): Values {
  return {
    app: plan.app.env
      .filter((v) => v.source === "generated" && !given.has(v.name))
      .map((v) => v.name),
    services: plan.services
      .filter((service) => service.enabled && secretVariables(plan, service).length > 0)
      .map(({ name }) => name),
  };
}

/** Those of `services` whose data keeps the password, so that a new one would lock the app out. */
function lockedServices(plan: DeployPlan, services: readonly string[]): string[] {
  return plan.services
    .filter(({ name, kind }) => services.includes(name) && serviceSpec(kind).loginInData === true)
    .map(({ name }) => name);
}

/** Whether only the app's build reads the variable `name`. */
const buildValue = (plan: DeployPlan, name: string) =>
  plan.app.env.some((variable) => variable.name === name && isBuildValue(variable));

/**
 * Where a person can read `values` of the running app, by the names they have there, and the
 * `generated_values.json` that holds them; `undefined` where nobody can (a site's are in GitHub, and
 * one that only the build reads is in nothing that runs).
 */
function runningValues(
  plan: DeployPlan,
  values: Values,
): { where: string; file: string } | undefined {
  const { target, app } = plan;
  if (
    isServerlessTarget(target) ||
    (isManagedCloudTarget(target) && !("compute" in target && target.compute === "ec2-compose"))
  ) {
    return undefined;
  }
  const portainer = target.provider === "portainer";
  const stack = portainerStackName(plan);
  const swarm = isOwnSwarmPlan(plan);
  /** Where the service `name` (the app: `app`) has its variables. */
  const placeOf = (name: string, server?: string) => {
    if (target.provider === "kubernetes") {
      const service = plan.services.find((one) => one.name === name);
      const secret =
        service === undefined ? k8sAppSecretName(plan) : k8sDatabaseName(plan, service);
      return `the Secret ${secret} (\`kubectl get secret ${secret} -n ${target.namespace} --template='{{.data.NAME | base64decode}}'\` shows one: put its name for NAME)`;
    }
    if (portainer) return `the stack ${stack} in Portainer`;
    if (swarm) return `\`docker service inspect ${stack}_${name}\` on the manager`;
    const on =
      server === undefined || server === APP_SERVER ? "the app's server" : `the server ${server}`;
    return `/srv/apps/${app.name}/${name}.env on ${on}`;
  };
  const names = new Map<string, string[]>();
  const at = (place: string, name: string) => names.set(place, [...(names.get(place) ?? []), name]);
  const file: z.input<typeof GeneratedValuesSchema> = {};
  for (const service of plan.services.filter(({ name }) => values.services.includes(name))) {
    const { name, kind } = service;
    for (const { secret, variable, before } of secretVariables(plan, service)) {
      // A stack's own variable holds the password alone.
      const inStack = portainerSecretVariables(plan).find(
        (one) => portainer && one.service === name && one.secret === secret,
      )?.variable;
      at(placeOf(name, service.server), inStack ?? variable);
      const value =
        inStack === undefined && before !== ""
          ? `<${variable} after ${before}>`
          : `<${inStack ?? variable}>`;
      if (kind === "postgres" && secret === "password") file.dbPassword = value;
      else {
        file.services = { ...file.services, [name]: { ...file.services?.[name], [secret]: value } };
      }
    }
  }
  for (const name of values.app.filter((one) => !buildValue(plan, one))) {
    // Portainer shows the stack's variables, which a Swarm's may hold under another name.
    const held = portainer && onSwarm(plan) ? swarmAppVariable(name) : name;
    at(
      isHostingTarget(target) ? "shared/.env in the app's folder on the account" : placeOf("app"),
      held,
    );
    file.env = { ...file.env, [name]: `<${held}>` };
  }
  if (names.size === 0) return undefined;
  return {
    where: listText([...names].map(([place, held]) => `${listText(held)} in ${place}`)),
    file: JSON.stringify(file),
  };
}

/** How the user brings `values` of the running app to this computer by hand; "" where nobody can. */
async function bringHint(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  values: Values,
  again: string,
): Promise<string> {
  const running = runningValues(plan, values);
  if (running === undefined) return "";
  const file = generatedValuesFile(deps);
  const beside = (await exists(file)) ? ", beside what it has" : "";
  const built = values.app.filter((name) => buildValue(plan, name));
  const unread =
    built.length === 0
      ? ""
      : ` Only the app's build uses ${listText(built)}, so no running app has ${built.length === 1 ? "it" : "them"}.`;
  return ` Or bring them yourself: the running app has ${running.where}. Write them into ${file} as \`${running.file}\`${beside}, then run \`${again}\` again.${unread}`;
}

/** The values file as a way on for the variables `names`, none of them a service's. */
function fileHint(names: readonly string[], options: { terminalToo?: boolean } = {}): string {
  const file = "file that OPSCREW_APP_ENV_FILE names can give";
  return options.terminalToo === true
    ? ` The ${file} the current ${listText([...names])} too.`
    : ` In a script, the ${file} the current ${listText([...names])} too.`;
}

/** Asks for the app's name in a terminal; `refused` says why it stops when the user doesn't type it. */
async function confirmByName(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { title: string; details: readonly string[]; refused: string; hint: string },
): Promise<void> {
  const decision = await deps.approvals.request({
    kind: "github-secrets",
    title: input.title,
    details: input.details.filter((line) => line !== "").join("\n"),
    confirmPhrase: plan.app.name,
  });
  if (decision.approved) return;
  throw new OpsCrewError("APPROVAL_REFUSED", `${input.refused} ${NOTHING}`, { hint: input.hint });
}

/** What new `values` break, a line each for the app's own and its services'. */
const newBreaks = ({ app, services }: Values): string[] => [
  ...(app.length === 0
    ? []
    : [
        `With a new ${listText([...app])}, people are logged out, tokens the app issued stop working, and what it encrypted with the old value can't be read any more.`,
      ]),
  ...(services.length === 0
    ? []
    : [
        `With new passwords of ${listText([...services])}, everything else that logs in there with the old one stops working.`,
      ]),
];

/**
 * The app has `values`, generated ones this computer doesn't have. In a terminal the user may
 * confirm new ones, told what they break; never for a service whose data keeps its password.
 * @throws OpsCrewError `PHASE_PRECONDITION`, or `APPROVAL_REFUSED`: how the values get here.
 */
async function confirmNew(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: Values,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    copied?: false;
    /** The command that makes the recovery copy, when that isn't `again`. */
    copies?: string | undefined;
    fileInTerminal?: true;
    unchecked?: Unchecked;
  },
): Promise<void> {
  const { again } = input;
  const what = `The app is set up already, but this computer doesn't have the values OpsCrew generated for it (${listText(labels(values))}), so \`${again}\` would give it new ones and it could lose access to its own data.${uncheckedText(input.unchecked)}`;
  const restore = await restoreCommand(deps.paths, plan.app.name);
  const bring = `${
    restore !== undefined
      ? `Run \`${restore}\` here with your age key, then \`${again}\` again; or run it on the computer that set the app up.`
      : input.copied === false
        ? `Run \`${again}\` on the computer that set the app up, which has them.`
        : `This checkout has no recovery copy of them. Run \`${input.copies ?? again}\` on the computer that set the app up; it also makes the recovery copy, which brings them here once you merged and pulled it.`
  }${await bringHint(deps, plan, values, again)}${
    values.services.length === 0
      ? fileHint(values.app, { terminalToo: input.fileInTerminal === true })
      : ""
  }`;
  const hint = uncheckedHint(input.unchecked, bring);
  const locked = lockedServices(plan, values.services);
  if (locked.length > 0) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${keepsItsPassword(locked)} ${NOTHING}`, {
      hint,
    });
  }
  if (!deps.interactive || input.planOnly === true) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${NOTHING}`, {
      hint: `${hint} If nobody has them any more, run \`${again}\` in a terminal, which asks you to confirm new ones.`,
    });
  }
  await confirmByName(deps, plan, {
    title: `Give ${plan.app.name} new values in place of ${listText(labels(values))}`,
    details: [
      what,
      ...newBreaks(values),
      `Go on only when nobody has the old values any more. ${hint}`,
    ],
    refused: what,
    hint,
  });
}

/** Why OpsCrew never replaces the password of `services`. */
function keepsItsPassword(services: readonly string[]): string {
  return `The data of ${listText([...services])} keeps the password it has, which OpsCrew can't change from here, so a new one would lock the app out.`;
}

/** What a road sees of a value of the app, where the app runs or where its deploys read it. */
export type Seen =
  /** Nothing has it: the app isn't there, or the plan adds the value. */
  | "none"
  /** The same as this computer's, or one this run takes over as it is. */
  | "same"
  /** Another one than this computer's. */
  | "other"
  /** It is there, and nothing says which one it is. */
  | "there"
  /** The app's values are there; nothing says whether this one is among them. */
  | "among"
  /** As `there` or `among`, and something else stored it after this computer did. */
  | "newer";

/** Whether this computer has the value the app runs with. */
export type ValueState =
  /** It has, or the value is new in the plan. */
  | "right"
  /** It stored the app's values, and nothing says whether another computer changed this one since. */
  | "untold"
  /** It may have an older one. */
  | "older"
  /** The app has another one. */
  | "other"
  /** The app has one, or may have one, that this computer doesn't have. */
  | "lost";

/**
 * The one place that says, for one value and on every road, whether this computer has the one that
 * the app runs with, maybe an older one, or none.
 */
export function valueState(value: {
  /** This computer has one: in `generated_values.json`, or in the record of the app's values. */
  kept: boolean;
  seen: Seen;
  /** This computer stored the app's values before ({@link storedAppValues}). */
  known: boolean;
  /** Its record would name the value if the app had it: without it, the plan adds the value. */
  whole: boolean;
  /** The user's own rather than a generated one: a run asks for one it doesn't have. */
  users?: boolean;
}): ValueState {
  const { kept, seen, known } = value;
  if (seen === "none" || seen === "same") return "right";
  if (!kept && value.users === true) return seen === "newer" ? "older" : "right";
  if (!kept) return seen === "among" && known && value.whole ? "right" : "lost";
  if (seen === "other") return "other";
  if (seen === "newer") return "older";
  return known ? "untold" : "older";
}

/**
 * Whether this computer stored the app's values where its deploys read them, by its record of the
 * deploy secrets or a date it keeps: of one of the secrets that hold them, under any name the
 * repository had; or on the app's own server. Another secret (the server's address) says nothing
 * about the values.
 */
export async function storedAppValues(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<boolean> {
  if ((await keptStoreVersion(deps.paths)) !== undefined) return true;
  const stored = await storedSecrets(deps);
  return valueSecrets(plan).some(({ place }) => stored.has(place.name));
}

/** The names of the deploy secrets that this computer stored. */
async function storedSecrets(deps: Pick<PhaseDeps, "paths">): Promise<ReadonlySet<string>> {
  const dated = Object.values((await readSecretDates(deps.paths)) ?? {})
    .flatMap((secrets) => Object.keys(secrets))
    .map((key) => key.slice(key.lastIndexOf("/") + 1));
  return new Set([...((await readSecretsRecord(deps))?.names ?? []), ...dated]);
}

/** A value as a road looked at it, by its name in {@link Values}. */
interface Looked {
  group: keyof Values;
  name: string;
  state: ValueState;
}

/** Those of `looked` in one of `states`, each named once. */
function inState(looked: readonly Looked[], ...states: ValueState[]): Values {
  const of = (group: keyof Values) => [
    ...new Set(
      looked.filter((one) => one.group === group && states.includes(one.state)).map((o) => o.name),
    ),
  ];
  return { app: of("app"), services: of("services") };
}

/** `values` without `others`. */
const without = (values: Values, others: Values): Values => ({
  app: values.app.filter((name) => !others.app.includes(name)),
  services: values.services.filter((name) => !others.services.includes(name)),
});

/** What a message says of values that may be older ones, or are others, than the app's. */
interface OlderText {
  title: string;
  what: (names: string) => string;
  /** When this computer's values are the right ones. */
  right: string;
}

/**
 * Asks once, or stops, for the values this computer doesn't have ({@link confirmNew}) and the ones
 * that may not be the app's ({@link confirmOlder}). Answers what the user confirmed, by the names in
 * messages.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
 */
async function settle(
  deps: PhaseDeps,
  plan: DeployPlan,
  looked: readonly Looked[],
  input: {
    again: string;
    planOnly?: boolean | undefined;
    copied?: false;
    /** The command that makes the recovery copy, when that isn't `again`. */
    copies?: string | undefined;
    fileInTerminal?: true;
    unchecked?: Unchecked;
    /** None: the road says nothing of the values this computer has. */
    older?: OlderText;
  },
): Promise<readonly string[]> {
  const { older: text, ...options } = input;
  const lost = inState(looked, "lost");
  const differ = inState(looked, "other");
  const older = without(inState(looked, "older", "other"), lost);
  if (text === undefined || labels(older).length === 0) {
    if (labels(lost).length > 0) await confirmNew(deps, plan, lost, options);
    return labels(lost);
  }
  // One that may never be new stops here, whatever the others are.
  if (lockedServices(plan, lost.services).length > 0) await confirmNew(deps, plan, lost, options);
  await confirmOlder(deps, plan, {
    ...options,
    title: text.title,
    what: text.what(listText(labels(older))),
    right: text.right,
    values: older,
    lost,
    ...(labels(differ).length > 0 ? { differ: true as const } : {}),
  });
  return [...labels(lost), ...labels(older)];
}

/**
 * For an app whose values nobody can read or date (the other Git hosts, or before a move asks
 * GitHub): stops when `there` finds it set up and this computer lacks a value it generated, or never
 * stored the ones it has, which may be older ones. In a terminal the user may confirm that, and the
 * names are answered. Read-only.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
 */
export async function requireKnownValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    there: () => Promise<SetUp> | SetUp;
    /** The Git host that has them. Without it only the lacking ones count: GitHub dates the rest. */
    host?: string;
    /** Values that need no look, by their names in messages: the command sets them itself. */
    sets?: readonly string[];
    /** The names of the secrets the command writes, when not all of them. */
    writes?: readonly string[];
    /**
     * Whether this computer set the app up (or stored its values last), where another record says so
     * than the one of the secrets.
     */
    known?: boolean;
    /** The secrets the app has, by their unprefixed names, where the app's server says so. */
    held?: readonly string[];
    /** What a message says of values that may be older ones (default: never stored in `host`). */
    older?: OlderText;
  },
): Promise<readonly string[]> {
  const { again, planOnly, host, writes } = input;
  const written =
    writes === undefined
      ? undefined
      : allValues(valueSecrets(plan).filter(({ place }) => writes.includes(place.name)));
  const settled = new Set([...(await givenNames(deps)), ...(input.sets ?? [])]);
  const known = input.known ?? (await storedAppValues(deps, plan));
  const stored = await storedSecrets(deps);
  const mine = await valuesHere(deps, plan);
  const generated = generatedNames(plan, settled);
  const own = plan.app.env
    .filter(({ name, source }) => source === "user" && !settled.has(name))
    .map(({ name }) => name);
  const looked = [
    ...[...generated.app, ...own].map((name): Looked => {
      const kept = mine.has(name);
      const users = own.includes(name);
      const { whole } = mine;
      return {
        group: "app",
        name,
        state: valueState({ kept, seen: "among", known, whole, users }),
      };
    }),
    ...generated.services.map((name): Looked => {
      const secret = serviceEnvSecret(name);
      const seen =
        stored.has(deploySecretName(plan, secret)) || input.held?.includes(secret) === true
          ? "there"
          : "among";
      const kept = mine.hasSecret(name);
      return {
        group: "services",
        name,
        state: valueState({ kept, seen, known, whole: mine.file }),
      };
    }),
  ]
    .filter(({ group, name }) => written?.[group].includes(name) !== false)
    .filter(({ state }) => state === "lost" || (state === "older" && host !== undefined));
  if (looked.length === 0) return [];
  const there = await input.there();
  if (there === false) return [];
  return settle(deps, plan, looked, {
    again,
    planOnly,
    ...(there === true
      ? {}
      : { unchecked: { host: host ?? "the Git host", refusal: there.unchecked } }),
    ...(host === undefined
      ? {}
      : {
          older: input.older ?? {
            title: `Put this computer's values over the app's in ${host}`,
            what: (names) =>
              `The app is set up already, but this computer has no record that it ever stored its values in ${host}, so its own of ${names} may be older ones, and \`${again}\` would put them in place of the app's.`,
            right: RIGHT_ONES,
          },
        }),
  });
}

/**
 * {@link requireKnownValues} against the set of deploy secrets on the app's own server
 * (`environment.secrets: server`, FR-12209): stops when something else wrote it since this computer
 * did, by its version id alone, or when this computer lacks a value the app has. In a terminal the user
 * may say that this computer's values are the right ones, which the write then takes.
 * @returns false when the server has none, so what the Git host has still counts.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
 */
export async function requireNewestStore(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    sets?: readonly string[] | undefined;
    services?: ServerSecretsServices | undefined;
    /**
     * `provision`, which may itself open the way to the server: one that can't be read stops nothing
     * here, since the write asks again before it changes the set.
     */
    mayMiss?: true;
  },
): Promise<boolean> {
  const { again, planOnly, sets, services } = input;
  const ask = (known: boolean, held: readonly string[], older?: OlderText) =>
    requireKnownValues(deps, plan, {
      again,
      planOnly,
      ...(sets === undefined ? {} : { sets }),
      there: () => true,
      known,
      held,
      ...(older === undefined ? {} : { host: "the app's server", older }),
    });
  let found: Awaited<ReturnType<typeof lookAtServerSecrets>>;
  try {
    found = await lookAtServerSecrets(deps, plan, services);
  } catch (error) {
    if (input.mayMiss !== true || !(error instanceof OpsCrewError)) throw error;
    const kept = await keptStoreVersion(deps.paths);
    if (kept === undefined) return false;
    await ask(true, []);
    return true;
  }
  const { look, ours } = found;
  if (look.state === "none") return false;
  if (ours) {
    await ask(true, look.names);
    return true;
  }
  const before = (await keptStoreVersion(deps.paths)) !== undefined;
  await ask(false, look.names, {
    title: "Put this computer's values over the newer ones on the app's server",
    what: (names) =>
      before
        ? `The deploy secrets on the app's server were written by something else after this computer last did, so this computer may have older values of ${names}, and \`${again}\` would put them back.`
        : `The app's server has its deploy secrets already, but this computer has no record that it ever wrote them, so its own of ${names} may be older ones, and \`${again}\` would put them in place of the app's.`,
    right: RIGHT_ONES,
  });
  await acceptServerSecrets(deps, look);
  return true;
}

/** The app's values in `secrets`. */
const allValues = (secrets: ReturnType<typeof valueSecrets>): Values => ({
  app: secrets.flatMap(({ app }) => app),
  services: secrets.flatMap(({ service }) => (service === undefined ? [] : [service])),
});

/** When a computer that never stored the app's values has the right ones. */
const RIGHT_ONES = "you know that they are the ones the app has";

/** What this computer has of the app's values, by the names in {@link Values}. */
async function valuesHere(deps: Pick<PhaseDeps, "paths">, plan: DeployPlan) {
  const keptOf = await keptGeneratedValues(deps, plan);
  const file = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  return {
    has: (variable: string) => keptOf({ variable }) !== undefined,
    /** One of several is enough: another one is a login the plan adds to a service that runs. */
    hasSecret: (name: string) =>
      plan.services
        .filter((service) => service.name === name)
        .flatMap((service) => secretVariables(plan, service))
        .some(({ secret }) => keptOf({ service: name, secret }) !== undefined),
    /** Each run that makes one of a service's secrets writes the file. */
    file: file !== undefined && Object.keys(file).length > 0,
    /** A variable of the app that is in neither is new: each run that stores them records them all. */
    whole: (await readAppValues(deps)) !== undefined || Object.keys(file?.env ?? {}).length > 0,
  };
}

/** One value OpsCrew generated for the app: a variable of its own, or a service's secret. */
export interface GeneratedValue {
  /** The app's variable; none for a service's secret. */
  variable?: string;
  service?: string;
  secret?: string;
}

/**
 * Reads the value this computer keeps of a generated one, if any: a variable the values file of a
 * script gave is only in the record of the app's values (`app_values.json`), left out with
 * `recorded: false`.
 */
export async function keptGeneratedValues(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  options: { recorded?: false } = {},
): Promise<(one: GeneratedValue) => string | undefined> {
  const kept = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  const recorded = options.recorded === false ? undefined : await readAppValues(deps);
  return ({ variable, service = "", secret = "" }) => {
    if (variable !== undefined) {
      return kept.env?.[variable] ?? recorded?.app[variable] ?? recorded?.build[variable];
    }
    const kind = plan.services.find(({ name }) => name === service)?.kind;
    return kind === "postgres" && secret === "password"
      ? kept.dbPassword
      : kept.services?.[service]?.[secret];
  };
}

/**
 * For a target where OpsCrew can compare the app's generated values with this computer's (an
 * account's settings file, a stack's fingerprints, a Swarm's services, a cluster's Secrets). Stops when the app has one
 * this computer doesn't know, or another one than it keeps: `again` would replace it. In a terminal
 * the user can confirm that, by typing the app's name, unless a service's data keeps its password.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming the values, never showing
 * one.
 */
export async function requireSameValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    /** Where the app has them, in the messages: "on the hosting account". */
    where: string;
    /** The app's own variables that need no look: the command sets them itself. */
    sets?: readonly string[];
    /**
     * What the app has of `one`, compared with `kept`, this computer's value (`undefined`: none).
     */
    seen: (one: GeneratedValue, kept: string | undefined) => Seen;
    /** The values file counts in a terminal too (a target that asks for no value). */
    fileInTerminal?: true;
    /** `false`: provision makes no recovery copy for this target. */
    copied?: false;
    /** The command that makes the recovery copy, when that isn't `again`. */
    copies?: string | undefined;
  },
): Promise<readonly string[]> {
  const given = new Set([
    ...(await givenNames(deps, input.fileInTerminal === true ? { terminalToo: true } : {})),
    ...(input.sets ?? []),
  ]);
  const keptOf = await keptGeneratedValues(deps, plan);
  const looked: Looked[] = [];
  const look = (one: GeneratedValue, name: string, group: keyof Values) => {
    const kept = keptOf(one);
    const seen = input.seen(one, kept);
    // What is there is compared, so the record of the deploy secrets has nothing to add.
    const state = valueState({ kept: kept !== undefined, seen, known: true, whole: true });
    looked.push({ group, name, state });
  };
  for (const variable of generatedNames(plan, given).app) look({ variable }, variable, "app");
  for (const service of plan.services.filter(({ enabled }) => enabled)) {
    for (const { secret } of secretVariables(plan, service)) {
      look({ service: service.name, secret }, service.name, "services");
    }
  }
  const { again, planOnly, where, copies, copied, fileInTerminal } = input;
  return settle(deps, plan, looked, {
    again,
    planOnly,
    copies,
    ...(copied === undefined ? {} : { copied }),
    ...(fileInTerminal === undefined ? {} : { fileInTerminal }),
    older: {
      title: `Replace the values the app has ${where} with this computer's`,
      what: (names) =>
        `This computer keeps other values of ${names} than the app has ${where}, so \`${again}\` would replace them, and the app could lose access to its own data.`,
      right: "you want this computer's values there",
    },
  });
}

/**
 * This computer's values may be older than the app's: in a terminal the user confirms, by typing
 * the app's name, that they are the right ones; otherwise it stops, saying how the current ones
 * get here. One that is another than a service's data keeps (`differ`) is never confirmed. `lost`
 * are the ones this computer has none of, which the same answer makes anew.
 */
async function confirmOlder(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    title: string;
    what: string;
    values: Values;
    lost: Values;
    /** When this computer's values are the right ones. */
    right: string;
    /** The app has others for sure, rather than maybe. */
    differ?: true;
    copied?: false;
    /** The command that makes the recovery copy, when that isn't `again`. */
    copies?: string | undefined;
    fileInTerminal?: true;
    unchecked?: Unchecked;
  },
): Promise<void> {
  const { again, right, values, lost } = input;
  const none = labels(lost);
  const missing =
    none.length === 0
      ? ""
      : ` It has none of ${listText(none)}, so the app would get ${none.length === 1 ? "a new one" : "new ones"}.`;
  const what = `${input.what}${missing}${uncheckedText(input.unchecked)}`;
  const bring: Values =
    input.differ === true
      ? { app: [...lost.app, ...values.app], services: [...lost.services, ...values.services] }
      : lost;
  const restore = await restoreCommand(deps.paths, plan.app.name);
  const fromCopy =
    restore !== undefined
      ? `If another computer changed them, run \`${input.copies ?? "opscrew provision"}\` there and merge its pull request, which brings the recovery copy up to date; then here \`git pull\`, \`${restore}\` and \`${again}\` again. If you did that already, the copy in this checkout is older than the app's values: the other computer's copy must be pushed and merged first.`
      : `If another computer changed them, run \`${input.copies ?? again}\` there.${input.copied === false ? "" : " This checkout has no recovery copy to bring them here."}`;
  const ways = `${fromCopy}${labels(bring).length > 0 ? await bringHint(deps, plan, bring, again) : ""}${
    values.services.length + lost.services.length === 0
      ? fileHint([...lost.app, ...values.app], { terminalToo: input.fileInTerminal === true })
      : ""
  }`;
  const hint = uncheckedHint(input.unchecked, ways);
  const locked = lockedServices(plan, values.services);
  if (locked.length > 0 && input.differ === true) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${keepsItsPassword(locked)} ${NOTHING}`, {
      hint,
    });
  }
  // Only the user can compare a password that is on the server.
  const compare =
    locked.length === 0
      ? ""
      : `${keepsItsPassword(locked)} Compare first: the one in use is ${runningValues(plan, { app: [], services: locked })?.where ?? "in the service's environment"}, this computer's in ${generatedValuesFile(deps)}.`;
  if (deps.interactive && input.planOnly !== true) {
    return confirmByName(deps, plan, {
      title: input.title,
      details: [
        what,
        `Go on only when this computer has the right values: nobody else changed them, and ${right}.`,
        compare,
        ...newBreaks(lost),
        // A person who gives up a value is told how to bring it first.
        none.length === 0 ? fromCopy : hint,
      ],
      refused: what,
      hint,
    });
  }
  throw new OpsCrewError("PHASE_PRECONDITION", `${what} ${NOTHING}`, {
    hint: `${hint} If this computer has the right values (${right}), run \`${again}\` in a terminal, which asks you to confirm it.`,
  });
}

/**
 * Whether the app is set up: its settings are on its server (`facts`, when provision looked), or
 * GitHub or the other Git host holds them for an app that was applied. With `mayRefuse`, for a run
 * that only plans, a token that may not look there stops nothing here ({@link SetUp}); a wrong or
 * expired one does.
 */
export async function appSetUp(
  plan: DeployPlan,
  look: {
    facts?: Pick<HostFacts, "runtimeFiles"> | undefined;
    github?: GitHubSetup | undefined;
    gitPlatform?: Pick<GitPlatformSetup, "client" | "remote"> | undefined;
    mayRefuse?: boolean | undefined;
  },
): Promise<SetUp> {
  const files = ["app.env", ...plan.services.map((service) => `${service.name}.env`)];
  if (
    look.facts?.runtimeFiles.some(
      (file) => file.app === plan.app.name && file.kind === "file" && files.includes(file.name),
    )
  ) {
    return true;
  }
  if (!hasDeployment(plan)) return false;
  try {
    return await gitHostHasValues(plan, look);
  } catch (error) {
    if (look.mayRefuse !== true || !isForbidden(error)) throw error;
    return { unchecked: error.message };
  }
}

/** Whether GitHub or the other Git host holds a secret with the app's values. */
async function gitHostHasValues(
  plan: DeployPlan,
  { github, gitPlatform }: Pick<Parameters<typeof appSetUp>[1], "github" | "gitPlatform">,
): Promise<boolean> {
  if (github !== undefined) {
    const { api, owner, repo } = github;
    for (const { place } of valueSecrets(plan)) {
      const there =
        place.environment === undefined
          ? await api.actionsSecretExists(owner, repo, place.name)
          : await api.environmentSecretExists(owner, repo, place.environment, place.name);
      if (there) return true;
    }
  }
  if (gitPlatform !== undefined) {
    const { client, remote } = gitPlatform;
    const scoped =
      client.ensurePipeline !== undefined ||
      (await client.environmentCapability(remote, { branch: plan.cicd.branch })).available;
    return client.secretExists(
      remote,
      deploySecretName(plan, DEPLOY_SECRETS.appEnv),
      scoped ? { environment: platformSecretsScope(plan) } : {},
    );
  }
  return false;
}

/** GitHub's secrets that hold the app's values, each with the names of the values in it. */
function valueSecrets(plan: DeployPlan): { place: SecretPlace; app: string[]; service?: string }[] {
  const read = new Set(deploySecretNamesFor(plan));
  const own = plan.app.env.filter((variable) => variable.source !== "derived");
  if (isServerlessTarget(plan.target)) {
    // A site's are repository secrets, one for each variable.
    return own
      .filter(({ name }) => read.has(siteEnvSecret(name)))
      .map(({ name }) => ({
        place: { name: deploySecretName(plan, siteEnvSecret(name)) },
        app: [name],
      }));
  }
  const names = (build: boolean) =>
    own.filter((variable) => isBuildValue(variable) === build).map(({ name }) => name);
  // The build's two stay repository secrets beside a GitHub environment.
  const build = [DEPLOY_SECRETS.buildEnv, DEPLOY_SECRETS.buildSecrets].map((name) => ({
    secret: name,
    place: { name: deploySecretName(plan, name) },
    app: names(true),
  }));
  const services = plan.services
    .filter((service) => service.enabled && secretVariables(plan, service).length > 0)
    .map(({ name }) => {
      const secret = serviceEnvSecret(name);
      return { secret, place: deploySecretPlace(plan, secret), app: [], service: name };
    });
  const app = {
    secret: DEPLOY_SECRETS.appEnv,
    place: deploySecretPlace(plan, DEPLOY_SECRETS.appEnv),
    app: names(false),
  };
  return [app, ...build, ...services]
    .filter(({ secret }) => read.has(secret))
    .map(({ secret: _secret, ...rest }) => rest);
}

/**
 * Stops when GitHub got one of the secrets that hold the app's values after this computer last
 * stored it, since `again` would put this computer's older values back: something else stored it
 * (another computer, a run in GitHub Actions, somebody by hand), or a run of this computer was cut
 * right after it stored it. By GitHub's date alone, compared for equality with the one kept. In a
 * terminal the user can say, by typing the app's name, that this computer's values are the right
 * ones. A secret without a kept date stops nothing on a computer that stored the app's values
 * before (with an earlier OpsCrew, or under the repository's earlier name), which says so; one that
 * never did stops as above, since what it has is left from somewhere, or it has none. Answers what
 * the user confirmed. With `mayRefuse`, for a run that only plans, a token that may not read the
 * dates leaves what {@link requireKnownValues} can say without them, and a warning.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `APPROVAL_REFUSED`, naming secrets and variables,
 * never a value.
 */
export async function requireNewestValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: DatedRepository,
  input: {
    again: string;
    planOnly?: boolean | undefined;
    /** Values that need no look, by their names in messages: the command sets them itself. */
    sets?: readonly string[];
    /** The secrets the command writes, when not all of them. */
    writes?: readonly SecretPlace[];
    /** Whether the app is set up, where more than the plan and GitHub's dates says so. */
    there?: () => Promise<SetUp>;
    mayRefuse?: boolean | undefined;
  },
): Promise<readonly string[]> {
  const { again, planOnly, writes } = input;
  const dates = await readSecretDates(deps.paths);
  const known = await storedAppValues(deps, plan);
  const stored = await storedSecrets(deps);
  const mine = await valuesHere(deps, plan);
  const settled = new Set([...(await givenNames(deps)), ...(input.sets ?? [])]);
  const generated = new Set(generatedNames(plan, settled).app);
  // A site's secret holds one variable and a service's only its own, so such a secret says that the
  // app has the value; the others hold several, of which the plan may have added one.
  const alone = isServerlessTarget(plan.target);
  const held: Dated[] = [];
  for (const { place, app, service } of valueSecrets(plan)) {
    if (writes?.some((one) => placeText(one) === placeText(place)) === false) continue;
    const values = {
      app: app.filter((name) => !settled.has(name)),
      services: service === undefined || settled.has(passwordOf(service)) ? [] : [service],
    };
    if (labels(values).length === 0) continue;
    const kept = keptSecretDate(dates, github, place)?.updatedAt;
    let now: string | undefined;
    try {
      now = await secretUpdatedAt(github, place);
    } catch (error) {
      if (input.mayRefuse !== true || !isForbidden(error)) throw error;
      return undatedValues(deps, plan, error.message, input);
    }
    held.push({ place, values, now, kept });
  }
  const anyDated = held.some(({ now }) => now !== undefined);
  // Without the app, what GitHub has is left from this computer's own first run, which was cut.
  const there =
    ((known || hasDeployment(plan)) && anyDated) ||
    (held.length > 0 && ((await input.there?.()) ?? false) !== false);
  const lookAt = ({ place, now, kept, values }: Dated): Looked[] => {
    const seen = (own: boolean, has: boolean): Seen => {
      if (now !== undefined && kept !== undefined && now !== kept) return "newer";
      if (now !== undefined && now === kept && has) return "same";
      if (!there) return "none";
      // Alone in a secret that GitHub doesn't have and this computer never stored: the plan adds it.
      if (own && known && now === undefined && !stored.has(place.name)) return "none";
      return own && (now !== undefined || stored.has(place.name)) ? "there" : "among";
    };
    return [
      ...values.app.map((name): Looked => {
        const has = mine.has(name);
        const state = valueState({
          kept: has,
          seen: seen(alone, has),
          known,
          whole: mine.whole,
          users: !generated.has(name),
        });
        return { group: "app", name, state };
      }),
      ...values.services.map((name): Looked => {
        const has = mine.hasSecret(name);
        return {
          group: "services",
          name,
          state: valueState({ kept: has, seen: seen(true, has), known, whole: mine.file }),
        };
      }),
    ];
  };
  const seen = held.map((secret) => ({ secret, looked: lookAt(secret) }));
  /** The secrets that hold a value in `state`. */
  const holding = (state: ValueState) =>
    seen
      .filter(({ looked }) => looked.some((one) => one.state === state))
      .map(({ secret }) => secret);
  const older = holding("older").filter(({ now }) => now !== undefined);
  const newer = older.some(({ now, kept }) => kept !== undefined && now !== kept);
  const repository = `${github.owner}/${github.repo}`;
  const one = older.length === 1;
  const confirmed = await settle(
    deps,
    plan,
    seen.flatMap(({ looked }) => looked),
    {
      again,
      planOnly,
      older: newer
        ? {
            title: `Put this computer's values back over newer secrets in ${repository}`,
            what: (names) =>
              `${secretsText(older)} in GitHub ${one ? "was" : "were"} stored again after this computer last did, so this computer may have older values of ${names}, and \`${again}\` would put them back.`,
            right:
              "an earlier run here was cut right after it stored them, or you changed a secret by hand and want OpsCrew's value back",
          }
        : {
            title: `Put this computer's values over the secrets in ${repository}`,
            what: (names) =>
              `${older.length === 0 ? "The app is set up already" : `${secretsText(older)} in GitHub ${one ? "holds" : "hold"} the app's values`}, but this computer has no record that it ever stored ${older.length === 0 ? "its values in GitHub" : one ? "it" : "them"}, so its own of ${names} may be older ones, and \`${again}\` would put them in place of the app's.`,
            right: RIGHT_ONES,
          },
    },
  );
  const undated = holding("untold").filter(({ now }) => now !== undefined);
  if (undated.length > 0) {
    const it = undated.length === 1 ? "it" : "them";
    deps.reporter.info(
      `OpsCrew can't tell whether another computer changed ${secretsText(undated)} in GitHub since this one stored ${it}: this one keeps no date of ${it} (an earlier OpsCrew stored ${it}, or the repository had another name). From the next time it stores ${it} on, it can.`,
    );
  }
  return confirmed;
}

/**
 * {@link requireNewestValues} for a plan whose token may not read GitHub's dates (`refusal`): stops
 * for a value this computer lacks or never stored, and otherwise says what the plan can't tell: also
 * of a value it lacks and counts as new, which another computer may have added.
 */
async function undatedValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  refusal: string,
  input: Parameters<typeof requireNewestValues>[3],
): Promise<readonly string[]> {
  const { again, planOnly, sets, writes, there } = input;
  const applied = hasDeployment(plan);
  const mine = await valuesHere(deps, plan);
  const generated = generatedNames(plan, new Set([...(await givenNames(deps)), ...(sets ?? [])]));
  const written = allValues(
    valueSecrets(plan).filter(
      ({ place }) => writes?.some((one) => placeText(one) === placeText(place)) !== false,
    ),
  );
  const missing = labels({
    app: generated.app.filter((name) => written.app.includes(name) && !mine.has(name)),
    services: generated.services.filter(
      (name) => written.services.includes(name) && !mine.hasSecret(name),
    ),
  });
  const confirmed = await requireKnownValues(deps, plan, {
    again,
    planOnly,
    host: "GitHub",
    ...(sets === undefined ? {} : { sets }),
    ...(writes === undefined ? {} : { writes: writes.map(({ name }) => name) }),
    there: async () => (await there?.()) || (applied ? { unchecked: refusal } : false),
  });
  // Without the record of an apply (its pull request isn't merged, or the app was destroyed), what
  // this computer stored says that the app may be there.
  if (applied || (await storedAppValues(deps, plan))) {
    const added =
      missing.length === 0
        ? ""
        : ` This computer has no value for ${listText(missing)}, so the plan counts ${missing.length === 1 ? "it" : "them"} as new, but the app may have ${missing.length === 1 ? "one" : "them"} already.`;
    deps.reporter.warn(
      `This plan can't tell whether another computer changed the app's values in GitHub since this one stored them: ${refusal.replace(/\.$/, "")}.${added} \`${again}\` checks it before it changes anything.`,
    );
  }
  return confirmed;
}

/** A secret in GitHub, the app's values in it, and when GitHub got it: now, and last from here. */
interface Dated {
  place: SecretPlace;
  values: Values;
  now: string | undefined;
  kept: string | undefined;
}

const secretsText = (secrets: readonly Dated[]) =>
  listText(secrets.map(({ place }) => placeText(place)));
