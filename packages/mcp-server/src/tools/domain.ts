import type { McpServer } from "@modelcontextprotocol/server";
import {
  type DomainComparison,
  REGISTRAR_IDS,
  REGISTRAR_NAMES,
  searchDomains,
} from "@opscrew/agents";
import type { DomainCheck, Money, RegistrarId } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { projectDirInput, runTool } from "./shared";

/** What the user runs in a terminal to buy a domain (there is no purchase tool on purpose). */
const DOMAIN_BUY_COMMAND = "npx opscrew domain buy <domain>";

/** The buy command for a registrar (`--registrar` only when it is not Cloudflare). */
const buyCommand = (registrar: RegistrarId) =>
  registrar === "cloudflare"
    ? DOMAIN_BUY_COMMAND
    : `${DOMAIN_BUY_COMMAND} --registrar ${registrar}`;

const money = (m: Money | undefined) =>
  m === undefined ? "unknown" : `${m.amount.toFixed(2)} ${m.currency}`;

function plainReason(check: DomainCheck): string {
  const reason = (check.reason ?? "it is not available").trim().replace(/\.$/, "");
  return `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;
}

function line(check: DomainCheck): string {
  if (check.registrable) {
    return `- ${check.domain}: available, first year ${money(check.firstYear)}, renewal ${money(check.renewal)} per year`;
  }
  return `- ${check.domain}: cannot be bought through OpsCrew. ${plainReason(check)}`;
}

/** One name with every registrar's offer, in the order `searchDomains` gave (price only). */
function comparisonLines(entry: DomainComparison): string {
  const offers = entry.offers.map((offer) => {
    const name = REGISTRAR_NAMES[offer.registrar];
    if (!offer.registrable) {
      return `  - ${name}: cannot be bought through OpsCrew. ${plainReason(offer)}`;
    }
    const note = offer.note === undefined ? "" : ` (${offer.note})`;
    return `  - ${name}: first year ${money(offer.firstYear)}, renewal ${money(offer.renewal)} per year${note}`;
  });
  return [`- ${entry.domain}:`, ...offers].join("\n");
}

const buyNext = (command: string, setUp: string) =>
  `\n\nTo buy one, the user runs \`${command}\` in their own terminal: it shows the price and asks them to type the domain to confirm (scripts need --confirm and --max-price). OpsCrew then sets up ${setUp}.`;

const CLOUDFLARE_SET_UP = "the Cloudflare zone, DNSSEC, auto-renew and the plan's domain";
const ELSEWHERE_SET_UP =
  "the Cloudflare zone, points the domain at it and records the plan's domain";

/**
 * `opscrew_domain_check`: `opscrew domain search` for the agent. Checks names live with the
 * Cloudflare registrar (default), at Porkbun, Namecheap or GoDaddy (`registrar`), or at every
 * configured registrar side by side (`compare`, sorted by price only). Read-only; buying and
 * connecting a domain are terminal-only (`npx opscrew domain buy` / `connect`).
 */
export function registerDomainCheckTool(server: McpServer, deps: ResolvedMcpDeps): void {
  server.registerTool(
    "opscrew_domain_check",
    {
      title: "Check domain availability",
      description:
        "Check whether a domain can be bought, with prices and name suggestions, at one or every registrar set up. Never buys: the user runs `npx opscrew domain buy <domain>` or `npx opscrew domain connect <domain>` in their terminal, where `npx opscrew domain status` shows a domain's expiry and `npx opscrew domain auto-renew on|off` sets its renewal.",
      inputSchema: z.object({
        ...projectDirInput,
        query: z
          .string()
          .min(1)
          .max(253)
          .describe("A name or domain, e.g. shopapp or shopapp.com."),
        account: z
          .string()
          .min(1)
          .optional()
          .describe("Cloudflare account id, when the token has several."),
        registrar: z
          .enum(REGISTRAR_IDS)
          .optional()
          .describe("Check here instead of Cloudflare; not with compare."),
        compare: z
          .boolean()
          .optional()
          .describe("Compare every registrar set up; not with registrar."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ projectDir, query, account, registrar, compare }, ctx) =>
      runTool(deps, ctx, "opscrew_domain_check", projectDir, async (call) => {
        if (compare === true && registrar !== undefined) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "opscrew_domain_check takes either `registrar` or `compare`, not both.",
            {
              hint: "Pass `registrar` to check one registrar, or `compare: true` to list every registrar's price side by side.",
            },
          );
        }
        const accountInput = {
          ...(account !== undefined ? { account } : {}),
          accountOption: "the `account` input of opscrew_domain_check",
        };
        const phaseDeps = await call.phaseDeps();

        if (compare === true) {
          const result = await searchDomains(phaseDeps, { query, compare: true, ...accountInput });
          const comparison = result.comparison ?? [];
          const header =
            "Compared live at every registrar that is set up, cheapest renewal first (sorted by price only).";
          const body =
            comparison.length === 0
              ? "The registrars returned no names for this search; try another name."
              : comparison.map(comparisonLines).join("\n");
          const next = comparison.some((c) => c.offers.some((o) => o.registrable))
            ? `\n\nTo buy one, the user runs \`${DOMAIN_BUY_COMMAND} --registrar <id>\` in their own terminal (without --registrar for Cloudflare): it shows the price and asks them to type the domain to confirm (scripts need --confirm and --max-price). OpsCrew then sets up the Cloudflare zone, points the domain at it and records the plan's domain.`
            : "";
          return {
            text: `${header}\n${body}${next}`,
            data: {
              account: result.account,
              comparison,
              buyCommand: `${DOMAIN_BUY_COMMAND} [--registrar <id>]`,
            },
          };
        }

        if (registrar !== undefined && registrar !== "cloudflare") {
          const result = await searchDomains(phaseDeps, { query, registrar });
          const name = REGISTRAR_NAMES[registrar];
          const body =
            result.results.length === 0
              ? `${name} returned no names for this search; try another name.`
              : result.results.map(line).join("\n");
          const command = buyCommand(registrar);
          const next = result.results.some((c) => c.registrable)
            ? buyNext(command, ELSEWHERE_SET_UP)
            : "";
          return {
            text: `Checked live with ${name}.\n${body}${next}`,
            data: { registrar, results: result.results, buyCommand: command },
          };
        }

        const result = await searchDomains(phaseDeps, { query, ...accountInput });
        const header = `Checked live with Cloudflare Registrar (account ${result.account.name}).`;
        const body =
          result.results.length === 0
            ? "Cloudflare returned no names for this search; try another name."
            : result.results.map(line).join("\n");
        const next = result.results.some((c) => c.registrable)
          ? buyNext(DOMAIN_BUY_COMMAND, CLOUDFLARE_SET_UP)
          : "";
        return {
          text: `${header}\n${body}${next}`,
          data: {
            registrar: "cloudflare",
            account: result.account,
            results: result.results,
            buyCommand: DOMAIN_BUY_COMMAND,
          },
        };
      }),
  );
}
