/**
 * The record that the app's server keeps of its signed releases (feature 123, FR-12312), which every login
 * there may read: what was tried and how it ended, what was refused and why, and the last look at the
 * repository. It holds the server program's own words, and nothing that the Git host wrote.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { signedReleaseState } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { harmless } from "../show";

/** A signed release that the server tried. */
export interface SignedTry {
  /** ISO 8601, by the server's clock, as every time here. */
  at: string;
  number: number;
  outcome: "started" | "released" | "failed" | "interrupted";
  /** Absent for one that was interrupted: the server notes only its number. */
  action?: "deploy" | "rollback";
  commit?: string;
  /** The key's name in the plan. */
  key?: string;
  /** Why it didn't succeed. */
  text?: string;
}

/** A tag that the server refused. */
export interface SignedRefusal {
  at: string;
  number: number;
  /** The key's name in the plan, or the fingerprint of one that isn't there; absent without a signature. */
  key?: string;
  /** A sentence, or more. */
  reason: string;
}

export interface SignedRecord {
  /** The server's clock. */
  now: string;
  /** Oldest first. */
  tries: SignedTry[];
  refusals: SignedRefusal[];
  /** The last look at the repository, in the server's words. */
  looked?: { at: string; text: string };
}

/** Lines of the record that are read: what a person may want to know now. */
const LINES = 50;

const TIME = "(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ)";
const TRY = new RegExp(
  `^try=${TIME} (\\d{1,9}) (started|released|failed|interrupted) (deploy|rollback|-) ([0-9a-f]{40,64}|-) ([a-z0-9-]+) (.*)$`,
);
const REFUSAL = new RegExp(
  `^refusal=${TIME} (\\d{1,9}) ([a-z0-9-]+|SHA256:[A-Za-z0-9+/=]+) (It .*)$`,
);
const LOOKED = new RegExp(`^looked=${TIME} (.+)$`);

const given = <K extends string, V extends string>(key: K, value: V | undefined) =>
  (value === undefined || value === "-" ? {} : { [key]: value }) as { [name in K]?: V };

/** The command that prints the record of `app`. */
export function signedRecordScript(app: string): string {
  const folder = signedReleaseState(app);
  return [
    "set -u",
    "date -u +now=%Y-%m-%dT%H:%M:%SZ",
    `if [ -d ${folder} ]; then echo set=yes; fi`,
    `tail -n ${LINES} ${folder}/releases 2> /dev/null | sed 's/^/try=/'`,
    `tail -n ${LINES} ${folder}/refusals 2> /dev/null | sed 's/^/refusal=/'`,
    `sed 's/^/looked=/' ${folder}/looked 2> /dev/null`,
    "true",
  ].join("\n");
}

/** What {@link signedRecordScript} printed; `undefined` on a server without signed releases. */
export function parseSignedRecord(stdout: string): SignedRecord | undefined {
  const record: SignedRecord = { now: "", tries: [], refusals: [] };
  let set = false;
  for (const line of stdout.split("\n")) {
    if (line === "set=yes") set = true;
    const now = new RegExp(`^now=${TIME}$`).exec(line)?.[1];
    if (now !== undefined) record.now = now;
    const [, tried, number, outcome, action, commit, key, text = ""] = TRY.exec(line) ?? [];
    if (tried !== undefined) {
      record.tries.push({
        at: tried,
        number: Number(number),
        outcome: outcome as SignedTry["outcome"],
        ...given("action", action as "deploy" | "rollback"),
        ...given("commit", commit),
        ...given("key", key),
        ...given("text", harmless(text, 1000)),
      });
    }
    const [, refused, refusedNumber, refusedKey, reason = ""] = REFUSAL.exec(line) ?? [];
    if (refused !== undefined) {
      record.refusals.push({
        at: refused,
        number: Number(refusedNumber),
        ...given("key", refusedKey),
        reason: harmless(reason, 1000),
      });
    }
    const [, looked, words = ""] = LOOKED.exec(line) ?? [];
    if (looked !== undefined) record.looked = { at: looked, text: harmless(words, 1000) };
  }
  return set && record.now !== "" ? record : undefined;
}

/** Reads the record, as the login deploy or any other; `undefined` when the server has none. */
export async function readSignedRecord(
  shell: RemoteExec,
  plan: Pick<DeployPlan, "app">,
): Promise<SignedRecord | undefined> {
  const result = await shell.run(signedRecordScript(plan.app.name), { timeoutMs: 60_000 });
  if (result.exitCode === 0) return parseSignedRecord(result.stdout);
  const reason = harmless(result.stderr.trim().split("\n").at(-1) ?? "").replace(/\.$/, "");
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read the signed releases on the app's server${reason === "" ? "" : `: ${reason}`}.`,
    { hint: "Check that the server answers (`opscrew status`), then try again." },
  );
}

/** The number of the last release that the server tried; 0 before the first. */
export const lastTried = ({ tries }: Pick<SignedRecord, "tries">): number =>
  Math.max(0, ...tries.map(({ number }) => number));
