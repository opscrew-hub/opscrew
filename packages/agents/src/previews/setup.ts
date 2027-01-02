/**
 * Provisioning a preview environment (ADR 0026, plan.md "7."): the env templates the recipe holds
 * and the preview values from `.env.<env>`, kept apart; the recipe's host plan, which is the
 * standing approval the Git host's pipeline acts under; and the secrets the preview workflow reads.
 */
import { join } from "node:path";
import {
  DNSSRV_ACME_ENV_FILE,
  type HostFacts,
  planAddon,
  planDnssrvAcmeTls,
  previewCommand,
  readableRecords,
  settleHostPlan,
} from "@opscrew/connector-ssh-host";
import type { PhaseName } from "@opscrew/contracts";
import {
  type EncryptionTool,
  exists,
  listText,
  OpsCrewError,
  PlantedRepositoryError,
  type ProjectPaths,
  plantedRefusal,
  plural,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import {
  ACME_DNS01_HOOK_SCRIPT,
  appDir,
  basicAuthSiteFor,
  basicAuthSnippet,
  DEPLOY_SECRETS,
  IMAGES,
  onSwarm,
  type PreviewEnvTemplates,
  previewHostFacts,
  previewRecipeDir,
  previewTemplatePlan,
  type RenderedFile,
  runtimeDir,
  webOnlyFromCloudflare,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  CICD_HOSTS,
  type DeployPlan,
  type Previews,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { requireDnssrvAcmeToken } from "../dnssrv/acme-token";
import { DNSSRV_DEFAULT_URL } from "../dnssrv/client";
import { commandFlags } from "../environments/choice";
import { environmentPaths } from "../environments/paths";
import type { NetworkServer } from "../provision/network";
import { previewTlsOf, readOriginTlsValues } from "../provision/origin-tls";
import {
  releaseDbEnvFile,
  serviceEnvFiles,
  stackGeneratedVariables,
  workerDbEnvFile,
} from "../provision/secrets";
import { serverForNetwork } from "../provision/servers";
import type { ProvisionPhase } from "../provision/steps";
import type { ProvisionServices } from "../provision/types";
import { assembleAppEnv, dotenvLine } from "../shared/app-env";
import { requireBasicAuthSecret } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { approveAndApplyHostPlan, type HostPlanOutcome } from "../shared/host-plan";
import { appMemoryLimits } from "../shared/memory";
import type { ServerAddress } from "../shared/server-record";
import type { KeyPair } from "../shared/ssh-keys";
import { encryptedValues, encryptedValuesStop } from "../shared/values-file";
import {
  type PreviewServer,
  previewServerAddress,
  requireHostApps,
  shareableHost,
  sharedPreviewsOn,
  sharedServerReach,
  sharedServerWarning,
} from "./host";

/** A preview environment's env templates and its own values, as provision reads them. */
export interface PreviewEnvironment {
  /** The recipe's env templates: no value, each generated one the server's placeholder. */
  templates: PreviewEnvTemplates;
  /** The server's `values.env`: one `NAME=value` line per value of `.env.<env>` the app uses. */
  values: string;
  /** Their names, sorted. */
  valueNames: string[];
  /** Variables the app needs that `.env.<env>` has no value for. */
  missing: string[];
  /** Variables left to the defaults in the app's code. */
  defaulted: string[];
  /** What encrypted `.env.<env>`, so that none of its values are here. */
  encrypted?: EncryptionTool;
  /** The build values (client-exposed), as for any named environment, and their names. */
  build: { env: string; secrets: string; names: string[] };
}

/** The file a preview environment's own values come from: `.env.<env>`, never prod's `.env`. */
export function valuesFile(deps: Pick<PhaseDeps, "paths">): string {
  return `.env.${deps.paths.environment}`;
}

/**
 * Stops (`INVALID_INPUT`, before any change and before it is read) when `.env.<env>` is there
 * and git doesn't ignore it (`git check-ignore`): a commit could take the previews' values. Stops
 * too when Git can't say.
 */
export async function requireIgnoredValues(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env">,
  command: string,
): Promise<void> {
  const { root } = deps.paths;
  const file = valuesFile(deps);
  if (!(await exists(join(root, file)))) return;
  // As the git client runs git: never a prompt, never a lock in the user's way.
  const ignored = await deps.runner.run("git", ["-C", root, "check-ignore", "-q", "--", file], {
    env: { ...deps.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    timeoutMs: 120_000,
  });
  if (ignored.exitCode === 0) return;
  if (ignored.exitCode !== 1) {
    const planted = plantedRefusal(ignored.stderr);
    if (planted !== undefined) throw new PlantedRepositoryError(planted);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Git couldn't say whether it ignores ${file}, which holds the previews' values. Nothing was changed.`,
      {
        hint: `Run \`git status\` in ${root}: it says what is wrong. Fix that, then run \`${command}\` again.`,
      },
    );
  }
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${file} holds the previews' values, and git doesn't ignore it, so a commit could take them. Nothing was changed.`,
    {
      hint: `Add .env.* to .gitignore (if ${file} is committed already, also run \`git rm --cached ${file}\`), then run \`${command}\` again.`,
    },
  );
}

/**
 * The env templates of the preview environment's `plan` (`assembleAppEnv` with its preview
 * templates, for `previewTemplatePlan`) and the values its `.env.<env>` gives, which are
 * registered with the redactor. Never stops on a missing value or an encrypted file, whose values
 * it leaves out: {@link requirePreviewValues} does, where the values are needed.
 */
export async function previewEnvironment(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: DeployPlan,
): Promise<PreviewEnvironment> {
  const file = valuesFile(deps);
  const text = await readTextIfExists(join(deps.paths.root, file));
  const encrypted = text === undefined ? undefined : encryptedValues(file, text)?.tool;
  const dotenvText = encrypted === undefined ? text : undefined;
  const template = previewTemplatePlan(plan);
  const env = await assembleAppEnv({
    plan: template,
    ...(dotenvText !== undefined ? { dotenvText } : {}),
    previewTemplates: true,
  });
  const own = env.preview as NonNullable<typeof env.preview>;
  for (const value of [...Object.values(own.values), ...Object.values(env.values.build)]) {
    deps.redactor.addLiteral(value, "preview-value");
  }
  const names = Object.keys(own.values);
  const release = releaseDbEnvFile(template, env.values.services);
  const workers = workerDbEnvFile(template, env.values.services);
  const stack = onSwarm(plan)
    ? Object.entries(stackGeneratedVariables(template, env.values)).flatMap(([name, value]) =>
        value === undefined ? [] : [`${dotenvLine(name, value)}\n`],
      )
    : undefined;
  return {
    templates: {
      app: env.appEnv,
      ...(stack === undefined ? {} : { stack: stack.join("") }),
      ...(release === undefined ? {} : { release }),
      ...(workers === undefined ? {} : { workers }),
      services: serviceEnvFiles(template, env),
    },
    values: names.map((name) => `${dotenvLine(name, own.values[name] as string)}\n`).join(""),
    valueNames: names,
    missing: own.missing,
    defaulted: env.defaulted,
    ...(encrypted === undefined ? {} : { encrypted }),
    build: { env: env.buildEnv, secrets: env.buildSecrets, names: Object.keys(env.values.build) },
  };
}

/**
 * Stops (`INVALID_INPUT`, before any change) when `.env.<env>` is encrypted or lacks a value the
 * app needs, and says which variables previews leave to the app's defaults (names only).
 */
export function requirePreviewValues(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  env: Pick<PreviewEnvironment, "missing" | "defaulted" | "encrypted">,
  command: string,
): void {
  const file = valuesFile(deps);
  if (env.encrypted !== undefined) {
    throw encryptedValuesStop(file, env.encrypted, {
      from: "previews",
      stopped: "Nothing was changed.",
    });
  }
  if (env.missing.length > 0) {
    const one = env.missing.length === 1;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} has no value for ${listText(env.missing)}, which the app needs, so previews could not start. Nothing was changed.`,
      {
        hint: `Put test values for ${one ? "it" : "them"} in ${file} (anyone who can push a branch can read them), then run \`${command}\` again.`,
      },
    );
  }
  if (env.defaulted.length > 0) {
    const one = env.defaulted.length === 1;
    deps.reporter.info(
      `${listText(env.defaulted)} ${one ? "has" : "have"} no value in ${file}, so previews use the default${one ? "" : "s"} in the app's code.`,
    );
  }
}

/**
 * Stops (`PHASE_PRECONDITION`, before any change on it) when the inspected facts of the user's own
 * server show another app recorded there, as design does: previews run pull requests' code, so
 * their server runs nothing else. `app` is the preview environment's own.
 */
export function requireServerForPreviews(facts: HostFacts, app: string, command: string): void {
  const others = readableRecords(facts.apps)
    .map((record) => record.app)
    .filter((name) => name !== app);
  if (others.length === 0) return;
  const one = others.length === 1;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your server holds ${listText(others.map((name) => `"${name}"`))}, and previews run pull requests' code: it would run beside ${one ? "it" : "them"}, so previews need a server with nothing else on it. Nothing on it was changed.`,
    { hint: `Give the preview environment a server of its own, then run \`${command}\` again.` },
  );
}

/**
 * In the provision of the environment `paths` belong to, whose rendered `files` come from `plan`:
 * when the app's preview environment runs on its server and the edge file it renders differs from
 * the one the previews' committed recipe holds (which a preview's start puts back in
 * `/srv/edge`), the warning to provision the preview environment again; `undefined` otherwise.
 */
export async function staleSharedEdge(
  paths: ProjectPaths,
  plan: DeployPlan,
  files: readonly RenderedFile[],
): Promise<string | undefined> {
  const shared = await sharedPreviewsOn(paths, paths.environment);
  if (shared === undefined) return undefined;
  const edge = files.find((file) => file.path === `${runtimeDir(plan)}/edge/compose.yaml`);
  const recipe = await readTextIfExists(
    join(paths.root, previewRecipeDir(shared.plan), "template", "edge", "compose.yaml"),
  );
  // A Windows checkout's CRLF line ends are the same text.
  if (
    edge === undefined ||
    recipe === undefined ||
    recipe.replaceAll("\r\n", "\n") === edge.content
  ) {
    return undefined;
  }
  const flags = await commandFlags(paths.root, shared.name, paths.app);
  return `${paths.environment}'s edge changes, and the previews of ${shared.name} on its server still hold the old one in their recipe, which a preview's start puts back: run \`opscrew provision${flags}\` after this, so the previews' recipe follows.`;
}

/** Another environment's server as provision reaches it ({@link prepareSharedServer}). */
export interface SharedServerRun {
  server: PreviewServer;
  /** Inspected now, through the host's login. */
  network: NetworkServer;
  /** What GitHub's machines reach it with (`sharedServerReach`). */
  reach: { host: string; knownHosts: string; sshPort: number };
  /** Its public address, the preview root's `TF_VAR_server_ipv4`/`_ipv6`. */
  address: ServerAddress;
  /** What the previews host plan says of it (`PreviewsHostInput.shared`). */
  shared: NonNullable<PreviewsHostInput["shared"]>;
}

/**
 * The server of another environment the preview environment `plan` runs on (FR-2228, FR-2229), as
 * provision reaches it before any change: its plan checked again (`shareableHost`), inspected
 * read-only through the host's login (its admin login on the user's own server, its deploy login
 * on one OpsCrew created, as `serverForNetwork` reaches another environment's monitoring server),
 * refused when it runs apps besides the host's (`requireHostApps`), with its reach for GitHub's
 * machines and its public address. Nothing of it is recorded in the preview environment's state.
 */
export async function prepareSharedServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { services: ProvisionServices; phase: ProvisionPhase; again: string },
): Promise<SharedServerRun> {
  const host = plan.environment?.previews?.server?.environment as string;
  const server = await shareableHost(deps, host, {
    preview: deps.paths.environment,
    again: input.again,
    overSsh: true,
  });
  const network = await serverForNetwork(
    server.deps,
    {
      plan: server.plan,
      services: input.services,
      phase: input.phase,
      ownRun: undefined,
      extraOwn: [],
    },
    APP_SERVER,
  );
  const prod = await readOptionalArtifact("plan", environmentPaths(deps.paths, "prod").files.plan);
  requireHostApps(
    readableRecords(network.facts.apps)
      .filter((record) => record.state === "active")
      .map((record) => record.app),
    server,
    {
      previewApp: plan.app.name,
      ...(prod === undefined ? {} : { prodApp: prod.app.name }),
      again: input.again,
    },
  );
  return {
    server,
    network,
    reach: await sharedServerReach(server),
    address: await previewServerAddress(server),
    shared: {
      environment: host,
      app: server.plan.app.name,
      own: server.plan.target.provider === "own",
      cloudflareOnly: webOnlyFromCloudflare(server.plan),
    },
  };
}

/** The SHA-256 of the preview values this computer last installed on the preview server. */
const ValuesDigestSchema = z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/) });

/** Where it is kept: the environment's folder in the user's OpsCrew home. */
function valuesDigestFile(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, "preview_values.json");
}

/** What {@link applyPreviewsHostPlan} needs besides the preview environment's plan. */
export interface PreviewsHostInput {
  /** The preview server, inspected now (`serverForNetwork`). */
  server: NetworkServer;
  /** The rendered recipe (`renderPreviewRecipe`), as the deploy-setup pull request commits it. */
  recipe: readonly RenderedFile[];
  env: PreviewEnvironment;
  key: KeyPair;
  /** `<owner>/<repo>`, or a GitLab project's path. */
  repository: string;
  /** The image previews may run, as the Git host's pipeline pushes it. */
  imageName: string;
  /**
   * GitHub enforces branch rules on the repository's environments (`placeDeploySecrets`);
   * `undefined` with `planOnly`, which doesn't ask GitHub.
   */
  branchRules: boolean | undefined;
  /** The sites' secrets any workflow can read anyway (`placeDeploySecrets`' `readable`). */
  readable: readonly string[];
  command: string;
  phase: PhaseName;
  /** Show and save the plans only: the server is read, never changed. */
  planOnly?: boolean;
  /**
   * Another environment's server the previews share (`previews.server`, spec.md US9): its name, its
   * app (which the plan lets stay beside the previews), whether it is the user's own (its recorded
   * admin login, as root) rather than one OpsCrew created (its deploy login), and whether its web
   * ports accept only Cloudflare (its plan's `security.httpAllowedFrom`).
   */
  shared?: { environment: string; app: string; own: boolean; cloudflareOnly: boolean };
}

/** What {@link previewBoundLines} says of where the previews run. */
export interface PreviewBounds {
  /** How a preview is reached, after "Addresses: ". */
  addresses: string;
  /** The rendered recipe, whose `template/` holds each preview's files. */
  recipe: readonly RenderedFile[];
  /** The image previews may run. */
  imageName: string;
  /** The names of the previews' own values. */
  valueNames: readonly string[];
  /** The values' file. */
  file: string;
  /** Where a preview's passwords are made, and what they never leave. */
  secrets: string;
  /** The memory one preview may take in all, when that is enforced as well. */
  memoryCapMb?: number;
}

/** The previews' bounds in words (FR-2206), for the approval of what enforces them. */
export function previewBoundLines(plan: DeployPlan, input: PreviewBounds): string[] {
  const previews = plan.environment?.previews as Previews;
  const { valueNames, memoryCapMb } = input;
  const prefix = `${previewRecipeDir(plan)}/template/`;
  const files = input.recipe.flatMap((file) =>
    file.path.startsWith(prefix) ? [file.path.slice(prefix.length)] : [],
  );
  const limits = appMemoryLimits(plan).map((limit) => `${limit.name} ${limit.memoryMb} MB`);
  return [
    `  At most ${plural(previews.cap, "preview")} at once; a preview with no push for ${plural(previews.lifetimeDays, "day")} is removed.`,
    `  Addresses: ${input.addresses}`,
    `  Image: only ${input.imageName}, pinned by digest.`,
    `  Each preview runs ${listText(limits)} (their memory limits${memoryCapMb === undefined ? "" : `, at most ${memoryCapMb} MB together`}), on its own network with its own volumes; ${input.secrets}`,
    typeof previews.seed === "string"
      ? `  Seed: \`${previews.seed}\`, once for each new preview (tried again at its next update until it succeeds).`
      : "  Seed: none; each preview starts with empty databases.",
    `  Each preview's files, from template/ in ${appDir(plan)}: ${listText(files)}.`,
    `  Preview values from ${input.file} (names only): ${valueNames.length === 0 ? "none" : listText(valueNames)}.`,
  ];
}

/** What the approval says of the secrets pull requests' workflows can read (`placeDeploySecrets`). */
export function readableSecretLines(
  repository: string,
  input: Pick<PreviewsHostInput, "branchRules" | "readable" | "planOnly">,
): readonly string[] {
  if (input.branchRules === true) return input.readable;
  if (input.planOnly === true) return [];
  return [
    `GitHub enforces no branch rules on the environments of ${repository} (GitHub Free has none in private repositories), so any workflow, a pull request's included, can read every secret of the repository.`,
  ];
}

/** {@link previewBoundLines} for previews on a server; `file` is the values' file. */
function bounds(
  plan: DeployPlan,
  previews: Previews,
  input: PreviewsHostInput,
  file: string,
): string[] {
  const { shared } = input;
  const dnssrv = plan.dns.provider === "dnssrv";
  const ports = dnssrv
    ? "the server's web ports (80 and 443) are open to everyone (DNS-only mode; the server's IP is visible in DNS)"
    : shared === undefined || shared.cloudflareOnly
      ? "the server's web ports accept only Cloudflare"
      : `the server's web ports are open to everyone, as ${shared.environment}'s plan sets them`;
  return previewBoundLines(plan, {
    addresses: dnssrv
      ? `pr-<number>-<random>.${previews.domain}, a random part nobody can guess, served DNS-only via OpsCrew Managed DNS (*.${previews.domain}) with a wildcard Let's Encrypt certificate renewed as root via ACME DNS-01, and marked noindex; ${ports}.`
      : `pr-<number>-<random>.${previews.domain}, a random part nobody can guess, behind Cloudflare's proxy with the previews' Cloudflare Origin CA certificate, and marked noindex; ${ports}.`,
    recipe: input.recipe,
    imageName: input.imageName,
    valueNames: input.env.valueNames,
    file,
    secrets: "its passwords and keys are made on the server for it and never leave it.",
  });
}

/**
 * The previews host plan (`planAddon("previews")`, plan.md "7." step 3): the rendered recipe, the
 * preview key's restricted line and the hourly cleanup on the preview server, and `values.env`
 * from the preview values and (on Cloudflare) the previews' Origin CA certificate with its key
 * (`previewTls`), or (on OpsCrew Managed DNS, #203) the root-owned `dnssrv-acme-tls` wildcard
 * Let's Encrypt setup run first with `OPSCREW_DNSSRV_ACME_TOKEN` strictly on stdin.
 */
export async function applyPreviewsHostPlan(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: PreviewsHostInput,
): Promise<HostPlanOutcome & { tls?: HostPlanOutcome }> {
  const previews = plan.environment?.previews as Previews;
  const { server, repository } = input;
  const host = previewHostFacts(plan);
  const { pipeline } = CICD_HOSTS[plan.cicd.provider];
  const dnssrv = plan.dns.provider === "dnssrv";
  const dir = previewRecipeDir(plan);
  const files = Object.fromEntries(
    input.recipe.map((file) => [file.path.slice(dir.length + 1), file.content]),
  );
  const { shared } = input;
  // The host's login on a shared server: as root on the user's own, as deploy on one OpsCrew made.
  const own = shared?.own ?? plan.target.provider === "own";
  const words =
    shared !== undefined
      ? `${shared.environment}'s server`
      : own
        ? "your server"
        : "the preview server";

  const planOnly = input.planOnly === true ? { planOnly: true } : {};
  let tlsOutcome: HostPlanOutcome | undefined;
  let tls: Awaited<ReturnType<typeof readOriginTlsValues>> | undefined;
  if (dnssrv) {
    const acmeToken = requireDnssrvAcmeToken(
      deps,
      previews.domain,
      `wildcard Let's Encrypt previews for *.${previews.domain} on OpsCrew Managed DNS need`,
      input.command,
    );
    const dnssrvUrl = deps.env.OPSCREW_DNSSRV_URL?.trim() || DNSSRV_DEFAULT_URL;
    const acmeEmail = deps.env.OPSCREW_ACME_EMAIL?.trim() || undefined;
    // The planner doesn't know what is on the server: the step's own check does, so nobody approves
    // again what changes nothing.
    const tlsPlan = await settleHostPlan(
      server.remote,
      planDnssrvAcmeTls({
        app: plan.app.name,
        domain: previews.domain,
        dnssrvUrl,
        ...(acmeEmail !== undefined ? { acmeEmail } : {}),
        tokenSha256: sha256Hex(acmeToken),
        hookScript: ACME_DNS01_HOOK_SCRIPT,
      }),
      { rootImage: IMAGES.caddy.ref },
    );
    tlsOutcome = await approveAndApplyHostPlan(deps, {
      plan: tlsPlan,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      title: `Configure wildcard Let's Encrypt TLS (*.${previews.domain}) via OpsCrew Managed DNS ACME DNS-01 on ${words}`,
      server: words,
      planOf: words,
      upToDate: `Wildcard Let's Encrypt TLS (*.${previews.domain}) on ${words} is already configured.`,
      command: input.command,
      phase: input.phase,
      ...planOnly,
      intro: [
        `DNS-only wildcard previews on OpsCrew Managed DNS (*.${previews.domain}): the server's IP is visible in DNS and web ports 80/443 stay open to everyone (no Cloudflare proxy/WAF).`,
        `Create OPSCREW_DNSSRV_ACME_TOKEN scoped strictly to _acme-challenge.${previews.domain} and never reuse production's ACME token (OpsCrew checks the dnssrv_acme_ prefix but cannot verify the token's server-side scope). It is stored strictly in root-owned 0600 ${DNSSRV_ACME_ENV_FILE}, never placed in ${pipeline}, and never readable by deploy, opscrew-preview, or preview containers.`,
      ],
      secrets: async () => ({ dnssrvAcmeToken: acmeToken }),
      applying: `Configuring wildcard Let's Encrypt TLS (*.${previews.domain}) on ${words}`,
    });
  } else {
    // The certificate the Cloudflare plan of this run made or kept; a renewed one is a change too.
    tls = await readOriginTlsValues(deps);
  }

  const basicAuthEntry = await requireBasicAuthSecret(deps, plan);
  const basicAuthSite = basicAuthSiteFor(plan, "caddy", plan.app.name);
  const previewBasicAuth =
    basicAuthEntry !== undefined && basicAuthSite !== undefined
      ? basicAuthSnippet("caddy", basicAuthSite, basicAuthEntry)
      : undefined;
  const digest = sha256Hex(
    `${input.env.values}${tls?.ORIGIN_TLS_CERT ?? ""}${previewBasicAuth ?? ""}`,
  );
  const kept = await readValidJson(valuesDigestFile(deps), ValuesDigestSchema);
  const hostPlan = planAddon("previews", {
    app: plan.app.name,
    runAs: own ? "root" : "login",
    facts: server.facts,
    repository,
    enable: {
      files,
      publicKey: input.key.publicKeyOpenSsh,
      valueNames: input.env.valueNames,
      ...(previewBasicAuth === undefined ? {} : { basicAuth: true }),
      ...(dnssrv ? { tlsMode: "dnssrv-acme" as const } : {}),
    },
    secretsChanged: kept?.sha256 !== digest,
    ...(shared === undefined ? {} : { shares: shared.app }),
  });
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: server.remote,
    apply: server.apply,
    verifyLogin: server.verifyLogin,
    title: `Let ${pipeline} run previews of ${repository}'s ${host.request}s on ${words}, within the recipe's bounds`,
    server: words,
    planOf: words,
    upToDate: `The previews' recipe on ${words} is as approved; nothing on it changes.`,
    command: input.command,
    phase: input.phase,
    ...planOnly,
    allowDestroy: true,
    intro: [
      // The approval repeats the warning the user opted in after (FR-2229).
      ...(shared === undefined ? [] : [sharedServerWarning(shared.environment)]),
      `The standing approval: ${pipeline} will create, update and delete previews of same-repository ${host.request}s within these bounds without asking again; each preview's data is deleted when it ends.`,
      `Its bounds, which ${previewCommand(plan.app.name)} enforces on the server whatever a ${host.request}'s workflow asks:`,
      ...bounds(plan, previews, input, valuesFile(deps)),
      `Only runs of ${host.request}s from branches of ${repository} get the preview key: ${host.without.runs} get no secrets. Changing a bound or a value is a new plan to approve.`,
      ...(host.readable === undefined ? readableSecretLines(repository, input) : [host.readable]),
    ],
    secrets: async () => ({
      previewValues: input.env.values,
      ...(dnssrv ? {} : { previewTls: previewTlsOf(tls ?? {}, input.command) }),
      ...(previewBasicAuth === undefined ? {} : { previewBasicAuth }),
    }),
    applying: `Installing the previews' recipe on ${words}`,
  });
  if (outcome.applied) {
    await writeFileAtomic(valuesDigestFile(deps), `${JSON.stringify({ sha256: digest })}\n`, {
      mode: 0o600,
    });
  }
  return tlsOutcome === undefined ? outcome : { ...outcome, tls: tlsOutcome };
}

/**
 * The secrets the preview workflow reads (FR-2209): the server's address and known hosts, the
 * preview key's private half (never the deploy key's) and the build values; no app or service env
 * secret.
 */
export function previewDeploySecrets(input: {
  host: string;
  knownHosts: string;
  key: KeyPair;
  env: Pick<PreviewEnvironment, "build">;
}): Record<string, string> {
  return {
    [DEPLOY_SECRETS.host]: input.host,
    [DEPLOY_SECRETS.sshKey]: input.key.privateKeyOpenSsh,
    [DEPLOY_SECRETS.knownHosts]: input.knownHosts,
    [DEPLOY_SECRETS.buildEnv]: input.env.build.env,
    [DEPLOY_SECRETS.buildSecrets]: input.env.build.secrets,
  };
}
