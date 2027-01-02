import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  type AppValueRow,
  afterValuesStored,
  agentValueRows,
  appValueRows,
  changeAppValues,
  changePlatformAppValues,
  changeReleasedValues,
  changesAgentValues,
  checkValueChange,
  chooseDeployBranch,
  cloudValuesNote,
  copyPath,
  decideRedeploy,
  encryptedValuesNote,
  formatPlainAppValue,
  inspectOpenPullRequests,
  isBuildValue,
  type PhaseDeps,
  type ProvisionServices,
  type PublishResult,
  platformRepository,
  publishDeploySetup,
  publishPlatformDeployment,
  readAppValues,
  readEncryptedEnvNames,
  readWorkflowPushPaths,
  recordedSecretValues,
  refreshFolderRecoveryCopy,
  refreshRecoveryCopy,
  requireGitRepo,
  retryAfterValues,
  type ServerSecretsServices,
  serverSecretsNote,
  settleRecoveryKeys,
  setupGitHub,
  setupGitPlatform,
  steamLoginRows,
  usesDirectPlatformSecrets,
  valuesNextStepNote,
  willWriteRecoveryCopy,
  workflowBranch,
} from "@opscrew/agents";
import {
  listText,
  OpsCrewError,
  Redactor,
  toPosixRelative,
  upperFirst,
  writeFileAtomic,
} from "@opscrew/core";
import {
  type DeployPlan,
  EnvVarNameSchema,
  isGameSteamLoginName,
  readArtifact,
  releasedByUser,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import { appInput, environmentInput, projectDirInput, runTool, toolEnvironment } from "./shared";

type StoreServices = Pick<ServerSecretsServices, "remote" | "host">;

/** What reaches the app's own server, where a plan may keep its deploy secrets. */
const storeServices = ({ remote, host }: StoreServices): StoreServices => ({
  ...(remote === undefined ? {} : { remote }),
  ...(host === undefined ? {} : { host }),
});

/** Writes the recovery copy in the checkout, where no pull request takes it; its files' paths. */
async function writeCopyHere(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const copy = await refreshRecoveryCopy(deps, plan);
  if (copy.warning !== undefined) deps.reporter.warn(deps.redactor.redact(copy.warning));
  const files = copy.changed ? copy.repositoryFiles : [];
  for (const file of files) {
    await writeFileAtomic(join(deps.paths.root, file.path), file.content, {
      mode: file.mode ?? 0o644,
    });
  }
  return files.map(({ path }) => path);
}

/** Test-only collaborators for the app values tools. */
export interface ValuesToolOptions {
  provisionServices?: Pick<
    ProvisionServices,
    "github" | "gitPlatform" | "askStorageKey" | "objectStorage"
  > &
    StoreServices;
}

function formatValueRow(row: AppValueRow): string {
  const kind = row.secret ? "secret" : "plain";
  if (row.encryptedFile !== undefined) {
    return `- ${row.name} (${kind}, encrypted in ${row.encryptedFile})`;
  }
  const state = row.set === undefined ? "set: unknown" : row.set ? "set" : "unset";
  const plain =
    !row.secret && row.value !== undefined ? `, value: ${formatPlainAppValue(row.value)}` : "";
  return `- ${row.name} (${kind}, from ${row.source}, ${state}${plain})`;
}

/** Per-call redactor seeded with built-in secret patterns plus all recorded `secret: true` values. */
function makeRecordRedactor(secrets: readonly string[]): Redactor {
  const redactor = new Redactor();
  for (const secret of secrets) redactor.addLiteral(secret, "app-env");
  return redactor;
}

/**
 * Per-call redactor layered over the shared session redactor so `changeAppValues` /
 * `changePlatformAppValues` can register plain values during a single call without polluting
 * future MCP replies in the same session.
 */
function forkRedactor(base: Redactor, secrets: readonly string[]): Redactor {
  const local = makeRecordRedactor(secrets);
  const forked = Object.create(Redactor.prototype) as Redactor;
  forked.addLiteral = (value: string, label?: string) => local.addLiteral(value, label);
  forked.addName = (value: string, label?: string) => local.addName(value, label);
  Object.defineProperties(forked, {
    redact: {
      value: (text: string) => base.redact(local.redact(text)),
      enumerable: true,
    },
    redactSecrets: {
      value: (text: string) => base.redactSecrets(local.redactSecrets(text)),
      enumerable: true,
    },
    redactDeep: {
      value: <T>(value: T): T => base.redactDeep(local.redactDeep(value)),
      enumerable: true,
    },
  });
  return forked;
}

/**
 * The app values tools (#175):
 * - `opscrew_values_list` (read-only): lists declared variables, secret flag, source, set/unset
 *   status from the local record, and redacted plain values ONLY for user-sourced `secret: false`
 *   variables (never secrets, derived, or generated values).
 * - `opscrew_values_set` (dialog-gated): updates CI secrets (and the local/recovery record) ONLY
 *   for declared `secret: false` variables in `opscrew/plan.yaml`, refusing invalid names,
 *   `secret: true`, undeclared, secret-shaped, or multi-line build values before asking or
 *   reaching CI.
 */
export function registerValuesTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: ValuesToolOptions = {},
): void {
  server.registerTool(
    "opscrew_values_list",
    {
      title: "List app values",
      description:
        "List declared app env vars (secret flag, source, set status, plain value for secret: false only; never secrets). Read-only.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, ...environmentInput }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectDir, app, environment }, ctx) =>
      runTool(deps, ctx, "opscrew_values_list", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const plan = await readArtifact("plan", phase.paths.files.plan);
        const record = await readAppValues(phase);
        const listRedactor = makeRecordRedactor(recordedSecretValues(plan, record));
        const steam = [
          ...(await steamLoginRows(phase, plan)),
          ...(await agentValueRows(phase, plan)),
        ];
        const encryptedEnv = await readEncryptedEnvNames(phase, plan).catch(() => undefined);
        const rows = [...appValueRows(plan, record, encryptedEnv), ...steam].map((row) =>
          !row.secret && row.value !== undefined
            ? { ...row, value: phase.redactor.redact(listRedactor.redact(row.value)) }
            : row,
        );
        if (rows.length === 0) {
          return {
            text: `The app has no values in ${name}.`,
            data: { environment: name, hasRecord: record !== undefined, values: [] },
          };
        }
        const atCloud = cloudValuesNote(plan, flag);
        const encryptedNote = encryptedValuesNote(plan, encryptedEnv);
        const onServer = serverSecretsNote(plan);
        const lines = [
          `App values in ${name}:`,
          ...rows.map(formatValueRow),
          ...(encryptedNote !== undefined ? ["", encryptedNote] : []),
          ...(onServer !== undefined ? ["", onServer] : []),
          ...(atCloud !== undefined
            ? ["", atCloud]
            : record === undefined
              ? [
                  "",
                  `Set/unset status is only available on a computer with ${name}'s recorded values (\`opscrew provision${flag}\` or \`opscrew secrets restore${flag}\`).`,
                ]
              : []),
          ...(atCloud !== undefined
            ? []
            : [
                "",
                `User-sourced non-secret (plain) declared variables can be updated with opscrew_values_set; secret variables must be set in the user's terminal (\`npx opscrew values set${flag} <NAME>\`).`,
              ]),
        ];
        return {
          text: lines.join("\n"),
          data: { environment: name, hasRecord: record !== undefined, values: rows },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_values_set",
    {
      title: "Set plain app values",
      description:
        "Update declared non-secret (secret: false) app env vars in CI after user dialog approval. Refuses secrets, secret-shaped, or undeclared keys.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        values: z
          .record(z.string().min(1), z.string().min(1))
          .describe("Declared secret: false variable names to plain values."),
        redeploy: z
          .boolean()
          .optional()
          .describe(
            "Redeploy afterwards, or wait for an open pull/merge request (user choice only).",
          ),
        redeployNow: z
          .boolean()
          .optional()
          .describe(
            "Deploy the current branch immediately even when a pull or merge request is open (user choice only).",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, values, redeploy, redeployNow }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_values_set", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const redeployFlag =
          redeployNow === true ? " --redeploy-now" : redeploy === true ? " --redeploy" : "";
        requireDialogs(ctx, `npx opscrew values set${flag} --from-file <file>${redeployFlag}`);
        const phase = await call.phaseDeps({
          approvalHandler: dialogHandler(deps, ctx),
          app: appKey,
          environment: name,
        });
        const entries = Object.entries(values);
        if (entries.length === 0) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "Give at least one declared non-secret variable to set. Nothing was changed.",
            { hint: 'Pass values as { VARIABLE_NAME: "plain value" }.' },
          );
        }
        const plan = await readArtifact("plan", phase.paths.files.plan);
        const record = await readAppValues(phase);
        const encryptedEnv = await readEncryptedEnvNames(phase, plan).catch(() => undefined);
        const recordedSecrets = recordedSecretValues(plan, record);
        const valueRedactor = makeRecordRedactor(recordedSecrets);
        // Enforce strict name, declaration, secret, and build-value boundaries BEFORE CI or dialog.
        for (const [key, val] of entries) {
          if (!EnvVarNameSchema.safeParse(key).success) {
            if (valueRedactor.redact(key) !== key) phase.redactor.addLiteral(key, "app-env");
            if (valueRedactor.redact(val) !== val) phase.redactor.addLiteral(val, "app-env");
            throw new OpsCrewError(
              "INVALID_INPUT",
              "One of the variable names is not a valid environment variable name, so opscrew_values_set refused it. Nothing was changed.",
              {
                hint: "Use uppercase letters, digits, and underscores starting with a letter or underscore (for example `APP_THEME`), matching `app.env` in `opscrew/plan.yaml`.",
              },
            );
          }
          if (isGameSteamLoginName(key)) {
            phase.redactor.addLiteral(val, "steam-login");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} is part of the game's Steam login, a secret, so it cannot be set through MCP chat tools. Nothing was changed.`,
              {
                hint: `Run \`npx opscrew values set${flag} ${key}\` in your own terminal so the secret never enters chat.`,
              },
            );
          }
          if (changesAgentValues(plan, { set: [key], unset: [] })) {
            phase.redactor.addLiteral(val, "agent-value");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} connects an agent to the dashboard, so it cannot be set through MCP chat tools. Nothing was changed.`,
              {
                hint: `Run \`npx opscrew values set${flag} ${key}\` in your own terminal so the secret never enters chat.`,
              },
            );
          }
          const declared = plan.app.env.find((variable) => variable.name === key);
          if (declared === undefined) {
            // Only register with the session redactor when the value itself looks like a secret,
            // so a harmless plain value on an undeclared key does not mask future replies.
            if (valueRedactor.redact(val) !== val) phase.redactor.addLiteral(val, "app-env");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} is not declared in app.env in opscrew/plan.yaml, so opscrew_values_set cannot set it. Nothing was changed.`,
              {
                hint: `To add a new variable (or set a secret), run \`npx opscrew values set${flag} ${key}\` in your terminal, or declare it with \`secret: false\` in opscrew/declared.yaml and run \`opscrew design\` and \`opscrew provision${flag}\`.`,
              },
            );
          }
          if (declared.secret) {
            phase.redactor.addLiteral(val, "app-env");
            const inFile = appValueRows(plan, record, encryptedEnv).find(
              (row) => row.name === key,
            )?.encryptedFile;
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} is marked secret in opscrew/plan.yaml, so it cannot be set through MCP chat tools. Nothing was changed.`,
              {
                hint:
                  inFile !== undefined
                    ? `Its value is in ${inFile}, encrypted: change it there in your own terminal, so the secret never enters chat.`
                    : `Run \`npx opscrew values set${flag} ${key}\` in your own terminal so the secret never enters chat.`,
              },
            );
          }
          if (
            valueRedactor.redactSecrets(val) !== val ||
            phase.redactor.redactSecrets(val) !== val
          ) {
            phase.redactor.addLiteral(val, "app-env");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `The value given for ${key} looks like a secret, so opscrew_values_set refused it. Nothing was changed.`,
              {
                hint: `Mark ${key} as \`secret: true\` in opscrew/plan.yaml and set it in your own terminal with \`npx opscrew values set${flag} ${key}\`.`,
              },
            );
          }
          if (isBuildValue(declared) && /[\r\n]/.test(val)) {
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} is a build-time variable, so its value cannot contain line breaks. Nothing was changed.`,
              { hint: `Pass a single-line value for ${key}.` },
            );
          }
        }
        const services = options.provisionServices ?? {};
        const names = entries.map(([key]) => key);
        const callPhase = { ...phase, redactor: forkRedactor(phase.redactor, recordedSecrets) };
        const checked = await checkValueChange(
          callPhase,
          plan,
          {
            set: names,
            unset: [],
            ...(redeploy === true ? { redeploy: true } : {}),
            ...(redeployNow === true ? { redeployNow: true } : {}),
          },
          services,
        );
        const copyWillChange =
          checked.kind !== "site" && (await willWriteRecoveryCopy(callPhase.paths));
        const planPath = toPosixRelative(callPhase.paths.root, callPhase.paths.files.plan);
        // The user releases the app (123): the store is on its server, and no Git host is asked.
        if (releasedByUser(plan)) {
          await settleRecoveryKeys(callPhase);
          const changed = await changeReleasedValues(
            callPhase,
            plan,
            redeployNow === true
              ? { ...checked, names: { ...checked.names, redeploy: true } }
              : checked,
            values,
            { services: storeServices(services) },
          );
          const files = copyWillChange
            ? await writeCopyHere(callPhase, changed.plan)
            : await refreshFolderRecoveryCopy(callPhase, changed.plan).then(() => []);
          const commit = [...(changed.planChanged ? [planPath] : []), ...files];
          return {
            text: [
              changed.unchanged === true
                ? `${name} has ${listText(names)} with ${names.length === 1 ? "this value" : "these values"} already.`
                : `Updated ${listText(names)} in ${name}.`,
              redeploy === true || redeployNow === true
                ? ""
                : `If the app doesn't run with ${names.length === 1 ? "it" : "them"} yet, \`npx opscrew release --again${flag}\` starts it with the new values (a build value needs \`npx opscrew release <commit>${flag}\`).`,
              commit.length === 0
                ? ""
                : `Commit ${listText(commit)}, since a release takes only committed files.`,
            ]
              .filter((line) => line !== "")
              .join("\n"),
            data: { environment: name, updated: names, waitingForPr: false },
          };
        }
        const git = await requireGitRepo(callPhase);
        const copy = copyPath(callPhase.paths);
        if (usesDirectPlatformSecrets(plan.cicd.provider)) {
          const setup = await setupGitPlatform(callPhase, plan, {
            ...(services.gitPlatform !== undefined ? { client: services.gitPlatform } : {}),
          });
          const repo = platformRepository(setup);
          const openPrs = await inspectOpenPullRequests(callPhase, git, repo, plan);
          const branch = copyWillChange
            ? await chooseDeployBranch(callPhase, git, repo, plan, "provision", {
                again: "opscrew_values_set",
              })
            : undefined;
          const workflowPaths = await readWorkflowPushPaths(callPhase.paths.root, plan);
          const decision = decideRedeploy({
            plan,
            redeploy: redeploy === true,
            redeployNow: redeployNow === true,
            planWillChange: false,
            copyWillChange,
            planPath,
            copyPath: copy,
            openPrs,
            workflowPaths,
          });
          if (checked.kind !== "site") await settleRecoveryKeys(callPhase);
          const changed = await changePlatformAppValues(callPhase, plan, checked, values, setup, {
            ...storeServices(services),
            decision,
            deferNextStepNote: true,
          });
          // With the values there already, the recovery copy may still be older than they are.
          const publish = async (): Promise<PublishResult | undefined> => {
            if (changed.planChanged || copyWillChange) {
              return (
                await publishPlatformDeployment(callPhase, {
                  git,
                  setup,
                  plan: changed.plan,
                  files: changed.planChanged ? [planPath] : [],
                  push: true,
                  secretsStored: true,
                  phase: "provision",
                  ...(branch !== undefined ? { branch } : {}),
                })
              ).published;
            }
            if (checked.kind !== "site") {
              await refreshFolderRecoveryCopy(callPhase, changed.plan);
            }
            return undefined;
          };
          const published =
            changed.unchanged === true
              ? await publish()
              : await afterValuesStored(
                  {
                    names,
                    environment: name,
                    next: () =>
                      retryAfterValues({
                        git,
                        branch: branch?.branch,
                        base: workflowBranch(changed.plan, setup.defaultBranch),
                        noun: setup.platform.texts.changeRequestNoun,
                        planChanged: changed.planChanged,
                        flags: checked.flags,
                      }),
                  },
                  publish,
                );
          const noun = setup.platform.texts.changeRequestNoun;
          const note =
            changed.unchanged === true
              ? { lines: [], waitingForPr: false }
              : valuesNextStepNote({
                  plan: changed.plan,
                  branch: workflowBranch(changed.plan, setup.defaultBranch),
                  flags: checked.flags,
                  environment: name,
                  noun,
                  decision,
                  ...(published !== undefined ? { published } : {}),
                  ...(changed.runUrl !== undefined ? { runUrl: changed.runUrl } : {}),
                  workflowPaths,
                  planChanged: changed.planChanged,
                  copyChanged: copyWillChange,
                  planPath,
                  copyPath: copy,
                });
          const prUrl = published?.prUrl ?? note.prUrl;
          const lines = [
            `Updated ${listText(names)} in ${name}.`,
            ...(changed.runUrl !== undefined ? [`Deploy run: ${changed.runUrl}`] : []),
            ...(prUrl !== undefined ? [`${upperFirst(noun)}: ${prUrl}`] : []),
            ...note.lines,
          ];
          return {
            text: lines.join("\n"),
            data: {
              environment: name,
              updated: names,
              waitingForPr: note.waitingForPr,
              ...(changed.runUrl !== undefined ? { runUrl: changed.runUrl } : {}),
              ...(prUrl !== undefined ? { prUrl } : {}),
              ...(note.deployAfterMergeCommand !== undefined
                ? { deployAfterMergeCommand: note.deployAfterMergeCommand }
                : {}),
            },
          };
        }
        const github = await setupGitHub(callPhase, git, services);
        const openPrs = await inspectOpenPullRequests(callPhase, git, github, plan);
        const branch = copyWillChange
          ? await chooseDeployBranch(callPhase, git, github, plan, "provision", {
              again: "opscrew_values_set",
            })
          : undefined;
        const workflowPaths = await readWorkflowPushPaths(callPhase.paths.root, plan);
        const decision = decideRedeploy({
          plan,
          redeploy: redeploy === true,
          redeployNow: redeployNow === true,
          planWillChange: false,
          copyWillChange,
          planPath,
          copyPath: copy,
          openPrs,
          workflowPaths,
        });
        // What would stop the copy's update, in the user's own folder too, stops before a value is stored.
        if (checked.kind !== "site") await settleRecoveryKeys(callPhase);
        const changed = await changeAppValues(callPhase, plan, checked, values, github, {
          ...storeServices(services),
          decision,
          deferNextStepNote: true,
        });
        // With the values there already, the recovery copy may still be older than they are.
        const publish = async (): Promise<PublishResult | undefined> => {
          if (changed.planChanged || copyWillChange) {
            return await publishDeploySetup(callPhase, {
              git,
              github,
              plan: changed.plan,
              paths: changed.planChanged ? [planPath] : [],
              push: true,
              branch,
            });
          }
          if (checked.kind !== "site") {
            await refreshFolderRecoveryCopy(callPhase, changed.plan);
          }
          return undefined;
        };
        const published =
          changed.unchanged === true
            ? await publish()
            : await afterValuesStored(
                {
                  names,
                  environment: name,
                  next: () =>
                    retryAfterValues({
                      git,
                      branch: branch?.branch,
                      base: workflowBranch(changed.plan, github.defaultBranch),
                      noun: "pull request",
                      planChanged: changed.planChanged,
                      flags: checked.flags,
                    }),
                },
                publish,
              );
        const note =
          changed.unchanged === true
            ? { lines: [], waitingForPr: false }
            : valuesNextStepNote({
                plan: changed.plan,
                branch: workflowBranch(changed.plan, github.defaultBranch),
                flags: checked.flags,
                environment: name,
                noun: "pull request",
                decision,
                ...(published !== undefined ? { published } : {}),
                ...(changed.runUrl !== undefined ? { runUrl: changed.runUrl } : {}),
                workflowPaths,
                planChanged: changed.planChanged,
                copyChanged: copyWillChange,
                planPath,
                copyPath: copy,
              });
        const prUrl = published?.prUrl ?? note.prUrl;
        const lines = [
          `Updated ${listText(names)} in ${name}.`,
          ...(changed.runUrl !== undefined ? [`Deploy run: ${changed.runUrl}`] : []),
          ...(prUrl !== undefined ? [`Pull request: ${prUrl}`] : []),
          ...note.lines,
        ];
        return {
          text: lines.join("\n"),
          data: {
            environment: name,
            updated: names,
            waitingForPr: note.waitingForPr,
            ...(changed.runUrl !== undefined ? { runUrl: changed.runUrl } : {}),
            ...(prUrl !== undefined ? { prUrl } : {}),
            ...(note.deployAfterMergeCommand !== undefined
              ? { deployAfterMergeCommand: note.deployAfterMergeCommand }
              : {}),
          },
        };
      }),
  );
}
