import { type DeployPlan, giteaOf, headscaleOf } from "@opscrew/plan-schema";

/** The server-wide add-ons with data of their own, which neither a move nor `destroy` takes along. */
export const GITEA_ADDON = {
  id: "gitea",
  label: "self-hosted Gitea",
  data: "its repositories and database",
  on: (plan: DeployPlan) => giteaOf(plan) !== undefined,
} as const;

export const HEADSCALE_ADDON = {
  id: "headscale",
  label: "self-hosted Headscale",
  data: "its database, private key and access policy",
  on: (plan: DeployPlan) => headscaleOf(plan) !== undefined,
} as const;
