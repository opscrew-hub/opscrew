import { convertMoney, EXCHANGE_RATE_NOTE, isUnpriced, priceLabel } from "@opscrew/agents";
import { formatMoney } from "@opscrew/core";
import { type DesignOption, isServerlessProvider, type Money } from "@opscrew/plan-schema";
import { cancelled, clackPrompts, type UiPrompts } from "./prompts";

/** Marker shown next to the recommended option. */
export const RECOMMENDED_MARKER = "★ recommended";

/** Marker shown next to the option the plan is on now. */
export const CURRENT_MARKER = "current choice";

export interface ChooseOptionOptions {
  /** Prompts to ask with (default clack). */
  prompts?: UiPrompts;
  /** Where the cost table is printed (normally `ctx.stdout`, which redacts). */
  write: (text: string) => void;
  /** The user's monthly budget, shown above the table and converted when currencies differ. */
  budget?: Money;
  /** The option the plan is on now, marked as the current choice. */
  currentId?: string;
}

const gb = (value: number) => `${Number.isInteger(value) ? value : value.toFixed(1)} GB`;

function pad(cells: string[][]): string[] {
  const widths = cells[0]?.map((_, i) => Math.max(...cells.map((row) => (row[i] ?? "").length)));
  return cells.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths?.[i] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
}

/** The markers of an option: the plan's current choice, the recommendation, or both. */
function markers(option: DesignOption, currentId: string | undefined): string[] {
  return [
    ...(option.id === currentId ? [CURRENT_MARKER] : []),
    ...(option.recommended ? [RECOMMENDED_MARKER] : []),
  ];
}

/**
 * Renders the design options as a plain-text table: id, server, size, location, monthly cost,
 * whether it fits the budget, and the current and recommended markers. Followed by each option's trade-offs and
 * where the prices come from. Deterministic, so it can be tested and printed anywhere.
 */
export function renderOptionsTable(
  options: readonly DesignOption[],
  budget?: Money,
  currentId?: string,
): string {
  const priced = options.filter((option) => !isUnpriced(option));
  // A site's option runs on no server: the column names its hosting instead.
  const sites = options.every((option) => isServerlessProvider(option.target.provider));
  const rows = [
    ["", "Option", sites ? "Hosting" : "Server", "Size", "Location", "Per month", "Budget", ""],
    ...options.map((option, index) => {
      const { target } = option;
      const unpriced = isUnpriced(option);
      // The user's Portainer (OpsCrew does not size the host) and a site with no server (on
      // Cloudflare's hosting or GitHub Pages): their sizes are placeholders.
      const unsized =
        option.target.provider === "portainer" || isServerlessProvider(option.target.provider);
      let monthly = unpriced ? "no server price" : formatMoney(option.cost.monthly);
      if (!unpriced && budget !== undefined && budget.currency !== option.cost.monthly.currency) {
        monthly += ` (≈ ${formatMoney(convertMoney(option.cost.monthly, budget.currency))})`;
      }
      return [
        `${index + 1}.`,
        option.id,
        unsized ? target.serverType : `${target.serverType} (${target.cpuType})`,
        unsized
          ? "-"
          : `${target.vcpus} vCPU, ${gb(target.memoryGb)} RAM, ${gb(target.diskGb)} ${unpriced ? "free disk" : "disk"}`,
        target.location,
        monthly,
        unpriced ? "-" : option.fitsBudget ? "fits" : "over budget",
        markers(option, currentId).join(", "),
      ];
    }),
  ];
  const lines = [""];
  if (budget !== undefined && priced.length > 0) {
    lines.push(`Your budget: ${formatMoney(budget)} per month`, "");
  }
  lines.push(...pad(rows), "");
  for (const option of options) {
    lines.push(`${option.title} (${option.id}): ${option.summary}`);
    for (const tradeoff of option.tradeoffs) lines.push(`  - ${tradeoff}`);
  }
  // A server the user owns or their Portainer has no price: no price source and no exchange rate
  // to name (FR-913, FR-1015).
  if (priced.length === 0) return `${lines.join("\n")}\n`;
  const labels = [...new Set(priced.map((option) => priceLabel(option.cost)))];
  lines.push("", `Prices: ${labels.join("; ")}.`);
  if (
    budget !== undefined &&
    priced.some((option) => option.cost.monthly.currency !== budget.currency)
  ) {
    lines.push(EXCHANGE_RATE_NOTE);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Prints the cost table and asks which option to use, starting on the recommended one. Returns the
 * chosen option id. Cancelling throws a user-facing error.
 */
export async function chooseOption(
  options: readonly DesignOption[],
  settings: ChooseOptionOptions,
): Promise<string> {
  const prompts = settings.prompts ?? clackPrompts;
  settings.write(renderOptionsTable(options, settings.budget, settings.currentId));
  const recommended = options.find((option) => option.recommended);
  const answer = await prompts.select({
    message: "Which option should OpsCrew plan?",
    options: options.map((option) =>
      isUnpriced(option)
        ? {
            value: option.id,
            label: `${option.title}: no server price (${option.target.provider === "portainer" ? "you already run it" : "you already pay for it"})`,
            hint: markers(option, settings.currentId).join(", "),
          }
        : {
            value: option.id,
            label: `${option.title}: ${formatMoney(option.cost.monthly)}/month`,
            hint: [
              option.fitsBudget ? "fits the budget" : "over budget",
              ...markers(option, settings.currentId),
            ].join(", "),
          },
    ),
    ...(recommended === undefined ? {} : { initialValue: recommended.id }),
  });
  if (prompts.isCancel(answer)) throw cancelled("the choice", "opscrew design");
  return answer;
}
