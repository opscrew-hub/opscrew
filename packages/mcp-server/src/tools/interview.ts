import type { McpServer } from "@modelcontextprotocol/server";
import {
  ADVANCED_QUESTION_IDS,
  appDetectOptions,
  asksDataCriticality,
  buildComponentQuestions,
  buildKubernetesQuestions,
  buildPortainerQuestions,
  buildQuestions,
  buildServerQuestions,
  CHECK_PORTAINER_CERTIFICATE,
  COPY_ORDER,
  type ConfirmPortainerCertificate,
  componentAnswerLines,
  createPortainerAccess,
  defaultAdvancedAnswers,
  ESSENTIAL_SERVER_IDS,
  encryptDataQuestion,
  HOSTING_FIELDS,
  hostedAdditions,
  hostingReach,
  inferredAnswers,
  kubernetesQuestionContext,
  managedCloudName,
  NEW_CERTIFICATE_WARNING,
  noWebCheckOf,
  type PhaseDeps,
  type PortainerAccess,
  PortainerCertificateError,
  type PortainerInterviewOptions,
  platformBesideGitHub,
  providerFromTokens,
  providerProfile,
  readDeclared,
  readServerAddresses,
  repositoryPrivate,
  requestedProvider,
  requireMailServerAvailable,
  resolveChosenProvider,
  runInterview,
  serverlessTargetsFor,
  skippedQuestionIdsForProvider,
  withDeclaredFacts,
  withPlanSettings,
} from "@opscrew/agents";
import {
  isUserFacingError,
  OpsCrewError,
  orText,
  type ProjectPaths,
  toPosixRelative,
} from "@opscrew/core";
import { detectProject, detectProjectDetails } from "@opscrew/detect";
import {
  appsOf,
  DeployProviderSchema,
  isServerlessProvider,
  onOneServer,
  type ProjectFacts,
  type Question,
  type QuestionId,
  type Requirements,
  readArtifact,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { bareAnswerNames } from "./answers";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { andApp, appInput, projectDirInput, runTool, toolApp, withHint } from "./shared";

/**
 * Facts from the app's `architecture.json` when it is valid, otherwise fresh detection (of the
 * folder `appDir`, a further app's record's, when given).
 */
async function loadFacts(
  paths: ProjectPaths,
  appDir: string | undefined,
): Promise<{ facts: ProjectFacts; source: "architecture" | "detected" }> {
  try {
    return {
      facts: (await readArtifact("architecture", paths.files.architecture)).facts,
      source: "architecture",
    };
  } catch {
    return {
      facts: await detectProject(paths.root, await appDetectOptions(paths, appDir)),
      source: "detected",
    };
  }
}

/**
 * Previous requirements when `opscrew/requirements.yaml` exists and is valid, with signing and
 * deploy tags as `opscrew/plan.yaml` sets them (as `opscrew interview` reads them).
 */
async function loadPrevious(paths: ProjectPaths): Promise<Requirements | undefined> {
  try {
    return await withPlanSettings(
      paths,
      await readArtifact("requirements", paths.files.requirements),
    );
  } catch {
    return undefined;
  }
}

function formatDefault(value: Question["default"]): string {
  if (value === undefined) return "";
  if (typeof value === "object" && !Array.isArray(value))
    return `${value.amount} ${value.currency}`;
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** A question to render: an interview question or a follow-up about the user's own server. */
type ShownQuestion = Omit<Question, "id"> & { id: string };

/** One question as plain text: prompt, help, choices and default. */
function renderQuestion(question: ShownQuestion, index: number): string {
  const lines = [`${index + 1}. ${question.prompt} (answer id: ${question.id})`];
  if (question.help) lines.push(`   ${question.help}`);
  const help = answerHelp(question.id);
  if (help !== undefined) lines.push(`   Answer: ${help}`);
  if (question.options && question.options.length > 0) {
    lines.push(
      `   Choices: ${question.options.map((o) => `${o.value} = ${o.label}${o.hint ? ` (${o.hint})` : ""}`).join("; ")}`,
    );
  }
  if (question.default !== undefined) lines.push(`   Default: ${formatDefault(question.default)}`);
  if (!question.required) lines.push("   Optional.");
  return lines.join("\n");
}

/** Loose value schema for one answer; `answersToRequirements` does the real validation. */
const AnswerValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.object({ amount: z.union([z.number(), z.string()]), currency: z.string().optional() }),
  z.null(),
]);

/** The storages a bucket can be in, as the answer's help quotes them: `"garage", … or "r2"`. */
const BUCKET_CHOICES = orText(
  [
    "garage",
    // Only those whose key the user makes: this text never named one OpsCrew orders.
    ...CLOUD_PROVIDERS.filter((p) => p.objectStorage?.key.made === "console").map(({ id }) => id),
    "r2",
  ].map((id) => `"${id}"`),
);

const ANSWER_HELP: Record<string, string> = {
  provider: `Where the app runs: ${CLOUD_PROVIDERS.map((p) => `"${p.id}" (${p.displayName}), `).join("")}"aws" (Amazon Web Services), "azure" (Microsoft Azure) and "gcp" (Google Cloud), whose own services run the app in the user's account there, "own" (a server the user already has; then also answer the server.* questions), "portainer" (a Portainer the user already runs; then also answer the portainer.* questions), "kubernetes" (a Kubernetes cluster the user already runs, with any database hosted elsewhere; then also answer the kubernetes.* questions), "localhost" (the user's computer, for an environment beside prod such as dev, through opscrew_env_add), and for a site that needs no server, only where the question offers them: "cloudflare-workers" (Cloudflare's hosting, static or server-rendered; uses a domain on Cloudflare or Cloudflare's *.workers.dev address when no domain is given) or "github-pages" (GitHub Pages, static only; needs the domain's DNS on Cloudflare). And "hosting" (a shared hosting account the user already pays for, with cPanel, Plesk or DirectAdmin, or reached over SFTP; offered only when the MCP server's environment or OpsCrew's credentials file (\`npx opscrew credentials set <NAME>\`) has OPSCREW_HOSTING_URL, OPSCREW_HOSTING_USER and OPSCREW_HOSTING_TOKEN, or OPSCREW_SFTP_HOST, OPSCREW_SFTP_USER and OPSCREW_SFTP_KEY; then also answer the hosting.* questions).`,
  expectedMonthlyUsers: "One of <1k, 1k-10k, 10k-100k, >100k.",
  budgetMonthly:
    'Monthly hosting budget, for example "10 EUR", "$20" or { amount: 10, currency: "EUR" }. Skipped for already-owned/unpriced targets ("own", "proxmox", "portainer", "kubernetes", "hosting", "localhost") and with server.shares: leave it out there.',
  region:
    'Where most users are, for example eu-central. Skipped for "own", "proxmox", "portainer", "kubernetes", "hosting", "localhost", and serverless targets ("cloudflare-workers", "github-pages"): leave it out there.',
  uptime: "Acceptable downtime (a choice value from the question).",
  dataCriticality: "How bad losing data would be (a choice value from the question).",
  domain: "Domain name, for example app.example.com.",
  dnsProvider:
    "DNS provider (a choice value from the question). Skip if the user leaves domain empty.",
  keepExternalServices: `Not answered as one value: answer each hosted service of componentQuestions as keepExternalServices.<kind>, true to keep it where it is hosted, false to let OpsCrew run one on the server. An unanswered hosted service is kept. keepExternalServices.s3: false lets OpsCrew create a bucket for the app's files; true keeps the storage the app uses now, and no bucket is planned; so does no answer, except on AWS and Google Cloud, where a new app that names no storage of its own gets a private bucket. With false on AWS or Google Cloud, a deployed app looks for its files in a new, empty bucket, and new copies of the version that runs may do so right after opscrew provision: tell the user to ${COPY_ORDER}.`,
  objectStorage: `Where OpsCrew creates the bucket when keepExternalServices.s3 is false: one of the choices of the objectStorage component question (${BUCKET_CHOICES}, as offered where the app runs). Without it, design picks the cheapest offer, but never Garage on a cloud server.`,
  workerCommands:
    "Not answered as one value: give each worker's command as workerCommands.<worker>, as componentQuestions lists them.",
  contactEmail: "Contact email for certificates and alerts.",
  notes: "Anything else the user wants to note.",
  signImages:
    "true to sign each image with keyless cosign (default false). Pass on the question's help first: for a private repository its name and workflow path appear in Sigstore's public log.",
  deployTags: 'Tag each healthy deploy: "off" (default), "tag" or "tag-and-release".',
};

/** The follow-ups for a server the user already has (`provider: own`); never a password. */
const SERVER_ANSWER_HELP: Record<string, string> = {
  "server.host":
    "Own server: its IP address or host name. Kept on the user's computer only; leave it out to keep the saved one.",
  "server.port":
    "Own server: the SSH port this computer and GitHub Actions connect to, usually 22 (the forwarded port when a router forwards one to the server).",
  "server.user": "Own server: the SSH user, root or a user with passwordless sudo.",
  "server.key":
    'Own server: the path to the private key file (for example ~/.ssh/id_ed25519), or "agent" for the SSH agent. Never the key itself, a password or a passphrase.',
  "server.home":
    "Own server: true when it is at the user's home, on their home internet connection (a mini PC or a Raspberry Pi behind their router): OpsCrew serves the site from the home's own address and keeps its DNS record current. Default: true for a private or local address. Then leave server.reachable out.",
  "server.reachable":
    "Own server, not at home: true when the internet reaches it directly; false behind a router or firewall that doesn't forward to it (then a Cloudflare Tunnel on the user's Cloudflare domain). Refused with server.home true.",
  "server.sshFrom":
    "Own server at home: the addresses and networks that may reach SSH, space-separated (IPv4 or IPv6, up to 32), for example 192.168.1.0/24 10.8.0.0/24. Default: the home network design finds, plus fe80::/10. It must include the address the user connects from (add a VPN's network); required when the server holds its public IPv4 itself.",
  "server.shares":
    "A server another of the user's OpsCrew apps runs on, one OpsCrew created for that app (with provider own): that app's repository folder on this computer, where it was provisioned; without that folder, the file `opscrew shares export` wrote in that app's project (outside this repository, never committed), or $OPSCREW_SHARED_SERVER to read the same facts from that variable (they name the app and its environment). Then leave the other server.* answers out, except with a folder server.shares-app and server.shares-env: the address and the login come from that app. Kept on the user's computer only. Saving it again replaces the folder (it moved, or this is another computer).",
  "server.shares-app":
    "With server.shares, when that repository has several apps: the key of the app whose server it is, as `opscrew app list` shows it there, or . for its first app (the default).",
  "server.shares-env":
    "With server.shares, when that app has several environments: the environment whose server it is (default prod).",
};

/** The follow-ups for a hosting account (`provider: hosting`); never a token, password or key. */
const HOSTING_ANSWER_HELP: Record<string, string> = {
  "hosting.hostname":
    "Hosting account: the hostname the app answers on, a new subdomain of one of the account's domains or a domain of the user's the account doesn't serve yet; OpsCrew never takes over a hostname that exists. Default: the domain answer. It becomes the domain.",
  "hosting.port": "SFTP host: the port it takes SFTP on, usually 22.",
  "hosting.hostKey":
    "SFTP host: the SHA-256 fingerprint of its SSH host key (SHA256:...) that the user read from their host (its panel or support). Only the user's own answer: never pass a fingerprint you read yourself.",
  "hosting.folder":
    "SFTP host: the folder OpsCrew deploys into, as SFTP shows it, outside the web root (default opscrew).",
  "hosting.phpPath":
    "SFTP host: that folder's full path as the host's PHP sees it, for example /home/user/opscrew (on a chrooted account it differs from what SFTP shows).",
};

/** The follow-ups for an existing Portainer (`provider: portainer`); never a token or password. */
const PORTAINER_ANSWER_HELP: Record<string, string> = {
  "portainer.url":
    "Existing Portainer: its HTTPS address, for example https://nas.local:9443 (plain http:// only for a Portainer on this computer). Kept on the user's computer only; leave it out to keep the saved one.",
  "portainer.environment":
    "Existing Portainer: the Docker environment to deploy to, by its name or id as Portainer lists it (OpsCrew names the environments it found when this is missing or wrong).",
  "portainer.redeploy":
    'Existing Portainer: how new versions reach it, "updater" (default: a small updater stack asks Portainer once a minute) or "cloudflare" (GitHub Actions calls Portainer through Cloudflare Access).',
  "portainer.web":
    'Existing Portainer: how visitors reach the app, "tunnel" (a Cloudflare Tunnel), "proxy" (the user\'s own reverse proxy on a host port) or "caddy" (Caddy on ports 80 and 443).',
  "portainer.port": "Existing Portainer with web 'proxy': the host port the app listens on.",
};

/** The follow-ups for the user's Kubernetes cluster (`provider: kubernetes`); never a credential. */
const KUBERNETES_ANSWER_HELP: Record<string, string> = {
  "kubernetes.context":
    "Kubernetes cluster: the kubeconfig context OpsCrew connects with, by its name (OpsCrew names those it found when this is missing or wrong). Leave it out when OPSCREW_K8S_SERVER, OPSCREW_K8S_CA_DATA and OPSCREW_K8S_TOKEN are set.",
  "kubernetes.namespace":
    "Kubernetes cluster: the one namespace the app gets. OpsCrew works only inside it; never one Argo CD or Flux manages.",
  "kubernetes.clusterKind":
    'Kubernetes cluster: what it runs on, "eks", "gke", "aks", "doks", "k3s" or "other" (default: read from the context).',
  "kubernetes.web":
    'Kubernetes cluster: how visitors reach the app, "ingress" (the cluster\'s own Ingress controller) or "tunnel" (a Cloudflare Tunnel OpsCrew creates in the user\'s account, for a cluster with no public address; needs a domain whose DNS is on Cloudflare).',
  "kubernetes.ingressClassName":
    "Kubernetes cluster with web 'ingress': the Ingress class, for example traefik (leave it out for the cluster's default).",
  "kubernetes.tlsSecretName":
    "Kubernetes cluster with web 'ingress': the TLS Secret in that namespace holding the domain's certificate, when one is there.",
};

/**
 * How to give one answer, by its answer id; shown with the questions so `tools/list` stays small
 * (issue #9). `runInterview` validates the answers.
 */
function answerHelp(id: string): string | undefined {
  return (
    ANSWER_HELP[id] ??
    SERVER_ANSWER_HELP[id] ??
    HOSTING_ANSWER_HELP[id] ??
    PORTAINER_ANSWER_HELP[id] ??
    KUBERNETES_ANSWER_HELP[id]
  );
}

/** The answers for a server OpsCrew created for another of the user's apps. */
const SHARES_ANSWER_IDS = ["server.shares", "server.shares-app", "server.shares-env"];

/** `- <id>: <help>` lines for the answer ids that have help. */
function answerHelpLines(ids: readonly string[]): string[] {
  return ids.flatMap((id) => {
    const help = answerHelp(id);
    return help === undefined ? [] : [`- ${id}: ${help}`];
  });
}

/** What to ask, by how the environment reaches the hosting account, when the user chooses it. */
const HOSTING_FOLLOW_UPS: Readonly<Record<"panel" | "sftp", string>> = {
  panel:
    "Only when the user chooses \"hosting\" (their hosting account), also ask which hostname the app should answer on and pass it as hosting.hostname: a new subdomain of one of the account's domains, or a domain of theirs the account doesn't serve yet (default: the domain answer). OpsCrew finds the panel and reads the account with OPSCREW_HOSTING_TOKEN from the MCP server's environment or OpsCrew's credentials file (`npx opscrew credentials set OPSCREW_HOSTING_TOKEN`): never ask for the token or a password.",
  sftp: "Only when the user chooses \"hosting\" (their host reached over SFTP), also ask these and pass them as hosting.* answers: hosting.hostname (the hostname they point at the app's folder in their host's panel), hosting.port (usually 22), hosting.folder (where OpsCrew deploys, outside the web root, default opscrew), hosting.phpPath (that folder's full path as PHP sees it) and hosting.hostKey (the SHA-256 fingerprint of the host's SSH key, which the user reads from their host; never one you read yourself). The key comes from the file OPSCREW_SFTP_KEY names: never ask for it or a password.",
};

/** Test-only collaborators for the interview tools (production uses the Portainer adapter). */
export interface InterviewToolOptions {
  /** How the interview reads Portainer's certificate and lists its environments. */
  portainerAccess?: PortainerAccess;
}

const CertificateAnswer = z.object({ trust: z.boolean().optional() });

/**
 * Asks the user (never the model) in a dialog (MCP elicitation) to trust Portainer's certificate:
 * shows its fingerprint (and the one pinned before, when it changed) and how to check it. Only an
 * explicit "trust" in the dialog trusts it; declines, cancels and client errors trust nothing.
 */
function certificateDialog(
  deps: Pick<ResolvedMcpDeps, "redactor">,
  extra: CallExtra,
): ConfirmPortainerCertificate {
  return async ({ fingerprint, previous }) => {
    const message = [
      previous === undefined
        ? "OpsCrew connects to the user's Portainer for the first time. Before it sends the access token, the user must trust Portainer's certificate. Its SHA-256 fingerprint is:"
        : `The user's Portainer now presents a different certificate. OpsCrew pinned ${previous} before; it now presents:`,
      "",
      `    ${fingerprint}`,
      "",
      CHECK_PORTAINER_CERTIFICATE,
      ...(previous === undefined ? [] : [NEW_CERTIFICATE_WARNING]),
      "Your coding agent cannot confirm this for you.",
    ].join("\n");
    try {
      const result = await extra.elicit({
        mode: "form",
        message: deps.redactor.redact(message),
        requestedSchema: {
          type: "object",
          properties: {
            trust: {
              type: "boolean",
              title: "Trust this certificate",
              description: `Portainer's certificate ${fingerprint}`,
              default: false,
            },
          },
          required: ["trust"],
        },
      });
      if (result.action !== "accept") return false;
      const answer = CertificateAnswer.safeParse(result.content ?? {});
      return answer.success && answer.data.trust === true;
    } catch {
      return false;
    }
  };
}

const CERTIFICATE_IN_TERMINAL =
  "Ask the user to run `npx opscrew interview` in a terminal in the project directory: it shows Portainer's certificate fingerprint to check and pins it. Then call this tool again (the saved answers are pre-filled). Never pass a fingerprint yourself.";

/** The next step after the interview stopped at Portainer's certificate, in a tool call. */
const CERTIFICATE_HINTS: Readonly<Record<PortainerCertificateError["reason"], string>> = {
  unconfirmed: `This MCP client cannot show the confirmation dialog. ${CERTIFICATE_IN_TERMINAL}`,
  declined: `The user did not trust the certificate in the dialog. If they checked it and want to continue: ${CERTIFICATE_IN_TERMINAL}`,
};

/**
 * Loads the full deterministic interview inputs (facts with declared overrides, previous answers,
 * monorepo candidates, provider context, and built questions) so `opscrew_interview_questions` and
 * `opscrew_save_requirements` evaluate the exact same question set.
 */
async function loadInterviewContext(phase: PhaseDeps, appKey: string | undefined) {
  const { paths, env } = phase;
  // A further app is the one in its record's folder (opscrew_app_add).
  const appDir =
    appKey === undefined
      ? undefined
      : (await appsOf(paths.root)).find((one) => one.key === appKey)?.dir;
  const { facts: detectedFacts, source } = await loadFacts(paths, appDir);
  const declared = await readDeclared(paths.files);
  requireMailServerAvailable(declared);
  const facts = withDeclaredFacts(detectedFacts, declared);
  const previous = await loadPrevious(paths);
  // In a repository with several deployable folders, the first app's first question is
  // which one to deploy; a further app's folder is its record's.
  const { appCandidates } =
    appKey === undefined && declared?.mailServer === undefined
      ? await detectProjectDetails(paths.root)
      : { appCandidates: [] };
  // The provider default follows the token that is set, as in `opscrew init`/`interview`.
  const inferredProvider = providerFromTokens(env);
  // The signing question says what signing makes public for this repository.
  const isPrivate = await repositoryPrivate(phase);
  // The server-less targets are offered where they fit the app, as design checks them.
  const serverless = await serverlessTargetsFor(
    paths.root,
    facts,
    previous?.keepExternalServices ?? {},
  );
  // A hosting account is offered when the environment reaches one, as in `opscrew interview`.
  const hosting = hostingReach(env);
  // Signing and deploy tags are asked only for a repository on GitHub, as in `opscrew interview`.
  const plan = await readOptionalArtifact("plan", paths.files.plan).catch(() => undefined);
  const platform = await platformBesideGitHub(phase, plan);
  // An app without a web process runs only on a server or in a cluster, as in `opscrew interview`.
  const noWeb = noWebCheckOf({ declared, previous: plan, facts: detectedFacts }) !== undefined;
  const context = {
    ...(platform !== undefined ? { platform } : {}),
    ...(inferredProvider !== undefined ? { inferredProvider } : {}),
    ...(hosting !== undefined ? { hosting: true } : {}),
    ...(isPrivate !== undefined ? { repositoryPrivate: isPrivate } : {}),
    ...(serverless.length > 0 ? { serverless } : {}),
    ...(noWeb ? { noWeb: true } : {}),
    ...(declared?.mailServer === undefined ? {} : { mailServer: true }),
  };
  const allQuestions = buildQuestions(facts, previous, appCandidates, context);
  return {
    facts,
    source,
    previous,
    appCandidates,
    isPrivate,
    hosting,
    context,
    allQuestions,
  };
}

/**
 * `opscrew_interview_questions` (read-only) and `opscrew_save_requirements` (writes
 * `opscrew/requirements.yaml`): the deterministic interview in two steps, so the user's own agent
 * asks the questions.
 */
export function registerInterviewTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: InterviewToolOptions = {},
): void {
  server.registerTool(
    "opscrew_interview_questions",
    {
      title: "Interview questions",
      description:
        "List the essential deployment questions for this app, with choices, defaults and answer formats. Pass provider when the target is already known to omit irrelevant questions and show only its follow-ups; pass advanced: true to include advanced settings. Ask the user each, then call opscrew_save_requirements. Writes nothing.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        provider: DeployProviderSchema.optional().describe(
          "Target provider when already chosen (for example 'own', a cloud provider's id, 'portainer', 'hosting', 'localhost'). Filters out questions that do not apply to that target.",
        ),
        advanced: z
          .boolean()
          .optional()
          .describe(
            "Set true to include advanced settings (uptime, backups/data criticality, image signing, deploy tags, encryption, and advanced server connection options). Default false returns only essential questions.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ projectDir, app, provider, advanced }, ctx) =>
      runTool(deps, ctx, "opscrew_interview_questions", projectDir, async (call) => {
        const includeAdvanced = advanced === true;
        const appKey = await toolApp(call.projectDir, app);
        const phase = await call.phaseDeps({ app: appKey });
        const { paths } = phase;
        const { facts, source, previous, hosting, context, allQuestions } =
          await loadInterviewContext(phase, appKey);
        if (provider !== undefined) {
          const providerQuestion = allQuestions.find((q) => q.id === "provider");
          if (providerQuestion !== undefined) {
            const offered = (providerQuestion.options ?? []).map((o) => o.value);
            if (!offered.includes(provider)) {
              const hint =
                provider === "hosting"
                  ? "Ask the user to store OPSCREW_HOSTING_URL, OPSCREW_HOSTING_USER and OPSCREW_HOSTING_TOKEN (or OPSCREW_SFTP_HOST, OPSCREW_SFTP_USER and OPSCREW_SFTP_KEY), each with `npx opscrew credentials set <NAME>` in a terminal (or to set them in the MCP server's environment), then call this tool again; or pick one of the offered providers."
                  : `Call opscrew_interview_questions with one of the offered providers (${offered.join(", ")}), or omit provider to list all targets.`;
              throw new OpsCrewError(
                "INVALID_INPUT",
                `Provider "${provider}" is not offered for this app. Offered providers: ${offered.join(", ")}.`,
                { hint },
              );
            }
          }
        }
        const skipped: ReadonlySet<QuestionId> =
          provider === undefined ? new Set() : skippedQuestionIdsForProvider(provider);
        const questions = allQuestions.filter((q) => {
          if (provider !== undefined && (q.id === "provider" || skipped.has(q.id))) return false;
          if (!includeAdvanced && ADVANCED_QUESTION_IDS.has(q.id)) return false;
          return true;
        });
        const inferred = inferredAnswers(facts, context);
        // The app's hosted services, its storage and its workers without a conventional command;
        // what running a hosted service would add is priced for the previous answers, when there
        // are any. The provider may change in the same answers, so the storage choices are every
        // storage, with where each is offered.
        const componentQuestions = buildComponentQuestions(
          facts,
          previous === undefined
            ? {
                keepExternalServices:
                  inferred.keepExternalServices as Requirements["keepExternalServices"],
              }
            : {
                keepExternalServices: previous.keepExternalServices,
                workerCommands: previous.workerCommands,
                objectStorage: previous.objectStorage,
              },
          previous === undefined ? undefined : await hostedAdditions(phase, facts, previous),
        );
        // How OpsCrew reached the user's own server or Portainer before (the defaults), if known.
        const recorded = await readServerAddresses(paths).catch(() => undefined);
        const server = recorded?.own;
        const mail = context.mailServer === true;
        const showOwnServer = provider === undefined || provider === "own";
        const showEncrypt =
          !mail && includeAdvanced && (provider === undefined || onOneServer(provider));
        const showPortainer = !mail && (provider === undefined || provider === "portainer");
        const showKubernetes = !mail && (provider === undefined || provider === "kubernetes");
        const withoutWeb = context.noWeb ?? facts.appKind === "worker";
        const showHosting =
          !mail && hosting !== undefined && (provider === undefined || provider === "hosting");
        // The follow-ups for a server the user already has (asked only when provider is "own").
        // Default mode asks only the 3 essential server.* prompts (host, user, key).
        const serverQuestions = !showOwnServer
          ? []
          : buildServerQuestions(server === undefined ? {} : { previous: server }).filter(
              (q) => includeAdvanced || ESSENTIAL_SERVER_IDS.has(q.id),
            );
        // Encryption at rest, asked only in advanced mode for a target on one server (`onOneServer`),
        // as the terminal interview asks it; its default is the saved answer (#436).
        const encryptQuestions = showEncrypt ? [encryptDataQuestion(previous)] : [];
        // The follow-ups for an existing Portainer (asked only when provider is "portainer"). The
        // saved address is never shown: leaving portainer.url out keeps it.
        const portainer = recorded?.portainer;
        const portainerQuestions = !showPortainer
          ? []
          : buildPortainerQuestions({
              ...(portainer === undefined ? {} : { previous: portainer }),
              ...(previous === undefined
                ? {}
                : {
                    cloudflareDomain:
                      previous.dnsProvider === "cloudflare" && previous.domain !== undefined,
                    ...(previous.domain === undefined ? {} : { domain: previous.domain }),
                  }),
            }).map((question) => {
              if (question.id !== "portainer.url") return question;
              const { default: _saved, ...rest } = question;
              return rest;
            });
        // The follow-ups for a Kubernetes cluster (asked only when provider is "kubernetes"). The
        // kubeconfig's contexts are read only once that is the target.
        const kubernetesQuestions = !showKubernetes
          ? []
          : buildKubernetesQuestions(
              provider === undefined
                ? { noWeb: withoutWeb }
                : await kubernetesQuestionContext(phase, {
                    noWeb: withoutWeb,
                    // Not known before a domain is saved: the tunnel is offered with what it needs.
                    ...(previous?.domain === undefined
                      ? {}
                      : {
                          cloudflareDomain: previous.dnsProvider === "cloudflare",
                          domain: previous.domain,
                        }),
                  }),
            );
        const advancedItems = [
          "uptime",
          ...(asksDataCriticality(facts, context) ? ["backups/data criticality"] : []),
          ...(mail ? [] : ["image signing", "deploy tags"]),
          ...(!mail && (provider === undefined || onOneServer(provider))
            ? ["data encryption"]
            : []),
          ...(showOwnServer
            ? [
                "advanced server connection options (SSH port, home server, Cloudflare tunnel/proxy, sharing another app's server)",
              ]
            : []),
        ];
        const text = [
          ...(provider !== undefined
            ? [
                `Target: ${provider} (already chosen; include provider: "${provider}" in opscrew_save_requirements).`,
              ]
            : []),
          `Ask the user these ${questions.length} question${questions.length === 1 ? "" : "s"}, then call opscrew_save_requirements with the answers keyed by answer id.`,
          ...(provider === undefined
            ? [
                'Tip: call opscrew_interview_questions with provider (for example provider: "own") once the target is known to filter out questions that do not apply to it.',
              ]
            : []),
          ...(previous !== undefined
            ? ["Previous answers from opscrew/requirements.yaml are shown as defaults."]
            : []),
          "",
          ...questions.map(renderQuestion),
          "",
          ...(componentQuestions.length > 0
            ? [
                `Also ask these about the app's components and pass them under their answer ids (keepExternalServices.<kind>: true keeps the hosted service, false lets OpsCrew run one on the server; keepExternalServices.s3: false lets OpsCrew create a bucket for the app's files, and objectStorage says where, from the choices offered for the provider the user picks; workerCommands.<worker>: the command that starts the worker). Never replace the app's storage unasked: without an answer it is kept. On AWS and Google Cloud OpsCrew asks for no objectStorage, and a new app that names no storage gets a private bucket without an answer. With false there, a deployed app looks for its files in a new, empty bucket, and new copies of the version that runs may do so right after opscrew provision: tell the user to ${COPY_ORDER}.`,
                "",
                ...componentQuestions.map(renderQuestion),
                "",
              ]
            : []),
          ...(showOwnServer
            ? [
                provider === "own"
                  ? "Also ask these about the user's server and pass them as server.* answers. Never ask for a password, a passphrase or the private key itself: OpsCrew uses the key file or the SSH agent. The address stays on the user's computer only; do not write it into any file."
                  : 'Only when the user chooses "own" (a server they already have), also ask these and pass them as server.* answers. Never ask for a password, a passphrase or the private key itself: OpsCrew uses the key file or the SSH agent. The address stays on the user\'s computer only; do not write it into any file.',
                ...(server !== undefined
                  ? [
                      "How OpsCrew reached the server before is saved; leave server.host out to keep it.",
                    ]
                  : []),
                "",
                ...serverQuestions.map(renderQuestion),
                ...(includeAdvanced
                  ? [
                      `When the server is at home (server.home true), don't ask server.reachable. Pass server.sshFrom only when the user names the networks that may reach SSH: ${SERVER_ANSWER_HELP["server.sshFrom"]}`,
                      "When the app should run beside another of the user's OpsCrew apps, on the server OpsCrew created for that app, pass provider \"own\" with server.shares (that app's repository folder on this computer), and server.shares-app and server.shares-env when that repository has several apps or environments, instead of the questions above.",
                      ...answerHelpLines(SHARES_ANSWER_IDS),
                    ]
                  : []),
                "",
              ]
            : []),
          ...(showEncrypt
            ? [
                provider !== undefined
                  ? "Also ask this and pass it as encryptData."
                  : `Only when the app runs on one server (provider ${CLOUD_PROVIDERS.map((p) => `"${p.id}"`).join(", ")} or "own"), also ask this and pass it as encryptData. For any other provider, don't ask it and leave encryptData out.`,
                ...(previous?.encryptData !== undefined
                  ? ["The saved answer is shown as the default."]
                  : []),
                "",
                ...encryptQuestions.map(renderQuestion),
                "",
              ]
            : []),
          ...(showPortainer
            ? [
                `${provider === "portainer" ? "Also ask these about the user's Portainer" : 'Only when the user chooses "portainer" (a Portainer they already run), also ask these'} and pass them as portainer.* answers. The access token comes only from PORTAINER_API_KEY in the MCP server's environment or OpsCrew's credentials file (\`npx opscrew credentials set PORTAINER_API_KEY\` in the user's terminal): never ask for it or a password. The address stays on the user's computer only; do not write it into any file. When OpsCrew connects, the user confirms Portainer's certificate in a dialog; never confirm it or pass a fingerprint yourself. The choices for web and redeploy follow the domain answered above: a Cloudflare Tunnel and Cloudflare redeploys need a domain on Cloudflare, Caddy needs a domain.`,
                ...(portainer !== undefined
                  ? [
                      "How OpsCrew reached the user's Portainer before is saved; leave portainer.url out to keep it.",
                    ]
                  : []),
                "",
                ...portainerQuestions.map(renderQuestion),
                "",
              ]
            : []),
          ...(showKubernetes
            ? [
                `${provider === "kubernetes" ? "Also ask these about the user's Kubernetes cluster" : 'Only when the user chooses "kubernetes" (a cluster they already run), also ask these'} and pass them as kubernetes.* answers. OpsCrew never creates a cluster. Its login comes only from the user's kubeconfig or the OPSCREW_K8S_* variables in the MCP server's environment: never ask for a token, a certificate or the kubeconfig's text. A Cloudflare Tunnel needs a domain on Cloudflare.`,
                "",
                ...kubernetesQuestions.map(renderQuestion),
                "",
              ]
            : []),
          ...(showHosting && hosting !== undefined
            ? [
                HOSTING_FOLLOW_UPS[hosting],
                ...answerHelpLines(
                  hosting === "panel"
                    ? ["hosting.hostname"]
                    : HOSTING_FIELDS.map((field) => `hosting.${field}`),
                ),
                "",
              ]
            : []),
          ...(!includeAdvanced
            ? [
                `Advanced settings (${advancedItems.join(", ")}) use predefined defaults${previous !== undefined ? " (or your previous saved values)" : ""}. Call opscrew_interview_questions with advanced: true only if the user wants to customize them.`,
              ]
            : []),
        ].join("\n");
        return {
          text,
          data: {
            questions,
            componentQuestions,
            serverQuestions,
            encryptQuestions,
            portainerQuestions,
            kubernetesQuestions,
            inferred,
            prefilled: previous !== undefined,
            factsSource: source,
          },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_save_requirements",
    {
      title: "Save the deployment requirements",
      description:
        "Validate the user's answers and write opscrew/requirements.yaml; returns the requirements, or the answers to ask again. For a Portainer the user confirms its certificate in a dialog. Next: opscrew_design_options.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        answers: z
          .record(z.string(), AnswerValueSchema)
          .describe("Answers keyed by the answer ids opscrew_interview_questions lists."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ projectDir, app, answers }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_save_requirements", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        const phase = await call.phaseDeps({ app: appKey });
        // The certificate is confirmed only by the user in a dialog, never from the tool's input;
        // a client without dialogs leaves nobody to confirm it, so the call stops.
        const portainer: PortainerInterviewOptions = {
          access: options.portainerAccess ?? createPortainerAccess({ redactor: deps.redactor }),
          ...(ctx.supportsForms ? { confirmCertificate: certificateDialog(deps, ctx) } : {}),
        };
        const { previous, isPrivate, context, allQuestions } = await loadInterviewContext(
          phase,
          appKey,
        );
        // Names a model wrapped in quotes are taken as the names the questions list (#142).
        const cleaned = bareAnswerNames(answers);
        // Fill omitted required advanced fields (uptime, and dataCriticality when the app stores
        // data) from previous answers or the target-applicable built questions' defaults, matching
        // default CLI mode so callers that only asked essential questions succeed.
        const chosenProvider = resolveChosenProvider(cleaned, previous, context);
        const skipped = skippedQuestionIdsForProvider(chosenProvider);
        const advancedDefaults = defaultAdvancedAnswers(
          allQuestions.filter((q) => !skipped.has(q.id)),
        );
        const given: Record<string, unknown> = { ...cleaned };
        for (const [id, value] of Object.entries(advancedDefaults)) {
          if (!Object.hasOwn(given, id) || given[id] === undefined || given[id] === null) {
            given[id] = value;
          }
        }
        let result: Awaited<ReturnType<typeof runInterview>>;
        try {
          result = await runInterview(phase, {
            answers: given,
            portainer,
            ...(isPrivate !== undefined ? { repositoryPrivate: isPrivate } : {}),
          });
        } catch (error) {
          if (error instanceof PortainerCertificateError) {
            withHint(error, CERTIFICATE_HINTS[error.reason]);
          }
          // Missing or invalid answers; every other stop keeps its own next step.
          if (isUserFacingError(error) && error.code === "INVALID_INPUT") {
            withHint(
              error,
              "Ask the user for the missing or invalid answers and call opscrew_save_requirements again.",
            );
          }
          throw error;
        }
        const { requirements } = result;
        const file = toPosixRelative(phase.paths.root, phase.paths.files.requirements);
        const design = `opscrew_design_options${andApp(appKey, "with")}`;
        const budget = requirements.budgetMonthly;
        const { provider } = requirements;
        const own = provider === "own";
        const inPortainer = provider === "portainer";
        const inCluster = provider === "kubernetes";
        const hosting = provider === "hosting";
        const text = [
          `Saved ${file}.`,
          own
            ? "- Where it runs: a server the user already has (how to reach it is saved in .opscrew/server.json on this computer only, never in the repository)"
            : inPortainer
              ? `- Where it runs: the user's existing Portainer, environment "${result.portainer?.environmentName ?? "?"}" (its address is saved in .opscrew/server.json on this computer only; the token stays in PORTAINER_API_KEY and is never saved)`
              : inCluster
                ? `- Where it runs: the user's Kubernetes cluster, namespace "${result.kubernetes?.namespace ?? "?"}" (the context's name is saved in .opscrew/kubernetes.json on this computer only; its login stays in the kubeconfig or the OPSCREW_K8S_* variables)`
                : hosting
                  ? "- Where it runs: the user's hosting account (how to reach it is saved in .opscrew/hosting.json on this computer only; the token or key stays in its variable and is never saved)"
                  : provider === "localhost"
                    ? `- Where it runs: ${providerProfile(provider).displayName}`
                    : isServerlessProvider(provider)
                      ? `- Where it runs: ${providerProfile(provider).displayName}`
                      : `- Cloud provider: ${managedCloudName(provider) ?? providerProfile(requestedProvider(requirements)).displayName}`,
          `- Expected monthly users: ${requirements.expectedMonthlyUsers}`,
          ...(budget.amount === 0
            ? []
            : [`- Budget: ${budget.amount} ${budget.currency} per month`]),
          ...(requirements.region === undefined ? [] : [`- Region: ${requirements.region}`]),
          `- Acceptable downtime: ${requirements.uptime}`,
          `- Data criticality: ${requirements.dataCriticality}`,
          ...(requirements.domain !== undefined
            ? [`- Domain: ${requirements.domain} (DNS: ${requirements.dnsProvider})`]
            : ["- Domain: none yet"]),
          ...componentAnswerLines(requirements).map((line) => `- ${line}`),
          "",
          own
            ? `Next: call ${design}; it connects to the server (read-only) to check that it fits the app. The first connection asks the user to confirm the server's SSH host key.`
            : inPortainer
              ? `Next: call ${design} to see the deployment in the user's Portainer (no server price: they already run it).`
              : inCluster
                ? `Next: call ${design}; it reads the cluster's namespace and login (changing nothing) to check that OpsCrew may deploy there. No server price: the user already runs the cluster.`
                : provider === "cloudflare-workers"
                  ? `Next: call ${design} to see Cloudflare's hosting with its price and limits. Before provisioning, the user creates a second Cloudflare token holding only Account → Workers Scripts → Edit and sets it as ${providerProfile("cloudflare-workers").deployTokenVar} in their shell (never in the chat): the deploy workflow uploads each version with it.`
                  : hosting
                    ? `Next: call ${design} to check that the user's hosting account fits the app (its PHP, database and disk; no price: they already pay for it).`
                    : provider === "github-pages"
                      ? `Next: call ${design} to see GitHub Pages with its limits. It needs no deploy token (the workflow publishes with GitHub's own), but the user's GitHub token needs Pages and Administration, both Read and write, on the repository.`
                      : `Next: call ${design} to see deployment options with monthly costs.`,
        ].join("\n");
        return { text, data: { requirements, file } };
      }),
  );
}
