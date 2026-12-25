/**
 * Override engine for `opscrew design --set <component>.<field>=<value>` on Azure targets
 * (Feature 038, T3802, ADR 0040 D6). Re-validates guardrails, re-prices, and returns a plain-English
 * cost & field diff before apply.
 */
import type { AzureTarget } from "@opscrew/plan-schema";
import { AzureProviderError } from "./connector";
import { azureComputeDefaults } from "./design";
import { azurePostgresExtensions } from "./extensions";
import { azureComponentUsd, estimateAzureMonthlyCost, roundUsd } from "./pricing";
import { StandaloneAzureTargetSchema } from "./schema";
import { azureDatabaseTls } from "./services";
import { checkAzureDatabaseDisk, DATA_SUBNET } from "./sizes";

export interface AzureOverrideEntry {
  readonly path: string;
  readonly rawValue: string;
  readonly value: string | number | boolean;
}

export interface AzureOverrideResult {
  readonly target: AzureTarget;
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

export function parseAzureSetFlag(expr: string): AzureOverrideEntry {
  const eq = expr.indexOf("=");
  if (eq <= 0 || eq === expr.length - 1) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `Invalid --set override "${expr}": expected <component>.<field>=<value> (for example, network.natGateway=false or database.zoneRedundant=true).`,
    );
  }
  const path = expr.slice(0, eq).trim();
  const rawValue = expr.slice(eq + 1).trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z][a-zA-Z0-9_-]*)*$/.test(path)) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `Invalid --set path "${path}": use dot-separated field names such as database.zoneRedundant or observability.logsRetentionDays.`,
    );
  }
  return { path, rawValue, value: parseScalar(rawValue) };
}

/** Why the plan has a service that isn't OpsCrew's choice, whose reasons no longer count. */
const CHOSEN = "Chosen with --set, or kept from the earlier design.";

/** Puts the app on `service`, with the settings that go with it and those that were given. */
function switchCompute(draft: AzureTarget, service: string): void {
  const { compute } = draft.components;
  if (compute === undefined) return;
  if (compute.service !== service) {
    const old = azureComputeDefaults(compute.service, draft.preset);
    const given = Object.entries(compute.config).filter(([name, value]) => old[name] !== value);
    compute.config = {
      ...azureComputeDefaults(service, draft.preset),
      ...Object.fromEntries(given),
    };
    compute.why = CHOSEN;
  }
  compute.service = service;
  compute.monthlyCostUsd = azureComponentUsd(
    "compute",
    service,
    compute.config,
    compute.monthlyCostUsd,
    draft.region,
  );
  const { network } = draft.components;
  if (service !== "container-apps" || network?.config[DATA_SUBNET.setting] === undefined) return;
  // The data task runs beside the app there, and needs nothing of its own.
  delete network.config[DATA_SUBNET.setting];
  network.monthlyCostUsd = azureComponentUsd(
    "network",
    network.service,
    network.config,
    network.monthlyCostUsd,
    draft.region,
  );
}

export function applyAzureOverrides(
  target: AzureTarget,
  expressions: readonly string[],
): AzureOverrideResult {
  const before = estimateAzureMonthlyCost(target);
  const draft: AzureTarget = structuredClone(target);
  const changes: string[] = [];

  for (const expr of expressions) {
    const entry = parseAzureSetFlag(expr);
    const parts = entry.path.split(".");
    const [head, field, sub] = parts;

    if (parts.length === 1 && (head === "region" || head === "preset" || head === "compute")) {
      const prev = draft[head];
      (draft as unknown as Record<string, unknown>)[head] = entry.value;
      if (head === "compute" && typeof entry.value === "string") switchCompute(draft, entry.value);
      changes.push(`${head}: ${String(prev)} -> ${String(entry.value)}`);
      continue;
    }

    if (head === "pins" && field !== undefined && parts.length === 2) {
      const prev = (draft.pins as Record<string, unknown>)[field];
      (draft.pins as Record<string, unknown>)[field] = entry.value;
      changes.push(`pins.${field}: ${String(prev ?? "unset")} -> ${String(entry.value)}`);
      continue;
    }

    if (head === "observability" && field !== undefined && parts.length === 2) {
      const prev = (draft.observability as Record<string, unknown>)[field];
      (draft.observability as Record<string, unknown>)[field] = entry.value;
      changes.push(`observability.${field}: ${String(prev)} -> ${String(entry.value)}`);
      continue;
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
        throw new AzureProviderError(
          "INVALID_INPUT",
          `Unknown Azure component "${head}" in --set ${expr}. Available components: ${known}.`,
        );
      }
      if (field === "service" && parts.length === 2 && typeof entry.value === "string") {
        const prev = comp.service;
        if (head === "compute") {
          (draft as unknown as Record<string, unknown>).compute = entry.value;
          switchCompute(draft, entry.value);
          changes.push(`compute.service: ${prev} -> ${entry.value}`);
          continue;
        }
        if (prev !== entry.value) comp.why = CHOSEN;
        comp.service = entry.value;
        comp.monthlyCostUsd = azureComponentUsd(
          head,
          comp.service,
          comp.config,
          comp.monthlyCostUsd,
          draft.region,
        );
        changes.push(`${head}.service: ${prev} -> ${entry.value}`);
        continue;
      }
      const configKey = field === "config" && sub !== undefined ? sub : field;
      const prev = comp.config[configKey];
      comp.config[configKey] = entry.value;
      comp.monthlyCostUsd = azureComponentUsd(
        head,
        comp.service,
        comp.config,
        comp.monthlyCostUsd,
        draft.region,
      );
      changes.push(`${head}.${configKey}: ${String(prev ?? "unset")} -> ${String(entry.value)}`);
      continue;
    }

    throw new AzureProviderError("INVALID_INPUT", `Unsupported --set override "${expr}".`);
  }

  if (draft.region !== target.region) {
    for (const [name, one] of Object.entries(draft.components)) {
      const { service, config, monthlyCostUsd } = one;
      one.monthlyCostUsd = azureComponentUsd(name, service, config, monthlyCostUsd, draft.region);
    }
  }

  const parsed = StandaloneAzureTargetSchema.safeParse(draft);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.join(".") ?? "target";
    throw new AzureProviderError(
      "INVALID_INPUT",
      `Override rejected at ${where}: ${first?.message ?? "invalid Azure target"}.`,
    );
  }

  azurePostgresExtensions(parsed.data);
  azureDatabaseTls(parsed.data);
  checkAzureDatabaseDisk(parsed.data);

  const after = estimateAzureMonthlyCost(parsed.data);
  return {
    target: parsed.data,
    beforeMonthlyUsd: before.totalMonthlyUsd,
    afterMonthlyUsd: after.totalMonthlyUsd,
    deltaMonthlyUsd: roundUsd(after.totalMonthlyUsd - before.totalMonthlyUsd),
    changes,
    warnings: after.warnings,
  };
}
