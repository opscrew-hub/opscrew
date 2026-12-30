import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret, materializeFixture } from "@opscrew/core/testing";
import {
  type CloudProvider,
  DeployPlanSchema,
  type ProjectFacts,
  type Question,
  QuestionSchema,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import {
  CLOUD_PROVIDERS,
  CLOUD_TARGET_PROVIDERS,
  ordersInLocation,
  setsUpByHostPlan,
} from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { runAnalyze } from "../analyze";
import { runDesign } from "../design";
import { remoteWith } from "../environments/__fixtures__/remote";
import { environmentPaths } from "../environments/paths";
import { setupNote } from "../environments/setup";
import { readOwnServer, recordOwnServer, serverAddressesFile } from "../shared";
import {
  createTestPhaseDeps,
  euCatalog,
  ScriptedRunner,
  sharedServerProject,
  testPlan,
} from "../testing";
import {
  answersToRequirements,
  isOwnHardwareProvider,
  normaliseDomain,
  parseMoney,
  skippedQuestionIdsForProvider,
  targetNeedsBudget,
  targetNeedsDomain,
  targetNeedsRegion,
} from "./answers";
import { buildComponentQuestions } from "./components";
import {
  answersToOrderedCreatedServer,
  buildOrderedCreatedServerQuestions,
  type ServerQuestion,
} from "./own-server";
import {
  type AdvancedConfirmQuestion,
  buildQuestions,
  CUSTOMIZE_ADVANCED_ID,
  type InterviewAnswers,
  inferredAnswers,
} from "./questions";
import { IMAGE_RETENTION_NOTE, runInterview } from "./run";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const now = new Date("2026-10-11T12:00:00.000Z");

async function project(example: string) {
  const root = await mkdtemp(join(tmpdir(), `opscrew-interview-${example}-`));
  await materializeFixture(join(examples, example), root);
  return root;
}

function facts(services: ProjectFacts["services"] = []): ProjectFacts {
  return {
    name: "demo",
    languages: ["typescript"],
    packageManager: "npm",
    frameworks: [],
    appKind: "static-spa",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
    envVars: [],
    services,
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
  };
}

const ids = (questions: readonly { id: string }[]) => questions.map((q) => q.id);

const BASE_ANSWERS: InterviewAnswers = {
  expectedMonthlyUsers: "<1k",
  budgetMonthly: { amount: 10, currency: "EUR" },
  region: "eu-central",
  uptime: "standard",
};

describe("buildQuestions", () => {
  it("skips data criticality and the Supabase question when there is no database", () => {
    const questions = buildQuestions(facts());
    expect(ids(questions)).toEqual([
      "expectedMonthlyUsers",
      "budgetMonthly",
      "provider",
      "region",
      "uptime",
      "domain",
      "dnsProvider",
      "signImages",
      "deployTags",
    ]);
    for (const q of questions) expect(QuestionSchema.safeParse(q).success).toBe(true);
  });

  it("asks about data loss for a database and about keeping Supabase", () => {
    expect(ids(buildQuestions(facts([{ kind: "postgres", evidence: ["dependency:pg"] }])))).toEqual(
      [
        "expectedMonthlyUsers",
        "budgetMonthly",
        "provider",
        "region",
        "uptime",
        "dataCriticality",
        "domain",
        "dnsProvider",
        "signImages",
        "deployTags",
      ],
    );
    const supabase = facts([{ kind: "supabase", evidence: [] }]);
    const questions = buildQuestions(supabase);
    expect(ids(questions)).toContain("dataCriticality");
    // The hosted-service questions are the component questions now.
    expect(ids(questions)).not.toContain("keepExternalServices");
    const keep = buildComponentQuestions(supabase, { keepExternalServices: {} });
    expect(keep).toEqual([
      expect.objectContaining({
        id: "keepExternalServices.supabase",
        prompt: "Keep using your hosted Supabase project?",
        kind: "confirm",
        default: true,
        required: false,
      }),
    ]);
  });

  it("pre-fills previous answers", () => {
    const previous: Requirements = {
      schemaVersion: 1,
      answeredAt: "2026-10-01T00:00:00.000Z",
      expectedMonthlyUsers: "10k-100k",
      budgetMonthly: { amount: 40, currency: "USD" },
      provider: "hetzner",
      region: "us-east",
      uptime: "high",
      dataCriticality: "critical",
      domain: "app.example.com",
      dnsProvider: "other",
      keepExternalServices: { supabase: false },
      signImages: true,
      deployTags: "tag",
    };
    const questions = buildQuestions(facts([{ kind: "supabase", evidence: [] }]), previous);
    const defaults = Object.fromEntries(questions.map((q) => [q.id, q.default]));
    expect(defaults).toEqual({
      expectedMonthlyUsers: "10k-100k",
      budgetMonthly: { amount: 40, currency: "USD" },
      provider: "hetzner",
      region: "us-east",
      uptime: "high",
      dataCriticality: "critical",
      domain: "app.example.com",
      dnsProvider: "other",
      signImages: true,
      deployTags: "tag",
    });
    const supabase = facts([{ kind: "supabase", evidence: [] }]);
    expect(buildComponentQuestions(supabase, previous)[0]?.default).toBe(false);
    expect(buildQuestions(facts()).find((q) => q.id === "budgetMonthly")?.default).toBeUndefined();
  });

  it("leaves user-preference questions without defaults on a first run, keeping defaults on predefined settings", () => {
    const questions = buildQuestions(facts([{ kind: "postgres", evidence: ["dependency:pg"] }]));
    const defaultOf = (id: string) => questions.find((q) => q.id === id)?.default;
    // User-preference questions must not invent defaults on first run.
    expect(defaultOf("expectedMonthlyUsers")).toBeUndefined();
    expect(defaultOf("budgetMonthly")).toBeUndefined();
    expect(defaultOf("region")).toBeUndefined();
    expect(defaultOf("domain")).toBeUndefined();
    expect(defaultOf("dnsProvider")).toBeUndefined();
    // Predefined / advanced settings keep their defaults.
    expect(defaultOf("provider")).toBe("hetzner");
    expect(defaultOf("uptime")).toBe("standard");
    expect(defaultOf("dataCriticality")).toBe("important");
    expect(defaultOf("signImages")).toBe(false);
    expect(defaultOf("deployTags")).toBe("off");
  });
});

describe("signing and deploy tags", () => {
  const question = (id: string, context = {}) =>
    buildQuestions(facts(), undefined, [], context).find((q) => q.id === id);

  it("offers both, off by default", () => {
    expect(question("signImages")).toMatchObject({
      kind: "confirm",
      default: false,
      required: false,
    });
    expect(question("deployTags")).toMatchObject({
      kind: "single-select",
      default: "off",
      required: false,
    });
    expect(question("deployTags")?.options?.map((o) => o.value)).toEqual([
      "off",
      "tag",
      "tag-and-release",
    ]);
  });

  it("says what signing makes public for a private repository (FR-1219)", () => {
    expect(question("signImages", { repositoryPrivate: true })?.help).toContain(
      "Your repository is private, but once images are signed its name and the deploy workflow's path appear in Sigstore's public log.",
    );
    expect(question("signImages")?.help).toContain(
      "If your repository is private, its name and the deploy workflow's path appear in Sigstore's public log once images are signed.",
    );
    expect(question("signImages", { repositoryPrivate: false })?.help).not.toContain("public log");
  });

  it("records the answers, and leaves them out when not given", () => {
    const answered = answersToRequirements(
      { ...BASE_ANSWERS, signImages: true, deployTags: "Tag-And-Release" },
      { now, facts: facts() },
    );
    expect(answered).toMatchObject({ signImages: true, deployTags: "tag-and-release" });
    const skipped = answersToRequirements(BASE_ANSWERS, { now, facts: facts() });
    expect(skipped.signImages).toBeUndefined();
    expect(skipped.deployTags).toBeUndefined();
    expect(() =>
      answersToRequirements({ ...BASE_ANSWERS, deployTags: "always" }, { now, facts: facts() }),
    ).toThrow(/deployTags must be one of off, tag, tag-and-release/);
  });

  it("asks neither for a repository that isn't on GitHub, and leaves both out of its answers", async () => {
    expect(question("signImages", { platform: "GitLab" })).toBeUndefined();
    expect(question("deployTags", { platform: "GitLab" })).toBeUndefined();

    const runner = new ScriptedRunner((_command, args) => ({
      exitCode: 0,
      stdout: args.includes("get-url") ? "https://codeberg.org/acme/shop.git\n" : "true\n",
      stderr: "",
    }));
    const deps = await createTestPhaseDeps({ root: await project("static-vite"), runner });
    const { requirements } = await runInterview(deps, {
      answers: { ...BASE_ANSWERS, signImages: true, deployTags: "tag" },
    });
    expect(requirements.signImages).toBeUndefined();
    expect(requirements.deployTags).toBeUndefined();
    const warnings = deps.reporter.lines.filter((l) => l.level === "warn").map((l) => l.message);
    expect(warnings).toContain(
      "Left out of your answers: signing images and tagging deploys. OpsCrew does that only for a repository on GitHub so far, and this one is on Forgejo.",
    );
  });

  it("warns once signing is on for a private repository, and shows image retention", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    await runInterview(deps, {
      answers: { ...BASE_ANSWERS, signImages: true },
      repositoryPrivate: true,
    });
    const warnings = deps.reporter.lines.filter((l) => l.level === "warn").map((l) => l.message);
    expect(warnings).toContain(
      "Your repository is private, but once images are signed its name and the deploy workflow's path appear in Sigstore's public log.",
    );
    expect(deps.reporter.text()).toContain(IMAGE_RETENTION_NOTE);
  });
});

describe("the setups of environments (FR-1537)", () => {
  it("shows both setups with their commands when the repository has branches named like environments", async () => {
    const deps = await createTestPhaseDeps({
      root: await project("static-vite"),
      runner: remoteWith(["main", "develop", "staging"]),
    });
    await runInterview(deps, { answers: BASE_ANSWERS });
    const note = deps.reporter.lines.find((l) => l.message.includes("named like environments"));
    expect(note?.level).toBe("info");
    expect(note?.message).toBe(
      setupNote({ prod: "main", dev: "develop", staging: "staging" }, "main"),
    );
    expect(note?.message).toContain("- Promotion first (recommended): one image moves");
    expect(note?.message).toContain("`opscrew env add dev --branch develop`");
  });

  it("shows nothing without a dev or staging branch, or once the app has another environment", async () => {
    const trunkOnly = await createTestPhaseDeps({
      root: await project("static-vite"),
      runner: remoteWith(["main", "feature/login"]),
    });
    await runInterview(trunkOnly, { answers: BASE_ANSWERS });
    expect(trunkOnly.reporter.text()).not.toContain("named like environments");

    const root = await project("static-vite");
    const several = await createTestPhaseDeps({ root, runner: remoteWith(["main", "develop"]) });
    await writeArtifact("plan", several.paths.files.plan, testPlan());
    await writeArtifact(
      "plan",
      environmentPaths(several.paths, "dev").files.plan,
      DeployPlanSchema.parse({
        ...testPlan(),
        environment: { name: "dev" },
        app: { ...testPlan().app, name: "shop-dev" },
        infra: { ...testPlan().infra, dir: "opscrew/infra/dev" },
        cicd: { ...testPlan().cicd, workflowPath: ".github/workflows/opscrew-deploy-dev.yml" },
      }),
    );
    await runInterview(several, { answers: BASE_ANSWERS });
    expect(several.reporter.text()).not.toContain("named like environments");
  });

  it("says so, and proposes nothing, when git cannot read the remote's branches", async () => {
    const deps = await createTestPhaseDeps({
      root: await project("static-vite"),
      runner: new ScriptedRunner(() => ({ exitCode: 128, stdout: "", stderr: "fatal: offline" })),
    });
    await runInterview(deps, { answers: BASE_ANSWERS });
    expect(deps.reporter.text()).toContain(
      "warn: OpsCrew could not read your repository's branches on GitHub, so it proposes no setup of environments: git remote failed: fatal: offline",
    );
  });
});

describe("provider question", () => {
  const previousWith = (provider: Requirements["provider"]): Requirements => ({
    schemaVersion: 1,
    answeredAt: "2026-10-01T00:00:00.000Z",
    expectedMonthlyUsers: "<1k",
    budgetMonthly: { amount: 10, currency: "EUR" },
    provider,
    region: "eu-central",
    uptime: "standard",
    dataCriticality: "none",
    dnsProvider: "none",
    keepExternalServices: {},
  });
  const providerQuestion = (questions: Question[]) => questions.find((q) => q.id === "provider");

  it("asks which provider to use, directly before the region, with every option", () => {
    const questions = buildQuestions(facts());
    const index = ids(questions).indexOf("provider");
    expect(ids(questions)[index + 1]).toBe("region");
    expect(providerQuestion(questions)).toMatchObject({
      prompt: "Where should OpsCrew run your app?",
      kind: "single-select",
      required: true,
      default: "hetzner",
      options: [
        ...CLOUD_PROVIDERS.map(({ id, displayName, serverNoun, texts, terraform }) => ({
          value: id,
          ...texts.interview,
          ...(terraform.connectorServerAdoption
            ? { label: `A ${serverNoun} you order at ${displayName}` }
            : setsUpByHostPlan(id)
              ? { label: `A new ${serverNoun} on ${displayName}` }
              : {}),
        })),
        {
          value: "aws",
          label: "Amazon Web Services (AWS)",
          hint: "AWS's own services run the app and its database; needs an AWS account; usually costs more than a server",
        },
        {
          value: "azure",
          label: "Microsoft Azure",
          hint: "Azure's own services run the app and its database; needs an Azure subscription; usually costs more than a server",
        },
        {
          value: "gcp",
          label: "Google Cloud",
          hint: "Google Cloud's own services run the app and its database; needs a Google Cloud project; usually costs more than a server",
        },
        {
          value: "own",
          label: "A server you already have",
          hint: "an Ubuntu or Debian server you reach over SSH with a key, rented anywhere, also a computer at home; you already pay for it",
        },
        {
          value: "portainer",
          label: "My existing Portainer",
          hint: "a Portainer you already run, for example on a NAS or a home server; OpsCrew deploys the app as a stack through Portainer's API and changes nothing else on the host",
        },
        {
          value: "kubernetes",
          label: "A Kubernetes cluster you already run",
          hint: "OpsCrew deploys the app into one namespace you name (EKS, GKE, AKS, DigitalOcean, k3s or another cluster) and never creates or changes the cluster; its database stays outside the cluster",
        },
        {
          value: "localhost",
          label: "This computer",
          hint: "the app's production stack in this computer's Docker, at a .localhost address only this computer reaches; no server, domain or price",
        },
      ],
    });
  });

  it("defaults to an existing Portainer chosen before, and records no region for it", () => {
    const previous = previousWith("portainer");
    expect(providerQuestion(buildQuestions(facts(), previous))?.default).toBe("portainer");
    const requirements = answersToRequirements(
      { ...BASE_ANSWERS, provider: "Portainer", region: "eu-central" },
      { now, facts: facts() },
    );
    expect(requirements.provider).toBe("portainer");
    expect(requirements.region).toBeUndefined();
    // The tunnel's name check waits for the Portainer answers (proxy and Caddy are DNS only).
    expect(
      answersToRequirements(
        {
          ...BASE_ANSWERS,
          provider: "portainer",
          domain: "api.shop.example.com",
          dnsProvider: "cloudflare",
        },
        { now, facts: facts() },
      ).domain,
    ).toBe("api.shop.example.com");
  });

  describe("a provider whose servers are set up by host plans (ADR 0029, D15)", () => {
    // The user's own hardware; a server the user orders (D14) is below.
    const hostPlan = CLOUD_PROVIDERS.filter(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    const adopters = CLOUD_PROVIDERS.filter(({ terraform }) => terraform.connectorServerAdoption);

    it("is offered as a new server on its display name, with its hint, also for a worker", () => {
      expect(hostPlan.length).toBeGreaterThan(0);
      for (const noWeb of [false, true]) {
        const options = providerQuestion(
          buildQuestions(facts(), undefined, [], { noWeb }),
        )?.options;
        for (const { id, displayName, serverNoun, texts } of hostPlan) {
          expect(options?.find((o) => o.value === id)).toEqual({
            value: id,
            label: `A new ${serverNoun} on ${displayName}`,
            hint: texts.interview.hint,
          });
        }
        // A server the user orders is offered as one, with its hint.
        for (const { id, displayName, serverNoun, texts } of adopters) {
          expect(options?.find((o) => o.value === id)).toEqual({
            value: id,
            label: `A ${serverNoun} you order at ${displayName}`,
            hint: texts.interview.hint,
          });
        }
        // The cloud targets keep their own labels.
        for (const { id, texts } of CLOUD_TARGET_PROVIDERS) {
          expect(options?.find((o) => o.value === id)?.label).toBe(texts.interview.label);
        }
      }
    });

    it("is the default when chosen before", () => {
      for (const { id } of hostPlan) {
        const previous = previousWith(id as CloudProvider);
        expect(providerQuestion(buildQuestions(facts(), previous))?.default).toBe(id);
      }
    });

    it("records no region, and leaves the domain's check to the server's answers", () => {
      const ownHardware = hostPlan.filter(({ id }) => !ordersInLocation(id));
      expect(ownHardware.length).toBeGreaterThan(0);
      for (const { id } of ownHardware) {
        // The region answered is dropped: the server is on the user's own hardware.
        const requirements = answersToRequirements(
          { ...BASE_ANSWERS, provider: id.toUpperCase() },
          { now, facts: facts() },
        );
        expect(requirements.provider).toBe(id);
        expect(requirements.region).toBeUndefined();
        const { region: _region, ...noRegion } = BASE_ANSWERS;
        expect(
          answersToRequirements(
            {
              ...noRegion,
              provider: id,
              domain: "api.shop.example.com",
              dnsProvider: "cloudflare",
            },
            { now, facts: facts() },
          ),
        ).toMatchObject({ provider: id, domain: "api.shop.example.com" });
      }
    });

    it("records the region of a host-plan provider that orders in a location and asks only server.key and server.serve (Findings 2 & 6)", () => {
      const ordered = hostPlan.filter(({ id }) => ordersInLocation(id));
      expect(ordered.map(({ id }) => id)).toContain("ovhcloudvps");
      for (const { id } of ordered) {
        const requirements = answersToRequirements(
          { ...BASE_ANSWERS, provider: id },
          { now, facts: facts() },
        );
        expect(requirements).toMatchObject({ provider: id, region: "eu-central" });
        const questions = buildOrderedCreatedServerQuestions({
          provider: id,
          cloudflareDomain: true,
          domain: "shop.example.com",
        });
        expect(questions.map((q) => q.id)).toEqual(["server.key", "server.serve"]);
        const recorded = answersToOrderedCreatedServer(
          { values: { key: "agent", serve: "proxy" }, unknown: [] },
          { provider: id, cloudflareDomain: true, domain: "shop.example.com" },
        );
        expect(recorded).toEqual({
          provider: id,
          agent: true,
          reachable: true,
          serve: "proxy",
        });
      }
    });

    it("records the region of a server the user orders: design prices its size there", () => {
      expect(adopters.length).toBeGreaterThan(0);
      for (const { id } of adopters) {
        const requirements = answersToRequirements(
          { ...BASE_ANSWERS, provider: id },
          { now, facts: facts() },
        );
        expect(requirements).toMatchObject({ provider: id, region: "eu-central" });
      }
    });
  });

  it("labels regions without naming one provider's locations", () => {
    const region = buildQuestions(facts()).find((q) => q.id === "region");
    expect(region).toMatchObject({
      prompt: "Where are most of your users?",
      help: "The server goes to the chosen provider's closest data centre.",
      options: [
        { value: "eu-central", label: "Central Europe" },
        { value: "eu-north", label: "Northern Europe" },
        { value: "us-east", label: "United States, east coast" },
        { value: "us-west", label: "United States, west coast" },
        { value: "ap-southeast", label: "Southeast Asia (Singapore)" },
      ],
    });
    expect(JSON.stringify(region)).not.toMatch(/Germany|Finland/);
  });

  it("defaults to the previous answer, then the inferred provider, then Hetzner", () => {
    const def = (previous?: Requirements, inferred?: CloudProvider) =>
      providerQuestion(
        buildQuestions(
          facts(),
          previous,
          [],
          inferred !== undefined ? { inferredProvider: inferred } : {},
        ),
      )?.default;
    expect(def(previousWith("hetzner"), "digitalocean")).toBe("hetzner");
    expect(def(previousWith("digitalocean"))).toBe("digitalocean");
    expect(def(undefined, "digitalocean")).toBe("digitalocean");
    expect(def()).toBe("hetzner");
    expect(inferredAnswers(facts()).provider).toBe("hetzner");
    expect(inferredAnswers(facts(), { inferredProvider: "digitalocean" }).provider).toBe(
      "digitalocean",
    );
  });

  it("accepts the provider case-insensitively and rejects other values with the valid list", () => {
    expect(
      answersToRequirements(
        { ...BASE_ANSWERS, provider: " DigitalOcean " },
        { now, facts: facts() },
      ).provider,
    ).toBe("digitalocean");
    expect(() =>
      answersToRequirements(
        { ...BASE_ANSWERS, provider: "unknown-cloud" },
        { now, facts: facts() },
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(/provider must be one of hetzner, digitalocean/),
      }),
    );
  });

  it("always records the provider: given, previous, inferred, then Hetzner", () => {
    const opts = { now, facts: facts() };
    expect(answersToRequirements(BASE_ANSWERS, opts).provider).toBe("hetzner");
    const withoutFacts = { ...BASE_ANSWERS, dataCriticality: "none" };
    expect(answersToRequirements(withoutFacts, { now }).provider).toBe("hetzner");
    expect(
      answersToRequirements(withoutFacts, { now, inferredProvider: "digitalocean" }).provider,
    ).toBe("digitalocean");
    expect(
      answersToRequirements(BASE_ANSWERS, { ...opts, inferredProvider: "digitalocean" }).provider,
    ).toBe("digitalocean");
    expect(
      answersToRequirements(BASE_ANSWERS, {
        ...opts,
        previous: previousWith("hetzner"),
        inferredProvider: "digitalocean",
      }).provider,
    ).toBe("hetzner");
    expect(
      answersToRequirements(
        { ...BASE_ANSWERS, provider: "digitalocean" },
        { ...opts, previous: previousWith("hetzner") },
      ).provider,
    ).toBe("digitalocean");
  });

  it("infers the provider from the tokens that are set", async () => {
    const root = await project("static-vite");
    const run = async (tokens: Record<string, string>) => {
      const deps = await createTestPhaseDeps({
        root,
        env: { OPSCREW_HOME: join(root, ".home-opscrew"), ...tokens },
      });
      const asked: Question[] = [];
      const result = await runInterview(deps, {
        ask: async (questions) => {
          asked.push(...questions);
          return BASE_ANSWERS;
        },
      });
      await rm(deps.paths.files.requirements);
      return { default: providerQuestion(asked)?.default, saved: result.requirements.provider };
    };
    expect(await run({ DIGITALOCEAN_TOKEN: fakeSecret("digitalocean-token") })).toEqual({
      default: "digitalocean",
      saved: "digitalocean",
    });
    expect(await run({ HCLOUD_TOKEN: fakeSecret("hcloud-token") })).toEqual({
      default: "hetzner",
      saved: "hetzner",
    });
    expect(
      await run({
        HCLOUD_TOKEN: fakeSecret("hcloud-token"),
        DIGITALOCEAN_TOKEN: fakeSecret("digitalocean-token"),
      }),
    ).toEqual({ default: "hetzner", saved: "hetzner" });
    expect(await run({})).toEqual({ default: "hetzner", saved: "hetzner" });
  });
});

describe("answer parsing", () => {
  it("normalises domains", () => {
    expect(normaliseDomain(" https://App.Example.COM./path?x=1 ")).toBe("app.example.com");
    expect(normaliseDomain("shop.example.org:443")).toBe("shop.example.org");
  });

  it("parses budgets", () => {
    expect(parseMoney(10)).toEqual({ amount: 10, currency: "EUR" });
    expect(parseMoney("€12.50")).toEqual({ amount: 12.5, currency: "EUR" });
    expect(parseMoney("20 usd / month")).toEqual({ amount: 20, currency: "USD" });
    expect(parseMoney("$5")).toEqual({ amount: 5, currency: "USD" });
    expect(parseMoney("7,5 EUR")).toEqual({ amount: 7.5, currency: "EUR" });
    expect(parseMoney({ amount: "15", currency: "usd" })).toEqual({ amount: 15, currency: "USD" });
    expect(parseMoney({ amount: 15 })).toEqual({ amount: 15, currency: "EUR" });
    expect(parseMoney("lots")).toBeUndefined();
    expect(parseMoney({ amount: 15, currency: "GBP" })).toBeUndefined();
    expect(parseMoney("$5 EUR")).toBeUndefined();
  });
});

describe("answersToRequirements", () => {
  it("builds valid requirements, inferring skipped answers", () => {
    const requirements = answersToRequirements(
      { ...BASE_ANSWERS, budgetMonthly: "15 EUR", domain: "HTTPS://App.Example.com/" },
      { now, facts: facts() },
    );
    expect(requirements).toEqual({
      schemaVersion: 1,
      answeredAt: "2026-10-11T12:00:00.000Z",
      expectedMonthlyUsers: "<1k",
      budgetMonthly: { amount: 15, currency: "EUR" },
      provider: "hetzner",
      region: "eu-central",
      uptime: "standard",
      dataCriticality: "none",
      domain: "app.example.com",
      dnsProvider: "cloudflare",
      keepExternalServices: {},
    });
  });

  it("uses DNS provider none without a domain and maps the Supabase answer", () => {
    const supabase = facts([{ kind: "supabase", evidence: [] }]);
    const kept = answersToRequirements(
      { ...BASE_ANSWERS, dataCriticality: "important", dnsProvider: "cloudflare" },
      { now, facts: supabase },
    );
    expect(kept.dnsProvider).toBe("none");
    expect(kept.domain).toBeUndefined();
    expect(kept.keepExternalServices).toEqual({ supabase: true });
    const dropped = answersToRequirements(
      { ...BASE_ANSWERS, dataCriticality: "important", keepExternalServices: false },
      { now, facts: supabase },
    );
    expect(dropped.keepExternalServices).toEqual({ supabase: false });
    // Per kind, with the earlier answers carried over and the hosted service kept.
    const mapped = answersToRequirements(
      { ...BASE_ANSWERS, dataCriticality: "important", keepExternalServices: { s3: true } },
      {
        now,
        facts: supabase,
        previous: {
          ...answersToRequirements({ ...BASE_ANSWERS, dataCriticality: "none" }, { now }),
          keepExternalServices: { stripe: true },
        },
      },
    );
    expect(mapped.keepExternalServices).toEqual({ supabase: true, stripe: true, s3: true });
  });

  it("refuses a Cloudflare domain two levels below its zone for a cloud server", () => {
    const answers = { ...BASE_ANSWERS, dataCriticality: "none" };
    expect(() =>
      answersToRequirements(
        { ...answers, domain: "api.shop.example.com", dnsProvider: "cloudflare" },
        { now, facts: facts() },
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "Some answers are not valid: domain: Cloudflare's free certificate covers only example.com and *.example.com, so api.shop.example.com would fail HTTPS at Cloudflare's edge; use a name one level below example.com, such as api-shop.example.com, or answer other for dnsProvider to manage its DNS yourself, without Cloudflare's proxy.",
      }),
    );
    // One level below, the zone itself, a two-part suffix and DNS outside Cloudflare are fine.
    for (const domain of ["shop.example.com", "example.com", "shop.example.co.uk"]) {
      expect(
        answersToRequirements({ ...answers, domain }, { now, facts: facts() }).domain,
        domain,
      ).toBe(domain);
    }
    expect(
      answersToRequirements(
        { ...answers, domain: "api.shop.example.com", dnsProvider: "other" },
        { now, facts: facts() },
      ).dnsProvider,
    ).toBe("other");
  });

  it("lists missing required answers", () => {
    expect(() =>
      answersToRequirements(
        { region: "eu-central" },
        { now, facts: facts([{ kind: "postgres", evidence: [] }]) },
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(
          /expectedMonthlyUsers .*budgetMonthly .*uptime .*dataCriticality/,
        ),
      }),
    );
  });

  it("rejects unknown keys and invalid values with plain-English messages", () => {
    expect(() =>
      answersToRequirements({ ...BASE_ANSWERS, budget: 10 }, { now, facts: facts() }),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_INPUT", message: "Unknown answer: budget." }),
    );
    // A name with quotes in it is shown quoted, so it doesn't read as the valid name (#142).
    expect(() =>
      answersToRequirements(
        { ...BASE_ANSWERS, '"server.shares"': "../shop" },
        { now, facts: facts() },
      ),
    ).toThrowError(expect.objectContaining({ message: 'Unknown answer: "\\"server.shares\\"".' }));
    try {
      answersToRequirements(
        { ...BASE_ANSWERS, region: "mars", budgetMonthly: "a lot", contactEmail: "nope" },
        { now, facts: facts() },
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_INPUT" });
      const message = (error as Error).message;
      expect(message).toMatch(/budgetMonthly: write an amount such as `10 EUR`/);
      expect(message).toMatch(/region must be one of eu-central, eu-north, us-east/);
      expect(message).toMatch(/contactEmail: /);
    }
  });

  it("fills unanswered fields from previous answers and lets empty answers clear optional ones", () => {
    const previous = answersToRequirements(
      { ...BASE_ANSWERS, domain: "app.example.com", dnsProvider: "other" },
      { now, facts: facts() },
    );
    const again = answersToRequirements({ uptime: "high" }, { now, previous, facts: facts() });
    expect(again).toEqual({ ...previous, uptime: "high" });
    const cleared = answersToRequirements({ domain: "" }, { now, previous, facts: facts() });
    expect(cleared.domain).toBeUndefined();
    expect(cleared.dnsProvider).toBe("none");
  });

  it("ignores schemaVersion and answeredAt so a requirements file can be reused as answers", () => {
    const previous = answersToRequirements(BASE_ANSWERS, { now, facts: facts() });
    const later = new Date("2026-10-12T00:00:00.000Z");
    expect(answersToRequirements(previous, { now: later, facts: facts() }).answeredAt).toBe(
      later.toISOString(),
    );
  });
});

describe("runInterview", () => {
  it("writes requirements from an answers file without asking", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    const result = await runInterview(deps, { answers: { ...BASE_ANSWERS, budgetMonthly: 8 } });
    expect(ids(result.questions)).not.toContain("dataCriticality");
    expect(ids(result.questions)).not.toContain("keepExternalServices");
    const written = await readArtifact("requirements", deps.paths.files.requirements);
    expect(written).toEqual(result.requirements);
    expect(written.dataCriticality).toBe("none");
    expect(written.budgetMonthly).toEqual({ amount: 8, currency: "EUR" });
    expect((await deps.state.read()).phases.interview?.status).toBe("ok");
    expect(deps.reporter.text()).toMatch(/No opscrew\/architecture\.json yet/);
  });

  it("asks the questions interactively and pre-fills them on a re-run", async () => {
    const deps = await createTestPhaseDeps({ root: await project("lovable-supabase") });
    await runAnalyze(deps, { ai: false });
    const asked: { id: string; default?: unknown }[][] = [];
    const first = await runInterview(deps, {
      advanced: true,
      ask: async (questions) => {
        asked.push(questions);
        return { ...BASE_ANSWERS, dataCriticality: "critical", domain: "app.example.com" };
      },
      askComponents: async (questions) => {
        asked.push(questions);
        return { "keepExternalServices.supabase": true };
      },
    });
    const firstAll = asked.flat();
    expect(ids(firstAll)).toContain("dataCriticality");
    // The hosted service is asked about once the provider is known (FR-1315).
    expect(ids(asked.at(-1) ?? [])).toEqual(["keepExternalServices.supabase"]);
    expect(first.requirements.keepExternalServices).toEqual({ supabase: true });
    expect(first.requirements.dnsProvider).toBe("cloudflare");

    const secondStart = asked.length;
    const second = await runInterview(deps, {
      advanced: true,
      ask: async (questions) => {
        asked.push(questions);
        return Object.fromEntries(questions.map((q) => [q.id, q.default]));
      },
      askComponents: async (questions) => {
        asked.push(questions);
        return Object.fromEntries(questions.map((q) => [q.id, q.default]));
      },
    });
    const secondRounds = asked.slice(secondStart);
    // The server encryption question is asked once for server targets, then the budget last (FR-3026, 081).
    expect(ids(secondRounds.at(-2) ?? [])).toEqual(["encryptData"]);
    expect(ids(secondRounds.at(-1) ?? [])).toEqual(["budgetMonthly"]);
    const defaults = Object.fromEntries(
      secondRounds.flatMap((round) => round.map((q) => [q.id, q.default])),
    );
    expect(defaults).toMatchObject({
      dataCriticality: "critical",
      domain: "app.example.com",
      "keepExternalServices.supabase": true,
      budgetMonthly: { amount: 10, currency: "EUR" },
      encryptData: false,
    });
    // The signing, deploy-tag and encryption defaults are recorded as answered: off.
    expect(second.requirements).toEqual({
      ...first.requirements,
      signImages: false,
      deployTags: "off",
      encryptData: false,
    });
  });

  it("keeps the signing and deploy tags set in plan.yaml when run again", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    await runInterview(deps, { answers: { ...BASE_ANSWERS, signImages: false } });
    // Design wrote the plan after the interview; the user then turned both on in plan.yaml.
    const plan = { ...testPlan(), updatedAt: "2026-10-11T13:00:00.000Z" };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      supplyChain: { sign: true },
      cicd: { ...plan.cicd, deployTags: { enabled: true, release: true } },
    });

    const asked: Question[] = [];
    const interactive = await runInterview(deps, {
      advanced: true,
      ask: async (questions) => {
        asked.push(...questions);
        return Object.fromEntries(questions.map((q) => [q.id, q.default]));
      },
    });
    const defaults = Object.fromEntries(asked.map((q) => [q.id, q.default]));
    expect(defaults).toMatchObject({ signImages: true, deployTags: "tag-and-release" });
    expect(interactive.requirements).toMatchObject({
      signImages: true,
      deployTags: "tag-and-release",
    });

    // From an answers file without them, too.
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      cicd: { ...plan.cicd, deployTags: { enabled: true, release: false } },
    });
    const answered = await runInterview(deps, { answers: BASE_ANSWERS });
    expect(answered.requirements).toMatchObject({ signImages: false, deployTags: "tag" });
  });

  it("asks encryptData once (default no) for server targets and never for non-server targets (081)", async () => {
    const root = await project("static-vite");
    // Server target (hetzner): asked once, default false, help mentions restart/locked.
    const deps = await createTestPhaseDeps({ root });
    const askedServer: Question[] = [];
    const serverRes = await runInterview(deps, {
      advanced: true,
      ask: async (questions) => {
        askedServer.push(...questions);
        return Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "region"
                ? "eu-central"
                : q.id === "budgetMonthly"
                  ? "10 EUR"
                  : q.id === "encryptData"
                    ? true
                    : q.default,
          ]),
        );
      },
    });
    const encryptQs = askedServer.filter((q) => q.id === "encryptData");
    expect(encryptQs).toHaveLength(1);
    expect(encryptQs[0]).toMatchObject({
      kind: "confirm",
      default: false,
      required: false,
      help: expect.stringMatching(/restart.*unlocked/i),
    });
    expect(serverRes.requirements.encryptData).toBe(true);

    // Non-server target (localhost): never asked encryptData.
    const localAsked: Question[] = [];
    const localRes = await runInterview(deps, {
      advanced: true,
      ask: async (questions) => {
        localAsked.push(...questions);
        return Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "provider"
                ? "localhost"
                : q.id === "budgetMonthly"
                  ? "10 EUR"
                  : q.default,
          ]),
        );
      },
    });
    expect(localAsked.some((q) => q.id === "encryptData")).toBe(false);
    expect(localRes.questions.some((q) => q.id === "encryptData")).toBe(false);
    expect(localRes.requirements.encryptData).toBeUndefined();
  });

  it("keeps answers newer than the plan: plan.yaml wins only once design wrote it later", async () => {
    let now = new Date("2026-10-11T12:00:00.000Z");
    const tick = () => {
      now = new Date(now.getTime() + 60_000);
    };
    const deps = await createTestPhaseDeps({
      root: await project("static-vite"),
      clock: { now: () => now },
    });
    await runAnalyze(deps, { ai: false });
    await runInterview(deps, { answers: BASE_ANSWERS });
    tick();
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    expect(plan.supplyChain.sign).toBe(false);
    tick();
    // Signing turned on in the interview, after the design.
    await runInterview(deps, { answers: { ...BASE_ANSWERS, signImages: true } });
    tick();
    const enter = await runInterview(deps, {
      ask: async (questions) => Object.fromEntries(questions.map((q) => [q.id, q.default])),
    });
    expect(enter.requirements.signImages).toBe(true);
    tick();
    const file = await runInterview(deps, { answers: BASE_ANSWERS });
    expect(file.requirements.signImages).toBe(true);
  });

  it("fails with INVALID_INPUT listing missing answers and records the failure", async () => {
    const deps = await createTestPhaseDeps({ root: await project("nextjs-postgres") });
    await expect(runInterview(deps, { answers: { region: "eu-north" } })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(
        /expectedMonthlyUsers.*budgetMonthly.*uptime.*dataCriticality/,
      ),
    });
    await expect(runInterview(deps)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect((await deps.state.read()).phases.interview?.status).toBe("failed");
    await expect(readFile(deps.paths.files.requirements, "utf8")).rejects.toThrow();
  });

  it("ignores an invalid previous requirements file with a warning", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    await runInterview(deps, { answers: BASE_ANSWERS });
    await writeFile(deps.paths.files.requirements, "schemaVersion: 1\nregion: moon\n");
    const result = await runInterview(deps, { answers: BASE_ANSWERS });
    expect(result.requirements.region).toBe("eu-central");
    expect(deps.reporter.text()).toMatch(/not valid; its answers are not reused/);
  });

  it("does not ask which app to deploy in a single-app repository", async () => {
    const deps = await createTestPhaseDeps({ root: await project("nextjs-postgres") });
    await runAnalyze(deps, { ai: false });
    const before = await readFile(deps.paths.files.architecture, "utf8");
    const result = await runInterview(deps, {
      answers: { ...BASE_ANSWERS, dataCriticality: "important" },
    });
    expect(ids(result.questions)).not.toContain("appDir");
    expect(result.requirements.appDir).toBeUndefined();
    expect(result.reanalyzed).toBe(false);
    expect(await readFile(deps.paths.files.architecture, "utf8")).toBe(before);
  });
});

describe("choosing one app in a monorepo", () => {
  /** The detect fixture with an Express API in `apps/api` and a Next.js app in `apps/web`. */
  const TWO_APPS = fileURLToPath(
    new URL("../../../detect/test/fixtures/monorepo-two-apps/", import.meta.url),
  );
  const CANDIDATES = ["apps/api", "apps/web"];
  const rootFacts = (): ProjectFacts => ({
    ...facts(),
    appKind: "unknown",
    monorepo: true,
    appDir: ".",
    frameworks: [
      { name: "express", path: "apps/api" },
      { name: "next", path: "apps/web" },
      { name: "react", path: "apps/web" },
    ],
  });

  async function twoApps() {
    const root = await mkdtemp(join(tmpdir(), "opscrew-interview-two-apps-"));
    await materializeFixture(TWO_APPS, root);
    const deps = await createTestPhaseDeps({ root });
    await runAnalyze(deps, { ai: false });
    return deps;
  }

  it("asks first which app to deploy, describing each candidate", () => {
    const questions = buildQuestions(rootFacts(), undefined, CANDIDATES);
    const [first] = questions;
    expect(first).toMatchObject({ id: "appDir", kind: "single-select", required: true });
    expect(first?.options).toEqual([
      { value: "apps/api", label: "apps/api", hint: "Express" },
      { value: "apps/web", label: "apps/web", hint: "Next.js and React" },
    ]);
    expect(first?.default).toBeUndefined();
    expect(QuestionSchema.safeParse(first).success).toBe(true);

    const previous = answersToRequirements(
      { ...BASE_ANSWERS, appDir: "apps/web" },
      { now, facts: rootFacts(), appCandidates: CANDIDATES },
    );
    expect(buildQuestions(rootFacts(), previous, CANDIDATES)[0]?.default).toBe("apps/web");
  });

  it("does not ask with one candidate or when the facts already describe an app", () => {
    expect(ids(buildQuestions(rootFacts(), undefined, ["apps/api"]))).not.toContain("appDir");
    expect(
      ids(buildQuestions({ ...rootFacts(), appDir: "apps/api" }, undefined, CANDIDATES)),
    ).not.toContain("appDir");
    expect(ids(buildQuestions(rootFacts()))).not.toContain("appDir");
  });

  it("normalises the chosen folder and rejects one that is not a candidate", () => {
    const options = { now, facts: rootFacts(), appCandidates: CANDIDATES };
    expect(
      answersToRequirements({ ...BASE_ANSWERS, appDir: ".\\apps\\api\\" }, options).appDir,
    ).toBe("apps/api");
    expect(() =>
      answersToRequirements({ ...BASE_ANSWERS, appDir: "apps/admin" }, options),
    ).toThrowError(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringContaining(
          'appDir: "apps/admin" is not one of the apps OpsCrew found (apps/api, apps/web)',
        ),
      }),
    );
    expect(() => answersToRequirements(BASE_ANSWERS, options)).toThrowError(
      expect.objectContaining({ message: expect.stringContaining("appDir (app to deploy)") }),
    );
  });

  it("keeps an app chosen by the analysis over an older answer", () => {
    const previous = answersToRequirements(
      { ...BASE_ANSWERS, appDir: "apps/web" },
      { now, facts: rootFacts(), appCandidates: CANDIDATES },
    );
    const chosen = { ...rootFacts(), appDir: "apps/api" };
    expect(answersToRequirements({}, { now, previous, facts: chosen }).appDir).toBe("apps/api");
    expect(answersToRequirements({}, { now, previous, facts: rootFacts() }).appDir).toBe(
      "apps/web",
    );
  });

  it("asks for the app, then analyses the chosen app again without AI", async () => {
    const deps = await twoApps();
    const before = await readArtifact("architecture", deps.paths.files.architecture);
    expect(before.facts.appDir).toBe(".");
    expect(before.risks.join("\n")).toMatch(/several deployable apps/);

    const asked: Question[] = [];
    const result = await runInterview(deps, {
      ask: async (questions) => {
        asked.push(...questions);
        return { ...BASE_ANSWERS, appDir: "apps/api", dataCriticality: "important" };
      },
    });
    expect(asked[0]?.id).toBe("appDir");
    expect(asked[0]?.options?.map((o) => o.value)).toEqual(CANDIDATES);
    expect(result.requirements.appDir).toBe("apps/api");
    expect(result.reanalyzed).toBe(true);

    const after = await readArtifact("architecture", deps.paths.files.architecture);
    expect(after.facts.appDir).toBe("apps/api");
    expect(after.facts.frameworks.map((f) => f.name)).toEqual(["express"]);
    expect(after.aiEnriched).toBe(false);
    expect(after.risks.join("\n")).not.toMatch(/several deployable apps/);
    expect(deps.reporter.text()).toMatch(/AI review was not re-run/);
    expect((await readArtifact("requirements", deps.paths.files.requirements)).appDir).toBe(
      "apps/api",
    );

    // A re-run keeps the choice without asking or analysing again.
    const again = await runInterview(deps, { answers: {} });
    expect(ids(again.questions)).not.toContain("appDir");
    expect(again.requirements.appDir).toBe("apps/api");
    expect(again.reanalyzed).toBe(false);
  });

  it("writes nothing when the chosen app is not one of the candidates", async () => {
    const deps = await twoApps();
    const before = await readFile(deps.paths.files.architecture, "utf8");
    await expect(
      runInterview(deps, { answers: { ...BASE_ANSWERS, appDir: "apps/nope" } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(readFile(deps.paths.files.requirements, "utf8")).rejects.toThrow();
    await expect(readFile(deps.paths.files.architecture, "utf8")).resolves.toBe(before);
    expect((await deps.state.read()).phases.interview?.status).toBe("failed");
  });
});

describe("apps without a web process (068 T6807)", () => {
  const REASON =
    "the app has no web process, which runs only on a server OpsCrew creates, your own server or your Kubernetes cluster";
  const CLOUD_AND_OWN = [...CLOUD_PROVIDERS.map(({ id }) => id), "own"];

  it("skips domain and dnsProvider and restricts targets for appKind: worker", () => {
    const workerFacts: ProjectFacts = { ...facts(), appKind: "worker" };
    const questions = buildQuestions(workerFacts, undefined, [], {
      serverless: ["cloudflare-workers", "github-pages"],
      hosting: true,
    });
    expect(ids(questions)).not.toContain("domain");
    expect(ids(questions)).not.toContain("dnsProvider");
    const provider = questions.find((q) => q.id === "provider");
    expect(provider?.options?.map((o) => o.value)).toEqual([...CLOUD_AND_OWN, "kubernetes"]);
    expect(provider?.help).toContain(REASON);
    for (const forbidden of [
      "Portainer",
      "Hetzner",
      "DigitalOcean",
      "AWS",
      "Azure",
      "Google Cloud",
      "Cloudflare",
      "GitHub",
    ]) {
      expect(provider?.help).not.toContain(forbidden);
    }
    for (const q of questions) expect(QuestionSchema.safeParse(q).success).toBe(true);
  });

  it("skips domain and dnsProvider and restricts targets when context.noWeb is true, and resets unsupported default provider", () => {
    const previous: Requirements = {
      schemaVersion: 1,
      answeredAt: "2026-10-01T00:00:00.000Z",
      expectedMonthlyUsers: "<1k",
      budgetMonthly: { amount: 20, currency: "EUR" },
      provider: "portainer",
      uptime: "standard",
      dataCriticality: "none",
      domain: "old.example.com",
      dnsProvider: "cloudflare",
      keepExternalServices: {},
    };
    const questions = buildQuestions(facts(), previous, [], {
      noWeb: true,
      serverless: ["cloudflare-workers"],
      hosting: true,
    });
    expect(ids(questions)).not.toContain("domain");
    expect(ids(questions)).not.toContain("dnsProvider");
    const provider = questions.find((q) => q.id === "provider");
    expect(provider?.options?.map((o) => o.value)).toEqual([...CLOUD_AND_OWN, "kubernetes"]);
    expect(provider?.help).toContain(REASON);
    expect(provider?.default).toBe("hetzner");
  });

  it("leaves a web app's interview questions unchanged", () => {
    const web = buildQuestions(facts(), undefined, [], {
      serverless: ["cloudflare-workers"],
      hosting: true,
    });
    expect(ids(web)).toContain("domain");
    expect(ids(web)).toContain("dnsProvider");
    const provider = web.find((q) => q.id === "provider");
    expect(provider?.options?.map((o) => o.value)).toContain("portainer");
    expect(provider?.options?.map((o) => o.value)).toContain("localhost");
    expect(provider?.options?.map((o) => o.value)).toContain("cloudflare-workers");
    expect(provider?.options?.map((o) => o.value)).toContain("hosting");
    expect(provider?.help).toBeUndefined();
  });
});

describe("AWS, Azure and Google Cloud in the interview (#540)", () => {
  const managed = ["aws", "azure", "gcp"];

  it("offers them to every app with a web process, right after the servers to rent", () => {
    const provider = buildQuestions(facts(), undefined).find((q) => q.id === "provider");
    const values = provider?.options?.map((o) => o.value) ?? [];
    const servers = CLOUD_PROVIDERS.map(({ id }) => id as string);
    expect(values.slice(0, servers.length + 3)).toEqual([...servers, ...managed]);
    // Never the default, and nothing to install first.
    expect(managed).not.toContain(provider?.default);
    for (const option of provider?.options?.filter((o) => managed.includes(o.value)) ?? []) {
      expect(option.hint).toContain("usually costs more than a server");
      expect(option.hint).not.toMatch(/plugin/);
    }
  });

  it("never offers them to a mail server", () => {
    const questions = buildQuestions(facts(), undefined, [], { noWeb: true, mailServer: true });
    const provider = questions.find((q) => q.id === "provider");
    expect(provider?.options?.filter((o) => managed.includes(o.value))).toEqual([]);
  });

  it.each(managed)("saves %s as the app's provider", async (provider) => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    const { requirements } = await runInterview(deps, {
      answers: { ...BASE_ANSWERS, provider },
    });
    expect(requirements.provider).toBe(provider);
  });
});

describe("target-aware question skips (Goal 1)", () => {
  it("exposes a single source of truth for region, budget, and domain skips", () => {
    for (const provider of ["own", "proxmox", "portainer", "hosting"] as const) {
      expect(targetNeedsRegion(provider), provider).toBe(false);
      expect(targetNeedsBudget(provider), provider).toBe(false);
      expect(targetNeedsDomain(provider), provider).toBe(true);
      expect([...skippedQuestionIdsForProvider(provider)]).toEqual(["region", "budgetMonthly"]);
    }
    expect(isOwnHardwareProvider("proxmox")).toBe(true);
    expect(isOwnHardwareProvider("ovhcloudvps")).toBe(false);
    expect(isOwnHardwareProvider("netcup")).toBe(false);
    expect(isOwnHardwareProvider("hetzner")).toBe(false);

    expect(targetNeedsRegion("localhost")).toBe(false);
    expect(targetNeedsBudget("localhost")).toBe(false);
    expect(targetNeedsDomain("localhost")).toBe(false);
    expect([...skippedQuestionIdsForProvider("localhost")]).toEqual([
      "region",
      "budgetMonthly",
      "domain",
      "dnsProvider",
    ]);

    for (const provider of ["cloudflare-workers", "github-pages"] as const) {
      expect(targetNeedsRegion(provider), provider).toBe(false);
      expect(targetNeedsBudget(provider), provider).toBe(true);
      expect(targetNeedsDomain(provider), provider).toBe(true);
      expect([...skippedQuestionIdsForProvider(provider)]).toEqual(["region"]);
    }

    const pricedCloudProviders = CLOUD_PROVIDERS.map((p) => p.id).filter(
      (id) => !setsUpByHostPlan(id) || ordersInLocation(id),
    );
    for (const provider of [...pricedCloudProviders, "aws", "azure", "gcp"] as const) {
      expect(targetNeedsRegion(provider), provider).toBe(true);
      expect(targetNeedsBudget(provider), provider).toBe(true);
      expect(targetNeedsDomain(provider), provider).toBe(true);
      expect([...skippedQuestionIdsForProvider(provider)]).toEqual([]);
    }
  });

  it("defaults budgetMonthly to 0 EUR when omitted for unpriced targets while still accepting an explicit budget", () => {
    for (const provider of ["own", "proxmox", "portainer", "hosting", "localhost"] as const) {
      const omitted = answersToRequirements(
        { expectedMonthlyUsers: "<1k", provider, uptime: "standard" },
        { now, facts: facts() },
      );
      expect(omitted.budgetMonthly, provider).toEqual({ amount: 0, currency: "EUR" });
      expect(omitted.region, provider).toBeUndefined();

      const explicit = answersToRequirements(
        { expectedMonthlyUsers: "<1k", provider, uptime: "standard", budgetMonthly: "10 EUR" },
        { now, facts: facts() },
      );
      expect(explicit.budgetMonthly, provider).toEqual({ amount: 10, currency: "EUR" });
    }

    // Priced targets (including serverless and location-ordered providers) still require budgetMonthly.
    const pricedCloudProviders = CLOUD_PROVIDERS.map((p) => p.id).filter(
      (id) => !setsUpByHostPlan(id) || ordersInLocation(id),
    );
    for (const provider of [
      ...pricedCloudProviders,
      "cloudflare-workers",
      "github-pages",
    ] as const) {
      expect(() =>
        answersToRequirements(
          {
            expectedMonthlyUsers: "<1k",
            provider,
            ...(targetNeedsRegion(provider) ? { region: "eu-central" } : {}),
            uptime: "standard",
          },
          { now, facts: facts() },
        ),
      ).toThrow(/Some required answers are missing: budgetMonthly/);
    }

    // Switching from a priced target to an unpriced target resets an omitted budget to 0 EUR.
    const previousCloud = answersToRequirements(
      { ...BASE_ANSWERS, provider: "hetzner", budgetMonthly: "25 EUR" },
      { now, facts: facts() },
    );
    const switched = answersToRequirements(
      { provider: "own" },
      { now, previous: previousCloud, facts: facts() },
    );
    expect(switched.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });
  });

  it("skips region, budgetMonthly, domain/dnsProvider (for localhost) and dnsProvider (when domain is blank) in both default and --advanced mode", async () => {
    for (const advanced of [false, true]) {
      // localhost: no region, domain, dnsProvider, budgetMonthly, encryptData
      const localDeps = await createTestPhaseDeps({ root: await project("static-vite") });
      const localAsked: string[] = [];
      const localRes = await runInterview(localDeps, {
        advanced,
        ask: async (questions) => {
          localAsked.push(...questions.map((q) => q.id));
          return Object.fromEntries(
            questions.map((q) => [
              q.id,
              q.id === "expectedMonthlyUsers"
                ? "<1k"
                : q.id === "provider"
                  ? "localhost"
                  : q.default,
            ]),
          );
        },
        confirmAdvanced: async () => false,
      });
      for (const skipped of ["region", "domain", "dnsProvider", "budgetMonthly", "encryptData"]) {
        expect(localAsked, `localhost advanced=${advanced}`).not.toContain(skipped);
      }
      expect(localRes.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });
      expect(localRes.requirements.region).toBeUndefined();
      expect(localRes.requirements.domain).toBeUndefined();

      // own server with blank domain: no region, no budgetMonthly, no dnsProvider
      const ownDeps = await createTestPhaseDeps({ root: await project("static-vite") });
      const ownAsked: string[] = [];
      const ownRes = await runInterview(ownDeps, {
        advanced,
        ask: async (questions) => {
          ownAsked.push(...questions.map((q) => q.id));
          return Object.fromEntries(
            questions.map((q) => [
              q.id,
              q.id === "expectedMonthlyUsers"
                ? "<1k"
                : q.id === "provider"
                  ? "own"
                  : q.id === "domain"
                    ? ""
                    : q.default,
            ]),
          );
        },
        askServer: async (questions) => {
          const out: InterviewAnswers = {};
          for (const q of questions) out[q.id] = q.default;
          if (questions.some((q) => q.id === "server.host")) out["server.host"] = "203.0.113.10";
          if (questions.some((q) => q.id === "server.user")) out["server.user"] = "root";
          if (questions.some((q) => q.id === "server.key")) out["server.key"] = "agent";
          return out;
        },
        confirmAdvanced: async () => false,
      });
      for (const skipped of ["region", "dnsProvider", "budgetMonthly"]) {
        expect(ownAsked, `own advanced=${advanced}`).not.toContain(skipped);
      }
      expect(ownRes.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });
      expect(ownRes.requirements.dnsProvider).toBe("none");

      // cloudflare-workers: skips region, keeps budgetMonthly
      const cfDeps = await createTestPhaseDeps({ root: await project("static-vite") });
      const cfAsked: string[] = [];
      const cfRes = await runInterview(cfDeps, {
        advanced,
        ask: async (questions) => {
          cfAsked.push(...questions.map((q) => q.id));
          return Object.fromEntries(
            questions.map((q) => [
              q.id,
              q.id === "expectedMonthlyUsers"
                ? "<1k"
                : q.id === "provider"
                  ? "cloudflare-workers"
                  : q.id === "domain"
                    ? "site.example.com"
                    : q.id === "dnsProvider"
                      ? "cloudflare"
                      : q.id === "budgetMonthly"
                        ? "5 EUR"
                        : q.default,
            ]),
          );
        },
        confirmAdvanced: async () => false,
      });
      expect(cfAsked, `cf advanced=${advanced}`).not.toContain("region");
      expect(cfAsked, `cf advanced=${advanced}`).toContain("dnsProvider");
      expect(cfAsked, `cf advanced=${advanced}`).toContain("budgetMonthly");
      expect(cfRes.requirements.budgetMonthly).toEqual({ amount: 5, currency: "EUR" });
    }
  });
});

describe("simple (default) vs advanced interview mode (Goal 2)", () => {
  it("asks only essentials + confirmAdvanced in default mode and applies defaults when declined", async () => {
    const deps = await createTestPhaseDeps({ root: await project("nextjs-postgres") });
    await runAnalyze(deps, { ai: false });
    const asked: string[] = [];
    const confirmed: AdvancedConfirmQuestion[] = [];
    const result = await runInterview(deps, {
      ask: async (questions) => {
        asked.push(...questions.map((q) => q.id));
        return Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "region"
                ? "eu-central"
                : q.id === "domain"
                  ? ""
                  : q.id === "budgetMonthly"
                    ? "15 EUR"
                    : q.default,
          ]),
        );
      },
      confirmAdvanced: async (question) => {
        confirmed.push(question);
        return false;
      },
    });
    expect(asked).toEqual([
      "expectedMonthlyUsers",
      "provider",
      "region",
      "domain",
      "budgetMonthly",
    ]);
    expect(confirmed).toEqual([
      expect.objectContaining({
        id: CUSTOMIZE_ADVANCED_ID,
        prompt: "Customize advanced options?",
        kind: "confirm",
        default: false,
      }),
    ]);
    expect(result.requirements).toMatchObject({
      expectedMonthlyUsers: "<1k",
      provider: "hetzner",
      region: "eu-central",
      uptime: "standard",
      dataCriticality: "important",
      budgetMonthly: { amount: 15, currency: "EUR" },
    });
    expect(result.requirements.signImages).toBeUndefined();
    expect(result.requirements.deployTags).toBeUndefined();
    expect(result.requirements.encryptData).toBeUndefined();
    expect(deps.reporter.text()).toContain("opscrew interview --advanced");
  });

  it("produces identical requirements in default mode and --answers with the same omissions", async () => {
    const fixedClock = { now: () => now };
    const defaultDeps = await createTestPhaseDeps({
      root: await project("nextjs-postgres"),
      clock: fixedClock,
    });
    await runAnalyze(defaultDeps, { ai: false });
    const answersDeps = await createTestPhaseDeps({
      root: await project("nextjs-postgres"),
      clock: fixedClock,
    });
    await runAnalyze(answersDeps, { ai: false });

    const defaultRes = await runInterview(defaultDeps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "region"
                ? "eu-central"
                : q.id === "domain"
                  ? ""
                  : q.id === "budgetMonthly"
                    ? "15 EUR"
                    : q.default,
          ]),
        ),
      confirmAdvanced: async () => false,
    });
    const answersRes = await runInterview(answersDeps, {
      answers: {
        expectedMonthlyUsers: "<1k",
        provider: "hetzner",
        region: "eu-central",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: "15 EUR",
      },
    });
    expect(defaultRes.requirements).toEqual(answersRes.requirements);
  });

  it("immediately asks advanced questions when the user accepts Customize advanced options?", async () => {
    const deps = await createTestPhaseDeps({ root: await project("nextjs-postgres") });
    await runAnalyze(deps, { ai: false });
    const asked: string[] = [];
    const result = await runInterview(deps, {
      ask: async (questions) => {
        asked.push(...questions.map((q) => q.id));
        return Object.fromEntries(
          questions.map((q) => {
            if (q.id === "expectedMonthlyUsers") return [q.id, "<1k"];
            if (q.id === "region") return [q.id, "eu-central"];
            if (q.id === "domain") return [q.id, ""];
            if (q.id === "budgetMonthly") return [q.id, "20 EUR"];
            if (q.id === "uptime") return [q.id, "high"];
            if (q.id === "dataCriticality") return [q.id, "critical"];
            if (q.id === "signImages") return [q.id, true];
            if (q.id === "deployTags") return [q.id, "tag-and-release"];
            if (q.id === "encryptData") return [q.id, true];
            return [q.id, q.default];
          }),
        );
      },
      confirmAdvanced: async () => true,
    });
    expect(asked).toEqual([
      "expectedMonthlyUsers",
      "provider",
      "region",
      "domain",
      "budgetMonthly",
      "uptime",
      "dataCriticality",
      "signImages",
      "deployTags",
      "encryptData",
    ]);
    expect(result.requirements).toMatchObject({
      uptime: "high",
      dataCriticality: "critical",
      signImages: true,
      deployTags: "tag-and-release",
      encryptData: true,
    });
  });

  it("preserves previous advanced settings on a default-mode re-run when declining Customize advanced options?", async () => {
    const deps = await createTestPhaseDeps({ root: await project("nextjs-postgres") });
    await runAnalyze(deps, { ai: false });
    await runInterview(deps, {
      answers: {
        expectedMonthlyUsers: "1k-10k",
        provider: "hetzner",
        region: "us-east",
        budgetMonthly: "30 EUR",
        uptime: "high",
        dataCriticality: "critical",
        signImages: true,
        deployTags: "tag",
        encryptData: true,
      },
    });
    const rerun = await runInterview(deps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [q.id, q.id === "region" ? "eu-central" : q.default]),
        ),
      confirmAdvanced: async () => false,
    });
    expect(rerun.requirements).toMatchObject({
      region: "eu-central",
      uptime: "high",
      dataCriticality: "critical",
      signImages: true,
      deployTags: "tag",
      encryptData: true,
    });
  });

  it("asks only 3 own-server prompts in default mode and asks the rest when opting into advanced", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    const serverRounds: string[][] = [];
    const defaultRun = await runInterview(deps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "provider"
                ? "own"
                : q.id === "domain"
                  ? "shop.example.com"
                  : q.id === "dnsProvider"
                    ? "cloudflare"
                    : q.default,
          ]),
        ),
      askServer: async (questions) => {
        serverRounds.push(questions.map((q) => q.id));
        return {
          "server.host": "203.0.113.20",
          "server.user": "admin",
          "server.key": "agent",
        };
      },
      confirmAdvanced: async (q) => {
        expect(q.help).toContain("server connection details");
        return false;
      },
    });
    expect(serverRounds).toEqual([["server.host", "server.user", "server.key"]]);
    expect(defaultRun.ownServer).toEqual({
      host: "203.0.113.20",
      port: 22,
      user: "admin",
      agent: true,
      reachable: true,
      serve: "tunnel",
    });
    expect(defaultRun.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });

    // Now opt in to Customize advanced options?: asks remaining own-server questions without re-asking host/user/key.
    const optInRounds: ServerQuestion[][] = [];
    const optInRun = await runInterview(deps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "provider"
              ? "own"
              : q.id === "domain"
                ? "shop.example.com"
                : q.id === "dnsProvider"
                  ? "cloudflare"
                  : q.id === "uptime"
                    ? "high"
                    : q.default,
          ]),
        ),
      askServer: async (questions) => {
        optInRounds.push(questions);
        if (questions.some((q) => q.id === "server.host")) {
          return { "server.host": "203.0.113.20", "server.user": "admin", "server.key": "agent" };
        }
        if (questions.some((q) => q.id === "server.kind")) return { "server.kind": "own" };
        if (questions.some((q) => q.id === "server.home")) return { "server.home": false };
        return {
          "server.port": "2222",
          "server.reachable": true,
          "server.serve": "proxy",
        };
      },
      confirmAdvanced: async () => true,
    });
    expect(optInRounds.map((r) => r.map((q) => q.id))).toEqual([
      ["server.host", "server.user", "server.key"],
      ["server.kind"],
      ["server.home"],
      ["server.port", "server.reachable", "server.serve"],
    ]);
    expect(optInRun.ownServer).toEqual({
      host: "203.0.113.20",
      port: 2222,
      user: "admin",
      agent: true,
      reachable: true,
      serve: "proxy",
    });
    expect(optInRun.requirements.uptime).toBe("high");
  });

  it("preserves previous own-server port, serve, reachable and suggestedReachable on a default-mode re-run", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    await recordOwnServer(deps.paths, {
      host: "203.0.113.20",
      port: 2222,
      user: "admin",
      agent: true,
      reachable: false,
      serve: "tunnel",
    });
    const rerun = await runInterview(deps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "provider"
                ? "own"
                : q.id === "domain"
                  ? "shop.example.com"
                  : q.id === "dnsProvider"
                    ? "cloudflare"
                    : q.default,
          ]),
        ),
      askServer: async (questions) => Object.fromEntries(questions.map((q) => [q.id, q.default])),
      confirmAdvanced: async () => false,
    });
    expect(rerun.ownServer).toEqual({
      host: "203.0.113.20",
      port: 2222,
      user: "admin",
      agent: true,
      reachable: false,
      serve: "tunnel",
    });
    expect(await readOwnServer(deps.paths)).toMatchObject({
      port: 2222,
      reachable: false,
      serve: "tunnel",
    });

    // Respects suggestedReachable on a fresh default-mode run too.
    const freshDeps = await createTestPhaseDeps({ root: await project("static-vite") });
    const fresh = await runInterview(freshDeps, {
      suggestedReachable: false,
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "provider"
                ? "own"
                : q.id === "domain"
                  ? "shop.example.com"
                  : q.id === "dnsProvider"
                    ? "cloudflare"
                    : q.default,
          ]),
        ),
      askServer: async () => ({
        "server.host": "203.0.113.25",
        "server.user": "root",
        "server.key": "agent",
      }),
      confirmAdvanced: async () => false,
    });
    expect(fresh.ownServer).toMatchObject({ reachable: false, serve: "tunnel" });
  });

  it("validates invalid server.host or server.key eagerly before asking Customize advanced options?", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    let askedConfirm = false;
    await expect(
      runInterview(deps, {
        ask: async (questions) =>
          Object.fromEntries(
            questions.map((q) => [
              q.id,
              q.id === "expectedMonthlyUsers"
                ? "<1k"
                : q.id === "provider"
                  ? "own"
                  : q.id === "domain"
                    ? ""
                    : q.default,
            ]),
          ),
        askServer: async () => ({
          "server.host": "root@203.0.113.20",
          "server.user": "root",
          "server.key": "agent",
        }),
        confirmAdvanced: async () => {
          askedConfirm = true;
          return false;
        },
      }),
    ).rejects.toThrow(/server\.host: give only the address/);
    expect(askedConfirm).toBe(false);
  });

  it("keeps previous shared server in default mode when declining Customize advanced options? and checks firstApp", async () => {
    const shared = await sharedServerProject();
    await materializeFixture(join(examples, "static-vite"), shared.deps.paths.root);
    const serverAsked: string[] = [];
    const kept = await runInterview(shared.deps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "provider"
                ? "own"
                : q.id === "domain"
                  ? "inventory.example.com"
                  : q.id === "dnsProvider"
                    ? "cloudflare"
                    : q.default,
          ]),
        ),
      askServer: async (questions) => {
        serverAsked.push(...questions.map((q) => q.id));
        return {};
      },
      confirmAdvanced: async () => false,
    });
    expect(serverAsked).toEqual([]);
    expect(kept.shares).toEqual(shared.ref);
    expect(kept.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });

    // Confirm firstApp is actually checked: removing the first app's plan refuses the run.
    await rm(shared.first.files.plan);
    await expect(
      runInterview(shared.deps, {
        ask: async (questions) =>
          Object.fromEntries(
            questions.map((q) => [
              q.id,
              q.id === "expectedMonthlyUsers"
                ? "<1k"
                : q.id === "provider"
                  ? "own"
                  : q.id === "domain"
                    ? "inventory.example.com"
                    : q.id === "dnsProvider"
                      ? "cloudflare"
                      : q.default,
            ]),
          ),
        askServer: async () => ({}),
        confirmAdvanced: async () => false,
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("allows switching from own to a shared server when accepting Customize advanced options?", async () => {
    const shared = await sharedServerProject();
    await materializeFixture(join(examples, "static-vite"), shared.deps.paths.root);
    await rm(serverAddressesFile(shared.deps.paths));
    const result = await runInterview(shared.deps, {
      ask: async (questions) =>
        Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "provider"
                ? "own"
                : q.id === "domain"
                  ? "inventory.example.com"
                  : q.id === "dnsProvider"
                    ? "cloudflare"
                    : q.default,
          ]),
        ),
      askServer: async (questions) => {
        if (questions.some((q) => q.id === "server.host")) {
          return { "server.host": "203.0.113.20", "server.user": "root", "server.key": "agent" };
        }
        if (questions.some((q) => q.id === "server.kind")) return { "server.kind": "shares" };
        if (questions.some((q) => q.id === "server.shares")) {
          return { "server.shares": shared.ref.root };
        }
        return Object.fromEntries(questions.map((q) => [q.id, q.default]));
      },
      confirmAdvanced: async () => true,
    });
    expect(result.shares).toEqual(shared.ref);
    expect(result.ownServer).toBeUndefined();
    expect(result.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });
  });

  it("handles priced <-> unpriced switches interactively (hetzner -> own resets to 0; own -> hetzner asks budget)", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    await runInterview(deps, {
      answers: { ...BASE_ANSWERS, provider: "hetzner", budgetMonthly: "25 EUR" },
    });

    // Switch hetzner -> own in default mode: budget is skipped and reset to 0 EUR.
    const ownAsked: string[] = [];
    const ownRes = await runInterview(deps, {
      ask: async (questions) => {
        ownAsked.push(...questions.map((q) => q.id));
        return Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "provider" ? "own" : q.id === "domain" ? "" : q.default,
          ]),
        );
      },
      askServer: async () => ({
        "server.host": "203.0.113.20",
        "server.user": "root",
        "server.key": "agent",
      }),
      confirmAdvanced: async () => false,
    });
    expect(ownAsked).not.toContain("budgetMonthly");
    expect(ownRes.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });

    // Switch own -> hetzner in default mode: budget is asked again (no 0 default).
    const cloudAsked: Question[] = [];
    const cloudRes = await runInterview(deps, {
      ask: async (questions) => {
        cloudAsked.push(...questions);
        return Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "provider"
              ? "hetzner"
              : q.id === "region"
                ? "eu-central"
                : q.id === "domain"
                  ? ""
                  : q.id === "budgetMonthly"
                    ? "18 EUR"
                    : q.default,
          ]),
        );
      },
      confirmAdvanced: async () => false,
    });
    const budgetQ = cloudAsked.find((q) => q.id === "budgetMonthly");
    expect(budgetQ).toBeDefined();
    expect(budgetQ?.default).toBeUndefined();
    expect(cloudRes.requirements.budgetMonthly).toEqual({ amount: 18, currency: "EUR" });
  });

  it("works in default mode for a worker app without a web process (noWeb)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-interview-noweb-default-"));
    const deps = await createTestPhaseDeps({ root });
    await writeArtifact("architecture", deps.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      generator: { tool: "opscrew", version: "0.2.13" },
      facts: {
        ...facts(),
        appKind: "worker",
        languages: ["python"],
        frameworks: [{ name: "celery", path: "." }],
      },
      summary: "Worker app",
      risks: [],
      aiEnriched: false,
    });
    const asked: string[] = [];
    const result = await runInterview(deps, {
      ask: async (questions) => {
        asked.push(...questions.map((q) => q.id));
        return Object.fromEntries(
          questions.map((q) => [
            q.id,
            q.id === "expectedMonthlyUsers"
              ? "<1k"
              : q.id === "region"
                ? "eu-central"
                : q.id === "budgetMonthly"
                  ? "12 EUR"
                  : q.default,
          ]),
        );
      },
      confirmAdvanced: async () => false,
    });
    expect(asked).toEqual(["expectedMonthlyUsers", "provider", "region", "budgetMonthly"]);
    expect(result.requirements).toMatchObject({
      provider: "hetzner",
      region: "eu-central",
      uptime: "standard",
      dataCriticality: "none",
      dnsProvider: "none",
      budgetMonthly: { amount: 12, currency: "EUR" },
    });
    expect(result.requirements.domain).toBeUndefined();
  });

  it("drops region cleanly in non-interactive --answers for own without warning and excludes skipped ids from result.questions", async () => {
    const deps = await createTestPhaseDeps({ root: await project("static-vite") });
    const result = await runInterview(deps, {
      answers: {
        expectedMonthlyUsers: "<1k",
        provider: "own",
        region: "eu-central",
        uptime: "standard",
        "server.host": "203.0.113.20",
        "server.user": "root",
        "server.key": "agent",
      },
    });
    expect(result.requirements.region).toBeUndefined();
    expect(result.requirements.budgetMonthly).toEqual({ amount: 0, currency: "EUR" });
    expect(ids(result.questions)).not.toContain("region");
    expect(ids(result.questions)).not.toContain("budgetMonthly");
    expect(deps.reporter.lines.filter((l) => l.level === "warn")).toEqual([]);
  });
});
