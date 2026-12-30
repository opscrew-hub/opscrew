import {
  CICD_SET_FIELDS,
  commandFlags,
  designInspectsServer,
  inspectOwnServerForDesign,
  JS_SET_FIELDS,
  type OwnServerDesignInput,
  PHP_SET_FIELDS,
  PYTHON_SET_FIELDS,
  RUBY_SET_FIELDS,
  readEnvironmentRequirements,
  runDesign,
} from "@opscrew/agents";
import {
  ENABLED_JS_RUNTIMES,
  ENABLED_PYTHON_RUNTIMES,
  ENABLED_RUBY_RUNTIMES,
  type Money,
  type Requirements,
} from "@opscrew/plan-schema";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { addEnvOption, chooseEnvironment } from "../ui/environment";
import { chooseOption } from "../ui/options";
import { askQuestions } from "../ui/questions";
import { addHostKeyOption, checkApproveFlags } from "./provision";

interface DesignFlags {
  option?: string;
  set?: string[];
  hostKey?: string;
  /** `--encrypt-data` true, `--no-encrypt-data` false, neither undefined (feature 081). */
  encryptData?: boolean;
  /** `--app <key>`: the repository's app. */
  app?: string;
  /** `--env <name>`: the app's environment (one `opscrew env add` added, or prod). */
  env?: string;
}

/** What `--set` takes for a repository that isn't on GitHub, in `design` and `env add` (#594). */
export function cicdSetHelp(): string {
  const fields = CICD_SET_FIELDS.map((field) => `cicd.${field}`).join(", ");
  return `the repository's Git host when it isn't GitHub (cicd.<setting>=<value>, for ${fields}; e.g. with Azure DevOps or Bitbucket: cicd.registryHost=ghcr.io/acme)`;
}

/**
 * `--set`'s help. Its Python, Ruby and JavaScript examples name a runtime this release takes, and while the
 * release takes none (the language's release gate is empty) it says so instead of an example design
 * refuses.
 */
function setHelp(): string {
  const fields = PYTHON_SET_FIELDS.map((field) => `build.${field}`).join(", ");
  const [runtime] = ENABLED_PYTHON_RUNTIMES;
  const python =
    runtime === undefined
      ? `${fields}, once a Python runtime is available: this release takes none yet`
      : `${fields}; e.g. build.pythonRuntime=${runtime}`;
  const rubyFields = RUBY_SET_FIELDS.map((field) => `build.${field}`).join(", ");
  const [rubyRuntime] = ENABLED_RUBY_RUNTIMES;
  const ruby =
    rubyRuntime === undefined
      ? `${rubyFields}, once a Ruby runtime is available: this release takes none yet`
      : `${rubyFields}; e.g. build.rubyRuntime=${rubyRuntime}`;
  const jsFields = JS_SET_FIELDS.map((field) => `build.${field}`).join(", ");
  const [jsRuntime] = ENABLED_JS_RUNTIMES;
  const js =
    jsRuntime === undefined
      ? `${jsFields}, once a JavaScript runtime is available: this release takes none yet`
      : `${jsFields}; e.g. build.jsRuntime=${jsRuntime}`;
  const php = `${PHP_SET_FIELDS.map((field) => `build.${field}`).join(", ")}; e.g. build.phpRuntime=php-fpm`;
  return `Override a setting; repeatable: a PHP app's build (build.<setting>=<value>, for ${php}), a Python app's build (build.<setting>=<value>, for ${python}), a Ruby app's build (build.<setting>=<value>, for ${ruby}), a JavaScript app's build (build.<setting>=<value>, for ${js}), ${cicdSetHelp()} or a managed-cloud component (e.g. compute.service=ec2-compose)`;
}

/**
 * `opscrew design`: prices 2–3 options on the provider chosen in the interview (live when its API
 * token is set, otherwise its dated static price table), lets the user pick one in the terminal (or
 * takes `--option <id>`; with no terminal, the option the plan records, or the recommendation when
 * it records none) and writes `opscrew/plan.yaml` (FR-107). For a
 * server the user already owns it first connects (the host key confirmed in the terminal, or
 * `--host-key`, and pinned) and inspects the server read-only, then offers it as the one option,
 * without a price (FR-913). `--env` designs another environment again, from its own answers over
 * prod's. A service placed on an extra server of the user's that this computer has no login for
 * asks for that server's address and SSH login once in a terminal (feature 018).
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("design")
    .description("Design the production architecture and estimate its monthly cost")
    .option("--option <id>", "Choose this option without asking (ids are listed by the command)")
    .option(
      "--set <override>",
      setHelp(),
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option("--encrypt-data", "Encrypt the app's data at rest on the server for this environment")
    .option("--no-encrypt-data", "Do not encrypt the app's data at rest for this environment");
  addEnvOption(command);
  addHostKeyOption(command).action(async (flags: DesignFlags) => {
    checkApproveFlags("design", flags);
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "design", { allowNew: true });
    const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
    const optionId = flags.option?.trim() || undefined;
    const interactive = optionId === undefined && ctx.isInteractive;

    const requirements: Requirements | undefined = await readEnvironmentRequirements(
      deps.paths,
    ).catch(() => undefined);
    const budget: Money | undefined = interactive ? requirements?.budgetMonthly : undefined;
    let ownServer: OwnServerDesignInput | undefined;
    if (await designInspectsServer(deps.paths, requirements?.provider)) {
      const hostKey = flags.hostKey?.trim();
      const own = servicesOf(ctx).provision?.own;
      ownServer = await inspectOwnServerForDesign(deps, {
        ...(hostKey === undefined ? {} : { hostKey }),
        ...(own === undefined ? {} : { services: own }),
        ...(flags.encryptData === undefined ? {} : { encryptData: flags.encryptData }),
      });
    }
    const prompts = promptsOf(ctx);
    const extraServers = servicesOf(ctx).provision?.own;
    const kubernetes = servicesOf(ctx).provision?.kubernetes;
    const setFlags = flags.set?.map((s) => s.trim()).filter((s) => s.length > 0);
    const result = await runDesign(deps, {
      ...(optionId === undefined ? {} : { optionId }),
      reuseRecorded: true,
      ...(setFlags !== undefined && setFlags.length > 0 ? { setFlags } : {}),
      ...(flags.encryptData === undefined ? {} : { encryptData: flags.encryptData }),
      ...(ownServer === undefined ? {} : { ownServer }),
      ...(kubernetes === undefined ? {} : { kubernetes }),
      // An extra server of the user's that this computer has no login for: asked once.
      ...(ctx.isInteractive
        ? {
            askServerLogin: (_server, questions) =>
              askQuestions(questions, {
                prompts,
                cancel: { what: "the design", rerun: `opscrew design${flag}` },
              }),
          }
        : {}),
      ...(extraServers === undefined ? {} : { extraServers }),
      ...(interactive
        ? {
            choose: (options, currentId) =>
              chooseOption(options, {
                prompts,
                write: ctx.stdout,
                ...(currentId === undefined ? {} : { currentId }),
                ...(budget === undefined ? {} : { budget }),
              }),
          }
        : {}),
    });

    if (optionId === undefined && !interactive) {
      const nextFlag = await commandFlags(ctx.cwd, name, app);
      const others = result.options.filter((option) => option.id !== result.chosen.id);
      ctx.stdout(
        `\n${result.keptRecorded ? "Kept the recorded option" : "Chose the recommended option"}, ${result.chosen.id}.${
          others.length > 0
            ? ` To plan another one, run \`opscrew design${nextFlag} --option <id>\` with one of: ${others.map((o) => o.id).join(", ")}.`
            : ""
        }\n`,
      );
    }
    // runDesign itself prints the next step (`opscrew adapt`).
  });
}
