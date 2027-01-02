import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import { splitPlan } from "../network/__fixtures__/plans";
import { ownPlan, portainerPlan, testKubernetesPlan, testPlan } from "../testing";
import { sitePlan } from "../testing/serverless";
import { checkDesignText, checkMinutes, readCheckRepository } from "./design";
import { UPTIME_ONLY_LINE } from "./reports";

/** `base` with the check on (or `enabled`). */
function withCheck(base: DeployPlan, enabled = true): DeployPlan {
  return DeployPlanSchema.parse({ ...base, observability: { check: { enabled } } });
}

const cloud = withCheck(testPlan({ domain: "shop.example.com" }));

describe("checkMinutes", () => {
  it("counts one whole minute a run over a 31-day month", () => {
    expect(checkMinutes(60)).toBe(744);
    expect(checkMinutes(15)).toBe(2_976);
    expect(checkMinutes(5)).toBe(8_928);
  });
});

describe("checkDesignText", () => {
  it("only warns that the check doesn't run for a repository that isn't on GitHub", () => {
    const cicd = { provider: "gitea-actions", registry: "gitea-registry", branch: "main" };
    const { lines, warnings } = checkDesignText(
      DeployPlanSchema.parse({ ...cloud, cicd }),
      undefined,
      {},
    );
    expect(lines).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/^The scheduled check does NOT run.*Gitea/)]);
  });

  it("is free every 15 minutes in a public repository", () => {
    const { lines, warnings } = checkDesignText(cloud, undefined, {
      public: true,
      hasIssues: true,
    });
    expect(lines).toEqual([
      "Scheduled check: every 15 minutes in GitHub Actions, one run for every app and environment of the repository. It checks each hostname's health path and certificate, and the server's free disk, and opens a GitHub issue when one fails.",
      "Its Actions minutes are free: the repository is public.",
    ]);
    expect(warnings).toEqual([]);
  });

  it("runs every 60 minutes in a private repository on GitHub Free: 744 of 2,000", () => {
    const { lines, warnings } = checkDesignText(cloud, undefined, {
      public: false,
      includedMinutes: 2_000,
    });
    expect(lines[0]).toContain("every 60 minutes");
    expect(lines[1]).toBe(
      "It uses about 744 ubuntu-slim minutes a month (each run counts as a whole minute), about 248 of the 2,000 included minutes of your GitHub plan: a slim minute uses a third of an included one.",
    );
    expect(warnings).toEqual([]);
  });

  it("counts GitHub Pro's 3,000 and warns about no interval there", () => {
    const { lines, warnings } = checkDesignText(
      cloud,
      { enabled: true, intervalMinutes: 15 },
      { public: false, includedMinutes: 3_000 },
    );
    expect(lines[1]).toBe(
      "It uses about 2,976 ubuntu-slim minutes a month (each run counts as a whole minute), about 992 of the 3,000 included minutes of your GitHub plan: a slim minute uses a third of an included one.",
    );
    expect(warnings).toEqual([]);
  });

  it("counts GitHub Free's 2,000 when the plan is unknown, and warns about a set interval past 750", () => {
    const { lines, warnings } = checkDesignText(
      cloud,
      { enabled: true, intervalMinutes: 30 },
      { public: false },
    );
    expect(lines[1]).toBe(
      "It uses about 1,488 ubuntu-slim minutes a month (each run counts as a whole minute), about 496 of the 2,000 included minutes of GitHub Free (OpsCrew could not read your plan): a slim minute uses a third of an included one.",
    );
    expect(warnings).toEqual([
      expect.stringMatching(
        /^observability\.check\.intervalMinutes is 30, so the check uses about 1,488 ubuntu-slim minutes a month \(about 496 of the 2,000 included minutes of GitHub Free\), more than the 750/,
      ),
    ]);
  });

  it("counts an unknown repository as private", () => {
    const { lines, warnings } = checkDesignText(cloud, undefined, {});
    expect(lines[0]).toContain("every 60 minutes");
    expect(lines[1]).toContain(
      "OpsCrew could not tell whether the repository is public, so it counts it as private.",
    );
    // The default interval stays within 750 minutes.
    expect(warnings).toEqual([]);
  });

  it("says when the repository's issues are off", () => {
    const { warnings } = checkDesignText(cloud, undefined, { public: true, hasIssues: false });
    expect(warnings).toEqual([expect.stringContaining("The repository's issues are off")]);
  });

  it("names the targets without a disk check", () => {
    for (const [base, reason] of [
      [portainerPlan(), "OpsCrew reaches your Portainer only through its API"],
      [sitePlan(), "Cloudflare's hosting has no server of the app's"],
      [sitePlan({ provider: "github-pages" }), "GitHub Pages has no server of the app's"],
      [
        ownPlan({ access: "tunnel" }),
        "the check's SSH can't pass the tunnel's Cloudflare Access login",
      ],
    ] as const) {
      const { lines } = checkDesignText(withCheck(base), undefined, { public: true });
      expect(lines[0]).not.toContain("disk");
      expect(lines[2]).toMatch(/^The check reads no disk here: /);
      expect(lines[2]).toContain(reason);
    }
    // An own server in public mode reads its disk.
    const { lines } = checkDesignText(withCheck(ownPlan()), undefined, { public: true });
    expect(lines[0]).toContain("the server's free disk");
    expect(lines).toHaveLength(2);
  });

  it("says that localhost gets no check, and when the check is off", () => {
    expect(checkDesignText(localPlan(), undefined, {}).lines).toEqual([
      "Scheduled check: none. GitHub can't reach your computer, so the check that opens an issue when the app is down doesn't apply here.",
    ]);
    expect(checkDesignText(withCheck(testPlan(), false), undefined, {}).lines).toEqual([
      "Scheduled check: off for this environment (set observability.check.enabled to true to turn it on).",
    ]);
  });
});

describe("readCheckRepository", () => {
  const deps = {} as Parameters<typeof readCheckRepository>[0];
  const answers = (repo: { private: boolean; hasIssues?: boolean }, minutes?: number) => ({
    calls: [] as string[],
    async getRepo(owner: string, name: string) {
      this.calls.push(`repo ${owner}/${name}`);
      return { defaultBranch: "main", canPush: true, ...repo };
    },
    async includedMinutes(owner: string) {
      this.calls.push(`minutes ${owner}`);
      return minutes;
    },
  });

  it("reads the plan's minutes only for a private repository", async () => {
    const pro = answers({ private: true, hasIssues: false }, 3_000);
    await expect(readCheckRepository(deps, { owner: "acme", repo: "shop" }, pro)).resolves.toEqual({
      public: false,
      defaultBranch: "main",
      hasIssues: false,
      includedMinutes: 3_000,
    });
    const open = answers({ private: false });
    await expect(readCheckRepository(deps, { owner: "acme", repo: "shop" }, open)).resolves.toEqual(
      { public: true, defaultBranch: "main" },
    );
    expect(open.calls).toEqual(["repo acme/shop"]);
  });

  it("knows nothing without a remote, a token or an answer", async () => {
    await expect(readCheckRepository(deps, {}, answers({ private: true }))).resolves.toEqual({});
    await expect(readCheckRepository(deps, { owner: "acme", repo: "shop" }, null)).resolves.toEqual(
      {},
    );
    const failing = {
      getRepo: async () => {
        throw new Error("offline");
      },
      includedMinutes: async () => undefined,
    };
    await expect(
      readCheckRepository(deps, { owner: "acme", repo: "shop" }, failing),
    ).resolves.toEqual({});
  });
});

describe("checkDesignText with the Cloudflare uptime Worker", () => {
  const head =
    "Scheduled check: every 5 minutes by the Worker opscrew-uptime in the Cloudflare account of the app's zone, with no Actions minutes and at no cost. It checks each hostname's health path once a run, and posts to the Discord webhook when one fails twice in a row and when it answers again. One Cloudflare account's Worker checks at most 40 hostnames, across its OpsCrew apps.";
  /** `base` with the check on in the Worker (`credentials`: their ages too). */
  const worker = (base: DeployPlan, credentials = false) =>
    DeployPlanSchema.parse({
      ...base,
      observability: {
        check: { enabled: true, runner: "cloudflare", ...(credentials ? { credentials } : {}) },
      },
    });
  const text = (plan: DeployPlan) =>
    checkDesignText(
      plan,
      { webhook: "discord", intervalMinutes: 5 },
      { public: false, includedMinutes: 2_000, hasIssues: false },
    );

  it("says what it asks behind Cloudflare Access, and what that counts for (#756)", () => {
    const behind = (healthPath: string) =>
      DeployPlanSchema.parse({
        ...cloud,
        app: { ...cloud.app, healthPath },
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true },
        security: {
          ...cloud.security,
          httpAllowedFrom: "edge",
          cloudflareAccess: { allowedEmails: ["ops@example.com"] },
        },
      });
    const asks =
      "Behind Cloudflare Access, it asks each hostname for / too, which must show Access's login page, and posts when the app answers there by itself twice in a row.";
    expect(text(worker(behind("/"))).lines).toContain(asks);
    expect(text(worker(behind("/up"))).lines).toContain(
      `${asks} That is a second request beside the health path, so each such hostname counts twice toward the 40.`,
    );
    const actions = DeployPlanSchema.parse({
      ...behind("/up"),
      observability: { check: { enabled: true } },
    });
    expect(text(actions).lines[0]).toContain(
      "each hostname's health path and certificate, and whether / shows Cloudflare Access's login page",
    );
    expect(text(worker(cloud)).lines.join("\n")).not.toContain("Cloudflare Access");
  });

  it("counts no Actions minutes, and the server reports its own checks with its timer", () => {
    const { lines, warnings } = text(worker(cloud, true));
    expect(lines).toEqual([
      head,
      "The app's server checks its own disk, last scheduled snapshot and restore drill, the certificates it serves and the credentials' ages, with a timer a host plan installs, and reports to the Worker only on a change and once a day. The Worker posts each change, and says when a server's reports stop for 26 hours. The report key can only send reports for this one environment: anything with root on this server can read it, the deploy runner included.",
    ]);
    // Neither the interval nor the repository's issues concern it.
    expect(warnings).toEqual([]);
  });

  it("says what only the Actions check does on a target with no server OpsCrew reaches", () => {
    for (const base of [portainerPlan(), sitePlan()]) {
      expect(text(worker(base)).lines.slice(1)).toEqual([UPTIME_ONLY_LINE]);
    }
  });

  it("names a server that gets no report: behind a tunnel, and an extra server", () => {
    const tunnel = worker(ownPlan({ access: "tunnel" }));
    expect(text(tunnel).lines.slice(1)).toEqual([
      "No uptime report from the app's server (OpsCrew sets it up only where the scheduled check's key reaches it, not through a Cloudflare Tunnel, at home or with the server's own runner), so the Worker checks the app's address only: the disk, snapshot, restore-drill, certificate-days and credential-age checks need `runner: actions`.",
    ]);
    // Postgres on the extra server data, read as the plan holds it.
    const extra = {
      ...splitPlan(),
      observability: { check: { enabled: true, runner: "cloudflare" } },
    } as DeployPlan;
    expect(text(extra).lines.slice(2)).toEqual([
      "No uptime report from server data (OpsCrew sets it up on the app's server only): its disk and scheduled snapshot checks need `runner: actions`.",
    ]);
  });
});

describe("the check of an app in the user's cluster", () => {
  const worker = {
    name: "mailer",
    command: "node mailer.js",
    enabled: true,
    source: "user" as const,
    count: 1,
    single: false,
    stopGraceSeconds: 30,
    memoryMb: 256,
  };

  it("asks a web app's hostnames, and no disk", () => {
    const plan = withCheck(testKubernetesPlan({ domain: "shop.example.com" }));
    const { lines } = checkDesignText(plan, undefined, { public: true });
    expect(lines[0]).toContain("It checks each hostname's health path and certificate, and opens");
    expect(lines.at(-1)).toBe(
      "The check reads no disk here: OpsCrew never reaches your cluster's nodes.",
    );
    expect(lines.join("\n")).not.toContain("pods");
  });

  it.each(["k3s", "eks"] as const)(
    "reads the pods of an app with workers on %s, at its price",
    (clusterKind) => {
      const plan = withCheck(testKubernetesPlan({ clusterKind, workers: [worker] }));
      const said = checkDesignText(plan, undefined, { public: false }).lines.join("\n");
      expect(said).toContain(
        "It checks whether the app's pods are ready and the last run of each scheduled job succeeded, and opens",
      );
      expect(said).toContain("at least 744 minutes a month more, at the same rate");
    },
  );

  it("looks at the databases in the cluster, also of an app with an address", () => {
    const plan = withCheck(
      testKubernetesPlan({ domain: "shop.example.com", database: { sizeGb: 1 } }),
    );
    const said = checkDesignText(plan, undefined, { public: true }).lines.join("\n");
    expect(said).toContain("whether the app's pods and its databases are ready");
  });

  it("says that it can't read prod's pods when prod deploys from another branch than the default", () => {
    const plan = withCheck(testKubernetesPlan({ workers: [worker] }));
    const said = (defaultBranch: string) =>
      checkDesignText(plan, undefined, { public: true, defaultBranch }).lines.join("\n");
    expect(said("main")).toContain("whether the app's pods are ready");
    expect(said("develop")).not.toContain("whether the app's pods are ready");
    expect(said("develop")).toContain("It doesn't read this environment's pods");
  });
});
