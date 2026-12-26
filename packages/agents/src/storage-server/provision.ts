/**
 * Provision's part of the app's storage server (feature 076, plan design 10):
 * - passes an own storage server's address (`<name>_server_ipv4` / `_ipv6`) to the engine;
 * - refuses an infrastructure plan that shrinks any `module.volume_*` resource's `size_gb`;
 * - runs the `data-volume` and `storage` host plans (each shown and approved by its hash), renders
 *   the storage edge from the exact `inspectStorageServer` facts passed to `planStorage`, writes
 *   the `links.keys` file once `storage` is applied (and again only when its lines change),
 *   records the applied storage server in `.opscrew/storage-servers.json`, reports manual DNS
 *   records when `dns.provider` is `"none"`, and returns the `STORAGE_*` values for the app.
 */
import {
  appDirs,
  inspectDataVolume,
  inspectRunners,
  inspectStorageServer,
  planDataVolume,
  planRunner,
  planStorage,
  type StorageFacts,
  type StorageInput,
} from "@opscrew/connector-ssh-host";
import type { PhaseName } from "@opscrew/contracts";
import { OpsCrewError, type ProjectPaths, sha256Hex } from "@opscrew/core";
import {
  IMAGES,
  renderStorageDrill,
  renderStorageEdge,
  STORAGE_MOUNT,
  shellQuote,
  storageDrillName,
  storageFolder,
} from "@opscrew/iac-templates";
import type { DeployPlan, ExtraServer, StorageServer } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { recordStorageServer, storageManualDnsLine } from "../design/storage-server";
import type { ExtraOwnServerRun, OwnServerRun } from "../provision/own";
import { follows } from "../provision/plan-steps";
import type { ServerReach } from "../provision/secrets";
import { serverForNetwork } from "../provision/servers";
import type { LaterPlan, ProvisionServices, SavedPlan } from "../provision/types";
import {
  approveAndApplyHostPlan,
  type HostPlanOutcome,
  readServerAddresses,
  type ServerAddress,
  serverWords,
} from "../shared";
import { appServerShell, serverLogin, setAddressVariables } from "../shared/server-address";
import { LINK_KEYS_FILE, type LinkKey, linkKeysText, writeLinkKeys } from "./keys-file";
import { ensureStorageValues, storageServerValues } from "./values";

/** A server of the plan that is its storage server. */
export type PlanStorageServer = ExtraServer & { storage: StorageServer };

/** Builds the `storage` host plan for `server` from its inspected facts (shared by provision and rotation). */
export function buildStorageHostPlan(
  plan: DeployPlan,
  server: PlanStorageServer,
  storageFacts: StorageFacts,
  options: {
    command: string;
    publicKey?: string;
    previousPublicKey?: string;
  },
): ReturnType<typeof planStorage> {
  const isLinks = server.storage.kind === "sftp-links";
  if (storageFacts.group === null) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${server.name} has no opscrew-storage group and no free system group id for it.`,
      {
        hint: "Free a system group id (100 to 999, unless /etc/login.defs sets other bounds), then run the command again.",
      },
    );
  }
  if (isLinks && storageFacts.deploy === null) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${server.name} has no deploy user yet, which the link verifier needs to run as.`,
      { hint: `Run \`${options.command}\` again once the server is prepared.` },
    );
  }
  const rootDir = storageFolder(plan, server.name)?.root ?? STORAGE_MOUNT;
  const deployIds = storageFacts.deploy ?? { uid: 0, gid: 0 };
  const garageService =
    plan.services.find((s) => s.kind === "garage" && s.server === server.name)?.name ?? "garage";
  const edgeFiles = renderStorageEdge(
    isLinks
      ? {
          kind: "sftp-links",
          app: plan.app.name,
          hostname: server.storage.hostname,
          root: rootDir,
          gid: storageFacts.group.gid,
          deployUid: deployIds.uid,
          deployGid: deployIds.gid,
        }
      : {
          kind: "s3",
          app: plan.app.name,
          hostname: server.storage.hostname,
          root: rootDir,
          gid: storageFacts.group.gid,
          deployUid: deployIds.uid,
          deployGid: deployIds.gid,
          garageService,
        },
  );

  let storageInput: StorageInput;
  if (isLinks) {
    if (options.publicKey === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Cannot plan sftp-links storage server ${server.name} without an SFTP public key.`,
        { hint: `Run \`${options.command}\` again; if this repeats, report it.` },
      );
    }
    const networkRange =
      plan.network?.range ?? (plan.network?.mesh !== undefined ? "100.64.0.0/10" : undefined);
    if (networkRange === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Server ${server.name} needs a private network range for SFTP access, and plan.yaml has none.`,
        { hint: "Run `opscrew design` to allocate the private network, then run provision again." },
      );
    }
    const bare = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(" ");
    storageInput = {
      kind: "sftp-links",
      app: plan.app.name,
      server: server.name,
      root: rootDir,
      hostname: server.storage.hostname,
      files: edgeFiles,
      networkRange,
      publicKey: bare(options.publicKey),
      ...(options.previousPublicKey !== undefined
        ? { previousPublicKey: bare(options.previousPublicKey) }
        : {}),
    };
  } else {
    storageInput = {
      kind: "s3",
      app: plan.app.name,
      server: server.name,
      root: rootDir,
      hostname: server.storage.hostname,
      files: edgeFiles,
    };
  }
  return planStorage(storageFacts, storageInput);
}

/** The plan's storage server; undefined without one. */
export function storageServerOf(plan: Pick<DeployPlan, "servers">): PlanStorageServer | undefined {
  return plan.servers?.find((server): server is PlanStorageServer => server.storage !== undefined);
}

/** Resolves an extra server's recorded public address (`.opscrew/server.json`). */
async function recordedServerAddress(
  paths: Pick<ProjectPaths, "stateDir">,
  name: string,
): Promise<ServerAddress | undefined> {
  const record = await readServerAddresses(paths);
  const direct = record.servers?.[name];
  if (direct !== undefined) return direct;
  const host = record.ownServers?.[name]?.host;
  if (host !== undefined && z.ipv4().safeParse(host).success) return { ipv4: host };
  return undefined;
}

/**
 * Hands the engine an own storage server's recorded public address (`TF_VAR_<name>_server_ipv4`
 * and `TF_VAR_<name>_server_ipv6`) when Cloudflare manages its DNS records (so the root runs with
 * `-input=false`). No-op for created storage servers or non-Cloudflare DNS.
 */
export async function setOwnStorageServerAddress(
  paths: Pick<ProjectPaths, "stateDir">,
  plan: Pick<DeployPlan, "servers" | "dns">,
  env: Record<string, string | undefined>,
): Promise<void> {
  const server = storageServerOf(plan);
  if (server === undefined || server.target.provider !== "own") return;
  if (plan.dns.provider !== "cloudflare") {
    setAddressVariables(env, undefined, `${server.name}_`);
    return;
  }
  const address = await recordedServerAddress(paths, server.name);
  if (address === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${server.name}'s public IPv4 address is not recorded yet, so OpsCrew can't render its Cloudflare DNS records. Nothing was changed.`,
      {
        hint: `Remove \`ownServers.${server.name}\` from .opscrew/server.json, run \`opscrew design\` again and give the server's IPv4 address as its host, then run \`opscrew provision\`.`,
      },
    );
  }
  setAddressVariables(env, address, `${server.name}_`);
}

const VolumePlanJsonSchema = z.object({
  resource_changes: z
    .array(
      z.object({
        address: z.string(),
        change: z
          .object({
            actions: z.array(z.string()).optional(),
            before: z.record(z.string(), z.unknown()).nullable().optional(),
            after: z.record(z.string(), z.unknown()).nullable().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

/**
 * Refuses, before the infrastructure approval, any plan whose JSON lowers `size_gb` on a
 * `module.volume_*` resource (for example a volume grown in the provider's console).
 */
export function refuseVolumeShrink(saved: Pick<SavedPlan, "planJson"> | undefined): void {
  if (saved?.planJson === undefined) return;
  const parsed = VolumePlanJsonSchema.safeParse(saved.planJson);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INTERNAL",
      "OpsCrew couldn't read the infrastructure plan's changes to check the storage volume's size. Nothing was changed. Run the command again; if it repeats, report it.",
    );
  }
  for (const rc of parsed.data.resource_changes ?? []) {
    const match = /^module\.volume_([a-z][a-z0-9-]*)\./.exec(rc.address);
    if (match?.[1] === undefined) continue;
    const actions = rc.change?.actions ?? [];
    if (!actions.includes("update") && !actions.includes("replace")) continue;
    const beforeSize = rc.change?.before?.size_gb;
    const afterSize = rc.change?.after?.size_gb;
    if (typeof beforeSize !== "number" || typeof afterSize !== "number") continue;
    if (afterSize < beforeSize) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This infrastructure plan would shrink server ${match[1]}'s volume from ${beforeSize} GB to ${afterSize} GB (${rc.address}), and cloud providers only grow a volume. Nothing was changed.`,
        {
          hint: `Raise \`volumeGb\` to at least ${beforeSize} in opscrew/plan.yaml, then run \`opscrew design\` and \`opscrew provision\` again.`,
        },
      );
    }
  }
}

const StorageVolumeOutputSchema = z.looseObject({
  volume_id: z.string().min(1),
  device_path: z.string().min(1),
  size_gb: z.number().int().positive(),
});

/** Parsed `storage_volume` output from the infrastructure state; undefined when absent or invalid. */
export function storageVolumeOutput(
  outputs: Record<string, unknown> | undefined,
): { volumeId: string; devicePath: string; sizeGb: number } | undefined {
  const parsed = StorageVolumeOutputSchema.safeParse(outputs?.storage_volume);
  if (!parsed.success) return undefined;
  return {
    volumeId: parsed.data.volume_id,
    devicePath: parsed.data.device_path,
    sizeGb: parsed.data.size_gb,
  };
}

/**
 * Records an applied storage server in `.opscrew/storage-servers.json` (kind, provider, and for a
 * created server its location and volumeGb) so later `opscrew design` runs refuse shrinking,
 * moving, or changing its kind/provider.
 */
export async function recordAppliedStorageServer(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "servers">,
): Promise<void> {
  const server = storageServerOf(plan);
  if (server === undefined) return;
  await recordStorageServer(deps.paths, server.name, {
    kind: server.storage.kind,
    provider: server.target.provider,
    ...(server.target.provider !== "own"
      ? {
          location: server.target.location,
          ...(server.storage.volumeGb !== undefined ? { volumeGb: server.storage.volumeGb } : {}),
        }
      : {}),
  });
}

/** Reports the manual A/AAAA DNS records for the storage server when `dns.provider` is `"none"`. */
export async function reportStorageManualDns(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: Pick<DeployPlan, "servers" | "dns">,
): Promise<void> {
  if (plan.dns.provider !== "none") return;
  const server = storageServerOf(plan);
  if (server === undefined) return;
  const address = await recordedServerAddress(deps.paths, server.name);
  deps.reporter.info(storageManualDnsLine(server.name, server.storage.hostname, address));
}

/**
 * Writes `lines` to `LINK_KEYS_FILE` on the storage server only when the file does not yet exist
 * or its SHA-256 differs from `linkKeysText(lines)`. Never reads secret contents back over stdout.
 */
async function syncLinkKeys(
  deps: PhaseDeps,
  plan: DeployPlan,
  lines: readonly LinkKey[],
  services: Pick<ProvisionServices, "remote">,
): Promise<boolean> {
  const server = storageServerOf(plan);
  if (server === undefined || server.storage.kind !== "sftp-links") return false;
  const wantSha = sha256Hex(linkKeysText(lines));
  const login = await serverLogin(deps, plan, server.name);
  const remote = await appServerShell(deps, plan, login, services, server.name);
  const check = await remote.run(
    `if [ -f ${shellQuote(LINK_KEYS_FILE)} ]; then sha256sum ${shellQuote(LINK_KEYS_FILE)} | awk '{print $1}'; fi`,
    { timeoutMs: 30_000 },
  );
  if (check.exitCode === 0 && check.stdout.trim() === wantSha) return false;
  await writeLinkKeys(deps, plan, lines, services);
  return true;
}

/** What {@link storageServerHostPlans} needs from provision. */
export interface StorageServerHostPlansInput {
  services: ProvisionServices;
  ownRun: OwnServerRun | undefined;
  extraOwn: readonly ExtraOwnServerRun[];
  /** Current infrastructure outputs (provides `storage_volume.device_path` for created servers). */
  outputs?: Record<string, unknown>;
  /** Extra servers' reachability (provides `knownHosts` for `STORAGE_SFTP_HOST_KEY`). */
  serverReach?: readonly ServerReach[];
  planOnly: boolean;
  command: string;
  phase: Extract<PhaseName, "provision" | "dns" | "retarget">;
  /** With `planOnly`: told why a plan can't be shown yet (`ProvisionResult.later`). */
  later?: LaterPlan[];
  /** Injectable inspection functions for tests (default ssh-host's). */
  inspectDataVolume?: typeof inspectDataVolume;
  inspectStorageServer?: typeof inspectStorageServer;
}

/** Result of {@link storageServerHostPlans}. */
export interface StorageServerProvisionResult {
  outcomes: HostPlanOutcome[];
  /** Whether the `links.keys` file was written during this run (`sftp-links`). */
  keysWritten: boolean;
  /** The app's eight `STORAGE_*` values for `buildAppEnvironment` (`sftp-links`, non-planOnly). */
  storageServerEnv?: Record<string, string>;
}

/** True when the storage server exists and (for created servers) its volume's device path is known. */
async function storageServerReady(
  deps: Pick<PhaseDeps, "paths">,
  server: PlanStorageServer,
  input: Pick<StorageServerHostPlansInput, "extraOwn" | "outputs">,
): Promise<boolean> {
  if (server.target.provider === "own") {
    if (input.extraOwn.some((s) => s.name === server.name)) return true;
    const record = await readServerAddresses(deps.paths);
    return record.ownServers?.[server.name] !== undefined;
  }
  const record = await readServerAddresses(deps.paths);
  return (
    record.servers?.[server.name] !== undefined && storageVolumeOutput(input.outputs) !== undefined
  );
}

/**
 * The storage server's host plans in provision (feature 076, design 10): after the private
 * network's host plans, runs `data-volume` then `storage` (each shown and approved by its own
 * hash), then (`sftp-links`, once applied) writes `links.keys` if changed and returns the app's
 * eight `STORAGE_*` values, records the applied server in `.opscrew/storage-servers.json`, and
 * reports manual DNS records when `dns.provider` is `"none"`.
 *
 * With `planOnly`, if the server does not exist yet or (for a created server) the volume's device
 * path is not yet in the outputs, reports that the storage server's host plans follow once every
 * server exists and the volume's device path is known, and returns no outcomes.
 */
export async function storageServerHostPlans(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: StorageServerHostPlansInput,
): Promise<StorageServerProvisionResult> {
  const server = storageServerOf(plan);
  if (server === undefined) return { outcomes: [], keysWritten: false };

  if (input.planOnly && !(await storageServerReady(deps, server, input))) {
    follows(deps, input.later, {
      plan: "the storage server's host plans",
      why: "The storage server's host plans follow once every server exists and the volume's device path is known: they need the server's address, the volume's device path and what it runs. Applying the plans above shows them and asks for their approval.",
    });
    return { outcomes: [], keysWritten: false };
  }

  const reached = await serverForNetwork(deps, { ...input, plan }, server.name);
  const words = serverWords(server.name);
  const rootDir = storageFolder(plan, server.name)?.root ?? STORAGE_MOUNT;

  // 1. `data-volume` host plan.
  const inspectVol = input.inspectDataVolume ?? inspectDataVolume;
  const volFacts = await inspectVol(reached.remote, rootDir);
  let dataVolumePlan: ReturnType<typeof planDataVolume>;
  if (server.target.provider === "own") {
    dataVolumePlan = planDataVolume(volFacts, {
      app: plan.app.name,
      server: server.name,
      dir: rootDir,
      ...(server.storage.mount !== undefined ? { mount: server.storage.mount } : {}),
    });
  } else {
    const vol = storageVolumeOutput(input.outputs);
    if (vol === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The storage volume's device path for server ${server.name} is not in the infrastructure state's outputs.`,
        { hint: `Run \`${input.command}\` again; it plans what is missing.` },
      );
    }
    dataVolumePlan = planDataVolume(volFacts, {
      app: plan.app.name,
      server: server.name,
      devicePath: vol.devicePath,
      sizeGb: server.storage.volumeGb ?? vol.sizeGb,
    });
  }

  const outcomes: HostPlanOutcome[] = [];
  const volOutcome = await approveAndApplyHostPlan(deps, {
    plan: dataVolumePlan,
    remote: reached.remote,
    apply: reached.apply,
    verifyLogin: reached.verifyLogin,
    title: `Prepare the storage volume on ${words}`,
    server: words,
    planOf: words,
    upToDate: `The storage volume on ${words} is already mounted and marked; nothing on it changes.`,
    command: input.command,
    phase: input.phase,
    planOnly: input.planOnly,
    secrets: async () => ({}),
  });
  outcomes.push(volOutcome);

  // 2. `storage` host plan (rendered from the same `inspectStorageServer` facts passed to `planStorage`).
  const isLinks = server.storage.kind === "sftp-links";
  const storageValues = isLinks ? await ensureStorageValues(deps) : undefined;
  const inspectStor = input.inspectStorageServer ?? inspectStorageServer;
  const storageFacts = await inspectStor(reached.remote);
  const storagePlan = buildStorageHostPlan(plan, server, storageFacts, {
    command: input.command,
    ...(storageValues !== undefined ? { publicKey: storageValues.sftpPublicKey } : {}),
  });
  const storOutcome = await approveAndApplyHostPlan(deps, {
    plan: storagePlan,
    remote: reached.remote,
    apply: reached.apply,
    verifyLogin: reached.verifyLogin,
    title: `Configure the storage server (${server.storage.kind}) on ${words}`,
    server: words,
    planOf: words,
    upToDate: `The storage server on ${words} is already configured; nothing on it changes.`,
    command: input.command,
    phase: input.phase,
    planOnly: input.planOnly,
    secrets: async () => ({}),
  });
  outcomes.push(storOutcome);

  // 2b. `drills` host plan on the storage server: install/update when scheduled drills are on,
  // or remove any previously installed storage-server drill schedule when turned off (076, T7618).
  const drillSchedule = plan.snapshots?.drills?.schedule;
  const appFolder = appDirs(plan.app.name).app;
  let needsDrillsPlan = drillSchedule !== undefined;
  if (!needsDrillsPlan) {
    const drillProbe = await reached.remote.run(
      `if [ -d '${appFolder}/.drill-recipe' ] || crontab -l 2> /dev/null | grep -q ' # opscrew-drill ${plan.app.name}$'; then printf 'present\\n'; else printf 'absent\\n'; fi`,
    );
    needsDrillsPlan = drillProbe.exitCode === 0 && drillProbe.stdout.trim() === "present";
  }
  if (needsDrillsPlan) {
    const runnerFacts = await inspectRunners(reached.remote);
    const drillsPlan = planRunner(runnerFacts, {
      app: plan.app.name,
      ...(drillSchedule !== undefined
        ? {
            drills: {
              files: {
                ...Object.fromEntries(
                  renderStorageDrill(plan, server, "scheduled").map((f) => [f.path, f.content]),
                ),
                schedule: `${drillSchedule}\n`,
              },
              valuesSha256: sha256Hex(""),
              storageRoot: rootDir,
            },
          }
        : { drillsStorageRoot: rootDir }),
      drillImage: IMAGES.busybox.ref,
    });
    if (drillsPlan.steps.length > 0) {
      const drillOutcome = await approveAndApplyHostPlan(deps, {
        plan: drillsPlan,
        remote: reached.remote,
        apply: reached.apply,
        verifyLogin: reached.verifyLogin,
        title:
          drillSchedule !== undefined
            ? `Configure scheduled restore drills on storage server ${words}`
            : `Remove scheduled restore drills from storage server ${words}`,
        server: words,
        planOf: words,
        upToDate:
          drillSchedule !== undefined
            ? `Scheduled restore drills on ${words} are already configured; nothing on it changes.`
            : `Scheduled restore drills on ${words} are already removed; nothing on it changes.`,
        command: input.command,
        phase: input.phase,
        planOnly: input.planOnly,
        confirmPhrase: storageDrillName(plan.app.name),
        secrets: async () => ({ previewValues: "" }),
      });
      outcomes.push(drillOutcome);
    }
  }

  if (input.planOnly) {
    return { outcomes, keysWritten: false };
  }

  // 3. Record applied storage server in `.opscrew/storage-servers.json`, report manual DNS if
  // `dns.provider === "none"`, and sync `links.keys` + compute `STORAGE_*` values for `sftp-links`.
  await recordAppliedStorageServer(deps, plan);
  await reportStorageManualDns(deps, plan);

  let keysWritten = false;
  let storageServerEnv: Record<string, string> | undefined;
  if (isLinks && storageValues !== undefined) {
    keysWritten = await syncLinkKeys(
      deps,
      plan,
      [{ id: `k${storageValues.key}`, secret: storageValues.secret }],
      input.services,
    );
    const knownHosts = input.serverReach?.find((r) => r.name === server.name)?.knownHosts;
    if (knownHosts !== undefined) {
      storageServerEnv = storageServerValues(plan, storageValues, {
        port: reached.sshPort,
        knownHosts,
      });
    }
  }

  return {
    outcomes,
    keysWritten,
    ...(storageServerEnv !== undefined ? { storageServerEnv } : {}),
  };
}
