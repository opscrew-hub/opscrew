import { type CloudProvider, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
import { testTarget } from "../../__fixtures__/layouts";
import { CF_RANGES, testCloudflare, testContext, testPlan } from "../../__fixtures__/plans";
import type { InfraLayout, RenderedFile } from "../../types";
import { lostLayout, moveLayout, renderInfra, sharedResources } from "../index";
import { splitPlan } from "./servers";
import { sideTarget } from "./sides";

/** Every provider whose servers share a deploy key (and maybe a tag), by the registry. */
export const SHARING: readonly CloudProvider[] = CLOUD_TARGET_PROVIDERS.map(
  ({ id }) => id as CloudProvider,
).filter((id) => sharedResources(id).length > 0);

/** Where a provider's shared resources are in the state, and where the root's plan has them. */
export interface SharedPlace {
  provider: CloudProvider;
  /** The state's address of the shared resource `address`. */
  from: (address: string) => string;
  /** Its address after the plan. */
  to: (address: string) => string;
}

/** A root whose `moved` blocks give a shared key another place, as OpsCrew renders it. */
export interface SharedMoveRoot {
  label: string;
  files: RenderedFile[];
  keys: SharedPlace[];
}

const atRoot = (address: string) => address;
const inModule = (name: string) => (address: string) => `module.${name}.${address}[0]`;

/** `shop` on `app`, with an extra server at each of `extras`. */
function planWith(app: CloudProvider, extras: readonly CloudProvider[]): DeployPlan {
  const at = { provider: app, domain: "example.com" };
  if (extras.length === 0) return testPlan(at);
  const plan = splitPlan({
    app: at,
    servers: extras.map((_, i) => ({ name: `db${i + 1}`, provider: "hetzner" as const })),
  });
  return DeployPlanSchema.parse({
    ...plan,
    servers: plan.servers?.map((server, i) => {
      const { edge: _edge, ...target } = testTarget(extras[i] as CloudProvider);
      return { ...server, target };
    }),
  });
}

/**
 * Every root in which `provider`'s shared resources change place: the layouts `finish` and of a
 * lost server, to and from `provider`, with an extra server there or a key kept for servers that
 * were given up, and the renames of the whole server module. `other` is the move's other side.
 */
export function sharedMoveRoots(provider: CloudProvider, other: CloudProvider): SharedMoveRoot[] {
  const here = testTarget(provider);
  const there = testTarget(other);
  const root = (
    label: string,
    app: CloudProvider,
    layout: InfraLayout,
    extras: readonly CloudProvider[],
    keys: SharedPlace[],
  ): SharedMoveRoot => ({
    label,
    keys,
    files: renderInfra(
      planWith(app, extras),
      testContext({
        cloudflare: testCloudflare(),
        cloudflareRanges: CF_RANGES.slice(0, 2),
        layout,
      }),
    ),
  });
  const given: SharedPlace = { provider, from: atRoot, to: inModule("server") };
  const finish = moveLayout("finish", there, here);
  const lost = lostLayout(there, here);
  const keptShared = provider;
  const left = (from: string): SharedPlace => ({ provider, from: inModule(from), to: atRoot });
  return [
    root("finish, an extra server at the new side", provider, finish, [provider], [given]),
    root(
      "finish from the user's own server, an extra server at the new side",
      provider,
      moveLayout("finish", sideTarget("own"), here),
      [provider],
      [given],
    ),
    root(
      "finish, the key kept for given-up servers",
      provider,
      { ...finish, keptShared },
      [],
      [given],
    ),
    root(
      "finish, an extra server at the old side",
      other,
      moveLayout("finish", here, there),
      [provider],
      [left("server_previous")],
    ),
    root(
      "finish, an extra server at both sides",
      provider,
      finish,
      [provider, other],
      [given, { provider: other, from: inModule("server_previous"), to: atRoot }],
    ),
    root(
      "rename, the server's whole module with an extra server at its provider",
      other,
      moveLayout("rename", here, there),
      [provider],
      [{ provider, from: inModule("server"), to: inModule("server_previous") }],
    ),
    root(
      "abort-rename, the same back",
      other,
      moveLayout("abort-rename", here, there),
      [provider],
      [{ provider, from: inModule("server_previous"), to: inModule("server") }],
    ),
    root("lost, an extra server at the new side", provider, lost, [provider], [given]),
    root(
      "lost, the key kept for given-up servers",
      provider,
      { ...lost, keptShared },
      [],
      [given],
    ),
    root(
      "lost, an extra server at the old side",
      other,
      lostLayout(here, there),
      [provider],
      [left("server")],
    ),
    root(
      "lost, back at the same provider, an extra server there",
      provider,
      lostLayout(here, here),
      [provider],
      [{ provider, from: inModule("server"), to: inModule("server") }],
    ),
  ];
}

/** The provider {@link sharedMoveRoots} takes as the other side of `provider`. */
export const otherSide = (provider: CloudProvider): CloudProvider =>
  SHARING.find((id) => id !== provider) as CloudProvider;
