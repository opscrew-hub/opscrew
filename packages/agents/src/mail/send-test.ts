/**
 * `opscrew mail test`: sends one email with a fixed subject and text through the app's own mail
 * settings, from a throwaway container on the app's network on its server, and says how far it
 * came. The settings come only from the app's env file there. What comes back is a stage, whether
 * it worked and the mail server's three-digit code: never the login, an address or the server's
 * text. Nothing on the server changes, but an email goes out, so it needs an approval bound to a
 * hash that covers the address, the encryption and the variables.
 */
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isPlanHash, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { appDir, IMAGES, isOwnSwarmPlan, shellQuote } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  onOneServer,
  readArtifact,
  targetName,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { ProvisionServices } from "../provision/types";
import { requestApproval } from "../shared/approvals";
import { refuseMailServer } from "../shared/mail-server";
import { hostView, isCloudHost } from "../shared/managed-cloud";
import { requireNoRetarget } from "../snapshot/run";
import { serverShell } from "../status/servers";
import {
  MAIL_ADDRESS,
  MAIL_SETTINGS,
  MAIL_TEST_LIMIT_MS,
  MAIL_TEST_STAGES,
  type MailSetting,
  type MailTls,
  mailSettingVariable,
  mailTestScript,
} from "./smtp-script";

/** The app's variables that hold its mail settings; without a login neither of the last two. */
export type MailVariables = Record<"host" | "port" | "from", string> &
  Partial<Record<"username" | "password", string>>;

/** What a mail test found: all that is said of it. */
export interface MailTestResult {
  /** How far it came; `send` with `ok` means the mail server took the message. */
  stage: (typeof MAIL_TEST_STAGES)[number];
  ok: boolean;
  /** The mail server's three-digit answer, when it gave one. */
  code?: number;
}

export interface MailTestOptions {
  to: string;
  tls: MailTls;
  variables: MailVariables;
  /** The hashes `--approve` names, in a script. */
  approved?: readonly string[];
  services?: Pick<ProvisionServices, "remote">;
}

const NOTHING_SENT = "Nothing was sent.";
const TITLE = "Send one test email from ";

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const invalid = (message: string, hint: string) =>
  new OpsCrewError("INVALID_INPUT", `${message} ${NOTHING_SENT}`, { hint });

const VARS_EXAMPLE =
  "--vars host=SMTP_HOST,port=SMTP_PORT,from=MAIL_FROM,username=SMTP_USER,password=SMTP_PASS";

/**
 * `--vars`: the app's variable for each mail setting, `host=SMTP_HOST,port=…`.
 * @throws OpsCrewError `INVALID_INPUT` for an unknown or missing setting or a name that isn't one.
 */
export function parseMailVariables(text: string): MailVariables {
  const hint = `Name the app's own variables, not their values, for example \`${VARS_EXAMPLE}\`. For a mail server without a login, leave username and password out.`;
  const found = new Map<string, string>();
  for (const part of text.split(",")) {
    const [setting = "", name = "", ...rest] = part.trim().split("=");
    if (!(MAIL_SETTINGS as readonly string[]).includes(setting) || found.has(setting)) {
      throw invalid(`--vars takes each of ${listText([...MAIL_SETTINGS])} once.`, hint);
    }
    // The text isn't repeated: it may be a value given by mistake.
    if (rest.length > 0 || !VARIABLE.test(name)) {
      throw invalid(`--vars has no variable's name for ${setting}.`, hint);
    }
    found.set(setting, name);
  }
  const missing = ["host", "port", "from"].filter((setting) => !found.has(setting));
  if (missing.length > 0) throw invalid(`--vars doesn't say ${listText(missing)}.`, hint);
  if (found.has("username") !== found.has("password")) {
    throw invalid("--vars needs both username and password, or neither.", hint);
  }
  return Object.fromEntries(found) as MailVariables;
}

/** Stops for an app whose env file isn't on a server OpsCrew reaches. */
function requireServer(plan: DeployPlan): void {
  refuseMailServer(
    plan,
    "opscrew mail test",
    "it runs no app with mail settings of its own",
    "Send a message from mailcow's webmail instead.",
  );
  if ((onOneServer(plan.target.provider) && !isOwnSwarmPlan(plan)) || isCloudHost(plan)) return;
  const place = isOwnSwarmPlan(plan) ? "a Docker Swarm" : targetName(plan.target.provider);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `\`opscrew mail test\` works for an app on a server, one OpsCrew created or your own, and ${plan.app.name} is on ${place}. ${NOTHING_SENT}`,
    { hint: "Have the app send a message itself, and read its logs for the mail server's answer." },
  );
}

const NO_ENV_FILE = 41;
const NO_NETWORK = 42;
const NO_IMAGE = 43;
const UNREADABLE = 44;

/**
 * The command on the server: it reads only the named variables from the app's env file, gives them
 * to the container through the environment and runs the program from standard input there. The
 * container is read-only, without capabilities and gone when it ends; its image goes too when it
 * wasn't there before.
 */
export function mailTestCommand(plan: DeployPlan, variables: MailVariables): string {
  const folder = shellQuote(appDir(plan));
  const image = shellQuote(IMAGES.nodeAlpine.ref);
  const network = shellQuote(`${plan.app.name}_internal`);
  const given = MAIL_SETTINGS.flatMap((setting: MailSetting) => {
    const name = variables[setting];
    return name === undefined ? [] : [{ variable: mailSettingVariable(setting), name }];
  });
  return [
    // The folder is the deploy user's: a login that is only in the docker group sees it, no more.
    `cd ${folder} 2>/dev/null || { [ ! -d ${folder} ] || exit ${UNREADABLE}; exit ${NO_ENV_FILE}; }`,
    `[ -e app.env ] || exit ${NO_ENV_FILE}`,
    `[ -r app.env ] || exit ${UNREADABLE}`,
    `docker network inspect ${network} >/dev/null 2>&1 </dev/null || exit ${NO_NETWORK}`,
    `value() { awk -v k="$1" '{ i = index($0, "="); if (i > 1 && substr($0, 1, i - 1) == k) v = substr($0, i + 1) } END { print v }' app.env; }`,
    ...given.map(({ variable, name }) => `export ${variable}="$(value ${name})"`),
    "brought=",
    `docker image inspect ${image} >/dev/null 2>&1 </dev/null || { brought=1; docker pull -q ${image} >/dev/null 2>&1 </dev/null || exit ${NO_IMAGE}; }`,
    [
      "docker run --rm -i --pull never --log-driver none",
      `--network ${network} --read-only --cap-drop ALL --security-opt no-new-privileges`,
      "--user 65534:65534 --pids-limit 64 --memory 64m",
      ...given.map(({ variable }) => `-e ${variable}`),
      `--entrypoint node ${image} - 2>/dev/null`,
    ].join(" "),
    "status=$?",
    `[ -z "$brought" ] || docker image rm ${image} >/dev/null 2>&1 </dev/null`,
    'exit "$status"',
  ].join("\n");
}

const AnswerSchema = z.union([
  z.strictObject({
    stage: z.enum(MAIL_TEST_STAGES),
    ok: z.boolean(),
    code: z.number().int().min(100).max(999).optional(),
  }),
  z.strictObject({ settings: z.array(z.enum(MAIL_SETTINGS)).min(1) }),
]);

const stopped = (message: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING_SENT}`, { hint });

/** Runs the test on `docker` and reads its answer; what else it printed is never repeated. */
async function runOnServer(
  docker: RemoteExec,
  plan: DeployPlan,
  options: MailTestOptions,
  flags: string,
): Promise<MailTestResult> {
  const { to, tls, variables } = options;
  const result = await docker.run(mailTestCommand(plan, variables), {
    input: mailTestScript({ to, tls, login: variables.username !== undefined }),
    // Beside the test itself: the image's download.
    timeoutMs: MAIL_TEST_LIMIT_MS + 180_000,
  });
  const deployFirst = `Run \`opscrew status${flags}\`; if the app isn't deployed yet, deploy it first.`;
  if (result.exitCode === NO_ENV_FILE) {
    throw stopped("The app's env file isn't on its server.", deployFirst);
  }
  if (result.exitCode === UNREADABLE) {
    throw stopped(
      "OpsCrew's login on the app's server can't read the app's env file, which is there: only root and the deploy user can.",
      "Give that login passwordless sudo, or connect as root, as docs/guide/own-server.md says.",
    );
  }
  if (result.exitCode === NO_NETWORK) {
    throw stopped("The app's network isn't on its server.", deployFirst);
  }
  if (result.exitCode === NO_IMAGE) {
    throw stopped(
      "The server could not download the image the test runs in.",
      "Check that the server reaches Docker Hub, then try again.",
    );
  }
  let answer: z.output<typeof AnswerSchema> | undefined;
  try {
    answer = AnswerSchema.parse(JSON.parse(result.stdout.trim()));
  } catch {
    answer = undefined;
  }
  if (result.exitCode !== 0 || answer === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The mail test ended without an answer (exit code ${result.exitCode}), so OpsCrew can't say whether an email was sent.`,
      { hint: `Check with \`opscrew status${flags}\` that the server is well, then try again.` },
    );
  }
  if ("settings" in answer) {
    const names = answer.settings.map((setting) => variables[setting] ?? setting);
    throw stopped(
      `${listText(names)} in the app's env file ${names.length === 1 ? "is" : "are"} empty or can't be used.`,
      `Set ${names.length === 1 ? "it" : "them"} with \`opscrew values set${flags}\` and deploy, or name other variables with --vars.`,
    );
  }
  return answer.code === undefined ? { stage: answer.stage, ok: answer.ok } : answer;
}

/**
 * Sends the test email after its approval.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a target without a server, or settings that aren't
 * there; `PLAN_HASH_MISMATCH` when `approved` doesn't name this test's hash.
 */
export async function sendMailTest(
  deps: PhaseDeps,
  options: MailTestOptions,
): Promise<MailTestResult> {
  const { to, tls, variables, approved = [], services = {} } = options;
  if (!MAIL_ADDRESS.test(to)) {
    throw invalid("--to is not an email address OpsCrew can send to.", "Give one plain address.");
  }
  deps.redactor.addLiteral(to, "address");
  let plan = await readArtifact("plan", deps.paths.files.plan);
  requireServer(plan);
  requireNoRetarget({ plan }, "send a test email");
  if (isCloudHost(plan)) plan = await hostView(deps, plan);
  const { environment } = deps.paths;
  const flags = await commandFlags(deps.paths.root, environment, deps.paths.app);
  const hash = sha256Hex(
    canonicalJson({
      action: "mail-test",
      app: plan.app.name,
      environment,
      provider: plan.target.provider,
      to,
      tls,
      variables,
      image: IMAGES.nodeAlpine.ref,
    }),
  );
  if (approved.length > 0 && !approved.some((one) => one.toLowerCase() === hash)) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `--approve names another test than this one: another address, encryption or variable, or another OpsCrew version. ${NOTHING_SENT}`,
      { hint: "Run the same command with --plan-only instead of --approve for this test's hash." },
    );
  }
  const names = MAIL_SETTINGS.flatMap((setting) => variables[setting] ?? []);
  await requestApproval(deps, {
    title: `${TITLE}${plan.app.name} in ${environment}`,
    details: [
      `One container on the app's server, in the app's network, reads ${listText(names)} from the app's env file and sends one email with a fixed subject and text to the address given with --to. OpsCrew doesn't repeat that address or record it; the hash covers it.`,
      tls === "implicit"
        ? "The connection is encrypted from the start (TLS), or nothing is sent."
        : "The connection is encrypted with STARTTLS before the login, or nothing is sent.",
      `The container ends within ${MAIL_TEST_LIMIT_MS / 1000} seconds and is removed. Nothing on the server changes.`,
      `Plan hash: ${hash}`,
    ].join("\n"),
    hash,
    refused: {
      plan: "test email",
      unchanged: NOTHING_SENT,
      again: `opscrew mail test${flags} …`,
    },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);

  let outcome = "no answer";
  try {
    const { docker } = await serverShell(deps, plan, APP_SERVER, services);
    const result = await runOnServer(docker, plan, options, flags);
    outcome = `stage ${result.stage}; ${result.ok ? "ok" : "failed"}${result.code === undefined ? "" : `; code ${result.code}`}`;
    return result;
  } finally {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "send a test email",
      target: APP_SERVER,
      decision: "approved",
      detail: `env ${environment}; ${tls}; ${outcome}; plan ${hash}`,
    });
  }
}

/**
 * True for the approval of a test email: `--approve <hash>` grants it in a script, and any other
 * `remote-exec` request, one that deletes something or one that needs a typed name stays with its
 * own rule.
 */
export function isMailTestRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(TITLE) &&
    isPlanHash(request.planHash) &&
    request.details.endsWith(`\nPlan hash: ${request.planHash}`) &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** What a result means, in words. */
export function mailTestText({ stage, ok, code }: MailTestResult): string {
  const answered = code === undefined ? "" : ` (code ${code})`;
  if (ok) {
    return `The mail server took the test email${answered}. If it doesn't arrive, look in the spam folder first.`;
  }
  const why: Record<MailTestResult["stage"], string> = {
    dns: "the mail server's name has no address.",
    connect:
      code === undefined
        ? "the mail server doesn't answer at that port, or ended the connection. Many server providers block outgoing mail ports."
        : "the mail server turned the connection away.",
    tls: "there is no safe connection: no TLS there, or a certificate that isn't valid for the server's name. Port 465 goes with --tls implicit, 587 with --tls starttls.",
    auth:
      code === undefined
        ? "the mail server offers no login OpsCrew knows (PLAIN or LOGIN), or went away."
        : "the mail server refused the login.",
    send:
      code === undefined
        ? "the mail server didn't answer whether it took the message, so it may have been delivered."
        : "the mail server didn't take the message. It may not let this app send from that sender.",
  };
  return `The test stopped at ${stage}${answered}: ${why[stage]}`;
}
