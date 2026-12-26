/**
 * What `opscrew provision` left of a mail server (feature 103), in the words the CLI and the MCP
 * server share. A mail server has no deploy run, deploy secret or pull request: what can be left
 * is a plan to approve, one that can't be made yet, or a DNS record someone else made.
 */
import { confirmFlags } from "../domain/mail-dns";
import { laterTexts } from "./more-plans";
import type { MailServerOutcome } from "./types";

/** How to replace each record of someone else's a run left, with `provision` as the command. */
export function mailReplaceLines(
  outcome: Pick<MailServerOutcome, "replaces">,
  provision: string,
): string[] {
  return outcome.replaces.map(
    ({ record, hash }) =>
      `OpsCrew didn't make the ${record} record that is there, so it stays. To replace it, run \`${provision} --approve ${hash}${confirmFlags(record)}\`.`,
  );
}

/**
 * What a mail server's `--plan-only` run says when no plan waits for approval, and whether nothing
 * at all is left (`upToDate`). `provision` is the command again for this environment.
 */
export function mailServerRest(
  outcome: MailServerOutcome,
  provision: string,
): { upToDate: boolean; text: string } {
  if (outcome.later.length > 0) {
    return {
      upToDate: false,
      text: [
        `Nothing to approve yet. ${laterTexts(outcome.later).join(" ")}`,
        ...mailReplaceLines(outcome, provision),
        `\`${provision}\` goes on from what is there, and asks before each change.`,
      ].join("\n"),
    };
  }
  if (outcome.replaces.length > 0) {
    return {
      upToDate: false,
      text: [
        "Nothing to apply: the server, mailcow and OpsCrew's own mail DNS records already match the plans.",
        ...mailReplaceLines(outcome, provision),
      ].join("\n"),
    };
  }
  const matching = outcome.dns
    ? "the server, mailcow and the mail DNS records already match"
    : "the server and mailcow already match";
  return { upToDate: true, text: `Nothing to apply: ${matching} the plans.` };
}
