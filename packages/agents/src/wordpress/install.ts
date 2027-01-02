/**
 * Feature 083 (T8312): `opscrew wordpress install`, the one way to finish a WordPress site's
 * install on OpsCrew's PHP-FPM image, whose nginx refuses `install.php` so nobody on the web can
 * claim a new site first.
 *
 * It runs WordPress's own installer through PHP's command line in the app's running container on
 * the app's server, through the host adapter (`installWordPress` of `@opscrew/connector-ssh-host`),
 * under a single-use approval bound to the SHA-256 hash of what it does (`remote-exec`, as
 * `opscrew start`, `stop` and `restart` are): the app, the environment, the exact container and its
 * image, WordPress's folder, the site's title and its admin. The admin's password is new and
 * random, kept with OpsCrew's generated values on this computer before the install, reaches the
 * container only on standard input, and is handed back once for the caller to show. A site
 * WordPress already calls installed is reported, never installed again.
 */
import { posix } from "node:path";
import {
  type AppControlContainer,
  installWordPress as installOnServer,
  readAppControl,
  readWordPressInstall,
  type WordPressInstallParams,
  WordPressInstallParamsSchema,
  WordPressOutcomeUnknownError,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, errorText, OpsCrewError, parseHold, sha256Hex } from "@opscrew/core";
import { phpWordPressImage, phpWordPressSiteUrlPath } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  onOneServer,
  readArtifact,
  releasedByUser,
} from "@opscrew/plan-schema";
import { phpRuntimeSignals } from "../analyze/php";
import type { PhaseDeps } from "../context";
import { phpFrameworkOf } from "../design/php-runtime";
import { NOTHING_CHANGED } from "../promote/shared";
import type { ProvisionServices } from "../provision/types";
import {
  changeGenerated,
  GeneratedValuesSchema,
  generatedValuesFile,
  registerAppSecrets,
} from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import { holdWords } from "../shared/hold-unit";
import { randomPassword } from "../shared/ssh-keys";
import { requireNoDeployAtWork } from "../snapshot/deploy-at-work";
import {
  requireNoDeployOrMove,
  type SnapshotRun,
  snapshotRun,
  unseenDeployLines,
} from "../snapshot/run";
import type { SnapshotServices } from "../snapshot/types";
import { serverShell } from "../status/servers";

/** Injectable services for {@link installWordPress}. */
export interface WordPressServices {
  /** The app's server's shell, given its address (default: ssh with OpsCrew's login). */
  remote?: ProvisionServices["remote"];
  /** The deploy workflow's runs, for the running-deploy check (default: the user's token). */
  github?: SnapshotServices["github"];
  /** The admin's new password (default: 32 random letters and digits). */
  password?: () => string;
}

/** {@link installWordPress}'s options: the site's title and its first admin. */
export interface WordPressInstallOptions {
  /** The site's title (default: the app's name). */
  title?: string;
  /** The admin's user name. */
  user: string;
  /** The admin's email address. */
  email: string;
  services?: WordPressServices;
}

/** {@link installWordPress}'s result. */
export type WordPressInstallResult =
  | {
      installed: true;
      user: string;
      /** The admin's password: show it once, unredacted, and nowhere else. */
      password: string;
      /** Where the admin signs in, from the site's address: `/wp-login.php`, Bedrock's `/wp/wp-login.php`. */
      loginPath: string;
      /** The site's address when the plan has a domain. */
      siteUrl?: string;
      /** The file on this computer that keeps the password (`wordpressAdmin`), 0600. */
      keptIn: string;
      planHash: string;
    }
  | { installed: false; summary: string };

/** Where WordPress is in the app's container, and where its admin signs in. */
interface WordPressPlace {
  /** `wp-load.php` in the container: `/app`, then WordPress's own folder. */
  load: string;
  /** WordPress's folder under the site's address: `""`, Bedrock's `/wp`, `/wordpress`. */
  path: string;
  loginPath: string;
}

/** {@link wordPressHash}'s input: everything the install does, the password left out. */
export interface WordPressHashInput {
  app: string;
  environment: string;
  container: Pick<AppControlContainer, "id" | "image">;
  load: string;
  path: string;
  title: string;
  user: string;
  email: string;
}

/** The SHA-256 hash the install's approval is bound to. */
export function wordPressHash(input: WordPressHashInput): string {
  return sha256Hex(
    canonicalJson({
      action: "wordpress-install",
      app: input.app,
      environment: input.environment,
      server: APP_SERVER,
      container: { id: input.container.id, image: input.container.image },
      load: input.load,
      path: input.path,
      title: input.title,
      user: input.user,
      email: input.email,
    }),
  );
}

/**
 * The plan's refusal of the install, or nothing: the app must run on a server and be built from
 * OpsCrew's PHP-FPM image, whose nginx refuses `install.php`.
 */
function targetRefusal(plan: DeployPlan): OpsCrewError | undefined {
  if (!onOneServer(plan.target.provider)) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `\`opscrew wordpress install\` installs WordPress on a server, and this environment runs on ${plan.target.provider}. ${NOTHING_CHANGED}`,
      { hint: "Run it for an environment on a server OpsCrew created or one of your own." },
    );
  }
  const build = plan.app.build;
  if (
    build?.builder !== "generated-dockerfile" ||
    build.runtime.language !== "php" ||
    build.phpRuntime !== "php-fpm"
  ) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `\`opscrew wordpress install\` installs WordPress in OpsCrew's PHP-FPM image, and this environment's app isn't built with it. ${NOTHING_CHANGED}`,
      {
        hint: "Run `opscrew design --set build.phpRuntime=php-fpm`, `opscrew adapt` and a deploy first, or finish the install in your own image's way.",
      },
    );
  }
  return undefined;
}

/** WordPress's place in the app's container, from detection's WordPress site in the repository. */
async function wordPressPlace(deps: PhaseDeps, flags: string): Promise<WordPressPlace> {
  const { facts } = await readArtifact("architecture", deps.paths.files.architecture);
  const notWordPress = new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew's analysis found no WordPress site in this app. ${NOTHING_CHANGED}`,
    {
      hint: `If the app is a WordPress site, run \`opscrew analyze${flags}\` again, then this command.`,
    },
  );
  if (phpFrameworkOf(facts) !== "wordpress") throw notWordPress;
  const site = (await phpRuntimeSignals(deps.paths.root, facts.appDir)).wordpress;
  if (site === undefined) throw notWordPress;
  let cron: string;
  try {
    cron = phpWordPressImage(site).cron.command;
  } catch (error) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${errorText(error)} ${NOTHING_CHANGED}`);
  }
  // WP-Cron's job runs `php <WordPress's folder>/wp-cron.php`; wp-load.php is beside it.
  const folder = posix.dirname(cron.replace(/^php /, ""));
  const path = phpWordPressSiteUrlPath(site) ?? "";
  return {
    load: posix.join("/app", folder, "wp-load.php"),
    path,
    loginPath: `${path}/wp-login.php`,
  };
}

/** The app's server's Docker shell, or a plain refusal when it can't be reached. */
async function appServer(run: SnapshotRun, services: WordPressServices): Promise<RemoteExec> {
  const { deps, plan } = run;
  try {
    const { docker } = await serverShell(
      deps,
      plan,
      APP_SERVER,
      services.remote === undefined ? {} : { remote: services.remote },
    );
    return docker;
  } catch (error) {
    if (error instanceof OpsCrewError) throw error;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        `Could not reach the app's server: ${errorText(error)}. ${NOTHING_CHANGED}`,
      ),
    );
  }
}

/** The app's running `app` container on its server, after the checks `opscrew start` makes. */
async function runningApp(run: SnapshotRun, docker: RemoteExec): Promise<AppControlContainer> {
  const { plan, flags } = run;
  const facts = await readAppControl(docker, plan.app.name, { serverName: APP_SERVER });
  if (facts.locked) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A deploy or OpsCrew's controller is changing the app right now. ${NOTHING_CHANGED}`,
      { hint: "Wait for it to finish, then try again." },
    );
  }
  if (facts.held !== undefined) {
    const { who, end } = await holdWords(run.deps, parseHold(facts.held), flags);
    throw new OpsCrewError("PHASE_PRECONDITION", `${who} holds the app. ${NOTHING_CHANGED}`, {
      hint: end,
    });
  }
  const running = facts.containers.filter((c) => c.service === "app" && c.state === "running");
  const [container] = running;
  if (container === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app isn't running on its server, so WordPress's installer has nowhere to run. ${NOTHING_CHANGED}`,
      {
        hint: `Deploy it (${releasedByUser(plan) ? `\`opscrew release${flags}\`` : `push a commit, or \`opscrew provision${flags}\``}) or start it (\`opscrew start${flags}\`), then try again.`,
      },
    );
  }
  if (running.length > 1) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app has ${running.length} running copies on its server (a canary release?), so OpsCrew can't tell which one to install WordPress in. ${NOTHING_CHANGED}`,
      { hint: "Finish or abort the release first (`opscrew canary`), then try again." },
    );
  }
  return container;
}

/** The admin this computer keeps, as {@link GeneratedValuesSchema}'s `wordpressAdmin`. */
type KeptAdmin = { user: string; password: string; pending?: true };

async function keptAdmin(deps: PhaseDeps): Promise<KeptAdmin | undefined> {
  return (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema))?.wordpressAdmin;
}

/** Keeps the admin in the generated values (0600), or removes it (`undefined`). */
function keepAdmin(deps: PhaseDeps, admin: KeptAdmin | undefined) {
  return changeGenerated(deps, (values) => {
    const { wordpressAdmin: _, ...rest } = values;
    return admin === undefined ? rest : { ...rest, wordpressAdmin: admin };
  });
}

/** What a kept admin is, for a message that can't show the password: its user and its file. */
function keptNote(deps: PhaseDeps, kept: KeptAdmin | undefined): string {
  if (kept === undefined) return "";
  const where = `as wordpressAdmin in ${generatedValuesFile(deps)}`;
  return kept.pending === true
    ? ` OpsCrew keeps a password for the admin ${kept.user} from a run that may not have finished, ${where}; it works only if that run finished the install.`
    : ` OpsCrew keeps the password of the admin ${kept.user} it made, ${where}.`;
}

/**
 * Installs WordPress in the environment's app on its server (`opscrew wordpress install`), once
 * the user approves the plan: see this module's comment.
 * @throws OpsCrewError `INVALID_INPUT` for a title, user name or email WordPress can't take,
 * `PHASE_PRECONDITION` when the environment isn't a WordPress site on OpsCrew's PHP-FPM image on a
 * server, or the app isn't running, `APPROVAL_REFUSED` when the user says no, and the host
 * adapter's errors.
 */
export async function installWordPress(
  deps: PhaseDeps,
  options: WordPressInstallOptions,
): Promise<WordPressInstallResult> {
  const services = options.services ?? {};
  const run = await snapshotRun(deps, {
    ...(services.github === undefined ? {} : { github: services.github }),
    ...(services.remote === undefined ? {} : { remote: services.remote }),
  });
  const { plan, environment, flags } = run;
  const refused = targetRefusal(plan);
  if (refused !== undefined) throw refused;
  const title = (options.title ?? plan.app.name).trim();
  const user = options.user.trim();
  const email = options.email.trim();
  const checked = WordPressInstallParamsSchema.pick({
    title: true,
    user: true,
    email: true,
  }).safeParse({
    title,
    user,
    email,
  });
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const flag = { title: "--title", user: "--admin-user", email: "--admin-email" }[
      String(issue?.path[0]) as "title" | "user" | "email"
    ];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${flag} ${issue?.message ?? "is not valid"}. ${NOTHING_CHANGED}`,
      {
        hint: `Change ${flag}, then run \`opscrew wordpress install${flags}\` again.`,
      },
    );
  }
  const place = await wordPressPlace(deps, flags);
  await requireNoDeployOrMove(run, "install WordPress");
  // Whatever the container prints may hold the app's values: mask them all before reading it.
  await registerAppSecrets(deps, plan);

  const docker = await appServer(run, services);
  const container = await runningApp(run, docker);
  const target = {
    app: plan.app.name,
    container: container.id,
    load: place.load,
    path: place.path,
  };
  const kept = await keptAdmin(deps);
  if ((await readWordPressInstall(docker, target, deps.redactor)) === "installed") {
    const summary = `WordPress is already installed in ${environment}. ${NOTHING_CHANGED}${keptNote(deps, kept)}`;
    deps.reporter.info(summary);
    return { installed: false, summary };
  }

  const command = `opscrew wordpress install${flags}`;
  await requireNoDeployAtWork(run, [APP_SERVER], command);

  // A password from an install that never said it finished, for the same admin, else a new one.
  const reused = kept?.pending === true && kept.user === user;
  const password = reused ? kept.password : (services.password ?? (() => randomPassword(32)))();
  deps.redactor.addLiteral(password, "wordpress-admin-password");
  const planHash = wordPressHash({
    app: plan.app.name,
    environment,
    container,
    load: place.load,
    path: place.path,
    title,
    user,
    email,
  });
  const site = plan.dns.domain === undefined ? "the site's address" : `https://${plan.dns.domain}`;
  const audit = (action: string, decision: "ask" | "deny" | "approved", more = "") =>
    deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action,
      target: APP_SERVER,
      decision,
      detail: `env ${environment}; admin ${user}; plan ${planHash}${more}`,
    });
  await audit("plan wordpress install", "ask");
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Install WordPress for ${plan.app.name} in ${environment}`,
    details: [
      "- Runs WordPress's own installer (wp_install) through PHP's command line in the app's running container on its server, never through the browser: OpsCrew's nginx refuses install.php.",
      `- Site: "${title}" at ${site}`,
      `- Admin: ${user} <${email}>, with ${reused ? "the random password an earlier unfinished run made" : "a new random password"} kept with OpsCrew's generated values on this computer and shown once after the install.`,
      "- Writes WordPress's tables and its first admin in the app's database; changes nothing else.",
      ...unseenDeployLines(run).map((line) => `- ${line}`),
      "- This approval works once: a deploy, start, stop or restart changes the container and invalidates this hash.",
      `Plan hash: ${planHash}`,
    ].join("\n"),
    planHash,
  });
  if (!approval.approved) {
    await audit("wordpress install refused", "deny");
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `WordPress was not installed${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew wordpress install${flags}\` again in a terminal and approve it.` },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);
  await requireNoDeployAtWork(run, [APP_SERVER], command, { last: true });

  // Kept before the install, so a site whose install finished never has a password nobody knows.
  await keepAdmin(deps, { user, password, pending: true });
  deps.reporter.step("Installing WordPress in the app's container");
  const params: WordPressInstallParams = { ...target, title, user, email, password };
  let state: "done" | "installed";
  try {
    state = await installOnServer(docker, params, deps.redactor);
  } catch (error) {
    await audit("install wordpress", "approved", "; failed");
    // A timeout or a dropped connection stops ssh, not PHP: the install may still finish. The
    // failures that stop before the installer runs say so, and need no such line.
    const unsure =
      error instanceof WordPressOutcomeUnknownError || !(error instanceof OpsCrewError);
    const anyway = unsure
      ? `If the install finished anyway, the admin is ${user}, with the password kept as wordpressAdmin in ${generatedValuesFile(deps)}.`
      : undefined;
    const own = error instanceof OpsCrewError ? error.hint : undefined;
    const hint = [own, anyway].filter((part) => part !== undefined).join(" ") || undefined;
    const message = error instanceof OpsCrewError ? error.message : errorText(error);
    throw new OpsCrewError(
      error instanceof OpsCrewError ? error.code : "COMMAND_FAILED",
      deps.redactor.redact(message),
      hint === undefined ? undefined : { hint },
    );
  }
  if (state === "installed") {
    // Installed by someone else since the check: a password made in this run was never used.
    if (!reused) await keepAdmin(deps, kept);
    await audit("install wordpress", "approved", "; already installed");
    const summary = `WordPress was installed in ${environment} in the meantime. ${NOTHING_CHANGED}`;
    deps.reporter.info(summary);
    return { installed: false, summary };
  }
  await keepAdmin(deps, { user, password });
  await audit("install wordpress", "approved", "; done");
  deps.reporter.success(`Installed WordPress in ${environment}.`);
  return {
    installed: true,
    user,
    password,
    loginPath: place.loginPath,
    ...(plan.dns.domain === undefined ? {} : { siteUrl: `https://${plan.dns.domain}` }),
    keptIn: generatedValuesFile(deps),
    planHash,
  };
}
