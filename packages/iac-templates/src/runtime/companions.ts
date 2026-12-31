// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose syntax, not JavaScript templates.
/**
 * Renders enabled `companions` (feature 070, FR-7007) as hardened Docker Compose services for both
 * server Compose files (`renderCompose`) and Portainer stacks (`renderPortainerStack`).
 */
import {
  type CompanionHealthCheck,
  type CompanionService,
  companionImageRef,
  companionsOf,
  type DeployPlan,
  storageVolumeKey,
} from "@opscrew/plan-schema";
import { companionFolders } from "./companion-folders";
import { memoryLimit } from "./components";
import { pagePorts } from "./network";
import { composeLiteral, hardened } from "./services";

/** Where companion services are rendered. */
export interface CompanionRenderOptions {
  readonly kind: "server" | "portainer";
  /** Backing service `depends_on` entries available on this host. */
  readonly backingDependsOn: Readonly<Record<string, { condition: string }>>;
  /** Additional setup dependencies in Portainer stacks (for example `<service>-init`). */
  readonly ready?: Readonly<Record<string, { condition: string }>> | undefined;
  /** On a server, the network the companions with public ports also join (`publicPortNetwork`). */
  readonly publicNetwork?: string | undefined;
  /** The one-off service that gives new folders their owner: companions with one wait for it. */
  readonly folders?: string | undefined;
  /**
   * The name an app variable has in the stack's environment (`portainer` only), where a companion's
   * `envFrom` takes it from; its own when absent.
   */
  readonly stackVariable?: ((name: string) => string) | undefined;
}

/** Rendered companion services and any named volumes they mount. */
export interface RenderedCompanions {
  /** Companion services keyed by `companion.name`, in plan order. */
  services: Record<string, object>;
  /** Deduplicated Compose volume keys mounted by enabled companions. */
  volumes: string[];
}

function companionHealthcheck(check: CompanionHealthCheck): object {
  const test =
    check.command[0] === "CMD"
      ? check.command.map(composeLiteral)
      : ["CMD", ...check.command.map(composeLiteral)];
  return {
    test,
    interval: `${check.intervalSeconds}s`,
    timeout: `${check.timeoutSeconds}s`,
    retries: check.retries,
    ...(check.startPeriodSeconds > 0 ? { start_period: `${check.startPeriodSeconds}s` } : {}),
  };
}

const SAFE_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SAFE_COMPANION_NAME = /^[a-z][a-z0-9-]*$/;

/** Per-companion `0600` env file holding only its declared `envFrom` keys on server/localhost targets. */
export function companionEnvFile(name: string): string {
  if (!SAFE_COMPANION_NAME.test(name)) {
    throw new Error(`Invalid companion name for env file: ${name}`);
  }
  return `companion-${name}.env`;
}

/**
 * Filters `appEnvText` (`KEY=value` lines) to ONLY the exact keys listed in `envFrom`, preserving
 * values (including `$` and `=`) byte-for-byte.
 */
export function filterCompanionEnv(appEnvText: string, envFrom: readonly string[]): string {
  const allowed = new Set(envFrom);
  if (allowed.size === 0) return "";
  const kept = appEnvText.split(/\r?\n/).filter((line) => {
    const eq = line.indexOf("=");
    return eq > 0 && allowed.has(line.slice(0, eq));
  });
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`;
}

/**
 * POSIX `sh` lines that atomically derive each enabled companion's `0600` `companion-<name>.env`
 * from `app.env`, keeping only that companion's declared `envFrom` keys (Constitution Principle IV).
 * Empty when no enabled companion declares `envFrom`.
 */
export function writeCompanionEnvFilesScript(
  plan: DeployPlan,
  /** A drill's copy: its folder, ending in `/`, and the command that prints its app's settings. */
  copy?: { dir: string; settings: string },
): string[] {
  const lines: string[] = [];
  for (const companion of companionsOf(plan)) {
    const envFrom = companion.envFrom ?? [];
    if (envFrom.length === 0) continue;
    for (const key of envFrom) {
      if (!SAFE_ENV_NAME.test(key)) {
        throw new Error(`Invalid envFrom key for companion ${companion.name}: ${key}`);
      }
    }
    const file = `${copy?.dir ?? ""}${companionEnvFile(companion.name)}`;
    const [read, input] = copy === undefined ? ["", " app.env"] : [`{ ${copy.settings}; } | `, ""];
    const cond = envFrom.map((key) => `k == "${key}"`).join(" || ");
    lines.push(
      `(umask 077 && ${read}awk '{ i = index($0, "="); if (i > 1) { k = substr($0, 1, i - 1); if (${cond}) print $0 } }'${input} > ${file}.tmp && mv -f ${file}.tmp ${file})`,
    );
  }
  return lines;
}

function companionEnvironment(
  companion: CompanionService,
  { kind, stackVariable = (name) => name }: Pick<CompanionRenderOptions, "kind" | "stackVariable">,
): Record<string, unknown> {
  const literalEntries = Object.entries(companion.env ?? {}).map(
    ([key, value]) => [key, composeLiteral(value)] as const,
  );
  const envFrom = companion.envFrom ?? [];
  if (kind === "portainer") {
    const combined: Record<string, string> = {};
    for (const name of envFrom) {
      combined[name] = `\${${stackVariable(name)}}`;
    }
    for (const [key, value] of literalEntries) {
      combined[key] = value;
    }
    return Object.keys(combined).length > 0 ? { environment: combined } : {};
  }
  return {
    ...(envFrom.length > 0 ? { env_file: [companionEnvFile(companion.name)] } : {}),
    ...(literalEntries.length > 0 ? { environment: Object.fromEntries(literalEntries) } : {}),
  };
}

function companionDependsOn(
  companion: CompanionService,
  companionsByName: ReadonlyMap<string, CompanionService>,
  options: CompanionRenderOptions,
): Record<string, { condition: string }> {
  const dependsOn: Record<string, { condition: string }> = {};
  for (const dep of companion.dependsOn ?? []) {
    const backing = options.backingDependsOn[dep];
    if (backing !== undefined) {
      dependsOn[dep] = { ...backing };
      const initKey = `${dep}-init`;
      const initDep = options.ready?.[initKey];
      if (initDep !== undefined) {
        dependsOn[initKey] = { ...initDep };
      }
      continue;
    }
    const targetCompanion = companionsByName.get(dep);
    if (targetCompanion !== undefined) {
      dependsOn[dep] = {
        condition:
          targetCompanion.healthCheck !== undefined ? "service_healthy" : "service_started",
      };
    }
  }
  if (options.folders !== undefined && companionFolders({ companions: [companion] }).length > 0) {
    dependsOn[options.folders] = { condition: "service_completed_successfully" };
  }
  return dependsOn;
}

/** The enabled companions, each after those its `dependsOn` names, else in the plan's order. */
export function companionsInOrder(plan: Pick<DeployPlan, "companions">): CompanionService[] {
  const left = [...companionsOf(plan)];
  const ordered: CompanionService[] = [];
  while (left.length > 0) {
    // The plan refuses a circle; were there one, the plan's order goes on.
    const next = Math.max(
      left.findIndex((each) => !left.some((other) => each.dependsOn?.includes(other.name))),
      0,
    );
    ordered.push(...left.splice(next, 1));
  }
  return ordered;
}

/** The enabled companions that mount one of `volumes` (names of `storage.volumes`), as they start. */
export function companionsMounting(
  plan: Pick<DeployPlan, "companions">,
  volumes: readonly string[],
): CompanionService[] {
  return companionsInOrder(plan).filter((companion) =>
    companion.volumes?.some((mount) => volumes.includes(mount.volume)),
  );
}

/**
 * Renders every enabled companion in `plan.companions` with non-negotiable container hardening
 * (`no-new-privileges:true`, `cap_drop: [ALL]`, strictly allowlisted `cap_add`, isolated `internal`
 * network, bounded `json-file` logging, explicit memory limits, `restart: unless-stopped`,
 * exec-form command/entrypoint/healthcheck, declared `storage.volumes` mounts, and on server targets
 * optional public ports and the admin pages a device is granted).
 */
export function renderCompanions(
  plan: DeployPlan,
  options: CompanionRenderOptions,
): RenderedCompanions {
  const enabled = companionsOf(plan);
  if (enabled.length === 0) return { services: {}, volumes: [] };

  const companionsByName = new Map(enabled.map((companion) => [companion.name, companion]));
  const services: Record<string, object> = {};
  const volumeSet = new Set<string>();

  for (const companion of enabled) {
    const mounts = (companion.volumes ?? []).map((mount) => {
      const key = storageVolumeKey(mount.volume);
      volumeSet.add(key);
      return `${key}:${mount.target}${mount.readOnly ? ":ro" : ""}`;
    });
    const ports =
      options.kind === "server"
        ? [
            ...(companion.publicPorts ?? []).map(
              (entry) => `${entry.port}:${entry.containerPort ?? entry.port}/${entry.protocol}`,
            ),
            ...pagePorts(plan, companion.name),
          ]
        : [];
    const dependsOn = companionDependsOn(companion, companionsByName, options);
    const healthcheck =
      companion.healthCheck === undefined ? undefined : companionHealthcheck(companion.healthCheck);
    const tmpfs = companion.tmpfs === undefined ? [] : [...companion.tmpfs];
    const capAdd = companion.capAdd === undefined ? [] : [...companion.capAdd];

    services[companion.name] = {
      image: companionImageRef(companion.image),
      restart: "unless-stopped",
      ...(companion.user === undefined ? {} : { user: companion.user }),
      ...(companion.entrypoint === undefined
        ? {}
        : { entrypoint: companion.entrypoint.map(composeLiteral) }),
      ...(companion.command === undefined
        ? {}
        : { command: companion.command.map(composeLiteral) }),
      ...companionEnvironment(companion, options),
      ...(mounts.length > 0 ? { volumes: mounts } : {}),
      ...(ports.length > 0 ? { ports } : {}),
      ...(companion.readOnlyRoot ? { read_only: true } : {}),
      ...(tmpfs.length > 0 ? { tmpfs } : {}),
      ...(healthcheck === undefined ? {} : { healthcheck }),
      ...(Object.keys(dependsOn).length > 0 ? { depends_on: dependsOn } : {}),
      ...memoryLimit(companion.memoryMb),
      ...(companion.shmSizeMb === undefined ? {} : { shm_size: `${companion.shmSizeMb}m` }),
      // B1: keep every companion strictly off `opscrew-edge`; public admin pages route through
      // the app's own `app-proxy` (kamal-proxy), preserving feature 049 isolation.
      ...hardened({ noCapabilities: true, internal: true }),
      ...(ports.length > 0 && options.publicNetwork !== undefined
        ? { networks: ["internal", options.publicNetwork] }
        : {}),
      ...(capAdd.length > 0 ? { cap_add: capAdd } : {}),
    };
  }

  return { services, volumes: [...volumeSet] };
}
