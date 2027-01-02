import { join } from "node:path";
import {
  ADDON_ROTATION_HASH,
  type Credential,
  chooseDeployBranch,
  cloudRotationLine,
  credentialInventory,
  credentialListLines,
  credentialsRecordFile,
  type DeployBranch,
  type DockerRotation,
  type DockerUndo,
  dropPendingRotation,
  dropPreviousNames,
  type GitHubSetup,
  githubClientFromToken,
  isAppName,
  listedCredentials,
  mailcowPasswordsText,
  managedCloudName,
  type PhaseDeps,
  platformRepository,
  publishDeploySetup,
  publishPlatformRotation,
  publishRotatedKey,
  pushStorageEnvAndRedeploy,
  pushStorageEnvToPlatform,
  type RefreshRecoveryResult,
  type RotateServicesOptions,
  type RotationRepository,
  readPendingRotation,
  refreshRecoveryCopy,
  refuseCloudRotation,
  replaceToken,
  requireDeploysGo,
  requireGitRepo,
  requireNewestValues,
  requireNoUnmigratedRuntimeSwitch,
  requireRotationOnGitHub,
  requireStorageProof,
  rotateAccessToken,
  rotateAutoscaleControllerToken,
  rotateBeszel,
  rotateCloudAppSecrets,
  rotateDataKey,
  rotateDevice,
  rotatedKeyRepository,
  rotateEdgeOriginToken,
  rotateGrant,
  rotateKubernetesDatabases,
  rotateKubernetesSecrets,
  rotateLocalServices,
  rotateMonitoring,
  rotateNetwork,
  rotatePortainerPassword,
  rotatePortainerServices,
  rotatePreviewToken,
  rotateServices,
  rotateSiteAppSecrets,
  rotateSshKey,
  rotateStatePassphrase,
  rotateStorageLinks,
  rotateStorageSftp,
  rotatesAtHost,
  rotatesNativeRcon,
  rotateTunnelToken,
  type SshKeyName,
  settleRecoveryKeys,
  setupGitHub,
  setupGitPlatform,
  tokenExpiries,
  USER_TOKEN_NAMES,
  type UserTokenName,
} from "@opscrew/agents";
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest, Clock } from "@opscrew/contracts";
import {
  approvalDecision,
  errorText,
  exists,
  isPlanHash,
  listText,
  OpsCrewError,
  toPosixRelative,
  upperFirst,
  writeFileAtomic,
} from "@opscrew/core";
import { kubernetesTarget } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isManagedCloudTarget,
  kubernetesDatabases,
  onGitHub,
  onOneServer,
  readArtifact,
} from "@opscrew/plan-schema";
import type { Command } from "commander";
import { checkConfirmName, FlagConfirmation, hashListed } from "../approval";
import type { CliContext } from "../context";
import { type CliServices, createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { quietReporter } from "../reporter";
import { collect, refusePlanOnlyWithApprove, runApprovalPlanOnly } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment, givenFlags } from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { cancelled } from "../ui/prompts";
import { askKeyOut, userPath } from "../ui/recovery";
import { checkWebhookPrompt } from "./provision";
import { printConnection, printQr } from "./vpn";

interface RotateFlags extends AppEnvFlags {
  planOnly?: boolean;
  all?: boolean;
  json?: boolean;
  /** Every `--approve <hash>`: in a script, the plans an earlier run showed. */
  approve?: string[];
  /** `--confirm <app>`: in a script, the app's name, for a rotation that loses something. */
  confirm?: string;
  undo?: boolean;
  /** `--yes`: in a script, push the record and open its pull request. */
  yes?: boolean;
  /** `--drop-previous`, with `app`: drop the previous values the app keeps. */
  dropPrevious?: boolean;
  qr?: boolean;
  keyOut?: string;
  /** `--backup <age1…>`, or false with `--no-backup`. */
  backup?: string | false;
}

/** The SSH keys `opscrew rotate` takes by name. */
const KEYS: readonly SshKeyName[] = ["deploy-key", "check-key", "preview-key", "unlock-key"];

/** The names that are one credential each, rotated by a path of its own. */
const SINGLES = [
  "network",
  "access-token",
  "tunnel-token",
  "edge-origin-token",
  "preview-token",
  "state-passphrase",
  "recovery-key",
  "data-key",
  "portainer",
  "monitoring",
  "beszel",
  "controller-token",
  "storage-links",
  "storage-sftp",
] as const;
type Single = (typeof SINGLES)[number];

/** What one run of `opscrew rotate` rotates. */
type Request =
  /** Services and the app's own secrets (`app`, `app:<NAME>`), which rotate together. */
  | { kind: "services"; names: string[] }
  | { kind: "key"; which: SshKeyName }
  | { kind: "device"; device: string }
  | { kind: "grant"; device: string; service: string }
  | { kind: "token"; name: UserTokenName }
  | { kind: Single };

/** One name's request, by its form: `device:<name>`, `grant:<device>/<service>`, `app:<NAME>`. */
function requestOf(name: string, given: string): Request {
  if ((KEYS as readonly string[]).includes(name)) return { kind: "key", which: name as SshKeyName };
  if ((SINGLES as readonly string[]).includes(name)) return { kind: name as Single };
  if ((USER_TOKEN_NAMES as readonly string[]).includes(name)) {
    return { kind: "token", name: name as UserTokenName };
  }
  if (isAppName(name)) return { kind: "services", names: [name] };
  if (name.startsWith("device:")) {
    const device = name.slice("device:".length);
    if (device !== "") return { kind: "device", device };
  } else if (name.startsWith("grant:")) {
    const [device = "", service = "", ...rest] = name.slice("grant:".length).split("/");
    if (device !== "" && service !== "" && rest.length === 0) {
      return { kind: "grant", device, service };
    }
  } else if (!name.includes(":")) {
    return { kind: "services", names: [name] };
  }
  throw new OpsCrewError("INVALID_INPUT", `${name} is not a name \`opscrew rotate\` takes.`, {
    hint: `Run \`opscrew rotate${given}\` to list the credentials by the names it takes, such as db, device:laptop or grant:laptop/db.`,
  });
}

/** The name the command took for `request`, for a message. */
function nameOf(request: Request): string {
  if (request.kind === "key") return request.which;
  if (request.kind === "device") return `device:${request.device}`;
  if (request.kind === "grant") return `grant:${request.device}/${request.service}`;
  return request.kind;
}

/**
 * The request of `names`: services and app secrets rotate in one plan; every other credential
 * on its own.
 * @throws OpsCrewError `INVALID_INPUT` for a name it does not take, or one that must be alone.
 */
function requestFor(names: readonly string[], given: string): Request {
  const requests = names.map((name) => requestOf(name, given));
  const [first] = requests;
  if (first === undefined) throw new Error("requestFor needs a name");
  if (requests.length === 1) return first;
  const alone = names.filter((_, i) => {
    const kind = requests[i]?.kind;
    return kind !== "services";
  });
  if (alone.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(alone)} ${alone.length === 1 ? "rotates" : "rotate"} on ${alone.length === 1 ? "its" : "their"} own, each with its own plan: only services and app secrets rotate together.`,
      { hint: `Run \`opscrew rotate ${alone[0]}${given}\` by itself.` },
    );
  }
  return { kind: "services", names: [...names] };
}

/** The preview gate's token has no rotation in a script: said before anything is read or made. */
const previewTokenInScript = (command: string) =>
  new OpsCrewError(
    "INVALID_INPUT",
    "The preview gate's token rotates only in a terminal: the gate's plan has the hash of a token that this run makes, and GitHub's secret follows with an approval of its own, so nothing can be approved ahead.",
    { hint: `Run \`${command}\` in a terminal, without --approve and --confirm.` },
  );

/**
 * Refuses the flags that do not go with `request` (or with the listing when it is undefined),
 * before anything is read (exit code 2), and returns the trimmed `--approve` hashes. `command` is
 * the run's command without its flags, for the hints.
 */
function checkFlags(
  flags: RotateFlags,
  request: Request | undefined,
  command: string,
  given: string,
): string[] {
  const hashes = (flags.approve ?? []).map((hash) => hash.trim());
  const refuse = (message: string, hint: string) =>
    new OpsCrewError("INVALID_INPUT", message, { hint });
  if (hashes.some((hash) => !isPlanHash(hash))) {
    throw refuse(
      "--approve expects the 64-character SHA-256 hash of a plan an earlier run showed.",
      `Run \`${command}\` to see the plan and its hash.`,
    );
  }
  if (flags.json === true && request !== undefined) {
    throw refuse(
      "--json goes only with the list: it prints the credentials as JSON and rotates nothing.",
      `Run \`opscrew rotate --json${given}\`.`,
    );
  }
  if (request === undefined) {
    const extra = [
      [hashes.length > 0, "--approve"],
      [flags.confirm !== undefined, "--confirm"],
      [flags.undo === true, "--undo"],
      [flags.yes === true, "--yes"],
      [flags.dropPrevious === true, "--drop-previous"],
      [flags.qr === true, "--qr"],
      [flags.keyOut !== undefined || flags.backup !== undefined, "--key-out and --backup"],
    ] as const;
    const set = extra.filter(([on]) => on).map(([, flag]) => flag);
    if (set.length > 0) {
      throw refuse(
        `${listText(set)} ${set.length === 1 ? "goes" : "go"} with a rotation: name the credential to rotate.`,
        `Run \`opscrew rotate${given}\` to list them, then \`opscrew rotate <name>${given}\`.`,
      );
    }
    return hashes;
  }
  const kind = request.kind;
  if (flags.qr === true && kind !== "network" && kind !== "device") {
    throw refuse(
      "--qr goes only with network and device:<name>, which write new configurations for your devices.",
      `Run \`${command}\` without --qr.`,
    );
  }
  if ((flags.keyOut !== undefined || flags.backup !== undefined) && kind !== "recovery-key") {
    throw refuse(
      "--key-out, --backup and --no-backup go only with recovery-key, the recovery copy's age key.",
      `Run \`${command}\` without them.`,
    );
  }
  if (
    flags.dropPrevious === true &&
    !(request.kind === "services" && request.names.length === 1 && request.names[0] === "app")
  ) {
    throw refuse(
      "--drop-previous goes only with app: it drops the previous values the app keeps beside its secrets (APP_PREVIOUS_KEYS, BETTER_AUTH_SECRETS).",
      `Run \`opscrew rotate app --drop-previous${given}\`.`,
    );
  }
  if (kind === "tunnel-token" && hashes.length > 0) {
    throw refuse(
      "The Cloudflare Tunnel token rotates only in a terminal: each of its approvals is of a plan made from the step before, so no hash can be given ahead.",
      `Run \`${command}\` in a terminal, without --approve.`,
    );
  }
  if (kind === "preview-token" && (hashes.length > 0 || flags.confirm !== undefined)) {
    throw previewTokenInScript(command);
  }
  const asksName =
    kind === "access-token" ||
    // The preview gate's stack plan asks for it.
    (request.kind === "token" && request.name === "ghcr") ||
    kind === "services" ||
    kind === "controller-token" ||
    (request.kind === "key" && request.which === "deploy-key");
  if (flags.confirm !== undefined && !asksName) {
    throw refuse(
      "--confirm goes only with the app's secrets, access-token, deploy-key and ghcr, whose rotations can ask for the app's name.",
      `Run \`${command}\` without --confirm.`,
    );
  }
  const undoes = ["services", "grant", "state-passphrase", "monitoring", "beszel"].includes(kind);
  if (flags.undo === true && !undoes) {
    throw refuse(
      "--undo goes only with services, app secrets and device logins (grant:<device>/<service>), whose old values OpsCrew keeps until their rotation is done, with state-passphrase before any state is rewritten, and with monitoring and beszel to forget a rotation that was never approved.",
      `Run \`${command}\` without --undo: run again after a failure, it goes on from where it stopped.`,
    );
  }
  return hashes;
}

/**
 * Approves, in a script, a `remote-exec` request (a rotation's plan or its undo's) whose hash is
 * one of the `--approve` values and that needs no typed name; everything else goes to `base`.
 */
class ScriptedRotationApproval implements ApprovalHandler {
  constructor(
    private readonly base: ApprovalHandler,
    private readonly options: {
      hashes: readonly string[];
      /** `--yes`: also push the record's commit and open its pull request. */
      yes: boolean;
      interactive: boolean;
      print: (text: string) => void;
      clock: Clock;
    },
  ) {}

  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    const { hashes, yes, interactive, print, clock } = this.options;
    if (interactive || request.allowDestroy === true || request.confirmPhrase !== undefined) {
      return this.base.request(request);
    }
    if (yes && PUBLISH_KINDS.includes(request.kind)) {
      print(`  ✓ ${request.title} (approved with --yes)\n`);
      return approvalDecision(clock, "--yes flag", true);
    }
    if (request.kind !== "remote-exec" || !hashListed(hashes, request.planHash)) {
      return this.base.request(request);
    }
    print(`  ✓ ${request.title} (approved with --approve)\n`);
    return approvalDecision(clock, "--approve flag", true);
  }
}

/** What `--yes` approves: the publication of the record and the recovery copy, nothing else. */
const PUBLISH_KINDS: readonly ApprovalRequest["kind"][] = ["git-push", "pull-request"];

/**
 * The approvals of a rotation's run: every plan by its hash (a script's `--approve`), never by a
 * flag alone; `--yes` approves only pushing the record and opening its pull request. A plan that
 * loses something (a replaced resource, users logged out) also needs the app's name typed: in a
 * script `--confirm <app>` with `--approve`, the request shown first. A script shows every
 * request it refuses, with its plan's lines and hash.
 */
export function rotationApprovals(
  ctx: CliContext,
  options: { hashes: readonly string[]; confirm: string | undefined; yes: boolean },
): (base: ApprovalHandler, clock: Clock) => ApprovalHandler {
  const { hashes, confirm, yes } = options;
  return (base, clock) =>
    new FlagConfirmation(
      new ScriptedRotationApproval(base, {
        hashes,
        yes,
        interactive: ctx.isInteractive,
        print: ctx.stdout,
        clock,
      }),
      {
        kinds: [
          "remote-exec",
          "iac-apply",
          "host-apply",
          "stack-apply",
          "cloudflare-apply",
          "k8s-apply",
        ],
        what: "this rotation",
        names: confirm === undefined ? [] : [confirm],
        hashes,
        interactive: ctx.isInteractive,
        print: ctx.stdout,
        clock,
        showInScript: true,
      },
    );
}

/** The repository a rotation records itself in: its clone, its Git host and the deploy branch. */
type Repository = {
  git: Awaited<ReturnType<typeof requireGitRepo>>;
  branch: DeployBranch;
} & (
  | { github: GitHubSetup; platform?: undefined }
  /** `names` are the credentials', for the change request. */
  | {
      platform: Awaited<ReturnType<typeof setupGitPlatform>>;
      names: readonly string[];
      github?: undefined;
    }
);

/** What `request` rotates, for {@link rotatesAtHost}. */
const rotationOf = (request: Request) => ({
  kind: request.kind,
  ...(request.kind === "key"
    ? { name: request.which }
    : request.kind === "token"
      ? { name: request.name }
      : {}),
});

/**
 * The repository of `plan`, with the deploy branch chosen before anything changes (a branch check
 * stops there); none for an app on this computer that GitHub does not deploy. Refuses what OpsCrew
 * doesn't rotate at the repository's Git host.
 */
async function repositoryOf(
  ctx: CliContext,
  deps: PhaseDeps,
  plan: DeployPlan,
  request: Request,
  { flag, names, again }: { flag: string; names: readonly string[]; again: string },
): Promise<Repository | undefined> {
  if (plan.target.provider === "localhost" && plan.environment?.runner !== "local")
    return undefined;
  requireRotationOnGitHub(plan, rotationOf(request), flag);
  const git = await requireGitRepo(deps);
  const provision = servicesOf(ctx).provision ?? {};
  if (!onGitHub(plan.cicd)) {
    const platform = await setupGitPlatform(deps, plan, {
      ...(provision.gitPlatform === undefined ? {} : { client: provision.gitPlatform }),
    });
    const repository = platformRepository(platform);
    const branch = await chooseDeployBranch(deps, git, repository, plan, "provision", { again });
    return { git, platform, names, branch };
  }
  const github = await setupGitHub(deps, git, provision);
  return { git, github, branch: await chooseDeployBranch(deps, git, github, plan) };
}

/**
 * Proposes what a finished rotation changed in the repository: the record of the rotation, the
 * plan (a rotation of the network's keys changes its public keys), the root's
 * `terraform.tfvars.json` (a deploy key's rotation writes its new public half there) and the
 * recovery copy, in the deploy pull request. Without a repository, the copy's files are written here and the user is
 * told to commit them.
 */
async function publish(
  ctx: CliContext,
  deps: PhaseDeps,
  repository: Repository | undefined,
  copy: RefreshRecoveryResult | undefined,
): Promise<void> {
  if (copy?.warning !== undefined) deps.reporter.warn(deps.redactor.redact(copy.warning));
  if (copy?.changed === true && copy.folderCopy !== undefined) {
    deps.reporter.info(`Wrote the encrypted recovery copy to ${copy.folderCopy}.`);
  }
  const files = copy?.changed === true ? copy.repositoryFiles : [];
  const { root } = deps.paths;
  const record = credentialsRecordFile(deps.paths);
  if (repository === undefined) {
    for (const file of files) {
      await writeFileAtomic(join(root, file.path), file.content, { mode: file.mode ?? 0o644 });
    }
    const changed = [
      ...((await exists(record)) ? [toPosixRelative(root, record)] : []),
      ...files.map((file) => file.path),
    ];
    if (changed.length > 0) {
      printNextSteps(ctx, [
        `commit ${listText(changed)}, so the other computers you work from know of the rotation.`,
      ]);
    }
    return;
  }
  if (repository.platform !== undefined) {
    const { git, platform, branch, names } = repository;
    const published = await publishPlatformRotation(deps, {
      git,
      setup: platform,
      branch,
      names,
      copy,
    });
    if (published.prUrl !== undefined) {
      ctx.stdout(`${upperFirst(platform.platform.texts.changeRequestNoun)}: ${published.prUrl}\n`);
    }
    return;
  }
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const tfvars = join(root, plan.infra.dir, "terraform.tfvars.json");
  const paths: string[] = [];
  for (const file of [deps.paths.files.plan, record, tfvars]) {
    if (await exists(file)) paths.push(toPosixRelative(root, file));
  }
  const published = await publishDeploySetup(deps, {
    git: repository.git,
    github: repository.github,
    plan,
    paths,
    push: true,
    branch: repository.branch,
    recoveryCopy: { files },
  });
  if (published.prUrl !== undefined) ctx.stdout(`Pull request: ${published.prUrl}\n`);
}

/**
 * `--undo` of an add-on's rotation, which only goes forward: one never approved is forgotten;
 * otherwise refused.
 */
async function forgetAddonRotation(
  ctx: CliContext,
  deps: PhaseDeps,
  name: "monitoring" | "beszel",
  flag: string,
): Promise<void> {
  const { environment } = deps.paths;
  const pending = await readPendingRotation(deps);
  const ours =
    pending?.hash === ADDON_ROTATION_HASH &&
    pending.names.length === 1 &&
    pending.names[0] === name;
  if (ours && pending.step === "planned") {
    await dropPendingRotation(deps);
    ctx.stdout(
      `Forgot the rotation of ${name} in ${environment}: it was never approved, so nothing else had changed.\n`,
    );
    return;
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    ours
      ? `The rotation of ${name} in ${environment} began on the servers, and an add-on's rotation only goes forward, so it can't be undone. Nothing was changed.`
      : `No rotation of ${name} is unfinished in ${environment}, so there is nothing to undo. Nothing was changed.`,
    ours ? { hint: `Run \`opscrew rotate ${name}${flag}\` to finish it.` } : {},
  );
}

/** The listing: every credential with its date and how it rotates, as text or `--json`. */
async function list(ctx: CliContext, flags: RotateFlags): Promise<void> {
  const json = flags.json === true;
  const { app, name, flag } = await chooseEnvironment(ctx, flags, "rotate");
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    ...(json ? { reporter: quietReporter(ctx.reporter) } : {}),
  });
  const plan = await readArtifact("plan", deps.paths.files.plan);
  // Read only: a token seen for the first time is not recorded by a listing.
  const credentials = listedCredentials(
    await credentialInventory(deps, plan),
    await tokenExpiries(deps, plan),
  );
  if (json) {
    ctx.stdout(
      `${JSON.stringify({ app: plan.app.name, environment: name, credentials }, null, 2)}\n`,
    );
    return;
  }
  const cloud = managedCloudName(plan.target.provider);
  const where = {
    app: plan.app.name,
    environment: name,
    flag,
    opscrew: "opscrew",
    ...(cloud === undefined ? {} : { cloud }),
  };
  const atCloud = cloudRotationLine(plan, flag);
  ctx.stdout(
    `${[...credentialListLines(credentials, where, deps.clock.now()), ...(atCloud === undefined ? [] : ["", atCloud])].join("\n")}\n`,
  );
}

/**
 * The new age key's file for `recovery-key`: `--key-out`, or asked in a terminal.
 * @throws OpsCrewError when a script gives none, or the user cancels.
 */
async function keyOutFor(ctx: CliContext, flags: RotateFlags, flag: string): Promise<string> {
  if (flags.keyOut !== undefined) return userPath(ctx, flags.keyOut);
  if (!ctx.isInteractive) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "A new age key needs a file to be written to, and OpsCrew never prints a key.",
      {
        hint: `Name a file outside the repository with \`--key-out <path>\`, or run \`opscrew rotate recovery-key${flag}\` in a terminal, which asks for it.`,
      },
    );
  }
  const keyOut = await askKeyOut(ctx);
  if (keyOut === undefined)
    throw cancelled("the key rotation", `opscrew rotate recovery-key${flag}`);
  return keyOut;
}

/** The rotation of services and app secrets on the target that runs them. */
async function rotateServicesOf(
  ctx: CliContext,
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: {
    undo: boolean;
    github: () => GitHubSetup;
    /** The repository's Git host, for a rotation on servers. */
    host: () => RotationRepository;
    provision: NonNullable<CliServices["provision"]>;
    /** The servers' shell and the waits for a running deploy. */
    servers: Pick<RotateServicesOptions, "remote" | "sleep" | "now">;
  },
): Promise<RefreshRecoveryResult | undefined> {
  const { undo, github, host, provision, servers } = options;
  const provider = plan.target.provider;
  if (onOneServer(provider) && !rotatesNativeRcon(plan, names)) {
    return (
      await rotateServices(deps, plan, names, {
        ...host(),
        ...(undo ? { undo: true } : {}),
        ...(provision.host === undefined ? {} : { host: provision.host }),
        ...servers,
      })
    ).copy;
  }
  const docker = (result: DockerRotation | DockerUndo) =>
    "copy" in result ? result.copy : undefined;
  if (provider === "portainer") {
    return docker(
      await rotatePortainerServices(deps, plan, names, {
        ...(undo ? { undo: true } : {}),
        services: { provision },
      }),
    );
  }
  if (provider === "localhost") {
    const localhost = servicesOf(ctx).localhost;
    return docker(
      await rotateLocalServices(deps, plan, names, {
        ...(undo ? { undo: true } : {}),
        ...(localhost === undefined ? {} : { services: localhost }),
      }),
    );
  }
  // A site on Cloudflare's hosting or GitHub Pages: only the app's own secrets, which it refuses
  // services for, through its GitHub secrets and a deploy followed to its end. A native game's RCON
  // password goes the same way.
  const api = servicesOf(ctx).rotate?.github ?? (await followingApi(deps));
  return (
    await rotateSiteAppSecrets(deps, plan, names, {
      github: { ...github(), api },
      services: provision,
      store: provision,
      ...(undo ? { undo: true } : {}),
    })
  ).copy;
}

/**
 * The client of the user's GitHub token, for the rotations that start a deploy (or a check run)
 * and follow it: a key's proof, a site's deploy.
 */
async function followingApi(deps: PhaseDeps) {
  const api = await githubClientFromToken(deps);
  if (api === undefined) throw new Error("rotate found no GitHub token after setupGitHub");
  return api;
}

/**
 * A rotation in the user's cluster: its databases' passwords in one plan, and the app's own secrets
 * in another, whose values are made once the first is done.
 */
async function rotateInCluster(
  ctx: CliContext,
  deps: PhaseDeps,
  plan: DeployPlan,
  request: Request,
  options: {
    undo: boolean;
    all: boolean;
    planOnly: boolean;
    hashes: readonly string[];
    flag: string;
    provision: NonNullable<CliServices["provision"]>;
  },
): Promise<void> {
  const { undo, all, planOnly, hashes, flag, provision } = options;
  const { namespace } = kubernetesTarget(plan);
  if (request.kind !== "services") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `On a Kubernetes cluster, \`opscrew rotate\` changes the passwords of the databases in the namespace and the app's own secrets, not ${nameOf(request)}. Nothing was changed.`,
      {
        hint: `Run \`opscrew rotate${flag}\` to list what it can rotate, or mint a fresh ServiceAccount token with \`kubectl create token opscrew-deployer -n ${namespace} --duration=2160h\` and update OPSCREW_K8S_TOKEN.`,
      },
    );
  }
  const inCluster = kubernetesDatabases(plan).map(({ name }) => name);
  const names = all ? [...inCluster, "app"] : [...new Set(request.names)];
  const databases = names.filter((name) => inCluster.includes(name));
  const other = names.find((name) => name !== "app" && !inCluster.includes(name));
  if (other !== undefined) {
    const own = plan.app.env.some((v) => v.source === "generated" && v.name === other);
    throw new OpsCrewError(
      "INVALID_INPUT",
      own
        ? `On a Kubernetes cluster the app's own secrets rotate together, so ${other} can't rotate by itself. Nothing was changed.`
        : `${other} is no database of ${plan.app.name} in its namespace. Nothing was changed.`,
      {
        hint: own
          ? `Run \`opscrew rotate app${flag}\` for all of them.`
          : `Run \`opscrew rotate${flag}\` to list what it can rotate.`,
      },
    );
  }
  const app = names.includes("app");
  if (undo && app) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--undo puts back a database's passwords; the app's own secrets have no undo on a Kubernetes cluster. Nothing was changed.`,
      {
        hint: `To give the app other values, run \`opscrew rotate app${flag}\` again. To undo a database's rotation, name only the database.`,
      },
    );
  }
  if (app && databases.length > 0 && (planOnly || hashes.length > 0)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `On a Kubernetes cluster the databases' passwords and the app's own secrets change in two plans, and the second can't be made before the first is done. Nothing was changed.`,
      {
        hint: `Run \`opscrew rotate ${databases.join(" ")}${flag}\` first, then \`opscrew rotate app${flag}\`, each with its own flags.`,
      },
    );
  }
  const approveHash = hashes[0] === undefined ? {} : { approveHash: hashes[0] };
  const again = `opscrew rotate ${all ? "--all" : names.join(" ")}${flag}`;
  // An undo leaves the values the repository's recovery copy has.
  const proposes = !planOnly && !undo;
  const repository = proposes
    ? await repositoryOf(ctx, deps, plan, request, { flag, names, again })
    : undefined;
  // What would stop the recovery copy's update stops the rotation before any change.
  if (proposes) await settleRecoveryKeys(deps);
  let changed = false;
  const propose = async () => {
    if (changed && proposes) {
      await publish(ctx, deps, repository, await refreshRecoveryCopy(deps, plan));
    }
  };
  if (databases.length > 0) {
    const rotated = await rotateKubernetesDatabases(deps, plan, databases, {
      undo,
      ...approveHash,
      services: provision,
    });
    changed = rotated.applied;
  }
  if (app) {
    try {
      const rotated = await rotateKubernetesSecrets(deps, plan, {
        ...approveHash,
        services: provision,
      });
      changed ||= rotated.applied;
      ctx.stdout(
        rotated.applied
          ? `Rotated ${listText(rotated.secretsRotated)} in namespace "${namespace}" and rolled ${listText(rotated.rolledDeployments)} (plan ${rotated.planHash}).\n`
          : `Managed Secrets in namespace "${namespace}" already match (plan ${rotated.planHash}); nothing changed.\n`,
      );
    } catch (error) {
      // The databases have their new passwords all the same.
      await propose().catch((other: unknown) =>
        deps.reporter.warn(deps.redactor.redact(errorText(other))),
      );
      throw error;
    }
  }
  await propose();
  if (!changed) return;
  printNextSteps(ctx, [
    `run \`opscrew status${flag}\` to verify the RollingUpdate completed cleanly.`,
    `run \`opscrew drift${flag}\` to confirm cluster state matches.`,
  ]);
}

/** One rotation in the chosen environment: `requested`, or with `--all` every service and `app`. */
async function rotate(
  ctx: CliContext,
  flags: RotateFlags,
  requested: Request,
  hashes: readonly string[],
): Promise<void> {
  let request = requested;
  if (request.kind === "preview-token" && !ctx.isInteractive && flags.planOnly !== true) {
    throw previewTokenInScript(`opscrew rotate preview-token${givenFlags(flags)}`);
  }
  const { app, name, flag } = await chooseEnvironment(ctx, flags, "rotate");
  const confirm = flags.confirm?.trim();
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    approveHashes: hashes,
    ...(flags.planOnly === true ? { planOnly: true } : {}),
    wrapApprovals: rotationApprovals(ctx, { hashes, confirm, yes: flags.yes === true }),
  });
  const plan = await readArtifact("plan", deps.paths.files.plan);
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew rotate${flag}`, { flags: flag });
  // The controller token's plan asks for the app and its environment, as every controller's does.
  const [typed, what] =
    request.kind === "controller-token"
      ? [`${plan.app.name}-${name}`, "the app's name and its environment"]
      : [plan.app.name, "the app's name"];
  checkConfirmName(
    confirm,
    typed,
    what,
    request.kind === "controller-token"
      ? `Give --confirm ${typed}.`
      : `Give --confirm ${typed}, the name of the app.`,
  );
  const services = servicesOf(ctx);
  const provision = services.provision ?? {};
  const vpn = services.vpn ?? {};
  const undo = flags.undo === true;

  // mailcow alone changes its passwords (feature 103), whatever name was given for them.
  if (plan.mailServer !== undefined && request.kind === "services" && flags.all !== true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${mailcowPasswordsText(deps.paths, plan.mailServer)} Nothing was changed.`,
      { hint: `\`opscrew rotate${flag}\` lists what OpsCrew does rotate here.` },
    );
  }

  if (request.kind === "recovery-key") {
    const keyOut = await keyOutFor(ctx, flags, flag);
    const git = await requireGitRepo(deps);
    const repository = await rotatedKeyRepository(deps, git, plan, provision);
    const rotated = await publishRotatedKey(deps, {
      git,
      repository,
      plan,
      keyOut,
      ...(flags.backup === false ? { backup: null } : {}),
      ...(typeof flags.backup === "string" ? { backup: flags.backup } : {}),
    });
    ctx.stdout(`${rotated.message}\n`);
    if (rotated.prUrl !== undefined) {
      ctx.stdout(`${upperFirst(rotated.noun)}: ${rotated.prUrl}\n`);
    }
    return;
  }
  refuseCloudRotation(plan, request.kind, [nameOf(request)], flag);
  if (request.kind === "controller-token") {
    const rotated = await rotateAutoscaleControllerToken(deps, plan, {
      command: `opscrew rotate controller-token${flag}`,
      phase: "provision",
    });
    ctx.stdout(
      rotated.applied
        ? `Rotated the on-demand cloud pool controller token for ${plan.app.name}.\n`
        : `The on-demand cloud pool controller token for ${plan.app.name} is already up to date.\n`,
    );
    return;
  }
  if (request.kind === "monitoring" || request.kind === "beszel") {
    if (undo) return forgetAddonRotation(ctx, deps, request.kind, flag);
  }
  // On AWS, Azure and Google Cloud the app's secrets are in the cloud's own store: no repository.
  if (plan.target.provider === "kubernetes") {
    return rotateInCluster(ctx, deps, plan, request, {
      undo,
      all: flags.all === true,
      planOnly: flags.planOnly === true,
      hashes,
      flag,
      provision,
    });
  }
  if (isManagedCloudTarget(plan.target) && request.kind === "services") {
    const engine = await provision.engine?.(plan.infra.engine);
    const rotated = await rotateCloudAppSecrets(
      deps,
      plan,
      flags.all === true ? ["app"] : request.names,
      {
        undo,
        dropPrevious: flags.dropPrevious === true,
        ...(engine === undefined ? {} : { engine }),
        github: async () => {
          const git = await requireGitRepo(deps);
          const repository = await setupGitHub(deps, git, provision);
          return { ...repository, api: services.rotate?.github ?? (await followingApi(deps)) };
        },
        ...(provision.sleep === undefined ? {} : { sleep: provision.sleep }),
      },
    );
    ctx.stdout(
      rotated.names.length === 0
        ? `${rotated.summary ?? `Made a new password for the database of ${plan.app.name}. Nothing changed at ${name} yet.`}\n`
        : `Replaced ${listText(rotated.names)} of ${plan.app.name} in ${name}.\n`,
    );
    printNextSteps(ctx, [rotated.next]);
    return;
  }
  // `--all`: every service and the app's own secrets in one plan (the typed name once for those
  // that log users out); every other credential is named after it, to rotate one by one.
  let others: string[] = [];
  if (flags.all === true) {
    const inventory = await credentialInventory(deps, plan);
    const rotates = (c: Credential) => c.rotation.mode !== "none" && c.kind !== "user-token";
    const together = (c: Credential) => c.kind === "service" || c.name === "app";
    const names = inventory.filter((c) => rotates(c) && together(c)).map((c) => c.name);
    others = inventory
      .filter((c) => rotates(c) && !together(c) && c.kind !== "app-secret")
      // Another Git host's repository can't have every one rotated.
      .filter((c) => rotatesAtHost(plan, rotationOf(requestOf(c.name, flag))))
      .map((c) => `\`opscrew rotate ${c.name}${flag}\``);
    if (names.length === 0) {
      ctx.stdout(`${plan.app.name} has no services or app secrets to rotate in ${name}.\n`);
      if (plan.mailServer !== undefined) {
        ctx.stdout(`${mailcowPasswordsText(deps.paths, plan.mailServer)}\n`);
      }
      printNextSteps(ctx, others);
      return;
    }
    request = { kind: "services", names };
  }
  /** What would stop the recovery copy's update after a rotation stops it before any change. */
  const settleCopy = async () => {
    if (flags.planOnly !== true && request.kind !== "token") await settleRecoveryKeys(deps);
  };
  // The one rotation outside GitHub that needs a deploy: a native game's RCON password.
  if (
    !onGitHub(plan.cicd) &&
    request.kind === "services" &&
    flags.dropPrevious !== true &&
    rotatesNativeRcon(plan, request.names)
  ) {
    const platform = await setupGitPlatform(deps, plan, {
      ...(provision.gitPlatform === undefined ? {} : { client: provision.gitPlatform }),
    });
    await settleCopy();
    const { copy } = await rotateSiteAppSecrets(deps, plan, request.names, {
      platform,
      undo,
      store: provision,
    });
    if (!undo || copy.changed) await publish(ctx, deps, undefined, copy);
    printNextSteps(ctx, others);
    return;
  }
  const names =
    request.kind === "services"
      ? flags.dropPrevious === true
        ? await dropPreviousNames(deps, plan)
        : request.names
      : [request.kind === "token" ? request.name : nameOf(request)];
  const given =
    flags.all === true
      ? "--all"
      : flags.dropPrevious === true
        ? "app --drop-previous"
        : names.join(" ");
  const again = `opscrew rotate ${given}${undo ? " --undo" : ""}${flag}`;
  const repository = await repositoryOf(ctx, deps, plan, request, { flag, names, again });
  await settleCopy();
  const github = () => {
    if (repository?.github === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This rotation goes through the app's GitHub repository, and GitHub doesn't deploy ${plan.app.name} in ${name}. Nothing was changed.`,
        { hint: `Run \`opscrew rotate${flag}\` to list what can be rotated here.` },
      );
    }
    return repository.github;
  };
  /** The Git host of a rotation on servers, or of one a deploy there proves. */
  const host = (): RotationRepository =>
    repository?.platform === undefined ? { github: github() } : { platform: repository.platform };
  /** The client of a rotation that starts a run and follows it. */
  const following = async () => servicesOf(ctx).rotate?.github ?? (await followingApi(deps));
  /**
   * Refuses the rotation `again`, whose new value needs a deploy, while the deploys are paused, and
   * when GitHub got the app's settings, which it stores anew, after this computer last stored them.
   */
  const deploysGo = (again: string) => async () => {
    if (repository?.platform !== undefined) {
      return requireStorageProof(deps, plan, repository.platform, again);
    }
    const at = { ...github(), api: await following() };
    await requireDeploysGo(deps, plan, at, again);
    await requireNewestValues(deps, plan, at, { again });
  };
  const remote = provision.remote === undefined ? {} : { remote: provision.remote };
  const waits = {
    ...(provision.sleep === undefined ? {} : { sleep: provision.sleep }),
    ...(provision.now === undefined ? {} : { now: provision.now }),
  };
  /** Gives the app a storage server's new key and follows the deploy that proves it. */
  const pushStorage = async (updates: Record<string, string>, command: string, detail: string) =>
    repository?.platform === undefined
      ? pushStorageEnvAndRedeploy(deps, plan, { ...github(), api: await following() }, updates, {
          command,
          detail,
          services: provision,
        })
      : pushStorageEnvToPlatform(deps, plan, repository.platform, updates, {
          command,
          services: provision,
          ...(provision.sleep === undefined ? {} : { sleep: provision.sleep }),
        });
  const engine = provision.engine === undefined ? {} : { services: { engine: provision.engine } };
  let copy: RefreshRecoveryResult | undefined;
  switch (request.kind) {
    case "services":
      copy = await rotateServicesOf(ctx, deps, plan, names, {
        undo,
        github,
        host,
        provision,
        servers: { ...remote, ...waits },
      });
      break;
    case "key":
      copy = (
        await rotateSshKey(deps, plan, request.which, {
          // The proof dispatches a deploy (or a check run) and follows it.
          ...(repository?.platform === undefined
            ? { github: { ...github(), api: await following() } }
            : { platform: repository.platform }),
          provision,
          ...remote,
          ...(provision.sleep === undefined ? {} : { sleep: provision.sleep }),
          ...(provision.engine === undefined ? {} : { engine: provision.engine }),
          approveHashes: hashes,
        })
      ).copy;
      break;
    case "network": {
      const rotated = await rotateNetwork(deps, plan, {
        ...(flags.qr === true ? { qr: true } : {}),
        services: vpn,
      });
      for (const device of rotated.devices) {
        if (device.qr !== undefined) printQr(ctx, device.qr);
      }
      copy = rotated.copy;
      break;
    }
    case "device": {
      const rotated = await rotateDevice(deps, plan, request.device, {
        ...(flags.qr === true ? { qr: true } : {}),
        services: vpn,
      });
      if (rotated.qr !== undefined) printQr(ctx, rotated.qr);
      copy = rotated.copy;
      break;
    }
    case "grant": {
      const rotated = await rotateGrant(deps, plan, request.device, request.service, {
        services: vpn,
        servers: {
          ...host(),
          ...(undo ? { undo: true } : {}),
          ...remote,
          ...waits,
        },
      });
      if (rotated.connection !== undefined) {
        printConnection(ctx, { ...rotated, connection: rotated.connection });
      }
      copy = rotated.copy;
      break;
    }
    case "access-token":
      copy = (
        await rotateAccessToken(deps, plan, {
          ...host(),
          ...remote,
          ...waits,
          ...engine,
          approveHashes: hashes,
        })
      ).copy;
      break;
    case "tunnel-token":
      copy = (
        await rotateTunnelToken(deps, plan, {
          provision,
          ...(services.vpn === undefined ? {} : { server: services.vpn }),
          ...engine,
        })
      ).copy;
      break;
    case "edge-origin-token":
      copy = (
        await rotateEdgeOriginToken(deps, plan, {
          ...host(),
          ...waits,
          ...engine,
          ...(provision.remote === undefined ? {} : { remote: provision.remote }),
          ...(provision.host === undefined ? {} : { host: provision.host }),
          ...(provision.edgeFetch === undefined ? {} : { fetch: provision.edgeFetch }),
          command: `opscrew rotate edge-origin-token${givenFlags(flags)}`,
        })
      ).copy;
      break;
    case "preview-token":
      copy = (await rotatePreviewToken(deps, plan, { services: provision })).copy;
      break;
    case "state-passphrase":
      copy = (
        await rotateStatePassphrase(deps, plan, {
          ...engine,
          approveHashes: hashes,
          ...(undo ? { undo: true } : {}),
        })
      ).copy;
      break;
    case "portainer":
      copy = (await rotatePortainerPassword(deps, plan, remote)).copy;
      break;
    case "monitoring":
      copy = (await rotateMonitoring(deps, plan, { services: provision })).copy;
      break;
    case "beszel":
      copy = (await rotateBeszel(deps, plan, { services: provision })).copy;
      break;
    case "data-key":
      copy = (
        await rotateDataKey(deps, plan, {
          github: github(),
          ...engine,
          ...remote,
        })
      ).copy;
      break;
    case "storage-links":
      copy = (
        await rotateStorageLinks(deps, plan, {
          ...(provision.remote === undefined ? {} : { remote: provision.remote }),
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          command: `opscrew rotate storage-links${givenFlags(flags)}`,
          checkDeploys: deploysGo(`opscrew rotate storage-links${givenFlags(flags)}`),
          deploy: (next) =>
            pushStorage(
              { STORAGE_SIGNING_KEY_ID: next.keyId, STORAGE_SIGNING_SECRET: next.secret },
              `opscrew rotate storage-links${givenFlags(flags)}`,
              `rotate storage-links (${next.keyId})`,
            ),
        })
      ).copy;
      break;
    case "storage-sftp":
      copy = (
        await rotateStorageSftp(deps, plan, {
          services: provision,
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          command: `opscrew rotate storage-sftp${givenFlags(flags)}`,
          checkDeploys: deploysGo(`opscrew rotate storage-sftp${givenFlags(flags)}`),
          deploy: async (next) => {
            await pushStorage(
              { STORAGE_SFTP_PRIVATE_KEY: next.sftpPrivateKey },
              `opscrew rotate storage-sftp${givenFlags(flags)}`,
              "rotate storage-sftp",
            );
          },
        })
      ).copy;
      break;
    case "token":
      await replaceToken(deps, plan, request.name, {
        ...(services.init === undefined ? {} : { init: services.init }),
        ...(provision.github === undefined || provision.github === null
          ? {}
          : { github: provision.github }),
        ...(repository?.platform === undefined ? {} : { platform: repository.platform }),
        // The address updater's token goes to a server at home through its host plan, and ntfy's
        // to the uptime Worker with the webhook's address.
        server: { askCheckWebhook: checkWebhookPrompt(promptsOf(ctx)), ...provision },
      });
      break;
  }
  // An undo that changed no file of the repository proposes nothing.
  if (!undo || copy?.changed === true) await publish(ctx, deps, repository, copy);
  printNextSteps(ctx, others);
}

/** The command's line in `opscrew --help`, and the first line of its own help. */
const SUMMARY =
  "List the credentials OpsCrew made for an environment with their age, or rotate the ones you name";

/**
 * `opscrew rotate [<name>...]` (feature 025): with no name, the environment's credentials (what
 * OpsCrew made, then the user's own tokens) with how each rotates and its date, read only
 * (`--json` too); with names, their rotation, each a plan shown and approved by its hash (in a
 * script `--approve <hash>`), then the record of the rotation and the recovery copy proposed in
 * the deploy pull request. Services and app secrets rotate in one plan; every other name alone.
 * No value is ever printed: a device login's new password is shown once, and a device's new
 * configuration only as a file or a QR code. Exit codes: 0 done, 1 refused or not approved, 2
 * error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("rotate")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "Without a name it lists every credential by the name this command takes, how it rotates",
        "and when it was made or last rotated, then your own tokens with their expiry. Each",
        "rotation is a plan you approve by its hash; neither the old nor the new value is shown.",
        "Services and the app's own secrets rotate together in one plan, everything else on its own.",
      ].join("\n"),
    )
    .argument("[names...]", "The credentials to rotate, by the names the list shows")
    .option(
      "--all",
      "Rotate every service and the app's own secrets in one plan, then list the other credentials",
    )
    .option("--json", "With no name: print the credentials as JSON")
    .option("--plan-only", "Show the rotation plan and its hash without changing any credentials")
    .option(
      "--approve <hash>",
      "In a script: apply exactly the plan with this hash, which an earlier run showed (give it once per plan)",
      collect,
    )
    .option(
      "--confirm <app>",
      "In a script, with --approve: the app's name, for a rotation that logs users out or replaces a resource (app secrets, access-token, deploy-key on a cloud server)",
    )
    .option(
      "--yes",
      "In a script: also push the record of the rotation and open its pull request (never approves the rotation itself)",
    )
    .option(
      "--undo",
      "Put the old values back of a services' or a device login's rotation that stopped before it finished, step back from a state-passphrase rotation no state was rewritten by, or forget a monitoring or beszel rotation that was never approved",
    )
    .option(
      "--drop-previous",
      "With app: drop the previous values Laravel and Better Auth keep beside the current secret",
    )
    .option("--qr", "With network or device:<name>: also show each new configuration as a QR code")
    .option(
      "--key-out <path>",
      "With recovery-key: the file to write the new key to, outside the repository",
    )
    .option(
      "--backup <recipient>",
      "With recovery-key: replace the backup key with this public key (age1…)",
    )
    .option("--no-backup", "With recovery-key: drop the backup key");
  addEnvOption(command)
    .addHelpText(
      "after",
      [
        "",
        "  opscrew rotate                          what can be rotated, with its age",
        "  opscrew rotate db cache                 the services db and cache, in one plan",
        "  opscrew rotate db --undo                put db's old password back after a failed rotation",
        "  opscrew rotate app                      the app's own secrets (a typed name if users log out)",
        "  opscrew rotate app --drop-previous      drop the previous keys Laravel or Better Auth keep",
        "  opscrew rotate deploy-key               a new deploy key, proven before the old one goes",
        "  opscrew rotate network --qr             new WireGuard keys, each device's new configuration",
        "  opscrew rotate grant:laptop/cache       a new password for laptop's login to cache",
        "  opscrew rotate recovery-key --key-out <path>   a new age key for the recovery copy",
        "  opscrew rotate hetzner                  after you set a new HCLOUD_TOKEN",
        "  opscrew rotate registry-token           outside GitHub and GitLab: after you set a new OPSCREW_REGISTRY_TOKEN (and OPSCREW_REGISTRY_USER)",
        "  opscrew rotate controller-token         servers on demand: after you set a new OPSCREW_CONTROLLER_HCLOUD_TOKEN",
        "  opscrew rotate dns-updater              a server at home: after you set a new OPSCREW_DNS_UPDATER_TOKEN",
        "  opscrew rotate dnssrv-acme              an edge in front of OpsCrew Managed DNS: after you set a new OPSCREW_DNSSRV_ACME_TOKEN",
      ].join("\n"),
    )
    .action(async (names: string[], flags: RotateFlags) => {
      const given = givenFlags(flags);
      const wanted = names.map((name) => name.trim()).filter((name) => name !== "");
      if (flags.all === true && wanted.length > 0) {
        throw new OpsCrewError("INVALID_INPUT", "Use either --all or the names to rotate.", {
          hint: `Run \`opscrew rotate --all${given}\`, or \`opscrew rotate <name>${given}\`.`,
        });
      }
      if (flags.all === true) {
        const all = `opscrew rotate --all${given}`;
        const request: Request = { kind: "services", names: [] };
        const hashes = checkFlags(flags, request, all, given);
        refusePlanOnlyWithApprove(flags.planOnly, hashes, all);
        await runApprovalPlanOnly(ctx, flags.planOnly, () => rotate(ctx, flags, request, hashes));
        return;
      }
      const request = wanted.length === 0 ? undefined : requestFor(wanted, given);
      const command = `opscrew rotate${wanted.map((name) => ` ${name}`).join("")}${given}`;
      const hashes = checkFlags(flags, request, command, given);
      refusePlanOnlyWithApprove(flags.planOnly, hashes, command);
      if (request === undefined) return list(ctx, flags);
      await runApprovalPlanOnly(ctx, flags.planOnly, () => rotate(ctx, flags, request, hashes));
    });
}
