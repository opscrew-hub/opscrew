import {
  type AbortGameMigrationOptions,
  type AbortGameMigrationResult,
  abortGameMigration,
  DEPLOY_SETUP_BRANCH,
  type DiscardGameMigrationOptions,
  type DiscardGameMigrationResult,
  discardGameMigration,
  type FinishGameMigrationOptions,
  type FinishGameMigrationResult,
  finishGameMigration,
  type GameMigrateGitHubReader,
  type GameMigrationEndPlanEntry,
  type GameMigrationEndServices,
  type GameMigrationPlanEntry,
  type GameSettingsReport,
  gameSettings,
  gameSettingsError,
  gitClient,
  githubClientFromToken,
  githubCoordinates,
  type OtherAppsServices,
  type PhaseDeps,
  type RunGameMigrationOptions,
  type RunGameMigrationResult,
  type RunGameMigrationServices,
  readOtherAppsForMigration,
  renderGameSettings,
  requireGitRepo,
  runGameMigration,
  runSteamGuard,
  type SteamGuardOptions,
} from "@opscrew/agents";
import type { HostPrivilege } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { isPlanHash, isUserFacingError, OpsCrewError, PlantedRepositoryError } from "@opscrew/core";
import {
  appBranch,
  type DeployPlan,
  GAME_CONFIG_FORMATS,
  type GameConfigFormat,
  type GameConfigRoot,
  gameServerRuntimeOf,
  readArtifact,
} from "@opscrew/plan-schema";
import { type Command, Option } from "commander";
import { FlagConfirmation } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import { quietReporter } from "../reporter";
import { collect, printPlanHashes, refusePlanOnlyWithApprove, runPhaseCommand } from "../ui/deploy";
import {
  type AppEnvFlags,
  addEnvOption,
  type ChosenEnvironment,
  chooseEnvironment,
} from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { cancelled } from "../ui/prompts";

/** Flags of `opscrew game migrate` (feature 092, FR-9280). */
export interface GameMigrateFlags extends AppEnvFlags {
  planOnly?: boolean;
  /** Repeatable `--approve <hash>`: one SHA-256 hash per host plan to apply. */
  approve?: string[];
  finish?: boolean;
  abort?: boolean;
  discard?: boolean;
  /** `--confirm <app>`: the app's name for destructive confirmations (`--finish`, `--discard`). */
  confirm?: string;
}

/** Injectable service overrides for `opscrew game steam-guard` (tests). */
export type SteamGuardCliServices = Pick<SteamGuardOptions, "services" | "privilege" | "apply">;

/** Injectable service overrides for `opscrew game migrate` (used by tests via `withServices`). */
export interface GameMigrateCliServices {
  /** GitHub reader override for loading the source plan from the deploy branch. */
  github?: GameMigrateGitHubReader;
  /** GitHub Actions API override for dispatching and waiting on the Docker deploy workflow. */
  githubApi?: RunGameMigrationServices["githubApi"];
  /** Repository coordinates override (default: parsed from git `origin`). */
  owner?: string;
  repo?: string;
  branch?: string;
  defaultBranch?: string;
  remote?: RemoteExec;
  privilege?: HostPrivilege;
  rootImage?: string;
  hostAddress?: string;
  otherApps?: readonly string[];
  otherAppsServices?: OtherAppsServices;
  sourceHasScriptConfigDir?: boolean;
  existingCarriedPaths?: ReadonlySet<string>;
  randomBytes?: () => Uint8Array;
  openPrUrl?: string;
  dockerServices?: readonly string[];
  migrationId?: string;
  serverScript?: string;
  /** Low-level services passed to `runGameMigration` and end flows (`finish`/`abort`/`discard`). */
  services?: RunGameMigrationServices & GameMigrationEndServices;
  /** Optional runner overrides for CLI unit tests. */
  runGameMigration?: typeof runGameMigration;
  finishGameMigration?: typeof finishGameMigration;
  abortGameMigration?: typeof abortGameMigration;
  discardGameMigration?: typeof discardGameMigration;
}

type Mode = "run" | "finish" | "abort" | "discard";

type AnyGameMigrateResult =
  | RunGameMigrationResult
  | FinishGameMigrationResult
  | AbortGameMigrationResult
  | DiscardGameMigrationResult;

const COMMAND = "opscrew game migrate";

/** Plain-English usage problems for a flag combination; empty when the flags fit together. */
export function flagProblems(flags: GameMigrateFlags): string[] {
  const problems: string[] = [];
  const modes = (["finish", "abort", "discard"] as const).filter((mode) => flags[mode] === true);
  if (modes.length > 1) {
    problems.push(`Use only one of ${modes.map((mode) => `--${mode}`).join(", ")} at a time.`);
  }
  const invalidHash = (flags.approve ?? []).find((hash) => !isPlanHash(hash.trim()));
  if (invalidHash !== undefined) {
    problems.push(
      `--approve expects the 64-character SHA-256 plan hash that an earlier \`${COMMAND}\` run printed.`,
    );
  }
  if (flags.confirm !== undefined) {
    if (flags.confirm.trim() === "") {
      problems.push("--confirm expects the app name.");
    } else if (flags.finish !== true && flags.discard !== true) {
      problems.push("--confirm only applies to --finish and --discard.");
    }
  }
  return problems;
}

function hasWorkflowApi(
  value: unknown,
): value is NonNullable<RunGameMigrationServices["githubApi"]> {
  return (
    typeof value === "object" &&
    value !== null &&
    "dispatchWorkflow" in value &&
    typeof (value as { dispatchWorkflow?: unknown }).dispatchWorkflow === "function" &&
    "waitForWorkflowRun" in value &&
    typeof (value as { waitForWorkflowRun?: unknown }).waitForWorkflowRun === "function"
  );
}

/** Advice for an approval a non-interactive run refused, unless the error already says how. */
function scriptHint(ctx: CliContext, mode: Mode): (error: unknown) => string | undefined {
  return (error) => {
    if (ctx.isInteractive || !isUserFacingError(error) || error.code !== "APPROVAL_REFUSED") {
      return undefined;
    }
    const text = `${error.message} ${error.hint ?? ""}`;
    if (text.includes("--approve") || text.includes("--confirm")) return undefined;
    if (mode === "finish" || mode === "discard") {
      return "This run is not interactive: deleting old data or a leftover copy needs both --approve <hash> and --confirm <app name>.";
    }
    return "This run is not interactive: each host plan needs its own --approve <hash> (repeat --approve once per plan).";
  };
}

/** Resolves GitHub client, repository coordinates, and workflow/PR APIs for the migration. */
export async function resolveGitHubWiring(
  deps: PhaseDeps,
  mode: Mode,
  environment: ChosenEnvironment,
  svc: GameMigrateCliServices | undefined,
): Promise<{
  github?: GameMigrateGitHubReader;
  githubApi?: RunGameMigrationServices["githubApi"];
  findOpenPullRequest?: GameMigrationEndServices["findOpenPullRequest"];
  owner?: string;
  repo?: string;
}> {
  const needsClient =
    svc?.github === undefined ||
    (mode === "run" &&
      svc.githubApi === undefined &&
      svc.services?.githubApi === undefined &&
      svc.services?.runDeployWorkflow === undefined &&
      !hasWorkflowApi(svc.github));

  const client = needsClient ? await githubClientFromToken(deps) : undefined;
  const github = svc?.github ?? client;
  const githubApi =
    svc?.githubApi ??
    svc?.services?.githubApi ??
    (hasWorkflowApi(svc?.github) ? svc.github : undefined) ??
    client;

  const findOpenPullRequest: GameMigrationEndServices["findOpenPullRequest"] =
    svc?.services?.findOpenPullRequest ??
    (client === undefined
      ? undefined
      : async ({ owner: prOwner, repo: prRepo, branch: targetBranch }) => {
          const primary = appBranch(DEPLOY_SETUP_BRANCH, environment.app);
          const sep = environment.app === undefined ? "-" : "_";
          const escapedPrimary = primary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const deployBranchRe = new RegExp(
            `^${escapedPrimary}(?:${sep}[2-9]|${sep}[1-9][0-9]+)?$`,
          );
          const tried = new Set<string>();
          const candidates: string[] = [];
          try {
            const git = svc?.services?.git ?? gitClient(deps);
            if (await git.isRepo()) {
              const current = await git.currentBranch();
              if (deployBranchRe.test(current)) candidates.push(current);
            }
          } catch (error) {
            if (error instanceof PlantedRepositoryError) throw error;
            // No local git checkout is required to look up the primary deploy-setup branch.
          }
          if (!candidates.includes(primary)) candidates.push(primary);

          let sawDifferentBase = false;
          for (const head of candidates) {
            tried.add(head);
            const pr = await client.findOpenPullRequest(prOwner, prRepo, head);
            if (pr === undefined) continue;
            if (pr.base === undefined || pr.base === targetBranch) {
              return { url: pr.url, number: pr.number, title: pr.title };
            }
            sawDifferentBase = true;
          }

          // When the primary branch has an open PR targeting a different base branch (for example,
          // prod targets `main` while this run targets `staging` or a `svc.branch` override), check
          // the numbered deploy-setup branches that `chooseDeployBranch` uses next.
          if (sawDifferentBase) {
            for (let n = 2; n <= 10; n++) {
              const head = `${primary}${sep}${n}`;
              if (tried.has(head)) continue;
              const pr = await client.findOpenPullRequest(prOwner, prRepo, head);
              if (pr === undefined) break;
              if (pr.base === undefined || pr.base === targetBranch) {
                return { url: pr.url, number: pr.number, title: pr.title };
              }
            }
          }
          return undefined;
        });

  let owner = svc?.owner;
  let repo = svc?.repo;
  if (owner === undefined || repo === undefined) {
    if (mode === "run") {
      const git = svc?.services?.git ?? (await requireGitRepo(deps));
      const coords = await githubCoordinates(git, deps.env);
      owner = coords.owner;
      repo = coords.repo;
    } else {
      try {
        const git = svc?.services?.git ?? gitClient(deps);
        if (await git.isRepo()) {
          const coords = await githubCoordinates(git, deps.env);
          owner = coords.owner;
          repo = coords.repo;
        }
      } catch (error) {
        if (error instanceof PlantedRepositoryError) throw error;
        // End flows can still run on server state without a local GitHub origin.
      }
    }
  }

  return {
    ...(github !== undefined ? { github } : {}),
    ...(githubApi !== undefined ? { githubApi } : {}),
    ...(findOpenPullRequest !== undefined ? { findOpenPullRequest } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(repo !== undefined ? { repo } : {}),
  };
}

async function executeMigration(
  ctx: CliContext,
  flags: GameMigrateFlags,
  mode: Mode,
  environment: ChosenEnvironment,
): Promise<{ result: AnyGameMigrateResult; appName?: string }> {
  const svc = servicesOf(ctx).gameMigrate;
  const approveHashes = (flags.approve ?? [])
    .map((hash) => hash.trim())
    .filter((hash) => hash !== "");
  const confirm = flags.confirm?.trim();

  const isDestructive = mode === "finish" || mode === "discard";
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app: environment.app,
    environment: environment.name,
    approveHashes,
    ...(flags.planOnly === true ? { planOnly: true } : {}),
    ...(isDestructive
      ? {
          wrapApprovals: (base, clock) =>
            new FlagConfirmation(base, {
              kinds: ["host-apply"],
              what: "deleting the old runtime's data or leftover migration copy",
              names: !ctx.isInteractive && confirm !== undefined ? [confirm] : [],
              hashes: approveHashes,
              interactive: ctx.isInteractive,
              print: ctx.stdout,
              clock,
              showInScript: false,
            }),
        }
      : {}),
  });

  let planOnDisk: DeployPlan | undefined;
  try {
    planOnDisk = await readArtifact("plan", deps.paths.files.plan);
  } catch {
    // Let the migration phase report any missing or invalid plan file.
  }
  const appName = planOnDisk?.app.name;

  const gh = await resolveGitHubWiring(deps, mode, environment, svc);

  if (mode === "run") {
    if (gh.github === undefined) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        "No GitHub token found: set GITHUB_TOKEN or GH_TOKEN (or sign in with `gh auth login`).",
        {
          hint: "OpsCrew reads the deployed plan from your repository's deploy branch on GitHub and runs the deploy workflow for a Docker destination.",
        },
      );
    }
    if (gh.owner === undefined || gh.repo === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "This repository has no GitHub remote named origin, so OpsCrew cannot read the deployed plan from GitHub.",
        {
          hint: "Run `opscrew game migrate` from a clone of your GitHub repository with an `origin` remote.",
        },
      );
    }
    // Issue #632 item 4: read other OpsCrew apps on the server when moving to native LinuxGSM so
    // `shared-native-destination` catches the case where this app is the first app on a shared server.
    let otherApps = svc?.otherApps;
    if (
      otherApps === undefined &&
      planOnDisk !== undefined &&
      gameServerRuntimeOf(planOnDisk) === "linuxgsm" &&
      (svc?.otherAppsServices !== undefined ||
        (svc?.runGameMigration === undefined && svc?.services?.host === undefined))
    ) {
      otherApps = await readOtherAppsForMigration(deps, planOnDisk, {
        remote: svc?.remote,
        rootImage: svc?.rootImage,
        services: svc?.otherAppsServices,
      });
    }
    const runServices: RunGameMigrationServices = {
      ...svc?.services,
      ...(gh.githubApi !== undefined ? { githubApi: gh.githubApi } : {}),
      ...(svc?.otherAppsServices !== undefined ? { otherApps: svc.otherAppsServices } : {}),
    };
    const runOptions: RunGameMigrationOptions = {
      github: gh.github,
      owner: gh.owner,
      repo: gh.repo,
      ...(svc?.branch !== undefined ? { branch: svc.branch } : {}),
      ...(svc?.defaultBranch !== undefined ? { defaultBranch: svc.defaultBranch } : {}),
      ...(svc?.remote !== undefined ? { remote: svc.remote } : {}),
      ...(svc?.privilege !== undefined ? { privilege: svc.privilege } : {}),
      ...(svc?.rootImage !== undefined ? { rootImage: svc.rootImage } : {}),
      ...(svc?.hostAddress !== undefined ? { hostAddress: svc.hostAddress } : {}),
      ...(approveHashes.length > 0 ? { approveHashes } : {}),
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      ...(otherApps !== undefined ? { otherApps } : {}),
      ...(svc?.sourceHasScriptConfigDir !== undefined
        ? { sourceHasScriptConfigDir: svc.sourceHasScriptConfigDir }
        : {}),
      ...(svc?.existingCarriedPaths !== undefined
        ? { existingCarriedPaths: svc.existingCarriedPaths }
        : {}),
      ...(svc?.randomBytes !== undefined ? { randomBytes: svc.randomBytes } : {}),
      ...(Object.keys(runServices).length > 0 ? { services: runServices } : {}),
    };
    const runFn = svc?.runGameMigration ?? runGameMigration;
    return { result: await runFn(deps, runOptions), ...(appName !== undefined ? { appName } : {}) };
  }

  const endServices: GameMigrationEndServices = {
    ...svc?.services,
    ...(gh.findOpenPullRequest !== undefined
      ? { findOpenPullRequest: gh.findOpenPullRequest }
      : {}),
  };
  const endBase: AbortGameMigrationOptions = {
    ...(gh.github !== undefined ? { github: gh.github } : {}),
    ...(gh.owner !== undefined ? { owner: gh.owner } : {}),
    ...(gh.repo !== undefined ? { repo: gh.repo } : {}),
    ...(svc?.branch !== undefined ? { branch: svc.branch } : {}),
    ...(svc?.defaultBranch !== undefined ? { defaultBranch: svc.defaultBranch } : {}),
    ...(svc?.remote !== undefined ? { remote: svc.remote } : {}),
    ...(svc?.privilege !== undefined ? { privilege: svc.privilege } : {}),
    ...(svc?.rootImage !== undefined ? { rootImage: svc.rootImage } : {}),
    ...(svc?.hostAddress !== undefined ? { hostAddress: svc.hostAddress } : {}),
    ...(approveHashes.length > 0 ? { approveHashes } : {}),
    ...(flags.planOnly === true ? { planOnly: true } : {}),
    ...(svc?.openPrUrl !== undefined ? { openPrUrl: svc.openPrUrl } : {}),
    ...(svc?.dockerServices !== undefined ? { dockerServices: svc.dockerServices } : {}),
    ...(Object.keys(endServices).length > 0 ? { services: endServices } : {}),
  };

  if (mode === "finish") {
    const finishOptions: FinishGameMigrationOptions = {
      ...endBase,
      ...(confirm !== undefined ? { confirm } : {}),
    };
    const finishFn = svc?.finishGameMigration ?? finishGameMigration;
    return {
      result: await finishFn(deps, finishOptions),
      ...(appName !== undefined ? { appName } : {}),
    };
  }

  if (mode === "abort") {
    const abortFn = svc?.abortGameMigration ?? abortGameMigration;
    return { result: await abortFn(deps, endBase), ...(appName !== undefined ? { appName } : {}) };
  }

  const discardOptions: DiscardGameMigrationOptions = {
    ...endBase,
    ...(confirm !== undefined ? { confirm } : {}),
    ...(svc?.migrationId !== undefined ? { migrationId: svc.migrationId } : {}),
    ...(svc?.serverScript !== undefined ? { serverScript: svc.serverScript } : {}),
  };
  const discardFn = svc?.discardGameMigration ?? discardGameMigration;
  return {
    result: await discardFn(deps, discardOptions),
    ...(appName !== undefined ? { appName } : {}),
  };
}

/** The help text explaining each form of `opscrew game migrate` in plain English. */
const HELP = [
  "",
  "How each form works (the direction comes from opscrew/plan.yaml):",
  "  opscrew game migrate           Preview the move between Docker (LinuxGSM image) and native",
  "                                 LinuxGSM on the same server, hold the source stopped, make",
  "                                 and verify a root-only backup, seed and start the destination,",
  "                                 and verify it on the server and over A2S. If anything fails,",
  "                                 OpsCrew rolls back to the source automatically and deletes",
  "                                 nothing. Moving native to Docker pauses once for you to merge",
  "                                 the Docker pull request, then continues on the next run.",
  "  opscrew game migrate --finish  After cutover and merging the destination pull request, delete",
  "                                 the old runtime's data, old backups and the move backup",
  "                                 (asks for the app name to be typed, or --confirm <app>).",
  "  opscrew game migrate --abort   Before --finish, stop the destination (if started), restart",
  "                                 the source, and restore opscrew/plan.yaml. Deletes nothing and",
  "                                 keeps the destination's copy on the server.",
  "  opscrew game migrate --discard Delete the leftover destination copy and backup of an aborted",
  "                                 or rolled-back attempt (asks for the app name, or",
  "                                 --confirm <app>). Leaves the live server untouched.",
  "",
  "In non-interactive runs (scripts and CI), there is no blanket approval flag:",
  "  - Run with --plan-only first to print every host plan and its SHA-256 hash.",
  "  - Pass --approve <hash> once for each changing host plan (repeatable).",
  "  - Pass --confirm <app> alongside --approve <hash> for --finish and --discard.",
  "`opscrew status` shows where a migration stands.",
].join("\n");

/** Flags of `opscrew game settings` (feature 089, FR-8979 to FR-8986). */
interface GameSettingsFlags extends AppEnvFlags {
  root?: GameConfigRoot;
  format?: GameConfigFormat;
  allow?: string[];
  allowAll?: boolean;
  asText?: string[];
  requireStopped?: boolean;
  showEmpty?: boolean;
  json?: boolean;
}

const SETTINGS_HELP = [
  "",
  "Without a file it lists the files that could hold settings. With one it lists the settings in it,",
  "by name and type; it never shows a value, and it only counts names and values that look like",
  "secrets. It reads the file on the game's server and changes nothing there.",
  "",
  "Names without a value are only counted too, and --allow takes one you know. --show-empty lists",
  "them, and --allow-all then takes them as well. Such a word can be part of a text that isn't a",
  "setting, so allow only those the game has. A file without a block, such as a .properties file,",
  "needs --format with it.",
  "",
  "--allow writes the chosen settings into opscrew/declared.yaml (for a game in Docker,",
  "opscrew/plan.yaml). They take effect with the next plan you approve.",
  "",
  "--as-text grants a setting as text, for a name such as 1234 that looks like a number now. It also",
  "makes text of a setting that is already granted. It is for files whose values have no type of their",
  "own; in a JSON, YAML, TOML, Lua, armacfg or sii file it is refused.",
  "",
  "--require-stopped is for a file the game writes back while it runs or when it stops: the agent then",
  "refuses to change it while the game runs. Give it with --allow, or alone for a file already",
  "granted. It stays when you run the command without it; --no-require-stopped takes it away.",
  "",
  "Exit codes: 0 done, 1 no list or nothing granted (the message says why), 2 an error.",
].join("\n");

function settingsProblem(file: string | undefined, flags: GameSettingsFlags): string | undefined {
  const allow = flags.allow !== undefined;
  if (allow && flags.allowAll === true) return "Use --allow or --allow-all, not both.";
  for (const [option, names] of [
    ["--allow", flags.allow],
    ["--as-text", flags.asText],
  ] as const) {
    if (names?.some((name) => /^[A-Za-z]:/.test(name))) {
      return `A setting after ${option} starts with a drive letter: Git Bash on Windows makes a folder of a leading /. Write the setting without the /, such as ${option} ServerSettings/ServerPVE.`;
    }
  }
  const named = [
    ...(flags.root === undefined ? [] : ["--root"]),
    ...(flags.format === undefined ? [] : ["--format"]),
    ...(allow ? ["--allow"] : []),
    ...(flags.allowAll === true ? ["--allow-all"] : []),
    ...(flags.asText === undefined ? [] : ["--as-text"]),
    ...(flags.requireStopped === undefined
      ? []
      : [flags.requireStopped ? "--require-stopped" : "--no-require-stopped"]),
    ...(flags.showEmpty === true ? ["--show-empty"] : []),
  ];
  return file === undefined && named.length > 0
    ? `${named[0]} is about one file. Name the file too, right after \`opscrew game settings\`.`
    : undefined;
}

/** `opscrew game settings [file]`: the settings an owner can let the dashboard edit. */
function registerSettings(game: Command, ctx: CliContext): void {
  const settings = game
    .command("settings")
    .description("List the settings in a game's config files, and let the dashboard edit some")
    .argument("[file]", "The settings file, from the game's data folder")
    .addOption(
      new Option(
        "--root <folder>",
        "Where the file's path starts: the game's data, or its user's home folder (native games)",
      ).choices(["data", "home"]),
    )
    .addOption(
      new Option(
        "--format <format>",
        "The file's format, when OpsCrew can't tell it from the file",
      ).choices([...GAME_CONFIG_FORMATS]),
    )
    .option(
      "--allow <setting>",
      "Let the dashboard edit this setting, named as the list names it (such as ServerSettings/ServerPVE); repeat it for more",
      collect,
    )
    .option("--allow-all", "Let the dashboard edit every listed setting")
    .option(
      "--as-text <setting>",
      "Let the dashboard edit this setting as text, though its value looks like a number or a switch now; repeat it for more",
      collect,
    )
    .option(
      "--require-stopped",
      "Let the dashboard change this file only while the game is stopped, for a file the game writes back",
    )
    .option("--no-require-stopped", "Let the dashboard change this file while the game runs too")
    .option(
      "--show-empty",
      "List the names without a value too; such a word can be part of a text that isn't a setting",
    )
    .option("--json", "Print the list, or why there is none, as JSON");
  addEnvOption(settings)
    .addHelpText("after", SETTINGS_HELP)
    .action(async (file: string | undefined, flags: GameSettingsFlags) => {
      const json = flags.json === true;
      const services = servicesOf(ctx).gameSettings;
      let flag = "";
      const run = async (): Promise<GameSettingsReport> => {
        const problem = settingsProblem(file, flags);
        if (problem !== undefined) throw new OpsCrewError("INVALID_INPUT", problem);
        const environment = await chooseEnvironment(ctx, flags, "game settings");
        flag = environment.flag;
        // Progress is dropped for `--json` so stdout holds only the report.
        const deps = createPhaseDeps(ctx, {
          ai: false,
          app: environment.app,
          environment: environment.name,
          ...(json ? { reporter: quietReporter(ctx.reporter) } : {}),
        });
        const allow = flags.allowAll === true ? "all" : flags.allow;
        return gameSettings(deps, {
          ...(file === undefined ? {} : { path: file }),
          ...(flags.root === undefined ? {} : { root: flags.root }),
          ...(flags.format === undefined ? {} : { format: flags.format }),
          ...(allow === undefined ? {} : { allow }),
          ...(flags.asText === undefined ? {} : { asText: flags.asText }),
          ...(flags.requireStopped === undefined ? {} : { requireStopped: flags.requireStopped }),
          showEmpty: flags.showEmpty === true,
          ...(services === undefined ? {} : { services }),
          flag,
        });
      };
      const report = await runPhaseCommand(ctx, async () => {
        try {
          return await run();
        } catch (error) {
          const failed = json ? gameSettingsError(error) : undefined;
          if (failed !== undefined) ctx.stdout(`${JSON.stringify(failed, null, 2)}\n`);
          throw error;
        }
      });
      if (json) {
        ctx.stdout(`${JSON.stringify(report, null, 2)}\n`);
      } else if ("error" in report) {
        ctx.stderr(`${renderGameSettings(report, flag)}\n`);
      } else {
        ctx.stdout(`${renderGameSettings(report, flag)}\n`);
        if ("granted" in report) printNextSteps(ctx, [...(report.granted?.next ?? [])]);
      }
      if ("error" in report) throw new CliExit(REFUSED_EXIT_CODE);
    });
}

/**
 * `opscrew game steam-guard`: logs the game's user in to Steam once with the Steam Guard code the
 * user types here (#636). The code is asked for after the plan's approval and shown nowhere.
 */
function registerSteamGuard(game: Command, ctx: CliContext): void {
  const base = "opscrew game steam-guard";
  const command = game
    .command("steam-guard")
    .description(
      "Give Steam the Steam Guard code of a native game's Steam account once, in your own terminal",
    )
    .option("--plan-only", "Show the host plan and its SHA-256 hash without changing anything")
    .option(
      "--approve <hash>",
      "Apply exactly the host plan with this SHA-256 hash (printed by an earlier run)",
      collect,
    );
  addEnvOption(command).action(
    async (flags: AppEnvFlags & { planOnly?: boolean; approve?: string[] }) => {
      const outcome = await runPhaseCommand(ctx, async () => {
        const hashes = (flags.approve ?? []).map((hash) => hash.trim());
        if (hashes.some((hash) => !isPlanHash(hash))) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            `--approve expects the 64-character SHA-256 plan hash that an earlier \`${base}\` run printed.`,
          );
        }
        refusePlanOnlyWithApprove(flags.planOnly, flags.approve, base);
        const environment = await chooseEnvironment(ctx, flags, "game steam-guard");
        const deps = createPhaseDeps(ctx, {
          ai: false,
          app: environment.app,
          environment: environment.name,
          approveHashes: hashes,
          ...(flags.planOnly === true ? { planOnly: true } : {}),
        });
        const askCode = async () => {
          const prompts = promptsOf(ctx);
          const answer = await prompts.password({
            message:
              "The Steam Guard code (from Steam's email or the Steam app; it isn't shown, and OpsCrew keeps it nowhere)",
          });
          if (prompts.isCancel(answer)) {
            throw cancelled("the Steam login", `${base}${environment.flag}`);
          }
          return answer;
        };
        return runSteamGuard(deps, {
          ...servicesOf(ctx).steamGuard,
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          // Event mode's standard input carries the client's answers, and a script has nobody to ask.
          ...(ctx.isInteractive && ctx.ui !== "events" ? { askCode } : {}),
        });
      });
      if (outcome === undefined) return;
      if (flags.planOnly === true) {
        ctx.report?.markPlanOnly();
        printPlanHashes(
          ctx,
          [{ label: "the game's Steam login", hash: outcome.hash }],
          `${outcome.command} --approve ${outcome.hash}`,
        );
        return;
      }
      printNextSteps(ctx, [...outcome.next]);
    },
  );
}

/**
 * `opscrew game migrate`: moves a game server's saves, configs, mods, identity and credentials
 * between Docker (`docker-linuxgsm`) and native LinuxGSM on the same server (feature 092,
 * FR-9280). Supports `--plan-only`, repeatable `--approve <hash>`, `--finish`, `--abort`,
 * `--discard`, `--confirm <app>`, `--app <key>` and `--env <name>`.
 * Exit codes match `retarget`: 0 done / plan-only / no-migration, 1 stopped on purpose (waiting on
 * a PR, rolled back, approval refused, precondition refusal), 2 error (invalid flags, missing
 * credentials, unexpected failure).
 */
export function register(program: Command, ctx: CliContext): void {
  const game = program
    .command("game")
    .description("Game server tasks: its settings files, and moving it between Docker and native");
  registerSettings(game, ctx);
  registerSteamGuard(game, ctx);
  const migrate = game
    .command("migrate")
    .description(
      "Move a game server between Docker (LinuxGSM image) and native LinuxGSM on the same server",
    )
    .option(
      "--plan-only",
      "Show the migration preview and host plan SHA-256 hashes without changing anything",
    )
    .option(
      "--approve <hash>",
      "Apply exactly the saved host plan with this SHA-256 hash (printed by an earlier run); repeat once per plan",
      collect,
    )
    .option(
      "--finish",
      "After cutover and PR merge, delete the old runtime's data and move backup (asks for the app name)",
    )
    .option(
      "--abort",
      "Before --finish, stop the destination and restart the source runtime without deleting data",
    )
    .option(
      "--discard",
      "Delete the leftover destination copy and backup of an aborted or rolled-back attempt (asks for the app name)",
    )
    .option(
      "--confirm <app>",
      "The app's name for destructive confirmations (--finish, --discard) in non-interactive runs",
    );
  addEnvOption(migrate)
    .addHelpText("after", HELP)
    .action(async (flags: GameMigrateFlags) => {
      const mode: Mode = flags.finish
        ? "finish"
        : flags.abort
          ? "abort"
          : flags.discard
            ? "discard"
            : "run";
      let environment: ChosenEnvironment = { app: undefined, name: "prod", flag: "" };
      const outcome = await runPhaseCommand(
        ctx,
        async () => {
          const problems = flagProblems(flags);
          if (problems.length > 0) {
            throw new OpsCrewError("INVALID_INPUT", problems.join(" "), {
              hint: `Run \`${COMMAND} --help\` to see how the flags fit together.`,
            });
          }
          const modeFlag = mode === "run" ? "" : ` --${mode}`;
          refusePlanOnlyWithApprove(flags.planOnly, flags.approve, `${COMMAND}${modeFlag}`);
          environment = await chooseEnvironment(ctx, flags, "game migrate");
          return executeMigration(ctx, flags, mode, environment);
        },
        scriptHint(ctx, mode),
      );
      if (outcome === undefined) return;
      const { result, appName } = outcome;
      const modeFlag = mode === "run" ? "" : ` --${mode}`;
      const command = `${COMMAND}${environment.flag}${modeFlag}`;
      if (flags.planOnly === true) {
        ctx.report?.markPlanOnly();
        const changing: readonly (GameMigrationPlanEntry | GameMigrationEndPlanEntry)[] =
          result.plans.filter((entry) => entry.hasChanges);
        if (changing.length > 0) {
          const confirmFlag =
            mode === "finish" || mode === "discard" ? ` --confirm ${appName ?? "<app>"}` : "";
          const approveCmd = `${command}${confirmFlag} ${changing.map((entry) => `--approve ${entry.hash}`).join(" ")}`;
          printPlanHashes(
            ctx,
            changing.map((entry) => ({
              label: `game migration (${entry.role})`,
              hash: entry.hash,
            })),
            approveCmd,
          );
        }
      }
      const next = result.next.map((step) => ctx.redactor.redact(step));
      printNextSteps(ctx, [
        ...next,
        ...(!result.done && !ctx.isInteractive && environment.flag !== ""
          ? [`Pass ${environment.flag.trim()} again with that command.`]
          : []),
      ]);
      if (!result.done && flags.planOnly !== true) throw new CliExit(REFUSED_EXIT_CODE);
    });
}
