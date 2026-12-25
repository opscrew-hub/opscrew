/**
 * Override engine for `opscrew design --set <component>.<field>=<value>` on GCP targets
 * (Feature 039, T3902, ADR 0040 D6). Re-validates guardrails, re-prices, and returns a plain-English
 * cost & field diff before apply.
 */
import type { GcpTarget } from "@opscrew/plan-schema";
import { gcpCacheMonthlyUsd, gcpDatabaseMonthlyUsd, requireGcpAppServices } from "./app-services";
import { GcpProviderError } from "./connector";
import { checkBucketSetting, gcpAppBucket, gcpBucketPrice } from "./file-access";
import {
  estimateGcpMonthlyCost,
  GCP_UNIT_RATES_USD,
  gcpComputeMonthlyUsd,
  gcpRegionMultiplier,
  regionalUsd,
  roundUsd,
} from "./pricing";
import { StandaloneGcpTargetSchema } from "./schema";

export interface GcpOverrideEntry {
  readonly path: string;
  readonly rawValue: string;
  readonly value: string | number | boolean;
}

export interface GcpOverrideResult {
  readonly target: GcpTarget;
  readonly beforeMonthlyUsd: number;
  readonly afterMonthlyUsd: number;
  readonly deltaMonthlyUsd: number;
  readonly changes: readonly string[];
  readonly warnings: readonly string[];
}

function parseScalar(raw: string): string | number | boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

export function parseGcpSetFlag(expr: string): GcpOverrideEntry {
  const eq = expr.indexOf("=");
  if (eq <= 0 || eq === expr.length - 1) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `Invalid --set override "${expr}": expected <component>.<field>=<value> (for example, network.cloudNat=false or database.regionalHa=true).`,
    );
  }
  const path = expr.slice(0, eq).trim();
  const rawValue = expr.slice(eq + 1).trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z][a-zA-Z0-9_-]*)*$/.test(path)) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `Invalid --set path "${path}": use dot-separated field names such as database.regionalHa or compute.minInstances.`,
    );
  }
  return { path, rawValue, value: parseScalar(rawValue) };
}

function repriceComponent(
  name: string,
  service: string,
  config: Record<string, string | number | boolean>,
  currentUsd: number,
  region: string,
): number {
  if (name === "network") {
    return config.cloudNat === true ? regionalUsd(GCP_UNIT_RATES_USD.cloudNatMonthly, region) : 0;
  }
  if (name === "edge") {
    return service === "global-alb-cloud-cdn"
      ? regionalUsd(GCP_UNIT_RATES_USD.globalAlbMonthly, region)
      : 0;
  }
  if (name === "compute") {
    return gcpComputeMonthlyUsd(service, config, region);
  }
  if (name === "database" && service.startsWith("cloud-sql-")) {
    return gcpDatabaseMonthlyUsd(config, region);
  }
  if (name === "cache") return gcpCacheMonthlyUsd(config, region);
  return currentUsd;
}

/** Moves the app to `service`, with its price and what serves its HTTPS there. */
function switchCompute(draft: GcpTarget, service: string): void {
  (draft as unknown as Record<string, unknown>).compute = service;
  const { compute, edge } = draft.components;
  if (compute !== undefined) {
    compute.service = service;
    compute.why =
      service === "compute-engine"
        ? "One Compute Engine server that runs the app with Docker Compose."
        : "Cloud Run v2 runs the app's container and scales it.";
    compute.monthlyCostUsd = repriceComponent(
      "compute",
      service,
      compute.config,
      compute.monthlyCostUsd,
      draft.region,
    );
  }
  if (edge === undefined) return;
  if (service === "compute-engine") {
    edge.service = "caddy-tls";
    edge.why =
      "Caddy on the server gets the domain's certificate; without a domain it serves HTTP.";
  } else if (edge.service === "caddy-tls") {
    edge.service = "cloud-run-default-tls";
    edge.why = "Built-in *.run.app HTTPS.";
  } else {
    return;
  }
  edge.monthlyCostUsd = 0;
  edge.config = { globalAlb: false, cloudCdn: false };
}

export function applyGcpOverrides(
  target: GcpTarget,
  expressions: readonly string[],
): GcpOverrideResult {
  const before = estimateGcpMonthlyCost(target);
  const draft: GcpTarget = structuredClone(target);
  const changes: string[] = [];

  for (const expr of expressions) {
    const entry = parseGcpSetFlag(expr);
    const parts = entry.path.split(".");
    const [head, field, sub] = parts;

    if (parts.length === 1 && (head === "region" || head === "preset" || head === "compute")) {
      const prev = draft[head];
      if (head === "compute") switchCompute(draft, String(entry.value));
      else (draft as unknown as Record<string, unknown>)[head] = entry.value;
      if (head === "region") {
        const factor = gcpRegionMultiplier(String(entry.value)) / gcpRegionMultiplier(String(prev));
        for (const component of Object.values(draft.components)) {
          component.monthlyCostUsd = roundUsd(component.monthlyCostUsd * factor);
        }
      }
      changes.push(`${head}: ${String(prev)} -> ${String(entry.value)}`);
      continue;
    }

    if (head === "pins" && field !== undefined && parts.length === 2) {
      const prev = (draft.pins as Record<string, unknown>)[field];
      (draft.pins as Record<string, unknown>)[field] = entry.value;
      changes.push(`pins.${field}: ${String(prev ?? "unset")} -> ${String(entry.value)}`);
      continue;
    }

    if (head === "observability") {
      throw new GcpProviderError(
        "INVALID_INPUT",
        `OpsCrew leaves the app's logs and alerts as Google Cloud sets them (30 days in Cloud Logging), so it doesn't take --set ${expr}. Change them in the Google Cloud console.`,
      );
    }

    if (head === "guardrails" && field !== undefined && parts.length === 2) {
      const prev = (draft.guardrails as Record<string, unknown>)[field];
      (draft.guardrails as Record<string, unknown>)[field] = entry.value;
      changes.push(`guardrails.${field}: ${String(prev)} -> ${String(entry.value)}`);
      continue;
    }

    if (head !== undefined && field !== undefined) {
      const comp = draft.components[head];
      if (comp === undefined) {
        const known = Object.keys(draft.components).join(", ");
        throw new GcpProviderError(
          "INVALID_INPUT",
          `Unknown GCP component "${head}" in --set ${expr}. Available components: ${known}.`,
        );
      }
      const configKey = field === "config" && sub !== undefined ? sub : field;
      if (head === "storage" && gcpAppBucket(draft) !== undefined) {
        checkBucketSetting(configKey, expr);
      }
      if (field === "service" && parts.length === 2 && typeof entry.value === "string") {
        const prev = comp.service;
        if (head === "compute") switchCompute(draft, entry.value);
        comp.service = entry.value;
        comp.monthlyCostUsd = repriceComponent(
          head,
          comp.service,
          comp.config,
          comp.monthlyCostUsd,
          draft.region,
        );
        changes.push(`${head}.service: ${prev} -> ${entry.value}`);
        continue;
      }
      const prev = comp.config[configKey];
      comp.config[configKey] = entry.value;
      comp.monthlyCostUsd = repriceComponent(
        head,
        comp.service,
        comp.config,
        comp.monthlyCostUsd,
        draft.region,
      );
      changes.push(`${head}.${configKey}: ${String(prev ?? "unset")} -> ${String(entry.value)}`);
      continue;
    }

    throw new GcpProviderError("INVALID_INPUT", `Unsupported --set override "${expr}".`);
  }

  const parsed = StandaloneGcpTargetSchema.safeParse(draft);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.join(".") ?? "target";
    throw new GcpProviderError(
      "INVALID_INPUT",
      `Override rejected at ${where}: ${first?.message ?? "invalid GCP target"}.`,
    );
  }

  requireGcpAppServices(parsed.data);
  const { storage } = parsed.data.components;
  if (storage !== undefined) Object.assign(storage, gcpBucketPrice(parsed.data));
  const after = estimateGcpMonthlyCost(parsed.data);
  return {
    target: parsed.data,
    beforeMonthlyUsd: before.totalMonthlyUsd,
    afterMonthlyUsd: after.totalMonthlyUsd,
    deltaMonthlyUsd: roundUsd(after.totalMonthlyUsd - before.totalMonthlyUsd),
    changes,
    warnings: after.warnings,
  };
}
