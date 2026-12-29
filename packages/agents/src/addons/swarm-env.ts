/**
 * Secret and environment resolution for dedicated Docker Swarm add-on stacks (`opscrew-<addon>`,
 * Feature 113 B3).
 *
 * Security invariants:
 * - Generates or reads persistent 0600 secrets from `.opscrew/` (or explicit env vars) and registers
 *   every secret literal with `deps.redactor` before returning.
 * - Never prints, logs, or writes secrets into stack files or plans.
 * - Fails closed (`PHASE_PRECONDITION`) if any required `envKeys` entry is missing or empty.
 */
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OpsCrewError, readTextIfExists, writeFileAtomic } from "@opscrew/core";
import { SWARM_GITEA_HTTP_PORT, type SwarmAddonKind } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  BESZEL_EMAIL,
  ensureBeszelHubSecrets,
  readBeszelSecrets,
  readGrafanaToken,
} from "./secrets";

async function ensureLocalSecret(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  fileName: string,
  label: string,
  generate: () => string,
): Promise<string> {
  const file = join(deps.paths.stateDir, fileName);
  const existing = (await readTextIfExists(file))?.trim();
  if (existing !== undefined && existing.length >= 16) {
    deps.redactor.addLiteral(existing, label);
    return existing;
  }
  const created = generate();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, `${created}\n`, { mode: 0o600 });
  deps.redactor.addLiteral(created, label);
  return created;
}

/**
 * Resolves and validates every environment variable interpolated by a rendered Swarm add-on stack
 * (`envKeys`), registering every secret with `deps.redactor` and failing closed when any required
 * value is missing or empty (B3).
 */
export async function resolveSwarmAddonEnv(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "env">,
  plan: DeployPlan,
  kind: SwarmAddonKind,
  envKeys: readonly string[],
): Promise<Record<string, string>> {
  if (envKeys.length === 0) return {};
  const values: Record<string, string> = {};

  if (kind === "monitoring") {
    const fromEnv = deps.env.OPSCREW_GRAFANA_PASSWORD?.trim();
    if (fromEnv) {
      deps.redactor.addLiteral(fromEnv, "grafana-password");
      values.OPSCREW_GRAFANA_PASSWORD = fromEnv;
    } else {
      values.OPSCREW_GRAFANA_PASSWORD = await ensureLocalSecret(
        deps,
        "swarm_grafana_password",
        "grafana-password",
        () => randomBytes(24).toString("base64url"),
      );
    }
  } else if (kind === "gitea") {
    const fromEnv = deps.env.GITEA_SECRET_KEY?.trim();
    if (fromEnv) {
      deps.redactor.addLiteral(fromEnv, "gitea-secret-key");
      values.GITEA_SECRET_KEY = fromEnv;
    } else {
      values.GITEA_SECRET_KEY = await ensureLocalSecret(
        deps,
        "swarm_gitea_secret_key",
        "gitea-secret-key",
        () => randomBytes(32).toString("hex"),
      );
    }
    const rootUrl =
      deps.env.GITEA_ROOT_URL?.trim() ||
      (plan.gitea?.hostname
        ? `https://${plan.gitea.hostname}/`
        : `http://127.0.0.1:${SWARM_GITEA_HTTP_PORT}/`);
    values.GITEA_ROOT_URL = rootUrl;
  } else if (kind === "beszel") {
    const beszel = plan.observability?.beszel;
    if (beszel?.mode === "agent") {
      const stored = await readBeszelSecrets(deps);
      const token =
        deps.env.OPSCREW_BESZEL_TOKEN?.trim() ||
        deps.env.BESZEL_TOKEN?.trim() ||
        (stored?.mode === "agent" ? stored.token : undefined);
      if (token) {
        deps.redactor.addLiteral(token, "beszel-token");
        values.BESZEL_TOKEN = token;
      }
      const key = deps.env.BESZEL_KEY?.trim() || beszel.hubKey?.trim();
      if (key) values.BESZEL_KEY = key;
      const hubUrl = deps.env.BESZEL_HUB_URL?.trim() || beszel.hubUrl?.trim();
      if (hubUrl) values.BESZEL_HUB_URL = hubUrl;
    } else {
      const secrets = await ensureBeszelHubSecrets(deps);
      values.BESZEL_USER_EMAIL = BESZEL_EMAIL;
      values.BESZEL_PASSWORD = secrets.password;
      values.BESZEL_KEY = secrets.hubPublicKey;
      values.BESZEL_TOKEN = secrets.token;
    }
  } else if (kind === "grafana-cloud") {
    const gc = plan.observability?.grafanaCloud;
    const apiKey =
      deps.env.OPSCREW_GRAFANA_CLOUD_TOKEN?.trim() ||
      deps.env.GRAFANA_API_KEY?.trim() ||
      (await readGrafanaToken(deps));
    if (apiKey) {
      deps.redactor.addLiteral(apiKey, "grafana-cloud-token");
      values.GRAFANA_API_KEY = apiKey;
    }
    const metricsUrl = gc?.metrics?.url?.trim() || deps.env.GRAFANA_METRICS_URL?.trim();
    const metricsUser = gc?.metrics?.user?.trim() || deps.env.GRAFANA_METRICS_USER?.trim();
    const logsUrl = gc?.logs?.url?.trim() || deps.env.GRAFANA_LOGS_URL?.trim();
    const logsUser = gc?.logs?.user?.trim() || deps.env.GRAFANA_LOGS_USER?.trim();
    if (metricsUrl) values.GRAFANA_METRICS_URL = metricsUrl;
    if (metricsUser) values.GRAFANA_METRICS_USER = metricsUser;
    if (logsUrl) values.GRAFANA_LOGS_URL = logsUrl;
    if (logsUser) values.GRAFANA_LOGS_USER = logsUser;
  }

  // Fill any remaining env key from deps.env if explicitly provided, then fail closed on missing.
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const key of envKeys) {
    const resolved = values[key] ?? deps.env[key]?.trim();
    if (resolved === undefined || resolved === "") {
      missing.push(key);
    } else {
      out[key] = resolved;
    }
  }
  if (missing.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot deploy Swarm add-on "${kind}": missing required ${missing.length === 1 ? "value" : "values"} (${missing.join(", ")}). Nothing was changed.`,
      {
        hint: `Set ${missing.join(", ")} (or configure the add-on's secrets file) and run the command again.`,
      },
    );
  }
  return out;
}
