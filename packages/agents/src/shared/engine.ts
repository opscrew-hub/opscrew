import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  CredentialCheck,
  IacEngine,
  ResourceAction,
  ResourceChange,
} from "@opscrew/contracts";
import {
  exists,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  resolveProjectPaths,
  tfstateFile,
  toPosixRelative,
} from "@opscrew/core";
import {
  type EnginePreference,
  engineLabel,
  type StateKeyName,
  selectEngine,
  stateKeyName,
  tofuEncryptionEnv,
} from "@opscrew/iac-engine";
import { certificateInState, STATE_CERTIFICATE_VARIABLES } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { vpsConnector } from "../providers";
import { readOriginTlsValues } from "../provision/origin-tls";
import {
  ensureStatePassphrase,
  nextStatePassphraseFile,
  readSecretFile,
  statePassphraseFile,
} from "./secret-files";

/**
 * The stop (`PHASE_PRECONDITION`, nothing changed) when the infrastructure state of `plan` is not
 * on this computer, so OpsCrew `cannot` do what the command is for (`tell what to delete`). The
 * message names the state file of the plan's environment.
 */
export function stateNotHere(
  plan: Pick<DeployPlan, "app" | "environment">,
  cannot: string,
  hint: string,
): OpsCrewError {
  // Only the layout is needed, so any root does: the path is shown relative to it.
  const paths = resolveProjectPaths(".", {
    env: {},
    app: plan.app.key,
    environment: plan.environment?.name,
  });
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The infrastructure state of ${plan.app.name} is not on this computer (${toPosixRelative(paths.root, tfstateFile(paths))}), so OpsCrew cannot ${cannot}. Nothing was changed.`,
    { hint },
  );
}

/**
 * What a "copy the state here" hint names for the app's environment of `plan`: its state folder
 * and, with OpenTofu, its state passphrase in the OpsCrew home (`apps/<key>` for a further app,
 * then `environments/<env>` for an environment other than prod).
 */
export function stateCopyPaths(plan: Pick<DeployPlan, "app" | "environment">): {
  folder: string;
  passphrase: string;
} {
  const key = plan.app.key;
  const name = plan.environment?.name;
  const own = `${key === undefined ? "" : `/apps/${key}`}${name === undefined ? "" : `/environments/${name}`}`;
  return {
    folder: `.opscrew${own}/tfstate`,
    passphrase: `~/.opscrew/projects/<project>${own}/state_passphrase`,
  };
}

/**
 * The state of the app's GitHub Pages verification root (iac-templates' `pagesVerificationRootDir`:
 * GitHub's domain verification record, which `opscrew destroy` keeps unless asked):
 * `<tfstateDir>/github-pages-verification.tfstate` of the app's prod, apart from the site's own.
 */
export function pagesVerificationStateFile(paths: Pick<ProjectPaths, "files">): string {
  return join(paths.files.tfstateDir, "github-pages-verification.tfstate");
}

/** The `storage` root's state, beside the deployment's. */
export function storageStateFile(paths: Pick<ProjectPaths, "files">): string {
  return join(paths.files.tfstateDir, "storage.tfstate");
}

/** The `backups` root's state, beside the deployment's. */
export function backupsStateFile(paths: Pick<ProjectPaths, "files">): string {
  return join(paths.files.tfstateDir, "backups.tfstate");
}

/** True when the state file `file` exists and is not empty. */
export async function hasStateFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).size > 0;
  } catch {
    return false;
  }
}

/** True when the environment's state file exists and is not empty. */
export function hasState(paths: ProjectPaths): Promise<boolean> {
  return hasStateFile(tfstateFile(paths));
}

/**
 * What the infrastructure state holds: `resources` when it has at least one managed resource,
 * `nothing` when the file is missing or blank or has none (outputs and data sources do not count:
 * they are no infrastructure), `unknown` when it cannot be read.
 */
export type StateContents = "resources" | "nothing" | "unknown";

/** Just enough of a state file to tell an OpenTofu-encrypted one apart. */
const StateEnvelopeSchema = z.looseObject({
  encrypted_data: z.string().optional(),
  encryption_version: z.string().optional(),
});

/**
 * Whether the state file at `statePath` holds managed resources ({@link StateContents}). The engine
 * `engine()` returns (asked for only when the file has content) lists them with `state list` from
 * no root module, so neither the infrastructure code nor a credential is needed; an
 * OpenTofu-encrypted state opens with `TF_ENCRYPTION` from the passphrase on this computer (read,
 * never created), exactly as for every other engine command. A destroy empties the state, encrypted
 * or not, so after a removal it holds `nothing`. `unknown` when the engine cannot read it (no
 * passphrase, Terraform on encrypted state, a damaged file) or no engine is available.
 */
export async function stateContents(
  deps: Pick<PhaseDeps, "env" | "paths" | "redactor">,
  statePath: string,
  engine: () => Promise<IacEngine>,
): Promise<StateContents> {
  const text = await readTextIfExists(statePath);
  if (text === undefined || text.trim() === "") return "nothing";
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return "unknown";
  }
  const envelope = StateEnvelopeSchema.safeParse(raw);
  const encrypted =
    envelope.success &&
    (envelope.data.encrypted_data !== undefined || envelope.data.encryption_version !== undefined);
  let reader: IacEngine;
  try {
    reader = await engine();
  } catch {
    return "unknown"; // no usable engine here: the command's own engine setup says so plainly
  }
  const env = engineEnv(deps.env);
  setRootVariables(env, deps.redactor);
  if (encrypted) {
    if (reader.info.name !== "tofu") return "unknown";
    const passphrase = (await readTextIfExists(deps.paths.files.statePassphrase))?.trim();
    if (!passphrase) return "unknown";
    deps.redactor.addLiteral(passphrase, "state-passphrase");
    try {
      env.TF_ENCRYPTION = tofuEncryptionEnv(passphrase, { name: stateKeyName(text) });
    } catch {
      return "unknown"; // a passphrase too short for OpenTofu cannot have encrypted it
    }
  }
  try {
    return (await reader.stateResources(statePath, { env })).length > 0 ? "resources" : "nothing";
  } catch {
    return "unknown";
  }
}

/** True when `changes` create (or replace) the server of `module "server"`. */
export function createsServer(
  changes: readonly ResourceChange[],
  profile: { serverResourceType: string },
): boolean {
  return changes.some(
    (change) =>
      change.type === profile.serverResourceType &&
      change.address.startsWith("module.server.") &&
      (change.action === "create" || change.action === "replace"),
  );
}

/** A string root-module output, when it is set and not empty. */
export function stringOutput(
  outputs: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = outputs[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** What engine setup needs from the phase. */
export type EngineDeps = Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor" | "clock">;

/** Picks the IaC engine (default: `selectEngine`; tests pass a fake). */
export type EngineFactory = (preference: EnginePreference) => Promise<IacEngine>;

/**
 * Variables of this computer the engine never gets: the address updater's tokens, which only a
 * server at home holds (they reach it on the host adapter's standard input).
 */
const NOT_FOR_THE_ENGINE = ["OPSCREW_DNS_UPDATER_TOKEN", "OPSCREW_NEW_DNS_UPDATER_TOKEN"];

/** `env` without {@link NOT_FOR_THE_ENGINE}: what every command of the engine starts from. */
function engineEnv(env: PhaseDeps["env"]): Record<string, string | undefined> {
  const kept: Record<string, string | undefined> = { ...env };
  for (const name of NOT_FOR_THE_ENGINE) delete kept[name];
  return kept;
}

/**
 * The engine for `preference`: the factory's (a fake in tests), else `selectEngine`'s, which
 * removes every registered provider's login cache around each command and starts each command
 * from this computer's environment without {@link NOT_FOR_THE_ENGINE}.
 */
export function chooseEngine(
  deps: EngineDeps,
  preference: EnginePreference,
  factory?: EngineFactory,
): Promise<IacEngine> {
  if (factory !== undefined) return factory(preference);
  return selectEngine(preference, {
    runner: deps.runner,
    env: engineEnv(deps.env),
    redactor: deps.redactor,
    now: () => deps.clock.now(),
    homeCacheFiles: CLOUD_PROVIDERS.flatMap((provider) => provider.terraform.homeCacheFiles),
  });
}

/** The project's IaC engine and the environment it runs with. */
export interface ProjectEngine {
  engine: IacEngine;
  /** The phase's environment, with `TF_ENCRYPTION` when OpenTofu encrypts the project's state. */
  env: Record<string, string | undefined>;
  /**
   * What the check of the provider that creates the plan's own server said
   * ({@link requireCreatorCredentials}), its certificate trust among the rest, which provision's
   * closing summary says again; none without one.
   */
  creator?: string;
}

/** A credential check of the provider that creates an own target's server (a fake in tests). */
export interface CreatorCheck {
  verify(): Promise<CredentialCheck>;
}

/**
 * Before any engine command for a plan whose own server OpsCrew creates (`target.created`, ADR 0029
 * D15): the creating provider's credential check, its connector's `verifyCredentials` (`check` in
 * tests), which reads its settings, refuses one that turns certificate checks off and checks what
 * the server needs there. Says what the check found and returns it (redacted); `undefined` for any
 * other plan, which is checked as before.
 * @throws OpsCrewError `CREDENTIALS_INVALID` when the check fails: nothing has run yet.
 */
export async function requireCreatorCredentials(
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version" | "reporter">,
  plan: { target?: DeployPlan["target"] },
  check?: CreatorCheck,
): Promise<string | undefined> {
  const { target } = plan;
  if (target?.provider !== "own" || target.created === undefined) return undefined;
  const { provider } = target.created;
  const result = await (check?.verify() ?? vpsConnector(provider, deps).verifyCredentials());
  const said = deps.redactor.redact(result.message);
  if (!result.ok) {
    const { displayName, serverNoun, credentials } = cloudProvider(provider);
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `OpsCrew checks ${displayName} before it runs the engine for the ${serverNoun} it creates there, and the check failed: ${said} Nothing was changed.`,
      { hint: `Fix what the check names (${credentials.createUrl}), then run the command again.` },
    );
  }
  deps.reporter.info(said);
  return said;
}

/** Options of {@link projectEngine}. */
export interface ProjectEngineOptions {
  /** `--engine`; default `plan.infra.engine`. */
  preference?: EnginePreference;
  /**
   * The phase's services: their `engine` picks the engine and, for a plan whose own server OpsCrew
   * creates, `provider` checks the creating provider's credentials (fakes in tests).
   */
  services?: { engine?: EngineFactory; provider?: CreatorCheck };
  /**
   * The state passphrase: made once when missing (`create`, the default: provision); only read,
   * a missing one stopping plainly with the hint to copy it here and run `requiredBy` again
   * (`{ requiredBy: "opscrew destroy" }`: commands that work on an existing state, since a new
   * passphrase could not decrypt it); or used only when it is there (`if-present`: a read that may
   * fail quietly, such as the outputs).
   */
  passphrase?: "create" | "if-present" | { requiredBy: string };
}

/**
 * The states the project's passphrase encrypts, in the order their key name is read: the
 * environment's own, the app's bucket's and the off-server copies' bucket's, GitHub's verification
 * record's.
 */
function encryptedStateFiles(paths: ProjectPaths): string[] {
  return [
    tfstateFile(paths),
    storageStateFile(paths),
    backupsStateFile(paths),
    pagesVerificationStateFile(paths),
  ];
}

/**
 * The name OpsCrew's key provider has in the environment's states (`stateKeyName`: it alternates
 * with each rotation of the passphrase, which rewrites them all), from the first that is not
 * blank ({@link encryptedStateFiles}); `opscrew` while there is none.
 */
async function environmentStateKeyName(paths: ProjectPaths): Promise<StateKeyName> {
  for (const file of encryptedStateFiles(paths)) {
    const text = await readTextIfExists(file);
    if (text !== undefined && text.trim() !== "") return stateKeyName(text);
  }
  return "opscrew";
}

/**
 * Sets `TF_VAR_<name>` in `env` for each built-in provider's root variable whose credential
 * `fromEnv` is set (not blank) there, registering the value with the redactor (ADR 0029, D11). A root that
 * doesn't declare the variable ignores it.
 */
function setRootVariables(
  env: Record<string, string | undefined>,
  redactor: PhaseDeps["redactor"],
): void {
  for (const variable of CLOUD_PROVIDERS.flatMap((p) => p.terraform.rootVariables ?? [])) {
    const value = env[variable.fromEnv];
    if (value === undefined || value.trim() === "") continue;
    redactor.addLiteral(value, variable.fromEnv);
    env[`TF_VAR_${variable.name}`] = value;
  }
}

/** What {@link projectEngine} needs from the phase. */
export type ProjectEngineDeps = EngineDeps & Pick<PhaseDeps, "fetch" | "version" | "reporter">;

/**
 * The plan as {@link projectEngine} reads it: its engine settings and, when there is one, its target
 * and load balancer.
 */
export type EnginePlan = Pick<DeployPlan, "infra"> &
  Partial<Pick<DeployPlan, "target" | "scaling" | "deployment">>;

/**
 * Gives the engine the load balancer's certificate and key from this computer, for a provider that
 * takes them only with the balancer's own resource (FR-12612), and says whether it has them. Only
 * for OpenTofu with an encrypted state: the state keeps the key. Without them the balancer's module
 * refuses to plan, so a computer that lacks them changes nothing.
 */
export async function setStateCertificate(
  deps: Pick<EngineDeps, "paths" | "redactor">,
  plan: EnginePlan,
  { engine, env }: Pick<ProjectEngine, "engine" | "env">,
): Promise<boolean> {
  if (!plan.infra.stateEncryption || engine.info.name !== "tofu") return false;
  const { ORIGIN_TLS_CERT: certificate, ORIGIN_TLS_KEY: key } = await readOriginTlsValues(deps);
  if (certificate === undefined || key === undefined) return false;
  env[`TF_VAR_${STATE_CERTIFICATE_VARIABLES.certificate}`] = certificate;
  env[`TF_VAR_${STATE_CERTIFICATE_VARIABLES.key}`] = key;
  return true;
}

/**
 * The project's IaC engine and its environment, after the check of the provider that creates the
 * plan's own server when there is one ({@link requireCreatorCredentials}, said and kept as
 * `creator`): every engine run of such a plan (provision, destroy, drift and the others) starts
 * with it. Then {@link engineSetup}, and the load balancer's certificate where the state keeps it.
 */
export async function projectEngine(
  deps: ProjectEngineDeps,
  plan: EnginePlan,
  options: ProjectEngineOptions = {},
): Promise<ProjectEngine> {
  const creator = await requireCreatorCredentials(deps, plan, options.services?.provider);
  const setup = await engineSetup(deps, plan, options);
  if (certificateInState(plan)) await setStateCertificate(deps, plan, setup);
  return creator === undefined ? setup : { ...setup, creator };
}

/**
 * The project's IaC engine and its environment: the phase's without {@link NOT_FOR_THE_ENGINE},
 * with `TF_VAR_<name>` for each built-in provider's root variable whose credential `fromEnv` is
 * set (its value registered with the redactor; a root that doesn't declare it ignores it), plus
 * `TF_ENCRYPTION` from the project's state passphrase when the plan encrypts its state and
 * the engine is OpenTofu (Terraform cannot; callers say so where it matters), under the key name
 * the environment's state has ({@link environmentStateKeyName}). The passphrase is handled as
 * {@link ProjectEngineOptions.passphrase} says; it is registered with the redactor, and a damaged
 * one stops, as does an unfinished rotation of it (`opscrew rotate state-passphrase` finishes it).
 * Says nothing.
 */
async function engineSetup(
  deps: EngineDeps,
  plan: Pick<DeployPlan, "infra">,
  options: ProjectEngineOptions = {},
): Promise<ProjectEngine> {
  const engine = await chooseEngine(
    deps,
    options.preference ?? plan.infra.engine,
    options.services?.engine,
  );
  const env = engineEnv(deps.env);
  setRootVariables(env, deps.redactor);
  if (!plan.infra.stateEncryption || engine.info.name !== "tofu") return { engine, env };
  if (await exists(nextStatePassphraseFile(deps.paths).file)) {
    const { root, environment, app } = deps.paths;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A rotation of the state passphrase is unfinished on this computer: the infrastructure state may already be encrypted with the new one. Nothing was changed.",
      {
        hint: `Run \`opscrew rotate state-passphrase${await commandFlags(root, environment, app)}\` to finish it, then run the command again.`,
      },
    );
  }
  const mode = options.passphrase ?? "create";
  let passphrase: string | undefined;
  if (mode === "create") {
    passphrase = await ensureStatePassphrase(deps.paths);
  } else {
    passphrase = await readSecretFile(statePassphraseFile(deps.paths));
    if (passphrase === undefined) {
      if (mode === "if-present") return { engine, env };
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The OpenTofu state is encrypted, but this computer does not have its passphrase. Nothing was changed.",
        {
          hint: `Copy the state passphrase file from the computer that ran \`opscrew provision\` to ${deps.paths.files.statePassphrase}, then run \`${mode.requiredBy}\` again.`,
        },
      );
    }
  }
  deps.redactor.addLiteral(passphrase, "state-passphrase");
  env.TF_ENCRYPTION = tofuEncryptionEnv(passphrase, {
    name: await environmentStateKeyName(deps.paths),
  });
  return { engine, env };
}

/**
 * The project's engine for the state that is already there ({@link projectEngine}: its passphrase
 * is only read, since a new one could not decrypt that state), saying which engine is used and,
 * with Terraform, that it cannot read a state OpenTofu encrypted (`command --engine tofu` can).
 * `.opscrew/plans` is created for the plans to come.
 */
export async function existingStateEngine(
  deps: ProjectEngineDeps,
  plan: EnginePlan,
  options: {
    engine?: EnginePreference;
    services?: ProjectEngineOptions["services"];
    command: string;
  },
): Promise<ProjectEngine> {
  const setup = await projectEngine(deps, plan, {
    preference: options.engine,
    services: options.services,
    passphrase: { requiredBy: options.command },
  });
  deps.reporter.info(`Using ${engineLabel(setup.engine.info.name)} ${setup.engine.info.version}.`);
  if (plan.infra.stateEncryption && setup.engine.info.name !== "tofu") {
    deps.reporter.warn(
      `Terraform cannot read state that OpenTofu encrypted. If OpenTofu provisioned this deployment, run \`${options.command} --engine tofu\` instead.`,
    );
  }
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  return setup;
}

/** The sign each planned action is shown with: `+` create, `~` update, `-` delete, `±` replace. */
export const CHANGE_SYMBOL: Readonly<Record<ResourceAction, string>> = {
  create: "+",
  update: "~",
  delete: "-",
  replace: "±",
  read: "?",
  "no-op": " ",
};

/** One line per change, for example `  - delete  module.server.hcloud_server.this`. */
export function describeChanges(
  changes: readonly Pick<ResourceChange, "action" | "address">[],
): string[] {
  return changes.map(
    (change) => `  ${CHANGE_SYMBOL[change.action]} ${change.action.padEnd(7)} ${change.address}`,
  );
}

/** How {@link infrastructureOutputs} reads the outputs. */
export interface OutputsOptions {
  /** Picks the engine (default: `selectEngine` with {@link OutputsOptions.preference}). */
  engine?: EngineFactory;
  /** Engine preference (default: `plan.infra.engine`), for example from `--engine`. */
  preference?: EnginePreference;
  /** Engine environment when the caller already built it (provider tokens, `TF_ENCRYPTION`). */
  engineEnv?: Record<string, string | undefined>;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The root-module outputs in `dir`, read from the local state file `statePath`. An engine reads
 * outputs only once the root module is initialised with that backend path, which a computer with
 * a copy of `.opscrew/tfstate` but no `.terraform/` under the root module has not done: then
 * `init` (with `-backend-config=path=…`, as provision and drift run it) comes first, and it is run
 * once more and the read retried when the first read fails (an old or different initialisation).
 * The `init` is best effort; the read's own failure is what is thrown.
 */
export async function readOutputsAfterInit(
  engine: IacEngine,
  dir: string,
  statePath: string,
  env: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const init = () => engine.init(dir, { env, backendConfig: { path: statePath } }).catch(() => {});
  let initialised = false;
  if (!(await isDirectory(join(dir, ".terraform")))) {
    await init();
    initialised = true;
  }
  try {
    return await engine.output(dir, { env });
  } catch (error) {
    if (initialised) throw error;
    await init();
    return engine.output(dir, { env });
  }
}

/**
 * The root-module outputs from the infrastructure state on this computer
 * ({@link tfstateFile}, decrypted with the state passphrase when there is one), read
 * with the project's engine; `undefined` without a state file or when the engine cannot read them.
 * Needs no provider credentials, so no provider is checked ({@link engineSetup}).
 */
export async function infrastructureOutputs(
  deps: EngineDeps,
  plan: DeployPlan,
  options: OutputsOptions = {},
): Promise<Record<string, unknown> | undefined> {
  if (!(await hasState(deps.paths))) return undefined;
  try {
    const preference = options.preference ?? plan.infra.engine;
    const { engine, env } =
      options.engineEnv === undefined
        ? await engineSetup(deps, plan, {
            preference,
            services: { engine: options.engine },
            passphrase: "if-present",
          })
        : {
            engine: await chooseEngine(deps, preference, options.engine),
            env: options.engineEnv,
          };
    return await readOutputsAfterInit(
      engine,
      join(deps.paths.root, plan.infra.dir),
      tfstateFile(deps.paths),
      env,
    );
  } catch {
    return undefined;
  }
}
