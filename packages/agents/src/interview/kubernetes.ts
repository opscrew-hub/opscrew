import {
  K8S_ENV_CA_DATA,
  K8S_ENV_NAMESPACE,
  K8S_ENV_SERVER,
  K8S_ENV_TOKEN,
  type K8sContextInfo,
  type LoadK8sConfigOptions,
  listK8sContexts,
} from "@opscrew/connector-kubernetes";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  KUBERNETES_CLUSTER_KINDS,
  type KubernetesClusterKind,
  KubernetesNamespaceSchema,
  KubernetesSubdomainSchema,
  type Question,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  type KubernetesConnection,
  readKubernetesConnection,
  recordKubernetesConnection,
} from "../kubernetes/record";
import { readKubernetesRecord } from "../provision/kubernetes-client";
import { deepDomainProblem } from "../shared";
import {
  FIX_ANSWERS_HINT,
  type FollowUps,
  hasFollowUps,
  isBlank,
  splitFollowUps,
  withDefault,
} from "./follow-ups";
import type { InterviewAnswers } from "./questions";

/** The follow-up answers for an existing Kubernetes cluster (`kubernetes.<field>` in answers files). */
export const KUBERNETES_FIELDS = [
  "context",
  "namespace",
  "clusterKind",
  "web",
  "ingressClassName",
  "tlsSecretName",
] as const;
export type KubernetesField = (typeof KUBERNETES_FIELDS)[number];
/** Id of a follow-up question, for example `kubernetes.namespace`. */
export type KubernetesQuestionId = `kubernetes.${KubernetesField}`;

/** A follow-up question for an existing Kubernetes cluster (same shape as a {@link Question}). */
export interface KubernetesQuestion extends Omit<Question, "id"> {
  id: KubernetesQuestionId;
}

/** The answers about the cluster, as `.opscrew/kubernetes.json` records them. */
export type KubernetesAnswers = KubernetesConnection;

/** The Kubernetes follow-ups (`kubernetes.<field>`), split from the other answers. */
export type KubernetesAnswersGiven = Pick<FollowUps<KubernetesField>, "values" | "unknown">;

/** What the questions about the cluster depend on. */
export interface KubernetesQuestionContext {
  /** The earlier answers (`.opscrew/kubernetes.json`); pre-filled. */
  previous?: KubernetesConnection;
  /** The contexts of the user's kubeconfig; offered as the choices of `kubernetes.context`. */
  contexts?: readonly K8sContextInfo[];
  /** The context the kubeconfig selects. */
  current?: string;
  /** The `OPSCREW_K8S_*` variables name the cluster, so no context is asked. */
  fromEnvironment?: boolean;
  /** `OPSCREW_K8S_NAMESPACE`: the namespace's default when nothing was answered before. */
  namespace?: string;
  /** Whether the app's domain is on Cloudflare (the tunnel needs it). */
  cloudflareDomain?: boolean;
  /** The app's domain; an Ingress needs one. */
  domain?: string;
  /** The app has no web process: nothing about visitors is asked or recorded. */
  noWeb?: boolean;
}

/** Options of {@link kubernetesAnswers}. */
export interface KubernetesInterviewOptions
  extends Pick<KubernetesQuestionContext, "cloudflareDomain" | "domain" | "previous" | "noWeb"> {
  /** Asks the follow-up questions, only when the answers hold none. */
  askKubernetes?: (questions: KubernetesQuestion[]) => Promise<InterviewAnswers>;
  /** How the kubeconfig is found and read (tests). */
  config?: LoadK8sConfigOptions;
}

/** Answers that would hold a secret OpsCrew never takes. */
const SECRET_KEYS = /token|key|pass(word|phrase)?|cert|secret$|kubeconfig/i;

const CLUSTER_KIND_LABELS: Readonly<Record<KubernetesClusterKind, string>> = {
  eks: "Amazon EKS",
  gke: "Google Kubernetes Engine (GKE)",
  aks: "Azure Kubernetes Service (AKS)",
  doks: "DigitalOcean Kubernetes (DOKS)",
  k3s: "k3s",
  other: "Another cluster",
};

/** How to give OpsCrew a way to the cluster. */
const REACH_HINT = `Set KUBECONFIG to your kubeconfig file (or put it at ~/.kube/config), or set ${K8S_ENV_SERVER}, ${K8S_ENV_CA_DATA} and ${K8S_ENV_TOKEN}. Then run \`opscrew interview\` again.`;

const text = (value: unknown) => (isBlank(value) ? undefined : String(value).trim());

/** The cluster's kind as its context shows it; `other` when nothing tells. */
export function clusterKindOf(context: K8sContextInfo | undefined): KubernetesClusterKind {
  if (context === undefined) return "other";
  let host = "";
  try {
    host = new URL(context.clusterServer ?? "").hostname;
  } catch {
    // No address to tell from.
  }
  if (/\.eks\.amazonaws\.com(?:\.cn)?$/.test(host)) return "eks";
  if (host.endsWith(".azmk8s.io")) return "aks";
  if (host.endsWith(".k8s.ondigitalocean.com")) return "doks";
  if (/gke-gcloud-auth-plugin/.test(context.execCommand ?? "") || context.name.startsWith("gke_")) {
    return "gke";
  }
  return /k3s|k3d/i.test(context.name) ? "k3s" : "other";
}

/** The context the answers name so far, else the default: the earlier one, else the selected one. */
function chosenContext(
  context: KubernetesQuestionContext,
  answer?: unknown,
): K8sContextInfo | undefined {
  const contexts = context.contexts ?? [];
  const find = (name: string | undefined) => contexts.find((c) => c.name === name);
  if (context.fromEnvironment === true) return undefined;
  const given = text(answer);
  if (given !== undefined) return find(given);
  return (
    find(context.previous?.context) ??
    find(context.current) ??
    (contexts.length === 1 ? contexts[0] : undefined)
  );
}

/** The namespace's default: the earlier one, else the one the context or the environment names. */
function namespaceDefault(
  context: KubernetesQuestionContext,
  chosen: K8sContextInfo | undefined,
): string | undefined {
  const named = chosen?.namespace ?? context.namespace;
  return context.previous?.namespace ?? (named === "default" ? undefined : named);
}

/** The kind's default: the earlier one for the same context, else what the context shows. */
function clusterKindDefault(
  context: KubernetesQuestionContext,
  chosen: K8sContextInfo | undefined,
): KubernetesClusterKind {
  const { previous } = context;
  return previous !== undefined && previous.context === chosen?.name
    ? previous.clusterKind
    : clusterKindOf(chosen);
}

/** Whether visitors came through the tunnel before, while that is still possible. */
const webDefault = (context: KubernetesQuestionContext) =>
  context.previous?.tunnel !== undefined &&
  context.cloudflareDomain === true &&
  context.noWeb !== true
    ? "tunnel"
    : "ingress";

/**
 * The follow-up questions for a Kubernetes cluster the user already runs, with defaults from the
 * earlier answers and the user's kubeconfig. The context is asked only when the kubeconfig names
 * the cluster, and the tunnel only for a domain on Cloudflare.
 */
export function buildKubernetesQuestions(
  context: KubernetesQuestionContext = {},
): KubernetesQuestion[] {
  const chosen = chosenContext(context);
  const contexts = context.contexts ?? [];
  const web: KubernetesQuestion[] =
    context.cloudflareDomain === true
      ? [
          {
            id: "kubernetes.web",
            prompt: "How do visitors reach the app in the cluster?",
            kind: "single-select",
            options: [
              {
                value: "ingress",
                label: "Through the cluster's Ingress controller",
                hint: "the cluster already runs one with an address visitors reach; you point the domain's DNS record at it",
              },
              {
                value: "tunnel",
                label: "Through a Cloudflare tunnel",
                hint: "for a cluster with no public address: cloudflared runs in the namespace. You create the tunnel in Cloudflare and give OpsCrew its token when you provision",
              },
            ],
            default: webDefault(context),
            required: false,
          },
        ]
      : [];
  return [
    ...(context.fromEnvironment === true
      ? []
      : [
          {
            id: "kubernetes.context" as const,
            prompt: "Which kubeconfig context reaches the cluster?",
            help: "OpsCrew connects only with the context you name. It never creates a cluster, and it refuses a cluster administrator's login when it deploys.",
            ...(contexts.length > 0
              ? {
                  kind: "single-select" as const,
                  options: contexts.map(({ name, namespace }) => ({
                    value: name,
                    label: name,
                    ...(namespace === undefined ? {} : { hint: `namespace ${namespace}` }),
                  })),
                }
              : { kind: "text" as const }),
            ...withDefault(chosen?.name),
            required: true,
          },
        ]),
    {
      id: "kubernetes.namespace",
      prompt: "Which namespace should the app run in?",
      help: "OpsCrew works in this namespace only. `opscrew design` writes a file that creates it with OpsCrew's own restricted login, for you to apply once.",
      kind: "text",
      ...withDefault(namespaceDefault(context, chosen)),
      required: true,
    },
    {
      id: "kubernetes.clusterKind",
      prompt: "What kind of cluster is it?",
      help: "Decides only how OpsCrew's instructions tell you to sign in to it.",
      kind: "single-select",
      options: KUBERNETES_CLUSTER_KINDS.map((kind) => ({
        value: kind,
        label: CLUSTER_KIND_LABELS[kind],
      })),
      default: clusterKindDefault(context, chosen),
      required: false,
    },
    ...(context.noWeb === true ? [] : [...web, ...ingressQuestions(context)]),
  ];
}

/** What is asked about the Ingress that serves the app. */
function ingressQuestions(context: KubernetesQuestionContext): KubernetesQuestion[] {
  return [
    {
      id: "kubernetes.ingressClassName",
      prompt: "Which IngressClass should serve the app? Leave empty for the cluster's default.",
      help: "`kubectl get ingressclass` lists them. Ignored with a Cloudflare tunnel.",
      kind: "text",
      ...withDefault(context.previous?.ingressClassName),
      required: false,
    },
    {
      id: "kubernetes.tlsSecretName",
      prompt:
        "Which TLS Secret in the namespace holds the domain's certificate? Leave empty if none.",
      help: "A Secret of type kubernetes.io/tls, for example one cert-manager made. Without one the Ingress controller decides how HTTPS works. Ignored with a Cloudflare tunnel.",
      kind: "text",
      ...withDefault(context.previous?.tlsSecretName),
      required: false,
    },
  ];
}

/**
 * Checks the answers about the cluster: the context is one of the kubeconfig's, the namespace a
 * valid name, and the tunnel only for a domain on Cloudflare that its free certificate covers.
 * @throws OpsCrewError `INVALID_INPUT` naming each missing or invalid answer.
 */
export function answersToKubernetes(
  given: KubernetesAnswersGiven,
  context: KubernetesQuestionContext = {},
): KubernetesAnswers {
  const { values, unknown } = given;
  const problems = unknown.map((key) =>
    SECRET_KEYS.test(key)
      ? `${key}: OpsCrew never takes a cluster's credentials as an answer; it reads them from your kubeconfig or ${K8S_ENV_TOKEN}`
      : `${key}: not a known answer (use ${KUBERNETES_FIELDS.map((f) => `kubernetes.${f}`).join(", ")})`,
  );
  const contexts = context.contexts ?? [];
  const names = listText(contexts.map(({ name }) => name));
  const chosen = chosenContext(context, values.context);
  if (context.fromEnvironment !== true && chosen === undefined) {
    problems.push(
      isBlank(values.context)
        ? `kubernetes.context (the kubeconfig context to connect with) is missing; your kubeconfig has ${names}`
        : `kubernetes.context: ${JSON.stringify(text(values.context)?.slice(0, 200))} is not in your kubeconfig, which has ${names}`,
    );
  }
  const namespace = text(values.namespace) ?? namespaceDefault(context, chosen);
  if (namespace === undefined) {
    problems.push("kubernetes.namespace (the namespace the app runs in) is missing");
  } else if (!KubernetesNamespaceSchema.safeParse(namespace).success) {
    problems.push(
      "kubernetes.namespace: use 1 to 63 lower-case letters, digits or hyphens, starting and ending with a letter or digit",
    );
  }
  const kind = text(values.clusterKind)?.toLowerCase();
  const clusterKind =
    kind === undefined
      ? clusterKindDefault(context, chosen)
      : KUBERNETES_CLUSTER_KINDS.find((known) => known === kind);
  if (clusterKind === undefined) {
    problems.push(`kubernetes.clusterKind must be one of ${KUBERNETES_CLUSTER_KINDS.join(", ")}`);
  }
  const web = text(values.web)?.toLowerCase() ?? webDefault(context);
  if (context.noWeb === true) {
    for (const field of ["web", "ingressClassName", "tlsSecretName"] as const) {
      if (text(values[field]) !== undefined) {
        problems.push(
          `kubernetes.${field}: the app has no web process, so no visitor reaches it; leave it out`,
        );
      }
    }
  }
  if (web !== "ingress" && web !== "tunnel") {
    problems.push("kubernetes.web must be one of ingress, tunnel");
  } else if (web === "tunnel" && context.cloudflareDomain !== true) {
    problems.push(
      "kubernetes.web: a Cloudflare tunnel needs a domain whose DNS is on Cloudflare; answer domain and dnsProvider (cloudflare), or ingress",
    );
  } else if (web === "tunnel" && context.domain !== undefined) {
    const deep = deepDomainProblem(context.domain, "answer ingress for kubernetes.web");
    if (deep !== undefined) problems.push(`domain: ${deep.reason}; ${deep.next}`);
  }
  // An empty answer clears an optional name; no answer keeps the earlier one.
  const resource = (field: "ingressClassName" | "tlsSecretName"): string | undefined => {
    if (web === "tunnel" || context.noWeb === true) return undefined;
    const name = Object.hasOwn(values, field) ? text(values[field]) : context.previous?.[field];
    if (name !== undefined && !KubernetesSubdomainSchema.safeParse(name).success) {
      problems.push(
        `kubernetes.${field}: use lower-case letters, digits, hyphens or dots, as the resource is named in the cluster`,
      );
    }
    return name;
  };
  const ingressClassName = resource("ingressClassName");
  const tlsSecretName = resource("tlsSecretName");
  if (problems.length > 0 || namespace === undefined || clusterKind === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Some answers about your Kubernetes cluster are missing or not valid: ${problems.join("; ")}.`,
      { hint: FIX_ANSWERS_HINT },
    );
  }
  return {
    schemaVersion: 1,
    ...(chosen === undefined ? {} : { context: chosen.name }),
    namespace,
    clusterKind,
    ...(ingressClassName === undefined ? {} : { ingressClassName }),
    ...(tlsSecretName === undefined ? {} : { tlsSecretName }),
    ...(web === "tunnel" ? { tunnel: "cloudflare" as const } : {}),
  };
}

/**
 * What the questions start from: the earlier answers and the user's kubeconfig. It reads files
 * only, never the cluster. With the `OPSCREW_K8S_*` variables set no kubeconfig is read.
 */
export async function kubernetesQuestionContext(
  deps: Pick<PhaseDeps, "paths" | "env">,
  options: Omit<KubernetesInterviewOptions, "askKubernetes"> = {},
): Promise<KubernetesQuestionContext> {
  const previous = (await readKubernetesConnection(deps.paths)) ?? options.previous;
  const set = (name: string) => !isBlank(deps.env[name]);
  const fromEnvironment = [K8S_ENV_SERVER, K8S_ENV_CA_DATA, K8S_ENV_TOKEN].some(set);
  const namespace = text(deps.env[K8S_ENV_NAMESPACE]);
  return {
    ...(previous === undefined ? {} : { previous }),
    ...(namespace === undefined ? {} : { namespace }),
    ...(options.cloudflareDomain === undefined
      ? {}
      : { cloudflareDomain: options.cloudflareDomain }),
    ...(options.domain === undefined ? {} : { domain: options.domain }),
    ...(options.noWeb === true ? { noWeb: true } : {}),
    ...(fromEnvironment
      ? { fromEnvironment: true }
      : await listK8sContexts({ env: deps.env, ...options.config })),
  };
}

/**
 * The follow-ups for a Kubernetes cluster the user already runs: the answers given win; otherwise
 * `options.askKubernetes` asks them. Nothing is written, and the cluster is not contacted.
 * @throws OpsCrewError `CREDENTIALS_MISSING` when nothing names a cluster, `INVALID_INPUT` for a
 * missing or invalid answer, `PHASE_PRECONDITION` when the app still runs in another namespace.
 */
export async function kubernetesAnswers(
  deps: Pick<PhaseDeps, "paths" | "env">,
  given: KubernetesAnswersGiven,
  options: KubernetesInterviewOptions = {},
): Promise<KubernetesAnswers> {
  const context = await kubernetesQuestionContext(deps, options);
  if (context.fromEnvironment !== true && (context.contexts ?? []).length === 0) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      "You chose a Kubernetes cluster you already run, but OpsCrew found no kubeconfig that reaches one.",
      { hint: REACH_HINT },
    );
  }
  let answers = given;
  if (!hasFollowUps(given) && options.askKubernetes !== undefined) {
    answers = splitFollowUps(
      await options.askKubernetes(buildKubernetesQuestions(context)),
      "kubernetes",
      KUBERNETES_FIELDS,
    );
  }
  const next = answersToKubernetes(answers, context);
  const deployed = await readKubernetesRecord(deps.paths);
  if (deployed !== undefined && deployed.namespace !== next.namespace) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew deployed this app to the namespace "${deployed.namespace}", and your answers name "${next.namespace}". Nothing was written.`,
      {
        hint: `Run \`opscrew destroy\` first to remove what OpsCrew created in "${deployed.namespace}", or answer the same namespace.`,
      },
    );
  }
  return next;
}

/** Records the answers in `.opscrew/kubernetes.json`, on this computer only. */
export const recordKubernetesAnswers = recordKubernetesConnection;
