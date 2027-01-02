// Feature 123, T12311: the host plan of the signed releases. What its scripts do on a server is in
// `packages/agents/src/release/signed/install.docker.test.ts`.
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { keyFingerprint } from "./addons";
import { hostPlanHash } from "./hash";
import {
  type DesiredSignedReleases,
  installedSigners,
  needsNewDeployment,
  parseSignedReleases,
  planSignedReleases,
  planSignedReleasesRemoval,
  type SignedReleasesLook,
  type SignedReleaseTexts,
} from "./signed-releases";
import { runAsOf, stepScripts } from "./steps";
import { type HostPlan, HostPlanSchema } from "./types";

const print = (letter: string) => `SHA256:${letter.repeat(43)}`;
const DEPLOY_KEY = print("D");
const OLD_KEY = print("O");
const ID = "abcdefgh12345678";
const NOW = new Date("2027-01-02T10:00:00Z");

const texts: SignedReleaseTexts = {
  program: "#!/bin/sh\necho program\n",
  service: "[Service]\n",
  timer: "[Timer]\n",
  allowedSigners: 'laptop namespaces="git" ssh-ed25519 AAAA\n',
  knownHosts: "git.example.com ssh-ed25519 AAAA\n",
  settings: `deployment=${ID}\n`,
  buildValues: "VITE_API_URL=https://api.example.com\n",
};
const desired: DesiredSignedReleases = {
  app: "shop",
  texts,
  deployment: ID,
  keys: [
    { name: "laptop", fingerprint: print("L"), touch: false },
    { name: "token", fingerprint: print("T"), touch: true },
  ],
  repository: "ssh://git@git.example.com/acme/shop.git",
  hostKeys: [print("H")],
  deployKey: DEPLOY_KEY,
  oldKeys: [OLD_KEY],
};
const empty: SignedReleasesLook = {
  installed: false,
  sums: {},
  texts: {},
  timer: false,
  unitsChanged: false,
  releasing: false,
  missing: [],
  git: "2.43",
  ssh: "9.6",
  clockAhead: 1,
  clockSynchronized: true,
  runners: [],
  logins: [{ user: "deploy", kind: "open", fingerprint: DEPLOY_KEY }],
  otherLogins: [],
  ways: "a".repeat(64),
};
const inPlace: SignedReleasesLook = {
  ...empty,
  installed: true,
  sums: Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, sha256Hex(text)])),
  texts: {
    allowedSigners: texts.allowedSigners,
    knownHosts: texts.knownHosts,
    settings: texts.settings,
  },
  deployment: ID,
  number: 12,
  readKey: "ssh-ed25519 AAAA",
  timer: true,
};
const only = (plan: HostPlan) => {
  const [step] = HostPlanSchema.parse(plan).steps;
  if (step === undefined) throw new Error("no step");
  return step;
};
const codes = (look: Partial<SignedReleasesLook>) =>
  planSignedReleases(desired, { ...empty, ...look }).findings.map(({ code }) => code);

describe("the plan that installs the signed releases (123)", () => {
  it("shows each key's name and fingerprint, the repository, its host key and the values", () => {
    const plan = planSignedReleases(desired, empty);
    const step = only(plan);
    expect(step).toMatchObject({ id: "signed-releases", state: "change", scope: "app" });
    expect(plan.findings).toEqual([]);
    for (const said of [
      `laptop ${print("L")}`,
      `token ${print("T")} (needs a touch)`,
      desired.repository,
      print("H"),
      "VITE_API_URL=https://api.example.com",
      `Deployment ${ID}`,
      sha256Hex(texts.program),
      "can run any code on this server",
    ]) {
      expect(step.reason).toContain(said);
    }
    expect(step.params).toMatchObject({ fresh: true, before: "", ways: empty.ways });
  });

  it("changes its hash with every text, the deployment and who can get on the server", () => {
    const hash = (d: Partial<DesiredSignedReleases> = {}, look = empty) =>
      hostPlanHash(planSignedReleases({ ...desired, ...d }, look));
    const all = [
      hash(),
      ...Object.keys(texts).map((name) => hash({ texts: { ...texts, [name]: "other\n" } })),
      hash({ deployment: "b".repeat(16) }),
      hash({}, { ...empty, ways: "b".repeat(64) }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it("is refused while the server shows a way around the signatures", () => {
    expect(codes({ runners: ["the service gitlab-runner.service"] })).toEqual([
      "signed-releases-runner",
    ]);
    // The old key anywhere, also where it can run one command only.
    for (const kind of ["open", "limited"] as const) {
      const old = { user: "root", kind, fingerprint: OLD_KEY };
      expect(codes({ logins: [...empty.logins, old] })).toEqual(["signed-releases-old-key"]);
    }
    for (const extra of [{ fingerprint: print("X") }, {}]) {
      const other = { user: "deploy", kind: "open" as const, ...extra };
      expect(codes({ logins: [...empty.logins, other] })).toEqual(["signed-releases-other-key"]);
    }
  });

  it("is refused without the programs it needs, or with a wrong clock", () => {
    expect(codes({ missing: ["flock"] })).toEqual(["signed-releases-tools"]);
    expect(codes({ git: "2.30" })).toEqual(["signed-releases-tools"]);
    expect(codes({ ssh: "8.1" })).toEqual(["signed-releases-tools"]);
    expect(codes({ git: "3.0", ssh: "10.0" })).toEqual([]);
    expect(codes({ clockAhead: 121 })).toEqual(["signed-releases-clock"]);
    expect(codes({ clockAhead: -121 })).toEqual(["signed-releases-clock"]);
    expect(codes({ clockAhead: -120 })).toEqual([]);
  });

  it("warns of a clock nobody keeps right, and says who else can log in", () => {
    const { reason } = only(
      planSignedReleases(desired, {
        ...empty,
        clockSynchronized: false,
        logins: [
          ...empty.logins,
          { user: "root", kind: "open", fingerprint: print("R") },
          { user: "deploy", kind: "limited", fingerprint: print("C") },
        ],
        otherLogins: ["/usr/bin/sss_ssh_authorizedkeys"],
      }),
    );
    expect(reason).toContain("timedatectl set-ntp true");
    expect(reason).toContain("keys open root");
    expect(reason).toContain("1 more of deploy's keys");
    expect(reason).toContain("/usr/bin/sss_ssh_authorizedkeys");
  });
});

describe("a plan for a server that has them (123)", () => {
  it("has nothing to do when all is as planned", () => {
    expect(only(planSignedReleases(desired, inPlace)).state).toBe("in-place");
    const bare = { ...desired, texts: { ...texts, buildValues: "" } };
    const { buildValues: _, ...sums } = inPlace.sums;
    expect(only(planSignedReleases(bare, { ...inPlace, sums })).state).toBe("in-place");
  });

  it("names what changed, and keeps the deployment and its number", () => {
    const step = only(
      planSignedReleases(desired, {
        ...inPlace,
        sums: { ...inPlace.sums, allowedSigners: "0".repeat(64) },
      }),
    );
    expect(step).toMatchObject({ state: "change", params: { fresh: false, before: ID } });
    expect(step.reason).toContain("Changed on the server: the keys that may sign.");
    expect(step.reason).toContain("The versions that run stay.");
    for (const look of [
      { timer: false },
      { unitsChanged: true },
      { sums: {} },
    ] satisfies Partial<SignedReleasesLook>[]) {
      expect(only(planSignedReleases(desired, { ...inPlace, ...look })).state).toBe("change");
    }
  });

  it("names the keys that come and go", () => {
    const old = { name: "old", type: "ssh-ed25519", body: "BBBB" };
    const line = ({ name, type, body }: typeof old) => `${name} namespaces="git" ${type} ${body}\n`;
    const look = { ...inPlace, texts: { allowedSigners: line(old) } };
    expect(installedSigners(look)).toEqual([`old ${keyFingerprint("ssh-ed25519 BBBB")}`]);
    const reason = only(planSignedReleases(desired, { ...look, sums: {} })).reason;
    expect(reason).toContain(
      `From now on laptop ${print("L")} and token ${print("T")} can release`,
    );
    expect(reason).toContain(
      `old ${keyFingerprint("ssh-ed25519 BBBB")} can no longer release, nor can a tag`,
    );
  });

  it("replaces a stolen key whatever else is wrong there, and says it", () => {
    const plan = planSignedReleases(desired, {
      ...inPlace,
      sums: {},
      runners: ["in /srv/runners/shop"],
      clockAhead: 5000,
      releasing: true,
    });
    expect(plan.findings).toEqual([]);
    expect(only(plan).reason).toContain("Not in order: The server has a runner");
    expect(only(plan).reason).toContain("A signed release is under way");
  });

  it("starts a new deployment when the number is gone, broken or used up", () => {
    expect(needsNewDeployment(inPlace)).toBe(false);
    expect(needsNewDeployment({ ...inPlace, number: 0 })).toBe(false);
    for (const number of ["broken", 999_999_999] as const) {
      const look = { ...inPlace, number };
      expect(needsNewDeployment(look)).toBe(true);
      expect(only(planSignedReleases(desired, look)).params.fresh).toBe(true);
    }
    expect(needsNewDeployment(empty)).toBe(true);
  });

  it("is removed by a plan of its own", () => {
    expect(only(planSignedReleasesRemoval("shop", inPlace)).state).toBe("change");
    expect(only(planSignedReleasesRemoval("shop", empty)).state).toBe("in-place");
  });
});

describe("the step's scripts (123)", () => {
  it("run as root, get the texts on standard input, and write the number last", () => {
    const plan = planSignedReleases(desired, empty);
    const step = only(plan);
    expect(runAsOf(step)).toBe("root");
    const scripts = stepScripts(plan, step);
    const sent = (scripts.payload ?? "").trimEnd().split("\n");
    expect(sent.map((line) => Buffer.from(line, "base64").toString("utf8"))).toEqual(
      Object.values(texts),
    );
    const { apply } = scripts;
    expect(apply).not.toContain("VITE_API_URL");
    const at = (text: string) => {
      const index = apply.indexOf(text);
      expect(index, text).toBeGreaterThan(0);
      return index;
    };
    expect(at('rm -f "$APPROVED/number"')).toBeLessThan(at('put "$APPROVED/known_hosts"'));
    expect(at('echo 0 > "$APPROVED/number.new"')).toBeGreaterThan(at('put "$SERVICE"'));
  });

  it("refuse parameters that aren't a plan's", () => {
    const plan = planSignedReleases(desired, empty);
    const step = only(plan);
    const wrong: (typeof step)["params"][] = [
      { ...step.params, app: "../etc" },
      { ...step.params, deployment: "x; y" },
      { app: "shop", remove: false },
    ];
    for (const params of wrong) {
      expect(() => stepScripts(plan, { ...step, params })).toThrow(/signed-releases/);
    }
  });
});

describe("the look at the server (123)", () => {
  it("reads what is there, and nothing that isn't its own words", () => {
    const sum = "c".repeat(64);
    const found = parseSignedReleases(
      [
        "installed=yes",
        `sum.program=${sum}`,
        "sum.settings=no",
        `text.settings=${Buffer.from(texts.settings).toString("base64")}`,
        "text.knownHosts=not base64",
        `deployment=${ID}`,
        "number=7",
        "read-key=ssh-ed25519 AAAA",
        "timer=on",
        "git=2.43",
        `clock=${NOW.getTime() / 1000 + 30}`,
        "synchronized=no",
        "way.runner=in /srv/runners/shop",
        `way.key=deploy open ${DEPLOY_KEY}`,
        "way.key=root open -",
        `ways=${sum}`,
        "surprise=1",
      ].join("\n"),
      NOW,
    );
    expect(found).toEqual({
      installed: true,
      sums: { program: sum },
      texts: { settings: texts.settings },
      deployment: ID,
      number: 7,
      readKey: "ssh-ed25519 AAAA",
      timer: true,
      unitsChanged: false,
      releasing: false,
      missing: [],
      git: "2.43",
      clockAhead: 30,
      clockSynchronized: false,
      runners: ["in /srv/runners/shop"],
      logins: [
        { user: "deploy", kind: "open", fingerprint: DEPLOY_KEY },
        { user: "root", kind: "open" },
      ],
      otherLogins: [],
      ways: sum,
    });
  });

  it("stops when the server didn't say who can log in", () => {
    expect(() => parseSignedReleases("installed=yes\n", NOW)).toThrow(/who can log in/);
  });
});
