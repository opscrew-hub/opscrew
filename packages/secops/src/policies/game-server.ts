import type { PolicyResult, Severity } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import {
  ALLOWED_LINUXGSM_APT_PACKAGES,
  checkLinuxGsmPortGrants,
  type DeployPlan,
  GAME_RCON_PASSWORD_MIN_LENGTH,
  GAME_SERVER_ACTIONS,
  GameServerWritableConfigSchema,
  gamePathsOverlap,
  gameServerBuildMarkerPathIssue,
  gameServerDataDirIssue,
  gameServerPathIssue,
  gameServerWritableConfigPathIssue,
  isSecretGameConfigKey,
  LINUXGSM_SERVER_SCRIPT_RE,
  LinuxGsmPortSchema,
  onOneServer,
} from "@opscrew/plan-schema";
import { z } from "zod";

const KNOWN_ACTIONS = new Set<string>(GAME_SERVER_ACTIONS);
const ALLOWED_APT = new Set<string>(ALLOWED_LINUXGSM_APT_PACKAGES);

/** A native game's ports and the agent's grants, held to spec FR-9409 by plan-schema's check. */
const PortGrantsSchema = z
  .object({
    ports: z.array(LinuxGsmPortSchema),
    writableConfigs: z.array(GameServerWritableConfigSchema),
  })
  .superRefine((value, ctx) => checkLinuxGsmPortGrants(value, value.writableConfigs, ctx));

function policy(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
): PolicyResult {
  return { policyId, title, severity, passed, message, resource: "gameServer.agent" };
}

/**
 * The RCON checks of an agent with `console: rcon`: its port is no public TCP port of the app (on
 * either side of a mapping), and its password variable is a generated secret in `app.env`, which
 * OpsCrew generates with at least {@link GAME_RCON_PASSWORD_MIN_LENGTH} characters; a value the
 * plan can't show is held to that length by the agent itself.
 */
function rconPolicies(
  agent: Record<string, unknown>,
  app: DeployPlan["app"] | undefined,
): PolicyResult[] {
  const rcon =
    agent.rcon !== null && typeof agent.rcon === "object"
      ? (agent.rcon as Record<string, unknown>)
      : {};
  const port = Number.isInteger(rcon.port) && Number(rcon.port) >= 1 ? Number(rcon.port) : 0;
  const variable = typeof rcon.passwordVar === "string" ? rcon.passwordVar : undefined;
  const publicPorts = Array.isArray(app?.publicPorts) ? app.publicPorts : [];
  const exposed = publicPorts.filter(
    (entry) =>
      entry.protocol === "tcp" &&
      (entry.port === port || (entry.containerPort ?? entry.port) === port),
  );
  const portOk = port > 0 && port <= 65535 && exposed.length === 0;
  const env = Array.isArray(app?.env) ? app.env : [];
  const generated =
    variable !== undefined &&
    env.some((entry) => entry.name === variable && entry.source === "generated" && entry.secret);
  const name = variable ?? "gameServer.agent.rcon.passwordVar";
  return [
    policy(
      "game-server-rcon-port-private",
      "Game-server RCON port stays off the public ports",
      "critical",
      portOk,
      portOk
        ? `RCON's port ${port}/tcp is reached only on the game-server agent's private network.`
        : port === 0 || port > 65535
          ? "gameServer.agent.rcon.port must be a TCP port from 1 to 65535 with console: rcon."
          : `RCON's port ${port}/tcp is also a public port in app.publicPorts (${exposed.map((entry) => `${entry.port}${entry.containerPort === undefined ? "" : `->${entry.containerPort}`}/tcp`).join(", ")}), which would let anyone on the internet try its password; remove it from app.publicPorts, or give RCON another port.`,
    ),
    policy(
      "game-server-rcon-password-generated",
      "Game-server RCON password is a generated secret",
      "critical",
      generated,
      generated
        ? `${name} is a generated secret in app.env: OpsCrew generates it with at least ${GAME_RCON_PASSWORD_MIN_LENGTH} characters, and the agent refuses a shorter one.`
        : `${name} must be a generated secret in app.env (source: generated, secret: true), so RCON's password is OpsCrew's, at least ${GAME_RCON_PASSWORD_MIN_LENGTH} characters, and nobody else's; run \`opscrew design\`, which adds it that way.`,
    ),
  ];
}

/**
 * Deterministic SecOps policy checks for the bounded game-server action agent (`plan.gameServer.agent`,
 * ADR 0043 D6 & D7, issue #162).
 *
 * Evaluates raw fields defensively so these rules still block unsafe bounds even when a caller
 * bypasses `@opscrew/plan-schema` validation. Returns `[]` when `gameServer.agent` is absent or
 * disabled.
 */
export function evaluateGameServerPolicies(
  deployPlan: Pick<
    DeployPlan,
    "app" | "environment" | "target" | "deploy" | "scaling" | "gameServer"
  >,
): PolicyResult[] {
  const results: PolicyResult[] = [];
  const rawGameServer = deployPlan.gameServer as Record<string, unknown> | undefined;
  const rawRuntime = rawGameServer?.runtime;
  if (rawRuntime !== undefined && rawRuntime !== "docker" && rawRuntime !== "linuxgsm") {
    results.push({
      policyId: "game-server-runtime-known",
      title: "Game-server runtime is a known OpsCrew runtime",
      severity: "critical",
      passed: false,
      message: `Unknown gameServer.runtime (${JSON.stringify(String(rawRuntime).slice(0, 64))}); expected "docker" or "linuxgsm".`,
      resource: "gameServer.runtime",
    });
  }
  if (rawRuntime === "linuxgsm") {
    const lgsm =
      rawGameServer?.linuxgsm !== null && typeof rawGameServer?.linuxgsm === "object"
        ? (rawGameServer.linuxgsm as Record<string, unknown>)
        : {};
    const script = typeof lgsm.serverScript === "string" ? lgsm.serverScript : "";
    const scriptOk = LINUXGSM_SERVER_SCRIPT_RE.test(script);
    results.push({
      policyId: "game-server-linuxgsm-script-valid",
      title: "Bare-metal LinuxGSM serverScript is a valid identifier",
      severity: "critical",
      passed: scriptOk,
      message: scriptOk
        ? `LinuxGSM serverScript ${JSON.stringify(script)} matches the strict script identifier pattern.`
        : `gameServer.linuxgsm.serverScript (${JSON.stringify(script.slice(0, 64))}) must match ${LINUXGSM_SERVER_SCRIPT_RE.source}.`,
      resource: "gameServer.linuxgsm",
    });
    const rawApt = lgsm.aptPackages;
    const aptIsValidArray = rawApt === undefined || (Array.isArray(rawApt) && rawApt.length <= 24);
    const aptList = Array.isArray(rawApt) ? rawApt : [];
    const badApt = aptList.filter((pkg) => typeof pkg !== "string" || !ALLOWED_APT.has(pkg));
    const dupApt = aptIsValidArray && new Set(aptList).size !== aptList.length;
    const aptOk = aptIsValidArray && badApt.length === 0 && !dupApt;
    results.push({
      policyId: "game-server-linuxgsm-apt-allowlist",
      title: "Bare-metal LinuxGSM aptPackages stay within the curated allowlist",
      severity: "critical",
      passed: aptOk,
      message: aptOk
        ? "Every LinuxGSM apt package is in OpsCrew's curated runtime allowlist."
        : !aptIsValidArray
          ? "gameServer.linuxgsm.aptPackages must be an array of at most 24 allowlisted package names."
          : dupApt
            ? "gameServer.linuxgsm.aptPackages must not repeat package names."
            : `Unallowed LinuxGSM apt package(s): ${badApt.map((p) => JSON.stringify(String(p).slice(0, 64))).join(", ")}. Only curated Debian/Ubuntu runtime packages are permitted.`,
      resource: "gameServer.linuxgsm",
    });
    const mem = lgsm.memoryMb;
    const cpu = lgsm.cpuQuotaPercent;
    const memOk =
      mem === undefined ||
      (typeof mem === "number" && Number.isInteger(mem) && mem >= 256 && mem <= 262_144);
    const cpuOk =
      cpu === undefined ||
      (typeof cpu === "number" && Number.isInteger(cpu) && cpu >= 10 && cpu <= 6400);
    results.push({
      policyId: "game-server-linuxgsm-resources",
      title: "Bare-metal LinuxGSM systemd memory and CPU caps are bounded integers",
      severity: "critical",
      passed: memOk && cpuOk,
      message:
        memOk && cpuOk
          ? "LinuxGSM systemd resource limits are bounded integers."
          : "gameServer.linuxgsm.memoryMb (integer 256..262144) and cpuQuotaPercent (integer 10..6400) must be bounded integers so systemd unit lines cannot be injected.",
      resource: "gameServer.linuxgsm",
    });
    const rawAgentForRuntime =
      rawGameServer?.agent !== null && typeof rawGameServer?.agent === "object"
        ? (rawGameServer.agent as Record<string, unknown>)
        : undefined;
    const agentEnabledForRuntime = rawAgentForRuntime?.enabled === true;
    const consoleVal = rawAgentForRuntime?.console;
    const consoleOk =
      consoleVal === "linuxgsm" || (consoleVal === undefined && !agentEnabledForRuntime);
    results.push({
      policyId: "game-server-linuxgsm-console",
      title: "Bare-metal LinuxGSM uses linuxgsm console delivery (never attach or rcon)",
      severity: "high",
      passed: consoleOk,
      message: consoleOk
        ? 'Bare-metal LinuxGSM uses "linuxgsm" (direct tmux) console delivery.'
        : 'gameServer.agent.console must be explicitly "linuxgsm" (never omitted, "attach" or "rcon") when gameServer.runtime is "linuxgsm"; use runtime: "docker" to reach a game over RCON.',
      resource: "gameServer.linuxgsm",
    });
    const target = deployPlan.target as { provider?: string; shares?: unknown } | undefined;
    const linuxServer = target?.provider !== undefined && onOneServer(target.provider);
    // Spec FR-9443: a shared native game names what design counts and moves.
    const missing =
      target?.shares === undefined
        ? []
        : (["memoryMb", "diskGb", "ports"] as const).flatMap((field) =>
            lgsm[field] === undefined ? [`linuxgsm.${field}`] : [],
          );
    results.push({
      policyId: "game-server-linuxgsm-shared-limits",
      title:
        "Bare-metal LinuxGSM runs on a Linux server, and names its memory, disk and ports when it shares one",
      severity: "high",
      passed: linuxServer && missing.length === 0,
      message: !linuxServer
        ? "Bare-metal LinuxGSM requires a cloud VPS or own Linux server."
        : missing.length > 0
          ? `A native game on a shared server (target.shares) needs ${listText(missing)}: OpsCrew counts every game's memory and disk on the server and moves its ports apart from the other apps'. Set ${missing.length === 1 ? "it" : "them"} in gameServer, or give the game a server of its own.`
          : target?.shares === undefined
            ? "Bare-metal LinuxGSM targets a dedicated Linux server."
            : "Bare-metal LinuxGSM shares the server with its memoryMb, diskGb and ports set, so OpsCrew counts it and moves its ports apart from the other apps'.",
      resource: "gameServer.linuxgsm",
    });
    const isPreviewLgsm = deployPlan.environment?.previews !== undefined;
    const recreateLgsm = deployPlan.deploy?.strategy === "recreate";
    const noScalingLgsm = deployPlan.scaling === undefined;
    const noExtraServersLgsm = (deployPlan.app?.servers?.length ?? 0) === 0;
    const singleCopyOk = !isPreviewLgsm && recreateLgsm && noScalingLgsm && noExtraServersLgsm;
    results.push({
      policyId: "game-server-linuxgsm-single-copy",
      title: "Bare-metal LinuxGSM runs as a single stateful copy with recreate deploys",
      severity: "high",
      passed: singleCopyOk,
      message: singleCopyOk
        ? "Bare-metal LinuxGSM uses recreate deploys on a single persistent server without previews or scaling."
        : 'Bare-metal LinuxGSM requires deploy.strategy: "recreate" with no previews, no scaling, and no extra app.servers.',
      resource: "gameServer.linuxgsm",
    });
  }

  const rawAgent = deployPlan.gameServer?.agent as unknown;
  if (rawAgent === undefined || rawAgent === null || typeof rawAgent !== "object") return results;
  const agent = rawAgent as Record<string, unknown>;
  if (agent.enabled !== true) return results;

  const appName = deployPlan.app?.name ?? "app";
  const envName = deployPlan.environment?.name ?? "prod";

  // 0. Target eligibility (defense-in-depth when bypassing schema)
  const provider = deployPlan.target?.provider ?? "unknown";
  const isPreview = deployPlan.environment?.previews !== undefined;
  const targetSupported = onOneServer(provider) && !isPreview;
  results.push(
    policy(
      "game-server-supported-target",
      "Game-server action agent targets a persistent server",
      "critical",
      targetSupported,
      targetSupported
        ? `The game-server action agent targets ${provider} (${appName} / ${envName}), where Docker Compose and hash-approved host plans apply.`
        : `The game-server action agent cannot run on ${provider}${isPreview ? " (preview environment)" : ""}; restrict it to a persistent cloud VPS or own Linux server.`,
    ),
  );

  // 0b. Single-container recreate deploy strategy (N2: prevents <project>-app-2 and world corruption)
  const deployStrategy = deployPlan.deploy?.strategy;
  const hasScaling = deployPlan.scaling !== undefined;
  const hasExtraAppCopies = (deployPlan.app?.servers?.length ?? 0) > 0;
  const singleContainerOk = deployStrategy === "recreate" && !hasScaling && !hasExtraAppCopies;
  const singleContainerReasons = [
    ...(deployStrategy !== "recreate"
      ? [`deploy.strategy is "${String(deployStrategy)}" (must be "recreate")`]
      : []),
    ...(hasScaling ? ["scaling is configured"] : []),
    ...(hasExtraAppCopies ? ["app.servers declares extra copies"] : []),
  ];
  results.push(
    policy(
      "game-server-single-recreate-container",
      "Game-server deployment uses recreate strategy with a single app copy",
      "critical",
      singleContainerOk,
      singleContainerOk
        ? 'deploy.strategy is "recreate" with no scaling or extra app copies, keeping single-container targeting (<project>-app-1) and preventing overlapping world writes.'
        : `Blocked multi-copy or rolling game-server deployment (${singleContainerReasons.join("; ")}); set deploy.strategy to "recreate" and remove scaling/app.servers.`,
    ),
  );

  // 1. allowedActions must be a non-empty list of recognised ADR 0043 actions
  const rawActions = agent.allowedActions;
  const actions: string[] = Array.isArray(rawActions)
    ? rawActions.filter((item): item is string => typeof item === "string")
    : [];
  const unknownActions = actions.filter((action) => !KNOWN_ACTIONS.has(action));
  const actionsValid =
    Array.isArray(rawActions) &&
    actions.length > 0 &&
    actions.length === rawActions.length &&
    unknownActions.length === 0;
  results.push(
    policy(
      "game-server-allowed-actions-non-empty",
      "Game-server agent declares a non-empty list of valid allowedActions",
      "critical",
      actionsValid,
      actionsValid
        ? `Game-server standing approval permits only: ${actions.join(", ")}.`
        : unknownActions.length > 0
          ? `gameServer.agent.allowedActions contains unsupported action(s): ${unknownActions.join(", ")}.`
          : "gameServer.agent.allowedActions must be a non-empty list of approved ADR 0043 actions.",
    ),
  );

  const actionSet = new Set(actions);
  const rawWritableConfigs = agent.writableConfigs;
  const writableConfigs: Array<Record<string, unknown>> = Array.isArray(rawWritableConfigs)
    ? rawWritableConfigs.filter(
        (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
      )
    : [];

  // 2. config-edit requires non-empty writableConfigs with non-empty allowedKeys
  const configEditEnabled = actionSet.has("config-edit");
  const entriesMissingKeys = writableConfigs.filter(
    (entry) =>
      !Array.isArray(entry.allowedKeys) ||
      entry.allowedKeys.filter((k) => typeof k === "string" && k.trim().length > 0).length === 0,
  );
  const configEditBoundsOk =
    !configEditEnabled || (writableConfigs.length > 0 && entriesMissingKeys.length === 0);
  results.push(
    policy(
      "game-server-config-edit-bounds",
      "Game-server config-edit names explicit writableConfigs and allowedKeys",
      "critical",
      configEditBoundsOk,
      !configEditEnabled
        ? "config-edit is not in allowedActions, so no game config files are writable by the agent."
        : configEditBoundsOk
          ? `config-edit is scoped to ${writableConfigs.length} explicit config file(s) with allowlisted keys.`
          : writableConfigs.length === 0
            ? 'config-edit is in allowedActions, but gameServer.agent.writableConfigs is empty; name specific relative config files and non-secret keys, or remove "config-edit".'
            : "Every entry in gameServer.agent.writableConfigs must specify a non-empty allowedKeys list.",
    ),
  );

  // 3. All relative paths (dataDir, worldDir, writableConfigs[].path, backupLimits.dir, buildMarkerPath)
  //    must be strictly safe relative paths with no reserved OpsCrew runtime names (N3), supported
  //    config extensions (S5), and non-overlapping backupLimits.dir (D3 & N4).
  const pathViolations: string[] = [];
  if (agent.dataDir !== undefined) {
    if (typeof agent.dataDir !== "string") {
      pathViolations.push("dataDir is not a string");
    } else {
      const issue = gameServerDataDirIssue(agent.dataDir);
      if (issue !== undefined) pathViolations.push(`dataDir "${agent.dataDir}" (${issue})`);
    }
  }
  const worldDir = typeof agent.worldDir === "string" ? agent.worldDir : undefined;
  if (agent.worldDir !== undefined) {
    if (worldDir === undefined) {
      pathViolations.push("worldDir is not a string");
    } else {
      const issue = gameServerPathIssue(worldDir);
      if (issue !== undefined) pathViolations.push(`worldDir "${worldDir}" (${issue})`);
    }
  }
  for (const [index, entry] of writableConfigs.entries()) {
    const rawPath = entry.path;
    if (typeof rawPath !== "string") {
      pathViolations.push(`writableConfigs[${index}].path is missing or not a string`);
      continue;
    }
    const issue = gameServerWritableConfigPathIssue(rawPath);
    if (issue !== undefined) {
      pathViolations.push(`"${rawPath}" (${issue})`);
    }
  }
  const rawUpdateLimits = agent.updateLimits;
  const updateLimits =
    rawUpdateLimits !== null && typeof rawUpdateLimits === "object"
      ? (rawUpdateLimits as Record<string, unknown>)
      : undefined;
  if (updateLimits?.buildMarkerPath !== undefined) {
    if (typeof updateLimits.buildMarkerPath !== "string") {
      pathViolations.push("updateLimits.buildMarkerPath is not a string");
    } else {
      const markerIssue = gameServerBuildMarkerPathIssue(updateLimits.buildMarkerPath);
      if (markerIssue !== undefined) {
        pathViolations.push(
          `updateLimits.buildMarkerPath "${updateLimits.buildMarkerPath}" (${markerIssue})`,
        );
      }
    }
  }
  const rawBackupLimits = agent.backupLimits;
  const backupLimits =
    rawBackupLimits !== null && typeof rawBackupLimits === "object"
      ? (rawBackupLimits as Record<string, unknown>)
      : undefined;
  const backupDir = typeof backupLimits?.dir === "string" ? backupLimits.dir : undefined;
  if (backupLimits !== undefined) {
    if (backupDir === undefined) {
      pathViolations.push("backupLimits.dir is missing or not a string");
    } else {
      const dirIssue = gameServerPathIssue(backupDir);
      if (dirIssue !== undefined) {
        pathViolations.push(`backupLimits.dir "${backupDir}" (${dirIssue})`);
      } else {
        if (worldDir !== undefined && gamePathsOverlap(backupDir, worldDir)) {
          pathViolations.push(
            `backupLimits.dir "${backupDir}" overlaps worldDir "${worldDir}" (pruning backups must never delete live world data)`,
          );
        }
        for (const entry of writableConfigs) {
          if (typeof entry.path === "string" && gamePathsOverlap(backupDir, entry.path)) {
            pathViolations.push(
              `backupLimits.dir "${backupDir}" overlaps writableConfigs path "${entry.path}"`,
            );
          }
        }
      }
    }
  }
  results.push(
    policy(
      "game-server-writable-config-paths-safe",
      "Game-server writable and backup paths are safe, non-overlapping relative paths",
      "critical",
      pathViolations.length === 0,
      pathViolations.length === 0
        ? "All game-server data, world, writable config, and backup paths are safe, non-overlapping relative paths."
        : `Blocked unsafe game-server path(s): ${pathViolations.join("; ")}.`,
    ),
  );

  // 4. Allowlisted config keys must never match secret-shaped names (ADR 0043 D6)
  const secretKeyViolations: string[] = [];
  for (const entry of writableConfigs) {
    if (!Array.isArray(entry.allowedKeys)) continue;
    const entryPath = typeof entry.path === "string" ? entry.path : "<unknown>";
    for (const rawKey of entry.allowedKeys) {
      if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
        secretKeyViolations.push(`${entryPath}: <invalid key>`);
        continue;
      }
      if (isSecretGameConfigKey(rawKey)) {
        secretKeyViolations.push(`${entryPath}: ${rawKey}`);
      }
    }
  }
  results.push(
    policy(
      "game-server-writable-config-keys-non-secret",
      "Game-server writable config keys exclude secret-shaped names",
      "critical",
      secretKeyViolations.length === 0,
      secretKeyViolations.length === 0
        ? "No secret-shaped configuration keys are allowlisted for the game-server action agent."
        : `Blocked secret-shaped writable config key(s) (${secretKeyViolations.join(", ")}); secrets stay outside standing approval (ADR 0043 D6).`,
    ),
  );

  // 4b. Spec FR-9409: no grant names a field or key a linuxgsm.ports target writes, so the agent
  //     never changes a port.
  const rawLinuxGsm = rawGameServer?.linuxgsm as Record<string, unknown> | undefined;
  if (rawLinuxGsm?.ports !== undefined) {
    const checked = PortGrantsSchema.safeParse({
      ports: rawLinuxGsm.ports,
      writableConfigs: rawWritableConfigs ?? [],
    });
    const issues = (checked.error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    results.push(
      policy(
        "game-server-agent-grants-skip-ports",
        "Game-server writable configs never name a field or key a linuxgsm.ports target writes",
        "critical",
        issues.length === 0,
        issues.length === 0
          ? "No writable config grant names a port's field or key; ports change only through a hash-approved host plan."
          : `Blocked writable config grant(s) on the game's ports (${issues.join("; ")}); the agent never changes a port.`,
      ),
    );
  }

  // 5. game-update requires updateLimits.requireBackupFirst === true, valid backupLimits.dir, and worldDir
  const gameUpdateEnabled = actionSet.has("game-update");
  const worldBackupEnabled = actionSet.has("world-backup");
  const hasRequireBackupFirst = updateLimits?.requireBackupFirst === true;
  const hasBackupDir = backupDir !== undefined && gameServerPathIssue(backupDir) === undefined;
  const hasWorldDir = worldDir !== undefined && gameServerPathIssue(worldDir) === undefined;
  const updateSafe =
    (!gameUpdateEnabled || (hasRequireBackupFirst && hasBackupDir && hasWorldDir)) &&
    (!worldBackupEnabled || (hasBackupDir && hasWorldDir));
  results.push(
    policy(
      "game-server-update-requires-backup",
      "Game-server updates and backups enforce pre-update world backup and explicit world/backup paths",
      "critical",
      updateSafe,
      !gameUpdateEnabled && !worldBackupEnabled
        ? "Neither game-update nor world-backup is in allowedActions."
        : updateSafe
          ? "game-update and world-backup enforce requireBackupFirst: true with validated worldDir and isolated backupLimits.dir (ADR 0043 D3)."
          : gameUpdateEnabled && !hasRequireBackupFirst
            ? "game-update is in allowedActions without updateLimits.requireBackupFirst: true; every game update must take a world backup first and abort if the backup fails (ADR 0043 D3)."
            : !hasWorldDir
              ? "worldDir must be configured when world-backup or game-update is in allowedActions."
              : "backupLimits.dir must be configured when world-backup or game-update is in allowedActions.",
    ),
  );

  // 6. With console: rcon, RCON stays on the agent's private network, behind OpsCrew's password
  //    (the 2026-12-11 amendment).
  if (agent.console === "rcon") results.push(...rconPolicies(agent, deployPlan.app));

  // 7. Explicit ADR 0043 D7 / Constitution I disclosure naming who on the server can exceed bounds
  results.push(
    policy(
      "game-server-bounds-disclosure",
      "Disclosure: who on the server can exceed game-server agent bounds (ADR 0043 D7)",
      "info",
      true,
      `The game-server action agent's bearer token is scoped to ${appName} (${envName}) and enforces the root-owned read-only bounds manifest at /etc/opscrew/game-agent/${appName}/bounds.json (installed by a SHA-256 hash-approved host plan). However, anything with root on the server, access to the deploy user, or access to the Docker daemon (including a self-hosted deploy runner running repository code in the \`docker\` group on that server) can alter the bounds manifest or the game container directly and exceed these bounds.`,
    ),
  );

  return results;
}
