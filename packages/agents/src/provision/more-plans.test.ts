import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { followingPlans, laterTexts, morePlansText } from "./more-plans";
import type { LaterPlan } from "./types";

const HOST: LaterPlan & { plan: string } = {
  plan: "the host plan for the new server",
  why: "The host plan for the new server follows once the server exists.",
};
const RECORDS: LaterPlan & { plan: string } = {
  plan: "the plan for shop.example.com's records at Cloudflare",
  why: "This plan may change where shop.example.com points.",
  when: "if its address changes",
};
/** Something left that is no plan. */
const NO_PLAN: LaterPlan = { why: "The switch of db to separate logins isn't made." };

/** The line as the dashboard and scripts read it: they tell the two cases apart by its beginning. */
const lineOf = (later: LaterPlan[]) => morePlansText(followingPlans({ later }));

describe("the last line of a --plan-only run", () => {
  it("begins the same way whenever another approval follows", () => {
    expect(lineOf([HOST])).toBe(
      "More plans follow after this one: the host plan for the new server.",
    );
  });

  it("begins the same way whenever one follows only in some cases, and names the case", () => {
    expect(lineOf([RECORDS])).toBe(
      "More plans may follow after this one: the plan for shop.example.com's records at Cloudflare (if its address changes).",
    );
  });

  it("is one line with the first beginning and everything that follows when both apply", () => {
    expect(lineOf([RECORDS, HOST])).toBe(
      "More plans follow after this one: the plan for shop.example.com's records at Cloudflare (if its address changes) and the host plan for the new server.",
    );
  });

  it("isn't there when nothing follows, or what is left is no plan", () => {
    expect(lineOf([])).toBeUndefined();
    expect(lineOf([NO_PLAN])).toBeUndefined();
    expect(followingPlans({})).toEqual([]);
    expect(laterTexts([NO_PLAN, HOST])).toEqual([NO_PLAN.why, HOST.why]);
    expect(laterTexts(undefined)).toEqual([]);
  });

  it("names a plan once, as certain when one reason for it is, and a mail server's plans too", () => {
    const maybe = { ...HOST, when: "if it needs a change" };
    const mailServer = {
      dns: true,
      applied: { mailcow: false, dns: false },
      later: [HOST, RECORDS],
      replaces: [],
    };
    expect(followingPlans({ later: [maybe, NO_PLAN], mailServer })).toEqual([
      { plan: HOST.plan, certain: true },
      { plan: RECORDS.plan, certain: false, when: RECORDS.when },
    ]);
  });
});

describe("every sentence that says a plan comes later", () => {
  const SOURCES = join(import.meta.dirname, "..");
  /** The words such sentences use in OpsCrew's own output. */
  const SAYS =
    /\b(?:follows?|shown(?: and approved)?|approved) (?:only )?(?:once|after|on a later|when)\b|for the plans? (?:of the new setup|that follow)|\bsecond infrastructure plan|asks for (?:its|their|each|that) approval separately|has (?:a )?plans? of its own|can't be made yet/g;
  /** Not a `provision --plan-only` run's: a part of each sentence, and why it is no such case. */
  const OTHERS: readonly [file: string, words: string, why: string][] = [
    ["azure/provision.ts", "now that its records are in DNS", "that plan's own title"],
    ["destroy/own.ts", "the approved Cloudflare plan follows", "destroy, approved already"],
    ["destroy/portainer.ts", "the approved Cloudflare plan follows", "destroy, approved already"],
    ["dnssrv/records.ts", "comes later in this run", "an approval's note, in a run that applies"],
    ["portainer/change.ts", "The host plan follows once", "`opscrew portainer`, another command"],
    ["provision/dnssrv-edge.ts", "comes later in this run", "a note in a run that applies"],
    ["provision/more-plans.ts", "after this one: ", "the line itself"],
    ["rotate/inventory.ts", "gets a new password, shown once", "no plan"],
    ["snapshot/server.ts", "shown once it is taken", "no plan"],
    ["wordpress/install.ts", "shown once after the install", "no plan"],
  ];

  it("is the `why` of the result's data, which the last line is printed from", () => {
    const left: string[] = [];
    let checked = 0;
    for (const entry of readdirSync(SOURCES, { recursive: true, encoding: "utf8" })) {
      const file = entry.replaceAll("\\", "/");
      if (!file.endsWith(".ts") || /\.test\.ts$|__fixtures__|^testing\//.test(file)) continue;
      const source = readFileSync(join(SOURCES, entry), "utf8");
      for (const { index } of source.matchAll(SAYS)) {
        const before = source.slice(0, index);
        const line = source.slice(before.lastIndexOf("\n") + 1, source.indexOf("\n", index));
        if (/^\s*(?:\*|\/\/|\/\*)/.test(line)) continue;
        if (OTHERS.some(([at, words]) => at === file && line.includes(words))) continue;
        checked += 1;
        // The nearest thing it can belong to: a `why`, not a message printed or thrown on its own.
        const why = Math.max(before.lastIndexOf("why:"), before.lastIndexOf("why ="));
        const own = Math.max(before.lastIndexOf(";\n"), before.lastIndexOf("reporter."));
        if (why < own) left.push(`${file}: ${line.trim()}`);
      }
    }
    expect(left).toEqual([]);
    expect(checked).toBeGreaterThan(30);
  });

  it("has no exception that is gone", () => {
    for (const [file, words] of OTHERS) {
      const path = join(SOURCES, file);
      expect(existsSync(path) && readFileSync(path, "utf8").includes(words), file).toBe(true);
    }
  });
});
