import { isRecord, OpsCrewError } from "@opscrew/core";
import { normalizeAppDir } from "@opscrew/detect";
import {
  isServerlessProvider,
  type Money,
  onOneServer,
  type ProjectFacts,
  type QuestionId,
  QuestionIdSchema,
  type Requirements,
  RequirementsSchema,
} from "@opscrew/plan-schema";
import { ordersInLocation, setsUpByHostPlan } from "@opscrew/providers";
import { hostedKinds } from "../design/components";
import { deepDomainProblem } from "../shared";
import { isBlank } from "./follow-ups";
import {
  defaultProvider,
  describesRoot,
  type InterviewAnswers,
  type InterviewContext,
  inferredAnswers,
} from "./questions";

/** Options for {@link answersToRequirements}. */
export interface AnswersToRequirementsOptions extends InterviewContext {
  /** Time written to `answeredAt`. */
  now: Date;
  /** Previous requirements; their values fill answers that were not given. */
  previous?: Requirements;
  /** Project facts; used to infer answers for questions that were not asked. */
  facts?: ProjectFacts;
  /**
   * Deployable app directories when the facts describe a repository root with several apps. With
   * more than one, `appDir` is required and must be one of them.
   */
  appCandidates?: readonly string[];
  /**
   * The app runs on a server another of the user's apps runs on (`server.shares`, FR-3026): the
   * monthly budget is not required, and 0 is a valid one. Without an answer or a previous one it
   * is 0 EUR.
   */
  noBudget?: boolean;
}

/**
 * True for a provider whose servers are created on the user's own hardware (set up by host plans,
 * not ordered in a declared provider location, e.g. Proxmox; ADR 0029, D15).
 */
export function isOwnHardwareProvider(provider: string | undefined): boolean {
  return provider !== undefined && setsUpByHostPlan(provider) && !ordersInLocation(provider);
}

/**
 * True when `provider` needs a `region` answer. Already-owned targets (`own`, own-hardware
 * providers such as Proxmox, `portainer`, `kubernetes`, `hosting`), `localhost`, and server-less targets
 * (`cloudflare-workers`, `github-pages`) need no region and record none.
 */
export function targetNeedsRegion(provider: string | undefined): boolean {
  return !(
    provider === "own" ||
    isOwnHardwareProvider(provider) ||
    provider === "portainer" ||
    provider === "kubernetes" ||
    provider === "hosting" ||
    provider === "localhost" ||
    isServerlessProvider(provider)
  );
}

/**
 * True when `provider` needs a `budgetMonthly` answer. Already-owned / unpriced targets (`own`,
 * own-hardware providers such as Proxmox, `portainer`, `kubernetes`, `hosting`, `localhost`) default to 0 EUR
 * when omitted; cloud VPS providers, location-ordered providers, managed clouds and server-less
 * targets still ask for and require a monthly budget.
 */
export function targetNeedsBudget(provider: string | undefined): boolean {
  return !(
    provider === "own" ||
    isOwnHardwareProvider(provider) ||
    provider === "portainer" ||
    provider === "kubernetes" ||
    provider === "hosting" ||
    provider === "localhost"
  );
}

/** True when `provider` uses a custom domain (`localhost` serves at `.localhost` only). */
export function targetNeedsDomain(provider: string | undefined): boolean {
  return provider !== "localhost";
}

/**
 * Resolves the chosen deployment provider from the given answer, falling back to `previous`, then
 * to the default provider for `context` (inferred from tokens or Hetzner). Single source of truth
 * shared by {@link answersToRequirements} and `runInterview`.
 */
export function resolveChosenProvider(
  answers: InterviewAnswers,
  previous?: Pick<Requirements, "provider">,
  context: InterviewContext = {},
): string | undefined {
  const raw =
    Object.hasOwn(answers, "provider") && !isBlank(answers.provider)
      ? answers.provider
      : (previous?.provider ?? defaultProvider(undefined, context));
  return typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
}

/**
 * Single source of truth for core interview question IDs that are irrelevant to `provider` and
 * skipped in both default and `--advanced` modes.
 */
export function skippedQuestionIdsForProvider(
  provider: string | undefined,
): ReadonlySet<QuestionId> {
  const skipped = new Set<QuestionId>();
  if (!targetNeedsRegion(provider)) skipped.add("region");
  if (!targetNeedsBudget(provider)) skipped.add("budgetMonthly");
  if (!targetNeedsDomain(provider)) {
    skipped.add("domain");
    skipped.add("dnsProvider");
  }
  return skipped;
}

/** Requirements fields that must have an answer (from the answers, previous run or inference). */
const REQUIRED: readonly QuestionId[] = [
  "expectedMonthlyUsers",
  "budgetMonthly",
  "provider",
  "region",
  "uptime",
  "dataCriticality",
];

const DESCRIPTIONS: Record<QuestionId, string> = {
  expectedMonthlyUsers: "expected monthly users",
  budgetMonthly: "monthly hosting budget",
  provider: "cloud provider",
  region: "where most users are",
  uptime: "acceptable downtime",
  dataCriticality: "how bad losing data would be",
  domain: "domain",
  dnsProvider: "DNS provider",
  keepExternalServices: "whether to keep each hosted service",
  objectStorage: "where OpsCrew creates the bucket",
  workerCommands: "commands of the workers",
  contactEmail: "contact email",
  notes: "notes",
  appDir: "app to deploy",
  signImages: "sign images",
  deployTags: "tag deploys",
  encryptData: "encrypt the app's data at rest",
};

/** Fields whose values are lower-cased enum strings. */
const ENUM_FIELDS: ReadonlySet<QuestionId> = new Set([
  "expectedMonthlyUsers",
  "provider",
  "region",
  "uptime",
  "dataCriticality",
  "dnsProvider",
  "deployTags",
]);

/** Keys of a requirements file that are not answers; accepted and ignored. */
const IGNORED_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "answeredAt"]);

const QUESTION_IDS: readonly QuestionId[] = QuestionIdSchema.options;

/**
 * Normalises a domain answer: trims, lower-cases and removes a scheme (`https://`), any path,
 * query or port, and trailing dots. `https://App.Example.com/` → `app.example.com`.
 */
export function normaliseDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "");
}

const MONEY_TEXT =
  /^(€|\$|eur|usd)?\s*(\d+(?:[.,]\d{1,2})?)\s*(€|\$|eur|usd)?\s*(?:(?:\/|per\s+|a\s+)\s*mo(?:nth)?)?$/i;

function currencyOf(symbol: string | undefined): Money["currency"] | undefined {
  if (symbol === undefined) return undefined;
  const s = symbol.toLowerCase();
  return s === "$" || s === "usd" ? "USD" : "EUR";
}

/**
 * Parses a budget answer: `{ amount, currency }`, a number (EUR) or text such as `10`, `10 EUR`,
 * `€10`, `$20/month`. Returns `undefined` when the answer is not a recognisable amount.
 */
export function parseMoney(value: unknown): Money | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? { amount: value, currency: "EUR" } : undefined;
  }
  if (typeof value === "string") {
    const match = MONEY_TEXT.exec(value.trim());
    if (!match) return undefined;
    const [, before, amount, after] = match;
    if (before !== undefined && after !== undefined) return undefined;
    return {
      amount: Number((amount ?? "").replace(",", ".")),
      currency: currencyOf(before ?? after) ?? "EUR",
    };
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const amount = typeof record.amount === "string" ? Number(record.amount.trim()) : record.amount;
    if (typeof amount !== "number" || !Number.isFinite(amount)) return undefined;
    const currency =
      record.currency === undefined
        ? "EUR"
        : typeof record.currency === "string"
          ? record.currency.trim().toUpperCase()
          : record.currency;
    if (currency !== "EUR" && currency !== "USD") return undefined;
    return { amount, currency };
  }
  return undefined;
}

/**
 * The `keepExternalServices` answers (FR-1315): every hosted service the app uses (`hosted`) is
 * kept unless an answer says otherwise, each previous answer carries over kind by kind, and a
 * given answer wins: `true` or `false` for every hosted service, a mapping by kind, or the kinds to
 * keep as text or a list. Anything else is left for the schema to refuse.
 */
function keepAnswers(
  given: unknown,
  previous: Requirements["keepExternalServices"] | undefined,
  hosted: readonly string[],
): unknown {
  const keep: Record<string, unknown> = {
    ...Object.fromEntries(hosted.map((kind) => [kind, true])),
    ...previous,
  };
  const kinds =
    typeof given === "string" ? given.split(/[\s,]+/) : Array.isArray(given) ? given : undefined;
  if (typeof given === "boolean") {
    for (const kind of hosted) keep[kind] = given;
  } else if (isRecord(given)) {
    Object.assign(keep, given);
  } else if (kinds !== undefined) {
    for (const kind of kinds) {
      if (typeof kind !== "string") return given;
      if (kind.trim() !== "") keep[kind.trim().toLowerCase()] = true;
    }
  } else if (given !== undefined) {
    return given;
  }
  return keep;
}

/** The earlier `keepExternalServices` answers that keep a service where it is hosted. */
function keptWhereHosted(
  previous: Requirements["keepExternalServices"] | undefined,
): Requirements["keepExternalServices"] {
  return Object.fromEntries(Object.entries(previous ?? {}).filter(([, kept]) => kept));
}

/**
 * Turns interview answers into validated requirements. Answers that were not given fall back to
 * the previous requirements, then to answers inferred from `facts`. The domain is normalised; without
 * a domain the DNS provider is `none`. The app folder (`appDir`) is normalised and, when
 * `appCandidates` is given, must be one of them; without an answer it comes from facts that
 * describe a chosen app folder, then from the previous requirements. For a server the user already
 * has (`provider: own`), a new one OpsCrew creates on the user's own hardware (a provider whose
 * servers are set up by host plans, but not one whose servers are ordered in its portal and
 * adopted, which the region places) an existing Portainer (`provider: portainer`) or an existing
 * Kubernetes cluster (`provider: kubernetes`) no region is needed and none is recorded; their
 * follow-up answers (`server.*`, `portainer.*`, `kubernetes.*`) are not requirements (see
 * `splitFollowUps`). Cloudflare's hosting, GitHub Pages and a hosting account record no region
 * either, and a hosting account's follow-ups (`hosting.*`) are no requirements. Throws
 * `OpsCrewError("INVALID_INPUT")` listing unknown keys, missing required answers or invalid values.
 */
export function answersToRequirements(
  answers: InterviewAnswers,
  options: AnswersToRequirementsOptions,
): Requirements {
  const unknown = Object.keys(answers).filter(
    (key) => !IGNORED_KEYS.has(key) && !(QUESTION_IDS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      // A name with quotes or spaces in it is shown quoted, so it never reads as a valid one (#142).
      `Unknown answer${unknown.length === 1 ? "" : "s"}: ${unknown.map((key) => (/^[\w.-]+$/.test(key) ? key : JSON.stringify(key))).join(", ")}.`,
      { hint: `Valid answer names are: ${QUESTION_IDS.join(", ")}.` },
    );
  }

  const context: InterviewContext =
    options.inferredProvider !== undefined ? { inferredProvider: options.inferredProvider } : {};
  if (options.mailServer === true) context.mailServer = true;
  const inferred: Partial<Record<QuestionId, unknown>> =
    options.facts !== undefined ? inferredAnswers(options.facts, context) : {};
  // The provider is always recorded: previous answer, else the token inference, else Hetzner.
  inferred.provider ??= defaultProvider(undefined, context);
  // An app folder chosen in the analysis (`opscrew analyze --dir`) wins over an older answer.
  if (options.facts !== undefined && !describesRoot(options.facts)) {
    inferred.appDir = options.facts.appDir;
  }
  const appCandidates = options.appCandidates ?? [];
  const previous = options.previous as Partial<Record<QuestionId, unknown>> | undefined;
  const given = (id: QuestionId) => Object.hasOwn(answers, id) && !isBlank(answers[id]);
  // A server the user already has (or runs Portainer on) stays where it is: no region is asked
  // for or recorded.
  const chosenProvider = resolveChosenProvider(answers, options.previous, context);
  const createdServer = chosenProvider !== undefined && setsUpByHostPlan(chosenProvider);
  const noRegion = !targetNeedsRegion(chosenProvider);
  const noDomain = !targetNeedsDomain(chosenProvider);
  const noBudget = options.noBudget === true || !targetNeedsBudget(chosenProvider);
  const required: readonly QuestionId[] = [
    ...REQUIRED.filter(
      (id) => !(noRegion && id === "region") && !(noBudget && id === "budgetMonthly"),
    ),
    ...(appCandidates.length > 1 ? (["appDir"] as const) : []),
  ];
  const pick = (id: QuestionId): unknown => {
    if (noRegion && id === "region") return undefined;
    if (noDomain && (id === "domain" || id === "dnsProvider")) return undefined;
    if (given(id)) return answers[id];
    // An explicit empty answer clears an optional field instead of reusing the previous value.
    if (Object.hasOwn(answers, id) && !required.includes(id)) return undefined;
    // Switching away from a server target does not carry over an earlier server's encryptData.
    if (id === "encryptData" && chosenProvider !== undefined && !onOneServer(chosenProvider)) {
      return undefined;
    }
    if (id === "appDir") return inferred.appDir ?? previous?.appDir;
    if (id === "budgetMonthly") {
      // An earlier budget of 0 (a shared server or already-owned target) does not carry over to a
      // priced target: ask for one there.
      if (!noBudget && options.previous?.budgetMonthly.amount === 0) return undefined;
      // Switching from a priced target to an already-owned/unpriced target resets the omitted
      // budget to 0 EUR instead of carrying over the old cloud budget.
      if (
        !targetNeedsBudget(chosenProvider) &&
        options.previous !== undefined &&
        targetNeedsBudget(options.previous.provider)
      ) {
        return undefined;
      }
    }
    return previous?.[id] ?? inferred[id];
  };

  const missing = required.filter((id) => isBlank(pick(id)));
  if (missing.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Some required answers are missing: ${missing.map((id) => `${id} (${DESCRIPTIONS[id]})`).join(", ")}.`,
      {
        hint: "Add them to the answers file, or run `opscrew interview` in a terminal to answer the questions.",
      },
    );
  }

  const problems: string[] = [];
  const draft: Record<string, unknown> = {
    schemaVersion: 1,
    answeredAt: options.now.toISOString(),
  };
  draft.keepExternalServices = keepAnswers(
    given("keepExternalServices") ? answers.keepExternalServices : undefined,
    // OpsCrew runs no service in a cluster: one it ran on an earlier target is hosted from now on.
    chosenProvider === "kubernetes"
      ? keptWhereHosted(options.previous?.keepExternalServices)
      : options.previous?.keepExternalServices,
    options.facts === undefined ? [] : hostedKinds(options.facts),
  );
  for (const id of QUESTION_IDS) {
    if (id === "keepExternalServices") continue;
    let value = pick(id);
    if (isBlank(value)) continue;
    if (ENUM_FIELDS.has(id) && typeof value === "string") value = value.trim().toLowerCase();
    if (id === "budgetMonthly") {
      const money = parseMoney(value);
      if (money === undefined) {
        problems.push("budgetMonthly: write an amount such as `10 EUR` or `20 USD`");
        continue;
      }
      if (money.amount <= 0 && !noBudget && given(id)) {
        problems.push("budgetMonthly: write an amount above 0, such as `10 EUR` or `20 USD`");
        continue;
      }
      value = money;
    }
    if (id === "domain" && typeof value === "string") value = normaliseDomain(value);
    if ((id === "contactEmail" || id === "notes") && typeof value === "string") {
      value = value.trim();
    }
    if (id === "appDir" && typeof value === "string") {
      value = normalizeAppDir(value);
      if (given(id) && appCandidates.length > 0 && !appCandidates.includes(value as string)) {
        problems.push(
          `appDir: ${JSON.stringify(String(answers[id]).trim().slice(0, 200))} is not one of the apps OpsCrew found (${appCandidates.join(", ")})`,
        );
        continue;
      }
    }
    if (isBlank(value)) continue;
    draft[id] = value;
  }
  if (noBudget) draft.budgetMonthly ??= { amount: 0, currency: "EUR" };
  if (draft.domain === undefined) draft.dnsProvider = "none";
  else draft.dnsProvider ??= "cloudflare";

  const parsed = RequirementsSchema.safeParse(draft);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path.join(".") || "(answers)";
      if (field.startsWith("budgetMonthly") && problems.some((p) => p.startsWith("budgetMonthly")))
        continue;
      problems.push(
        issue.code === "invalid_value"
          ? `${field} must be one of ${issue.values.map(String).join(", ")}`
          : `${field}: ${issue.message}`,
      );
    }
  } else {
    // A Hetzner or DigitalOcean server is always served behind Cloudflare's proxy when its
    // domain is on Cloudflare; a server the user owns (also one OpsCrew creates on their own
    // hardware), a Portainer or a Kubernetes cluster is checked with its serving answer. A Worker's custom domain,
    // GitHub Pages and a hosting account (DNS only) get certificates of their own.
    const { provider: chosen, dnsProvider, domain } = parsed.data;
    const deep =
      chosen !== "own" &&
      !createdServer &&
      chosen !== "portainer" &&
      chosen !== "kubernetes" &&
      chosen !== "hosting" &&
      !isServerlessProvider(chosen) &&
      // A mail server's records are never proxied.
      options.mailServer !== true &&
      dnsProvider === "cloudflare" &&
      domain !== undefined
        ? deepDomainProblem(
            domain,
            "answer other for dnsProvider to manage its DNS yourself, without Cloudflare's proxy",
          )
        : undefined;
    if (deep !== undefined) problems.push(`domain: ${deep.reason}; ${deep.next}`);
  }
  if (problems.length > 0) {
    throw new OpsCrewError("INVALID_INPUT", `Some answers are not valid: ${problems.join("; ")}.`, {
      hint: "Fix the answers shown above and run `opscrew interview` again.",
    });
  }
  return parsed.data as Requirements;
}
