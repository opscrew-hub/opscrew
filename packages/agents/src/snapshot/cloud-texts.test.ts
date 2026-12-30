/**
 * What the snapshots of a cloud's database say by cloud (feature 104), letter by letter: the words
 * come from the clouds' facts (feature 119).
 */
import type { ManagedCloudProviderId, ManagedCloudSnapshotEntry } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { CLOUD_FACTS, createTestPhaseDeps, MANAGED_CLOUDS, managedCloudProject } from "../testing";
import { signInLine } from "./cloud-drill";
import { chosen, lastWayBack } from "./cloud-restore";
import { olderText, type RestorePlanFacts, restoreLines, wayBackStays } from "./cloud-restore-plan";
import { withoutPassword } from "./cloud-restore-record";
import { snapshotScheduleOn } from "./index";

const AT = "2026-12-20T10:00:00.000Z";
const snapshot = (id: string): ManagedCloudSnapshotEntry => ({
  id,
  service: "rds-postgres",
  engine: "postgres",
  createdAt: AT,
  status: "available",
});

/** The line of a restore's approval on its way back, for a server of `size`. */
function wayBack(provider: ManagedCloudProviderId, size = "GP_Standard_D2s"): string | undefined {
  const facts: RestorePlanFacts = {
    provider,
    kind: "postgres",
    environment: "prod",
    flags: " --env prod",
    database: "app",
    instance: "shop-db",
    service: "rds-postgres",
    region: "eu",
    account: "the account 1",
    backup: snapshot("s1"),
    point: false,
    facts: { size, storageGb: 20, keepsDays: 7 },
    live: { at: "none" } as RestorePlanFacts["live"],
    course: "new",
    now: new Date(AT),
    chosen: { way: "beside" },
    loads: {},
    copyId: "copy",
    reused: false,
    login: undefined,
    leftovers: [],
    unknown: false,
    vanished: false,
    untouched: false,
    before: undefined,
    answers: undefined,
    older: [],
    files: "none",
    signIn: "",
    canStop: false,
  };
  return restoreLines(facts).find((line) => line.startsWith("The way back: "));
}

/** The first snapshot's sentence, up to how long it is kept. */
const first = (cloud: string) =>
  `The way back: Before anything is changed, ${cloud} takes a snapshot of the database as it is then, and OpsCrew waits until it is done and names it: \`opscrew restore <its id> --env prod\` brings that back.`;
const UNTIL = "It is kept until you delete it with `opscrew snapshot delete <its id> --env prod`";

describe("the way back that a restore takes first", () => {
  it("says how long each cloud keeps it and what it costs", () => {
    expect(wayBack("aws")).toBe(
      `${first("AWS")} ${UNTIL}, and counts as backup storage: AWS charges for that by the GB past what is free with your databases, and OpsCrew has no price for it.`,
    );
    expect(wayBack("azure")).toBe(
      `${first("Azure")} Azure keeps it for 7 days, as its daily ones, then deletes it. Backups up to the size of the server's disk cost nothing extra; Azure charges for more by the GB.`,
    );
    expect(wayBack("gcp")).toBe(
      `${first("Google Cloud")} ${UNTIL}, and costs about $0.08 a month for each GB, at most the size of the data.`,
    );
  });

  it("is a point in time where Azure takes no snapshot by hand", () => {
    expect(wayBack("azure", "B_Standard_B1ms")).toBe(
      "The way back: Azure takes no snapshot by hand of a server of this size (B_Standard_B1ms). The way back is its point in time right before the change, which OpsCrew names then: `opscrew restore <that time> --env prod` brings it back. Azure keeps it for 7 days, at no extra price.",
    );
    expect(wayBack("aws", "B_Standard_B1ms")).toContain("AWS takes a snapshot");
  });

  it("names the earlier ones, and what becomes of them", () => {
    const [one, two] = [[snapshot("a")], [snapshot("a"), snapshot("b")]];
    for (const id of ["aws", "gcp"] as const) {
      expect(olderText(id, [], "")).toBeUndefined();
      expect(olderText(id, one, "")).toBe(
        "Earlier restores took a snapshot first that is still there: a. It costs money until you delete it: `opscrew snapshot delete <its id>`.",
      );
      expect(olderText(id, two, "")).toBe(
        "Earlier restores took snapshots first that are still there: a and b. They cost money until you delete them: `opscrew snapshot delete <its id>`.",
      );
    }
    expect(olderText("azure", one, "")).toBe(
      "Earlier restores took a snapshot first that is still there: a. Azure deletes it by itself, as its daily ones.",
    );
    expect(olderText("azure", two, "")).toBe(
      "Earlier restores took snapshots first that are still there: a and b. Azure deletes each by itself, as its daily ones.",
    );
  });

  it("can also be a time right before the restore, at Azure", () => {
    const hint = (provider: ManagedCloudProviderId, service: string) =>
      withoutPassword(
        { paths: { stateDir: "/s", projectHomeDir: "/h" } } as unknown as PhaseDeps,
        { target: { provider, components: { database: { service } } } } as unknown as DeployPlan,
        "",
        { servers: [], unfinished: undefined },
      ).hint;
    const what =
      "What the app had is the snapshot the restore took first (`opscrew snapshot list` shows them)";
    expect(hint("azure", "flexible-mysql")).toContain(
      `${what}, or a time right before the restore: restore that in Azure's console`,
    );
    expect(hint("aws", "rds-mysql")).toContain(`${what}: restore that in AWS's console`);
    expect(hint("gcp", "cloud-sql-mysql")).toContain(
      `${what}: restore that in Google Cloud's console`,
    );
  });
});

describe("the sign-in that has to last", () => {
  const AFTER = "If it ends earlier, the server stays and costs money until you sign in again and";

  it("is each cloud's own", () => {
    expect(signInLine("aws", undefined)).toBe(
      `If you are signed in to AWS for a limited time (AWS_SESSION_TOKEN is set: SSO, or a role), that has to last until the server is deleted. ${AFTER}`,
    );
    expect(signInLine("azure", undefined)).toBe(
      `If you gave OpsCrew an access token of Azure's (AZURE_ACCESS_TOKEN), it lasts about an hour. ${AFTER}`,
    );
    expect(signInLine("gcp", undefined)).toBe(
      `Google Cloud's access token lasts an hour at most, and OpsCrew couldn't read how long yours still does. ${AFTER}`,
    );
    expect(signInLine("gcp", AT)).toBe(
      `Google Cloud's access token ends 2026-12-20 10:00 UTC. ${AFTER}`,
    );
  });
});

describe("the way back from the restore that the database has now", () => {
  /** An earlier restore's, on a server of `size`, with `found` as the cloud's snapshots. */
  const last = (provider: ManagedCloudProviderId, size: string, name?: string) =>
    lastWayBack({
      run: { flags: "" },
      at: { plugin: { id: provider } },
      live: { run: "restore-1" },
      facts: { size },
      copies: { own: [], unmarked: [] },
      record: { loads: {} },
      backups: [{ ...snapshot("1760009999"), ...(name === undefined ? {} : { name }) }],
    } as unknown as Parameters<typeof lastWayBack>[0]);

  it("is a time that Azure still keeps, where it takes no snapshot by hand", () => {
    expect(last("azure", "B_Standard_B1ms")).toBe(
      "Azure takes no snapshot by hand of a server of this size, but can go back to a time right before that restore: `opscrew restore <that time>`, such as 2026-12-25T10:00:00Z",
    );
  });

  it("is the newest snapshot taken by hand only where the cloud doesn't say the names", () => {
    expect(last("gcp", "db-custom-1-3840")).toBe(
      "`opscrew restore 1760009999` puts it back, as it was at 2026-12-20 10:00 UTC. That is the newest snapshot taken by hand: Google Cloud doesn't say here that the restore took it",
    );
    expect(last("gcp", "db-custom-1-3840", "shop-before-restore-20261220t095000z")).toBe(
      "`opscrew restore 1760009999` puts it back, as it was at 2026-12-20 10:00 UTC",
    );
    for (const id of ["aws", "azure"] as const) {
      expect(last(id, "GP_Standard_D2s")).toBe(
        "it is in the snapshot that restore took first, but the cloud doesn't list one now: `opscrew snapshot list` shows what there is",
      );
    }
  });

  it("stays after a restore that didn't happen, and costs money but at Azure", () => {
    expect(wayBackStays("azure", "s1", "")).toBe("The snapshot s1, taken as the way back, stays.");
    for (const id of ["aws", "gcp"] as const) {
      expect(wayBackStays(id, "s1", " --env prod")).toBe(
        "The snapshot s1, taken as the way back, stays and costs money until `opscrew snapshot delete s1 --env prod`.",
      );
    }
  });

  it("can't be a time that Azure no longer keeps, and is no time elsewhere", async () => {
    const deps = await createTestPhaseDeps();
    const ask = (id: ManagedCloudProviderId, time: string) =>
      chosen(
        { deps, plan: { target: { provider: id } }, environment: "prod", flags: "" } as never,
        {
          plugin: { id },
          connector: {
            readDatabase: async () => ({ keepsDays: 7 }),
            listSnapshots: async () => [],
          },
        } as never,
        time,
      );
    await expect(ask("azure", "2020-01-01T00:00:00Z")).rejects.toThrow(
      "Azure can't go back to 2020-01-01T00:00:00Z: it keeps 7 days, up to now. Nothing was changed.",
    );
    for (const id of ["aws", "gcp"] as const) {
      await expect(ask(id, "2020-01-01T00:00:00Z")).rejects.toThrow(
        "prod has no snapshot 2020-01-01T00:00:00Z on",
      );
    }
  });
});

describe.each(MANAGED_CLOUDS)("how long %s keeps the daily backups", (id) => {
  it("says what becomes of the snapshots taken by hand", async () => {
    const { deps } = await managedCloudProject(id);
    const { name } = CLOUD_FACTS[id];
    const said = async (keep: number) =>
      (await snapshotScheduleOn(deps, { keep })).lines.slice(1, -1);
    const stay = "The snapshots taken by hand don't change.";
    expect(await said(14)).toEqual(
      id === "azure"
        ? ["Azure keeps the snapshots you took by hand equally long, so theirs changes too."]
        : [stay],
    );
    expect(await said(8)).toEqual(
      id === "azure"
        ? [
            "Once that is set, Azure deletes every backup older than 8 days, the snapshots you took by hand too: it keeps both kinds equally long.",
          ]
        : [`Once that is set, ${name} deletes its daily backups older than 8 days.`, stay],
    );
  });
});
