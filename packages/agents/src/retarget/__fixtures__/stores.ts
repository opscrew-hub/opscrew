/**
 * A move of an app whose deploy secrets are on its own server (`environment.secrets: server`,
 * #774): {@link runnerMove} with a store on each of the two servers.
 */
import { FAKE_ACCOUNT_ID, FAKE_ZONE_ID } from "@opscrew/connector-cloudflare/testing";
import {
  type ApplyOptions,
  DEPLOY_SECRETS_STORE,
  type HostPlan,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { renderDeployment } from "@opscrew/iac-templates";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { expect } from "vitest";
import { deploymentRenderContext } from "../../provision/render";
import { ensureDeployKey, writeRenderedFiles } from "../../shared";
import { keepStoreVersion } from "../../shared/secret-dates";
import {
  FakeSecretStore,
  FIRST_STORE_VERSION,
  type MoveHarness,
  moveHarness,
  type MoveHarnessOptions,
  OLD_IPV4,
} from "../../testing";
import type { RetargetResult, RetargetServices } from "../types";
import { run } from "./assert";
import { NEW_IPV4, type PairOptions } from "./pairs";
import {
  CloudHost,
  JobGitHub,
  type Kinds,
  nameOn,
  type RunnerMove,
  runnerMove,
} from "./runners";

export const ON_SERVER = { deploySource: { from: "main" }, runner: "server", secrets: "server" };

/** A store on each server, which every shell of `services.remote` there reaches. */
export function withStores(
  services: RetargetServices,
  secrets: Record<string, string>,
  addresses: { old: string; next: string } = { old: OLD_IPV4, next: NEW_IPV4 },
) {
  const { remote } = services;
  if (remote === undefined) throw new Error("the harness has no shells");
  const shells = new Map<RemoteExec, FakeSecretStore>();
  const at = (address: string, held?: Record<string, string>) => {
    const shell = remote(address);
    const store = new FakeSecretStore(held, shell);
    const { run } = store.remote();
    const reached: RemoteExec = { ...shell, host: shell.host, run };
    shells.set(reached, store);
    return { store, reached };
  };
  const old = at(addresses.old, secrets);
  const next = at(addresses.next);
  services.remote = (address, ...rest) =>
    address === addresses.old
      ? old.reached
      : address === addresses.next
        ? next.reached
        : remote(address, ...rest);
  services.host = {
    apply: async (shell: RemoteExec, plan: HostPlan, options: ApplyOptions) => {
      const store = shells.get(shell);
      if (store === undefined) throw new Error("the store's plan went to another shell");
      return store.apply(shell, plan, options);
    },
    inspect: async () => {
      throw new Error("The store needs no inspection.");
    },
  };
  return { old: old.store, next: next.store };
}

/** GitHub has no secret of the app's: at most what the build writes into public files (D14). */
export function noSecretAt({ secrets }: { secrets: ReadonlyMap<string, string> }): void {
  expect([...secrets.keys()].filter((name) => name !== "OPSCREW_BUILD_ENV")).toEqual([]);
}

/** What the old server's store holds: a value of its own, so a write there would show. */
export const OLD_SET = { OPSCREW_APP_ENV: "MADE_BY=the last provision\n" };

/** A move at step `created` unless said otherwise, which began with the old server's store. */
export async function storeMove(kinds: Kinds, options: PairOptions = {}) {
  const h: RunnerMove = await runnerMove(kinds, { environment: ON_SERVER, ...options });
  const stores = withStores(h.services, { ...OLD_SET });
  await keepStoreVersion(h.paths, {
    version: FIRST_STORE_VERSION,
    updatedAt: "2026-11-01T10:00:00Z",
  });
  // What the pair harness has GitHub know for the window's deploy.
  h.github.secrets.clear();
  return { ...h, stores };
}
export type StoreMove = Awaited<ReturnType<typeof storeMove>>;

/**
 * A live app at a provider with its deploy secrets on its server, whose deploy branch reads them there
 * and which no command has begun to move: the new server is one of another provider.
 */
export async function storedApp(options: MoveHarnessOptions = {}) {
  const h = await moveHarness({
    ...options,
    fields: { environment: ON_SERVER, ...options.fields } as MoveHarnessOptions["fields"],
  });
  const next = h.newServer.ipv4;
  const api = new JobGitHub();
  api.newRunner = nameOn(next);
  const stores = withStores(h.services, { ...OLD_SET }, { old: OLD_IPV4, next });
  await keepStoreVersion(h.paths, {
    version: FIRST_STORE_VERSION,
    updatedAt: "2026-10-01T10:00:00Z",
  });
  Object.assign(h.services, { runnerGitHub: api, runnerHost: new CloudHost(api) });
  h.github.runsOn = () => {
    const who = api.who();
    if (who === "nobody") throw new Error("the deploy waits: no runner has its label");
    return who === "new" ? next : OLD_IPV4;
  };
  await publishWorkflow(h);
  return {
    ...h,
    api,
    stores,
    /** Runs the move, and again once its pull request is merged, until it switched. */
    async settle(): Promise<RetargetResult> {
      let result = await run(h);
      for (let again = 0; again < 3 && !result.done; again++) {
        await h.git(h.root, "add", "-A", "opscrew", ".github");
        const changed = await h.git(h.root, "status", "--porcelain", "--untracked-files=no");
        if (changed !== "") await h.git(h.root, "commit", "-q", "-m", "the move's files");
        await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
        result = await run(h);
      }
      return result;
    },
  };
}

/** The deploy workflow on the deploy branch, as the last provision left it. */
export async function publishWorkflow(
  h: Pick<MoveHarness, "deps" | "paths" | "root" | "bare" | "git"> & { plan: unknown },
): Promise<void> {
  const plan = DeployPlanSchema.parse(h.plan);
  await writeArtifact("plan", h.paths.files.plan, plan);
  const zoneName = (plan.dns.domain ?? "").split(".").slice(-2).join(".");
  const cloudflare =
    plan.dns.provider === "cloudflare"
      ? { zoneId: FAKE_ZONE_ID, zoneName, accountId: FAKE_ACCOUNT_ID }
      : undefined;
  const files = renderDeployment(
    cloudflare === undefined ? plan : { ...plan, dns: { ...plan.dns, zone: zoneName } },
    await deploymentRenderContext(h.deps, {
      plan,
      requirements: undefined,
      github: { owner: "acme", repo: "shop" },
      deployPublicKey: (await ensureDeployKey(h.deps.paths, h.deps.redactor)).publicKeyOpenSsh,
      cloudflare,
    }),
  ).filter((file) => file.path.startsWith(".github/"));
  expect(files.some(({ content }) => content.includes(DEPLOY_SECRETS_STORE))).toBe(true);
  await writeRenderedFiles(h.root, files, { version: h.deps.version });
  await h.git(h.root, "add", ".github");
  await h.git(h.root, "commit", "-q", "-m", "the deploy workflow");
  await h.git(h.root, "push", "-q", h.bare, "HEAD:refs/heads/main");
}
