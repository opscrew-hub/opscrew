/**
 * What the designs for AWS, Azure and Google Cloud plan of the app itself (issue #540), by the same
 * rules as for a server: its variables, with the addresses of the cloud's own database and cache
 * among them, its port and health route, the Dockerfile the deploy workflow builds, and the code
 * changes it needs first.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { releaseCommandInImage } from "@opscrew/iac-templates";
import {
  type DeclaredApp,
  type DeployPlan,
  type ProjectFacts,
  singleWebRefusal,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { declaredFile, withoutDeclaredChanges } from "../declared";
import { planFile } from "../runners/words";
import { serviceAppVariables } from "../shared/app-env";
import { managedCloudName, managedDeployed } from "../shared/managed-cloud";
import { cacheTlsNote, managedPlanServices, withManagedServices } from "../shared/managed-services";
import { chooseBuilder } from "./builder";
import { storageCodeNotes, withBucketVariables } from "./cloud-storage";
import {
  appDirOf,
  appDockerfile,
  type CodeChange,
  type CodeChangeSignals,
  collectCodeChangeSignals,
  deriveCodeChanges,
  healthRouteFor,
  readScanReport,
} from "./code-changes";
import { keptStreamingLine } from "./kept-edits";
import { managedSymfonyEnv } from "./managed-php";
import { appPortFor, detectedAppEnv, unknownPortWarning } from "./plan";
import { releaseCommandNote } from "./release";
import { singleWebDeploy } from "./strategy";

type AppEnv = DeployPlan["app"]["env"];

export interface ManagedAppInput {
  /** The plan so far, with its target and PHP build. */
  plan: DeployPlan;
  facts: ProjectFacts;
  declared: DeclaredApp | undefined;
  previous: DeployPlan | undefined;
  /** When `opscrew analyze` found the facts, when known. */
  analyzedAt?: string | undefined;
  /** The cloud's own database and cache, which OpsCrew connects the app to. */
  services: ManagedCloudAppServices;
}

/**
 * The app's release command (`app.releaseCommand`, feature 104) and what to say of it: the declared
 * one, else the earlier plan's, as a server's design keeps an edit, else what detection found.
 * @throws OpsCrewError `INVALID_INPUT` for one the user chose on a compute that can't run it; one
 * that only detection found is left out there, with a warning.
 */
function managedRelease(
  input: ManagedAppInput,
  earlier: DeployPlan | undefined,
  app: string,
): { command?: string; warnings: string[]; lines: string[] } {
  const { plan, facts, declared, services } = input;
  const file = planFile({ app: plan.app });
  const found = releaseCommandInImage(facts, plan.app.build);
  const before = earlier?.app.releaseCommand;
  const own = declared?.app?.releaseCommand ?? (before === found ? undefined : before);
  const command = own ?? found;
  const refusal = services.releaseCommand;
  if (command !== undefined && refusal !== undefined) {
    if (own !== undefined) {
      throw new OpsCrewError("INVALID_INPUT", refusal.refused, {
        hint: `${refusal.hint} Or take app.releaseCommand out of ${declared?.app?.releaseCommand === undefined ? file : declaredFile(plan.app.key)}, and run \`${own}\` yourself before each deploy that needs it.`,
      });
    }
    return {
      warnings: [
        `Deploys don't run the app's database migrations (\`${command}\`). ${refusal.refused} ${refusal.hint} Until then, run the command yourself before each deploy that needs it.`,
      ],
      lines: [],
    };
  }
  const note = releaseCommandNote(
    {
      app: { ...plan.app, ...(command === undefined ? {} : { releaseCommand: command }) },
      services: refusal === undefined ? managedPlanServices(services, facts) : [],
    },
    facts,
    app,
  );
  const kept =
    own !== undefined && declared?.app?.releaseCommand === undefined
      ? [
          found === undefined
            ? `Kept app.releaseCommand \`${own}\` from ${file}; analyze found none.`
            : `Kept app.releaseCommand \`${own}\` from ${file}; analyze found \`${found}\`.`,
        ]
      : [];
  // The guides had the migrations of an app on these clouds in its start command.
  const first =
    command !== undefined && earlier !== undefined && before === undefined
      ? [
          "If the app's start command runs its migrations too, take them out of there: each deploy now runs them first.",
        ]
      : [];
  const said = [...(note === undefined ? [] : [note.text]), ...first];
  return {
    ...(command === undefined ? {} : { command }),
    warnings: note?.warning === true ? said : [],
    lines: [...kept, ...(note?.warning === true ? [] : said)],
  };
}

/**
 * Whether the app's web process must never run twice (`app.single`, #623), as the declared app or
 * an earlier plan on any target says, and what to say of the plan's own.
 * @throws OpsCrewError `INVALID_INPUT` on a compute that can start a second one.
 */
function managedSingleWeb({ plan, declared, previous }: ManagedAppInput): {
  single: boolean;
  lines: string[];
} {
  const own = declared?.app?.single !== undefined;
  if (!own && previous?.app.single === undefined) return { single: false, lines: [] };
  const file = own ? declaredFile(plan.app.key) : planFile(previous ?? plan);
  const refusal = singleWebRefusal(plan.target);
  if (refusal !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `app.single in ${file} ${refusal.why}. Nothing was written.`,
      {
        hint: `${refusal.fix.charAt(0).toUpperCase()}${refusal.fix.slice(1)}. Or take app.single out of ${file} if the web process may run twice for a moment.`,
      },
    );
  }
  return {
    single: true,
    lines: own
      ? []
      : [
          `Kept app.single from ${file}: the app's web process never runs twice. To let it, remove app.single in ${file}.`,
        ],
  };
}

/** `plan` with what the app needs, and what to tell the user of it. */
export async function withManagedApp(
  deps: Pick<PhaseDeps, "paths">,
  input: ManagedAppInput,
): Promise<{ plan: DeployPlan; warnings: string[]; lines: string[] }> {
  const { plan, facts, declared } = input;
  const { root, files } = deps.paths;
  const { provider } = plan.target;
  const cloud = managedCloudName(provider) ?? provider;
  /** This environment's earlier plan on the same cloud. */
  const earlier = input.previous?.target.provider === provider ? input.previous : undefined;
  const [signals, scan] = await Promise.all([
    collectCodeChangeSignals(root, facts).catch((): CodeChangeSignals => ({})),
    readScanReport(files.scanReportJson),
  ]);
  const warnings: string[] = [];

  // The workflow builds with `docker build`, so the image comes from a Dockerfile in any case.
  const choice = plan.app.build ?? chooseBuilder(facts, undefined, "amd64");
  const builder = "refused" in choice ? undefined : choice.builder;
  if (builder === "buildpacks" || builder === "railpack") {
    warnings.push(
      `OpsCrew can't write a Dockerfile for this app yet, and its deploy workflow for ${cloud} builds the image from one. Add a Dockerfile of your own to the repository before you deploy.`,
    );
  }
  const { single, lines: singleLines } = managedSingleWeb(input);
  // The declared one is applied over the plan (`applyDeclared`).
  const streams =
    declared?.app?.streaming === undefined && input.previous?.app.streaming !== undefined
      ? input.previous
      : undefined;
  const release = managedRelease(input, earlier, await appFlag(root, deps.paths.app));
  warnings.push(...release.warnings);

  const cacheNote = cacheTlsNote(input.services, facts);
  if (cacheNote !== undefined) warnings.push(cacheNote);

  const found = facts.docker.dockerfile;
  const dockerfile =
    builder !== "generated-dockerfile" && found !== undefined
      ? found
      : appDirOf(facts) === "."
        ? undefined
        : appDockerfile(facts).path;
  // Without a Dockerfile OpsCrew can write, the user adds one: the rest is as for their own.
  const derived = withoutDeclaredChanges(
    deriveCodeChanges(
      facts,
      builder === "generated-dockerfile" ? builder : "own-dockerfile",
      scan,
      signals,
      provider,
    ),
    declared,
  );
  // An app that runs there already keeps its port and health route, and an earlier OpsCrew planned
  // it no code changes: it needs none.
  const running =
    earlier !== undefined && (await managedDeployed(deps.paths, earlier)) ? earlier : undefined;

  const port =
    running === undefined
      ? appPortFor(facts, builder ?? "own-dockerfile")
      : facts.appKind === "static-spa"
        ? running.app.port
        : (facts.port ?? running.app.port);
  const portNote = unknownPortWarning(
    facts,
    { port, build: { builder: builder ?? "own-dockerfile" } },
    declared?.app?.port,
  );
  if (portNote !== undefined && running === undefined) warnings.push(portNote);

  const detected = managedAppVariables(input);
  const bucket = withBucketVariables(
    earlier === undefined ? detected : keptAppEnv(detected, earlier, input.analyzedAt),
    { plan, earlier, facts, detected },
  );
  const code = storageCodeNotes(signals.storage, facts, plan);
  warnings.push(...bucket.warnings, ...code.warnings);
  return {
    plan: {
      ...plan,
      app: {
        ...plan.app,
        port,
        healthPath:
          facts.healthEndpoint ?? running?.app.healthPath ?? healthRouteFor(facts, signals).path,
        ...(single ? { single: true as const } : {}),
        ...(streams === undefined ? {} : { streaming: true as const }),
        ...(dockerfile === undefined ? {} : { dockerfile }),
        ...(release.command === undefined ? {} : { releaseCommand: release.command }),
        env: managedSymfonyEnv({
          facts,
          env: bucket.env,
        }),
      },
      ...(single ? { deploy: singleWebDeploy(plan.target, plan.deploy) } : {}),
      codeChanges: withStatuses(
        // Those of a new bucket count for an app that runs, too.
        [...(running?.codeChanges.length === 0 ? [] : derived), ...code.changes],
        earlier,
        deps.paths.root,
      ),
    },
    warnings,
    lines: [
      ...singleLines,
      ...(streams === undefined ? [] : [keptStreamingLine(planFile(streams))]),
      ...release.lines,
    ],
  };
}

/** `changes` as far as an earlier plan has them done; a Dockerfile that is gone is to write again. */
function withStatuses(
  changes: CodeChange[],
  earlier: DeployPlan | undefined,
  root: string,
): CodeChange[] {
  return changes.map((change) => {
    if (change.kind === "dockerfile" && !existsSync(join(root, change.path))) return change;
    const before = earlier?.codeChanges.find(
      ({ id, path }) => id === change.id && path === change.path,
    );
    return before === undefined ? change : { ...change, status: before.status };
  });
}

/** The app's variables, as detection and the cloud's own services give them. */
function managedAppVariables(input: ManagedAppInput): AppEnv {
  const { plan, facts } = input;
  const services = managedPlanServices(input.services, facts);
  const env = detectedAppEnv(
    facts,
    { services },
    { phpFpm: plan.app.build?.phpRuntime === "php-fpm" },
  );
  const read = { ...plan, app: { ...plan.app, env: [...env.values()] } };
  const secret = "\u0000secret\u0000";
  for (const [name, value] of serviceAppVariables(
    withManagedServices(read, services),
    () => secret,
  )) {
    env.set(name, { name, secret: value.includes(secret), source: "derived" });
  }
  return [...env.values()];
}

/**
 * The app's variables on a re-design: the earlier plan's stay as the user left them (removals,
 * variables added by hand, each one's settings), except that a name detection marks secret stays
 * secret (fail closed, as the server design). What an `opscrew analyze` found after that plan was
 * written is added, and then also what the cloud's own services give. A plan that lists none of the
 * user's variables gets them all: it may be one from before #540, when Azure's and Google Cloud's
 * designs listed none, or the user removed each of them.
 */
export function keptAppEnv(
  detected: AppEnv,
  earlier: DeployPlan,
  analyzedAt: string | undefined,
): AppEnv {
  const now = new Map(detected.map((variable) => [variable.name, variable]));
  const kept = earlier.app.env.map((variable) => {
    const found = now.get(variable.name);
    return { ...variable, secret: variable.secret || found?.secret === true };
  });
  const known = new Set(kept.map(({ name }) => name));
  const never = !earlier.app.env.some(({ source }) => source === "user");
  const later =
    never || analyzedAt === undefined || Date.parse(analyzedAt) > Date.parse(earlier.updatedAt);
  return later ? [...kept, ...detected.filter(({ name }) => !known.has(name))] : kept;
}
