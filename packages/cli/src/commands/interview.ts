import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  type AdvancedConfirmQuestion,
  BENCHMARK_ID,
  BENCHMARK_INTERNET_ID,
  BENCHMARK_QUESTIONS,
  componentAnswerLines,
  type InterviewAnswers,
  managedCloudName,
  type PhaseDeps,
  providerProfile,
  repositoryPrivate,
  runInterview,
} from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import {
  DeployProviderSchema,
  isServerlessProvider,
  type Requirements,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { type Command, Option } from "commander";
import { parse } from "yaml";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { addAppOption, chooseApp } from "../ui/app";
import { printNextSteps } from "../ui/output";
import {
  checkPortainerCert,
  PORTAINER_CERT_DESCRIPTION,
  portainerInterviewOptions,
} from "../ui/portainer";
import { askQuestions } from "../ui/questions";
import { measureAfterInterview } from "./benchmark";

interface InterviewFlags {
  /** `--app <key>`: the repository's app. */
  app?: string;
  answers?: string;
  /** `--advanced`: ask every target-relevant question instead of pre-selecting defaults. */
  advanced?: boolean;
  /** `--portainer-cert SHA256:…`: Portainer's certificate fingerprint, trusted without a prompt. */
  portainerCert?: string;
  /** `--target <provider>`: where the app runs, the answer to the provider question. */
  target?: string;
}

/**
 * Reads an answers file (YAML or JSON, keyed by question id; a previous `requirements.yaml` works
 * too). Throws a user-facing error when it cannot be read or is not a mapping.
 */
export async function readAnswersFile(file: string): Promise<InterviewAnswers> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new OpsCrewError("INVALID_INPUT", `Could not read the answers file ${file}.`, {
      hint: "Check the path passed to --answers.",
    });
  }
  let value: unknown;
  try {
    value = parse(text);
  } catch {
    throw new OpsCrewError("INVALID_INPUT", `The answers file ${file} is not valid YAML or JSON.`, {
      hint: "Write one answer per line, for example `expectedMonthlyUsers: <1k`.",
    });
  }
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The answers file ${file} must map question names to answers.`,
      { hint: "Write one answer per line, for example `region: eu-central`." },
    );
  }
  return value as InterviewAnswers;
}

function describe(requirements: Requirements): string[] {
  const budget = requirements.budgetMonthly;
  const cloud = managedCloudName(requirements.provider);
  return [
    ...(cloud === undefined ? [] : [`Runs on: ${cloud}`]),
    ...(requirements.provider === "own"
      ? ["Server: a server you already have (how to reach it is saved on this computer only)"]
      : []),
    ...(requirements.provider === "portainer"
      ? [
          "Runs in: your existing Portainer (its address and environment are saved on this computer only; the token stays in PORTAINER_API_KEY)",
        ]
      : []),
    ...(requirements.provider === "kubernetes"
      ? [
          "Runs in: your Kubernetes cluster (the context's name is saved on this computer only; its login stays in your kubeconfig or the OPSCREW_K8S_* variables)",
        ]
      : []),
    ...(isServerlessProvider(requirements.provider)
      ? [`Runs on: ${providerProfile(requirements.provider).displayName}`]
      : []),
    ...(requirements.provider === "hosting"
      ? [
          "Runs on: your hosting account (how to reach it is saved on this computer only; the token or key stays in its variable)",
        ]
      : []),
    `Monthly users: ${requirements.expectedMonthlyUsers}`,
    ...(budget.amount === 0 ? [] : [`Budget: ${budget.amount} ${budget.currency} per month`]),
    ...(requirements.region === undefined ? [] : [`Region: ${requirements.region}`]),
    `Uptime: ${requirements.uptime}`,
    `Data criticality: ${requirements.dataCriticality}`,
    ...(requirements.encryptData === true ? ["Data encryption: yes (at rest on the server)"] : []),
    `Domain: ${requirements.domain ?? "none yet"}${requirements.domain === undefined ? "" : ` (DNS: ${requirements.dnsProvider})`}`,
    ...componentAnswerLines(requirements),
  ];
}

/** Whether `opscrew benchmark` would measure the server the user just gave, not an older plan's. */
async function isOwnServer(deps: PhaseDeps, requirements: Requirements): Promise<boolean> {
  if (requirements.provider !== "own") return false;
  const plan = await readOptionalArtifact("plan", deps.paths.files.plan);
  return plan === undefined || plan.target.provider === "own";
}

/** The next step after the interview, by where the app runs; `flag` is the app's `--app`. */
function nextStep(requirements: Requirements, flag: string): string {
  const design = `\`opscrew design${flag}\``;
  switch (requirements.provider) {
    case "own":
      return `run ${design} to check that your server fits the app (it connects to the server and asks you to confirm its host key the first time). \`opscrew benchmark${flag}\` measures what the server can do, before or after that.`;
    case "portainer":
      return `run ${design} to plan the app's stacks in your Portainer (there is no server price: you already run it).`;
    case "kubernetes":
      return `run ${design} to check the namespace and the login (it only reads the cluster) and plan the app there. There is no server price: you already run the cluster.`;
    case "cloudflare-workers":
      return `run ${design} to see Cloudflare's hosting with its price and limits. Before \`opscrew provision${flag}\`, create a second Cloudflare token holding only Account → Workers Scripts → Edit and set it as ${providerProfile("cloudflare-workers").deployTokenVar}: the deploy workflow uploads each version with it.`;
    case "github-pages":
      return `run ${design} to see GitHub Pages with its limits. It needs no deploy token (the workflow publishes with GitHub's own), but your GitHub token needs Pages and Administration, both Read and write, on the repository.`;
    case "hosting":
      return `run ${design} to check that your hosting account fits the app (its PHP, database and disk; there is no price: you already pay for the account).`;
    default: {
      const cloud = managedCloudName(requirements.provider);
      return cloud === undefined
        ? `run ${design} to compare server options and their monthly cost.`
        : `run ${design} to compare the options on ${cloud} and their monthly cost.`;
    }
  }
}

/** The answers file's keys for a server another of the user's OpsCrew apps runs on. */
const SHARES_HELP = [
  "",
  "A server another of your OpsCrew apps runs on (one OpsCrew created, or one of yours): with provider own,",
  "the answers file takes these keys instead of the server's address and login:",
  "  server.shares       that app's repository folder on this computer, where it was provisioned;",
  "                      without that folder, on a server OpsCrew created: the file",
  "                      `opscrew shares export` wrote in that app's project (outside this",
  "                      repository, never committed), or $OPSCREW_SHARED_SERVER to read the same",
  "                      facts from that variable (they name its app and environment: leave",
  "                      server.shares-app and server.shares-env out)",
  "  server.shares-app   its app's key, when that repository has several (. for its first app)",
  "  server.shares-env   its environment, when it has several (default prod)",
  "Run the interview again with server.shares when that folder moved or on another computer.",
].join("\n");

/**
 * `opscrew interview`: asks only the questions that cannot be inferred (previous answers
 * pre-filled) or takes them from `--answers <file>`, and writes `opscrew/requirements.yaml`
 * (FR-106). Without a terminal and without `--answers`, previous answers are reused. For an
 * existing Portainer (FR-1001) it asks for its address, shows its certificate's fingerprint and
 * asks the user to trust it (`--portainer-cert SHA256:…` in scripts; a changed certificate is
 * confirmed the same way), then lists its environments with `PORTAINER_API_KEY`. The signing
 * question says what signing makes public for the repository, as GitHub reports its visibility.
 * `--app` picks the repository's app; a further app's folder comes from its record.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("interview")
    .description("Ask a few questions about traffic, budget and your domain")
    .option("--answers <file>", "Read the answers from a YAML or JSON file instead of asking")
    .option(
      "--advanced",
      "Ask all questions, including backups, image signing, encryption and server details",
    )
    .option("--portainer-cert <fingerprint>", PORTAINER_CERT_DESCRIPTION)
    .addOption(
      new Option(
        "--target <provider>",
        "Where the app runs, answering that question up front: a cloud provider, AWS, Azure or Google Cloud (aws, azure, gcp), your own server, Portainer or Kubernetes cluster (own, portainer, kubernetes), a site with no server (cloudflare-workers, github-pages), or your hosting account (hosting, with OPSCREW_HOSTING_* or OPSCREW_SFTP_* set)",
      ).choices(DeployProviderSchema.options),
    )
    .addHelpText("after", SHARES_HELP);
  addAppOption(command).action(async (flags: InterviewFlags) => {
    const certFingerprint = checkPortainerCert(flags.portainerCert);
    const app = await chooseApp(ctx, flags.app, "interview");
    const deps = createPhaseDeps(ctx, { ai: false, app: app.key });
    // `--target` answers the provider question, over an answers file's.
    const given: InterviewAnswers = flags.target === undefined ? {} : { provider: flags.target };
    let answers: InterviewAnswers | undefined;
    if (flags.answers !== undefined) {
      answers = { ...(await readAnswersFile(path.resolve(ctx.cwd, flags.answers))), ...given };
    }
    const prompts = promptsOf(ctx);
    const askFollowUps =
      answers === undefined && ctx.isInteractive
        ? (questions: Parameters<typeof askQuestions>[0]) => askQuestions(questions, { prompts })
        : undefined;
    // The interview's own questions leave out what `--target` answered; the follow-ups do not.
    const ask =
      askFollowUps === undefined
        ? undefined
        : async (questions: Parameters<typeof askQuestions>[0]) => {
            const remaining = questions.filter((question) => !(question.id in given));
            return {
              ...(remaining.length > 0 ? await askFollowUps(remaining) : {}),
              ...given,
            };
          };
    const confirmAdvanced =
      askFollowUps === undefined
        ? undefined
        : async (question: AdvancedConfirmQuestion) => {
            const answer = await askFollowUps([question]);
            return answer[question.id] === true;
          };
    if (answers === undefined && ask === undefined && flags.target !== undefined) answers = given;
    if (answers === undefined && ask === undefined) {
      ctx.reporter.info(
        "This terminal cannot ask questions, so OpsCrew uses your previous answers, if there are any. Pass --answers <file> to give new ones.",
      );
    }
    // The follow-ups for a server the user already has (address, SSH port, user, key, reachable),
    // an existing Portainer (address, environment, redeploy and web modes), a Kubernetes cluster
    // (context, namespace and how visitors reach the app) or a hosting account
    // (the hostname; an SFTP host's port, folder and PHP's path) are asked in the terminal too;
    // they are saved on this computer only, never in the repo.
    const isPrivate = await repositoryPrivate(deps);
    const kubeconfig = servicesOf(ctx).provision?.kubernetes?.config;
    const { requirements } = await runInterview(deps, {
      ...(kubeconfig === undefined ? {} : { kubeconfig }),
      ...(answers === undefined ? {} : { answers }),
      ...(flags.advanced === true ? { advanced: true } : {}),
      ...(isPrivate === undefined ? {} : { repositoryPrivate: isPrivate }),
      ...(ask === undefined || askFollowUps === undefined || confirmAdvanced === undefined
        ? {}
        : {
            ask,
            confirmAdvanced,
            askServer: askFollowUps,
            askPortainer: askFollowUps,
            askHosting: askFollowUps,
            askKubernetes: askFollowUps,
            askComponents: askFollowUps,
          }),
      portainer: portainerInterviewOptions(ctx, prompts, certFingerprint),
    });
    ctx.stdout(
      `\n${describe(requirements)
        .map((line) => `  ${line}`)
        .join("\n")}\n`,
    );
    if (askFollowUps !== undefined && (await isOwnServer(deps, requirements))) {
      const { [BENCHMARK_ID]: measure } = await askFollowUps([BENCHMARK_QUESTIONS.measure]);
      if (measure === true) {
        const { [BENCHMARK_INTERNET_ID]: internet } = await askFollowUps([
          BENCHMARK_QUESTIONS.internet,
        ]);
        await measureAfterInterview(ctx, deps, { internet: internet === true, flag: app.flag });
      }
    }
    printNextSteps(ctx, [nextStep(requirements, app.flag)]);
  });
}
