import { readFile } from "node:fs/promises";
import {
  afterValuesStored,
  agentValueRows,
  appValueRows,
  changeAgentValues,
  changeAppValues,
  changePlatformAppValues,
  changeReleasedValues,
  changeSteamLogin,
  changesAgentValues,
  changesSteamLogin,
  checkAgentValueChange,
  checkSteamLoginChange,
  checkValueChange,
  chooseDeployBranch,
  cloudValuesNote,
  copyPath,
  decideRedeploy,
  encryptedValues,
  encryptedValuesNote,
  encryptedValuesStop,
  formatPlainAppValue,
  inspectOpenPullRequests,
  type PublishResult,
  parseDotenv,
  platformRepository,
  publishDeploySetup,
  publishPlatformDeployment,
  readAppValues,
  readEncryptedEnvNames,
  readWorkflowPushPaths,
  recordedSecretValues,
  refreshFolderRecoveryCopy,
  refreshRecoveryCopy,
  requireDecrypted,
  requireGitRepo,
  retryAfterValues,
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
  errorText,
  listText,
  OpsCrewError,
  Redactor,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import { readArtifact, releasedByUser } from "@opscrew/plan-schema";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { type CliServices, createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { keepInCheckout } from "../ui/checkout";
import { collect, runApprovalPlanOnly } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment, givenFlags } from "../ui/environment";
import { textTable } from "../ui/output";
import { cancelled } from "../ui/prompts";
import { userPath } from "../ui/recovery";

/** The flags of `values set` and `values unset`. */
interface ChangeFlags extends AppEnvFlags {
  planOnly?: boolean;
  fromFile?: string;
  plain?: boolean;
  redeploy?: boolean;
  redeployNow?: boolean;
  /** `--yes`: in a script, store the secrets and propose the plan's change. */
  yes?: boolean;
  /** `--approve <hash>`: in a script, the plan of the secrets on the app's own server (122). */
  approve?: string[];
}

/** What reaches the app's own server, where a plan may keep its deploy secrets. */
const storeServices = ({ remote, host }: NonNullable<CliServices["provision"]>) => ({
  ...(remote === undefined ? {} : { remote }),
  ...(host === undefined ? {} : { host }),
});

/** Standard input: a terminal (a hidden prompt asks), or a pipe or file read whole. */
export interface ValueInput {
  isTTY: boolean;
  read(): Promise<string>;
}

/** The process's standard input. */
const processStdin: ValueInput = {
  isTTY: process.stdin.isTTY === true,
  read: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  },
};

/**
 * Refuses `NAME=value` among `names` before anything else, without echoing the value (registered
 * with the redactor at once): a value never goes on the command line, where shell history keeps it.
 */
function refuseValuesInArguments(
  ctx: CliContext,
  command: "set" | "unset",
  names: readonly string[],
  flags: AppEnvFlags,
) {
  const given = names.filter((name) => name.includes("="));
  for (const argument of given) ctx.redactor.addLiteral(argument.slice(argument.indexOf("=") + 1));
  const [first] = given;
  if (first === undefined) return;
  const name = first.slice(0, first.indexOf("="));
  throw new OpsCrewError(
    "INVALID_INPUT",
    `A value never goes on the command line, where your shell's history keeps it, so OpsCrew took none of ${name}'s. Nothing was changed.`,
    {
      hint:
        command === "set"
          ? `Run \`opscrew values set${givenFlags(flags)} ${name}\` and paste the value when asked, pipe it in (\`< file\`), or use \`--from-file <file>\`.`
          : `Give the names alone: \`opscrew values unset${givenFlags(flags)} ${name}\`.`,
    },
  );
}

/** A value read from standard input: one line loses its line end; several are kept exactly. */
function inputValue(text: string): string {
  const single = text.replace(/\r?\n$/, "");
  return /[\r\n]/.test(single) ? text : single;
}

const refuse = (message: string, hint: string) =>
  new OpsCrewError("INVALID_INPUT", `${message} Nothing was changed.`, { hint });

/**
 * The values of `--from-file`, each registered with the redactor as it is read; `undefined`
 * without it.
 * @throws OpsCrewError `INVALID_INPUT` with names, for an unreadable file, one with no value, and
 * an empty or encrypted value.
 */
async function fileValues(
  ctx: CliContext,
  names: readonly string[],
  flags: ChangeFlags,
  again: string,
): Promise<Record<string, string> | undefined> {
  if (flags.fromFile === undefined) return undefined;
  if (names.length > 0) {
    throw refuse(
      "--from-file sets every value of its file, so it doesn't go with names.",
      `Run \`${again} --from-file <file>\` alone, or leave --from-file out to set one name.`,
    );
  }
  const file = userPath(ctx, flags.fromFile);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw refuse(`OpsCrew could not read ${file}.`, `Check the path (${errorText(error)}).`);
  }
  const values = Object.fromEntries(parseDotenv(text));
  for (const value of Object.values(values)) ctx.redactor.addLiteral(value, "app-env");
  requireDecrypted(values, "Nothing was changed.");
  const encrypted = encryptedValues(file, text);
  if (encrypted !== undefined) {
    throw encryptedValuesStop(file, encrypted.tool, {
      from: "named",
      stopped: "Nothing was changed.",
    });
  }
  if (Object.keys(values).length === 0) {
    throw refuse(
      `${file} holds no value.`,
      "Write one NAME=value line per value (a value with line ends in double quotes, with \\n).",
    );
  }
  const empty = Object.keys(values).filter((name) => values[name] === "");
  if (empty.length > 0) {
    const one = empty.length === 1;
    throw refuse(
      `${file} gives ${listText(empty)} an empty value.`,
      `Give ${one ? "it a value" : "them values"}, or remove ${one ? "it" : "them"} with \`opscrew values unset${givenFlags(flags)} ${empty.join(" ")}\`.`,
    );
  }
  return values;
}

/**
 * The one name's value from standard input (a hidden prompt in a terminal), registered with the
 * redactor as it is read.
 * @throws OpsCrewError `INVALID_INPUT` for an empty or encrypted value; `APPROVAL_REFUSED` when cancelled.
 */
async function inputValueOf(
  ctx: CliContext,
  name: string,
  flags: ChangeFlags,
  environment: string,
  again: string,
): Promise<string> {
  const input = servicesOf(ctx).valueInput ?? processStdin;
  let value: string;
  if (input.isTTY) {
    const prompts = promptsOf(ctx);
    const answer = await prompts.password({
      message: `The value of ${name} for ${environment} (it isn't shown; pipe a value with line ends in instead)`,
    });
    if (prompts.isCancel(answer)) throw cancelled("setting the value", `${again} ${name}`);
    value = answer;
  } else {
    value = inputValue(await input.read());
  }
  ctx.redactor.addLiteral(value, "app-env");
  if (value === "") {
    throw refuse(
      `The value of ${name} is empty.`,
      `To remove ${name}, run \`opscrew values unset${givenFlags(flags)} ${name}\`.`,
    );
  }
  requireDecrypted({ [name]: value }, "Nothing was changed.");
  return value;
}

/**
 * `values set` or `unset`: the names checked before any value is asked for or read and before
 * GitHub is reached, the values stored after their approval, and the plan's change (and the
 * recovery copy) proposed in the deploy pull request.
 */
async function change(
  ctx: CliContext,
  command: "set" | "unset",
  names: readonly string[],
  flags: ChangeFlags,
): Promise<void> {
  refuseValuesInArguments(ctx, command, names, flags);
  // In event mode standard input carries the client's answers, so it holds no value.
  if (ctx.ui === "events" && command === "set" && flags.fromFile === undefined) {
    throw new OpsCrewError(
      "INTERACTIVE_REQUIRED",
      "`opscrew values set` reads the value from standard input, which carries the client's answers in event mode. Nothing was changed.",
      {
        hint: `Run \`opscrew values set${givenFlags(flags)}${names.map((n) => ` ${n}`).join("")}\` in a terminal, or give the values in a file with \`--from-file <file>\`.`,
      },
    );
  }
  const { app, name, flag } = await chooseEnvironment(ctx, flags, `values ${command}`);
  const again = `opscrew values ${command}${flag}`;
  const fromFile = command === "set" ? await fileValues(ctx, names, flags, again) : undefined;
  if (command === "set" && fromFile === undefined && names.length !== 1) {
    throw refuse(
      names.length === 0
        ? "Name the value to set."
        : "Standard input holds one value, for one name.",
      `Run \`${again} <NAME>\` for one value, or \`${again} --from-file <file>\` for several.`,
    );
  }
  if (command === "unset" && names.length === 0) {
    throw refuse("Name the values to remove.", `For example \`${again} STRIPE_SECRET_KEY\`.`);
  }
  const setNames =
    command === "unset" ? [] : fromFile === undefined ? names : Object.keys(fromFile);
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    ...(flags.planOnly === true ? { planOnly: true } : {}),
    ...(flags.yes === true ? { assumeYes: true } : {}),
    ...(flags.approve === undefined ? {} : { approveHashes: flags.approve }),
  });
  const plan = await readArtifact("plan", deps.paths.files.plan);
  // The game's Steam login (#636) stays on this computer: no GitHub, no plan entry, no deploy.
  const login = { set: setNames, unset: command === "unset" ? names : [] };
  if (changesSteamLogin(login)) {
    await checkSteamLoginChange(deps, plan, {
      ...login,
      plain: flags.plain,
      redeploy: flags.redeploy,
      redeployNow: flags.redeployNow,
    });
    const [only] = setNames;
    const set =
      flags.planOnly === true && fromFile === undefined
        ? Object.fromEntries(setNames.map((item) => [item, undefined]))
        : (fromFile ??
          (only === undefined
            ? {}
            : { [only]: await inputValueOf(ctx, only, flags, name, again) }));
    await changeSteamLogin(deps, {
      set,
      unset: login.unset,
      planOnly: flags.planOnly === true,
    });
    if (flags.planOnly === true) ctx.report?.markPlanOnly();
    return;
  }
  const unsetNames = command === "unset" ? names : [];
  const services = servicesOf(ctx).provision ?? {};
  // The dashboard's agents' connections (122): on this computer and the app's server, in no plan.
  if (changesAgentValues(plan, login)) {
    checkAgentValueChange(plan, {
      ...login,
      plain: flags.plain,
      redeploy: flags.redeploy,
      redeployNow: flags.redeployNow,
    });
    const [only] = setNames;
    const set =
      fromFile ??
      (only === undefined ? {} : { [only]: await inputValueOf(ctx, only, flags, name, again) });
    await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      changeAgentValues(deps, plan, {
        set,
        unset: unsetNames,
        planOnly: flags.planOnly === true,
        services: storeServices(services),
      }),
    );
    return;
  }
  // Every check that needs no value runs before one is asked for or read.
  const checked = await checkValueChange(
    deps,
    plan,
    {
      set: setNames,
      unset: unsetNames,
      ...(flags.plain === true ? { plain: true } : {}),
      ...(flags.redeploy === true ? { redeploy: true } : {}),
      ...(flags.redeployNow === true ? { redeployNow: true } : {}),
    },
    services,
  );
  // Updating an already-declared variable needs a deploy branch and pull/merge request only when
  // opscrew/plan.yaml or the encrypted recovery copy (opscrew/secrets.sops.json) will change (#717).
  const planWillChange =
    setNames.some((item) => !plan.app.env.some((variable) => variable.name === item)) ||
    unsetNames.some((item) => plan.app.env.some((variable) => variable.name === item));
  const copyWillChange = checked.kind !== "site" && (await willWriteRecoveryCopy(deps.paths));
  const needsPublish = planWillChange || copyWillChange;
  const planPath = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const copy = copyPath(deps.paths);
  const [one] = setNames;
  const readValues = async () => {
    // What would stop the copy's update stops here, before a value is asked for or stored.
    // A copy only in the user's own folder, and a site's changed plan, bring it up to date too.
    if (flags.planOnly !== true && (needsPublish || checked.kind !== "site")) {
      await settleRecoveryKeys(deps);
    }
    return (
      fromFile ??
      (one === undefined ? {} : { [one]: await inputValueOf(ctx, one, flags, name, again) })
    );
  };
  // The user releases the app (123): the store is on its server, and no Git host is asked.
  if (releasedByUser(plan)) {
    const values = await readValues();
    const changed = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      changeReleasedValues(deps, plan, checked, values, {
        services: storeServices(services),
        ...(flags.planOnly === true ? { planOnly: true } : {}),
        ...(flags.approve === undefined ? {} : { approved: flags.approve }),
      }),
    );
    if (changed === undefined || flags.planOnly === true) return;
    await keepInCheckout(
      ctx,
      deps,
      copyWillChange ? await refreshRecoveryCopy(deps, changed.plan) : undefined,
      changed.planChanged ? [planPath] : [],
      "since a release takes only committed files",
    );
    if (!copyWillChange) await refreshFolderRecoveryCopy(deps, changed.plan);
    return;
  }
  // FR-12100: check git, open PRs, deploy branch, and workflow paths BEFORE prompting for a secret.
  const git = await requireGitRepo(deps);
  if (usesDirectPlatformSecrets(plan.cicd.provider)) {
    const setup = await setupGitPlatform(deps, plan, {
      ...(services.gitPlatform !== undefined ? { client: services.gitPlatform } : {}),
    });
    const repo = platformRepository(setup);
    const openPrs = await inspectOpenPullRequests(deps, git, repo, plan);
    const branch = needsPublish
      ? await chooseDeployBranch(deps, git, repo, plan, "provision", { again })
      : undefined;
    const workflowPaths = await readWorkflowPushPaths(deps.paths.root, plan);
    const decision = decideRedeploy({
      plan,
      redeploy: flags.redeploy === true,
      redeployNow: flags.redeployNow === true,
      planWillChange,
      copyWillChange,
      planPath,
      copyPath: copy,
      openPrs,
      workflowPaths,
    });
    const values = await readValues();
    const changed = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      changePlatformAppValues(deps, plan, checked, values, setup, {
        ...storeServices(services),
        decision,
        deferNextStepNote: true,
      }),
    );
    if (changed === undefined) return;
    // With the values there already, the recovery copy may still be older than they are.
    const publish = async (): Promise<PublishResult | undefined> => {
      if (changed.planChanged || copyWillChange) {
        return (
          await publishPlatformDeployment(deps, {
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
        await refreshFolderRecoveryCopy(deps, changed.plan);
      }
      return undefined;
    };
    const published =
      changed.unchanged === true
        ? await publish()
        : await afterValuesStored(
            {
              names: [...setNames, ...unsetNames],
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
    const note = valuesNextStepNote({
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
    if (changed.unchanged !== true) {
      for (const line of note.lines) deps.reporter.info(line);
    }
    if (published?.prUrl !== undefined) {
      ctx.stdout(`${upperFirst(noun)}: ${published.prUrl}\n`);
    }
    return;
  }
  const github = await setupGitHub(deps, git, services);
  const openPrs = await inspectOpenPullRequests(deps, git, github, plan);
  const branch = needsPublish
    ? await chooseDeployBranch(deps, git, github, plan, "provision", { again })
    : undefined;
  const workflowPaths = await readWorkflowPushPaths(deps.paths.root, plan);
  const decision = decideRedeploy({
    plan,
    redeploy: flags.redeploy === true,
    redeployNow: flags.redeployNow === true,
    planWillChange,
    copyWillChange,
    planPath,
    copyPath: copy,
    openPrs,
    workflowPaths,
  });
  const values = await readValues();
  const changed = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
    changeAppValues(deps, plan, checked, values, github, {
      ...storeServices(services),
      decision,
      deferNextStepNote: true,
    }),
  );
  if (changed === undefined) return;
  // With the values there already, the recovery copy may still be older than they are.
  const publish = async (): Promise<PublishResult | undefined> => {
    if (changed.planChanged || copyWillChange) {
      return await publishDeploySetup(deps, {
        git,
        github,
        plan: changed.plan,
        paths: changed.planChanged ? [planPath] : [],
        push: true,
        branch,
      });
    }
    if (checked.kind !== "site") {
      await refreshFolderRecoveryCopy(deps, changed.plan);
    }
    return undefined;
  };
  const published =
    changed.unchanged === true
      ? await publish()
      : await afterValuesStored(
          {
            names: [...setNames, ...unsetNames],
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
  const note = valuesNextStepNote({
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
  if (changed.unchanged !== true) {
    for (const line of note.lines) deps.reporter.info(line);
  }
  if (published?.prUrl !== undefined) ctx.stdout(`Pull request: ${published.prUrl}\n`);
}

/** `values list`: each name, secret flag, source, set/unset state, and plain value (never secrets). */
async function list(ctx: CliContext, flags: AppEnvFlags): Promise<void> {
  const { app, name } = await chooseEnvironment(ctx, flags, "values list");
  const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const record = await readAppValues(deps);
  const listRedactor = new Redactor();
  for (const secret of recordedSecretValues(plan, record)) {
    listRedactor.addLiteral(secret, "app-env");
  }
  const steam = [...(await steamLoginRows(deps, plan)), ...(await agentValueRows(deps, plan))];
  const encryptedEnv = await readEncryptedEnvNames(deps, plan).catch(() => undefined);
  const rows = [...appValueRows(plan, record, encryptedEnv), ...steam].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (rows.length === 0) {
    ctx.stdout(`The app has no values in ${name}.\n`);
    return;
  }
  ctx.stdout(
    `${textTable([
      ["Name", "Secret", "From", "Set", "Value"],
      ...rows.map((row) => [
        row.name,
        row.secret ? "yes" : "no",
        row.encryptedFile !== undefined ? `encrypted (${row.encryptedFile})` : row.source,
        row.encryptedFile !== undefined
          ? "encrypted"
          : row.set === undefined
            ? "—"
            : row.set
              ? "yes"
              : "no",
        !row.secret && row.value !== undefined
          ? formatPlainAppValue(ctx.redactor.redact(listRedactor.redact(row.value)))
          : "—",
      ]),
    ])}\n`,
  );
  const envFlags = givenFlags(flags);
  const encryptedNote = encryptedValuesNote(plan, encryptedEnv);
  if (encryptedNote !== undefined) {
    ctx.stdout(`${encryptedNote}\n`);
  }
  const onServer = serverSecretsNote(plan);
  if (onServer !== undefined) ctx.stdout(`${onServer}\n`);
  const atCloud = cloudValuesNote(plan, envFlags);
  if (atCloud !== undefined) {
    ctx.stdout(`${atCloud}\n`);
  } else if (record === undefined) {
    ctx.stdout(
      `Set/unset status is only available on a computer with ${name}'s recorded values (\`opscrew provision${envFlags}\` or \`opscrew secrets restore${envFlags}\`).\n`,
    );
  }
}

/** Adds `--plan-only`, `--redeploy`, `--redeploy-now`, `--yes` and `--approve` to `command`. */
function addChangeOptions(command: Command): Command {
  return command
    .option(
      "--plan-only",
      "Show which secrets and plan entries would change without storing or pushing anything",
    )
    .option(
      "--redeploy",
      "Start the environment's deploy workflow afterwards (or wait for the pull or merge request when needed); where you release the app yourself, start the running version again with the new values",
    )
    .option(
      "--redeploy-now",
      "Start the environment's deploy workflow on its current branch right away, even when a pull or merge request is needed or open",
    )
    .option("--yes", "In a script: store them and propose the plan's change without asking")
    .option(
      "--approve <hash>",
      "In a script, for deploy secrets kept on the app's own server: apply the plan an earlier run showed, by its hash",
      collect,
    );
}

/**
 * `opscrew values set|unset|list`: an environment's app values, changed without a full provision.
 * A value comes only from standard input or a file, never from the command line, and no secret
 * value is ever shown. Non-secret (`secret: false`) declared values also have MCP parity
 * (`opscrew_values_list` / `opscrew_values_set`), while secrets stay in the terminal.
 */
export function register(program: Command, ctx: CliContext): void {
  const values = program
    .command("values")
    .alias("vars")
    .description(
      "Set, remove or list an environment's app values without a full provision (values come from standard input or a file, never the command line)",
    );
  const setting = values
    .command("set")
    .description(
      "Set a value from standard input (a hidden prompt in a terminal, or a pipe such as `< key.pem`), or every value of a dotenv file",
    )
    .argument("[name...]", "The value's name, such as STRIPE_SECRET_KEY")
    .option("--from-file <file>", "Set every value of this dotenv file instead")
    .option("--plain", "A name the plan doesn't have yet is added as not secret");
  addChangeOptions(addEnvOption(setting)).action((names: string[], flags: ChangeFlags) =>
    change(ctx, "set", names, flags),
  );
  const unsetting = values
    .command("unset")
    .description("Remove values and their names from the plan")
    .argument("<name...>", "The values' names");
  addChangeOptions(addEnvOption(unsetting)).action((names: string[], flags: ChangeFlags) =>
    change(ctx, "unset", names, flags),
  );
  const listing = values
    .command("list")
    .description("List the app's values: each name, whether it is secret and where it comes from");
  addEnvOption(listing).action((flags: AppEnvFlags) => list(ctx, flags));
}
