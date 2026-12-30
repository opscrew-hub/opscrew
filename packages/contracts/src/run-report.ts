import type { IsoDateTime, Money } from "./common";
import type { PhaseName } from "./runtime";
import type { ApprovalKind, PolicyResult } from "./safety";

/** Schema version of `report.json` emitted by `opscrew --report <path>` (Feature 041). */
export const RUN_REPORT_SCHEMA_VERSION = 1 as const;

/** Overall outcome of a CLI invocation recorded in `report.json`. */
export type RunReportStatus = "ok" | "needs-approval" | "failed";

/** One approval-gated plan encountered during a run. */
export interface RunReportPlan {
  kind: ApprovalKind;
  title: string;
  details: string;
  planHash?: string;
  allowDestroy: boolean;
  needsConfirm: boolean;
  confirmPhrase?: string;
  costDelta?: Money;
  policy?: PolicyResult[];
  approved: boolean;
  reason?: string;
}

/**
 * Where a sealed GitHub Actions secret should be stored by the dashboard's GitHub App: this
 * repository, one of its environments, or another repository of the user's (`owner/repo`, sealed
 * to that repository's public key; feature 095's server facts for a second app).
 */
export type RunReportSecretPlace =
  | { kind: "repo" }
  | { kind: "environment"; environment: string }
  | { kind: "repository"; repository: string };

/** One secret to delete via the dashboard's GitHub App when `GITHUB_TOKEN` lacks Secrets: write. */
export interface RunReportSecretDelete {
  name: string;
  place: RunReportSecretPlace;
}

/**
 * One newly generated or updated secret, encrypted with libsodium `crypto_box_seal` to GitHub's
 * non-secret Actions public key so `report.json` carries ciphertext only.
 */
export interface RunReportSecret {
  name: string;
  keyId: string;
  encryptedValue: string;
  place: RunReportSecretPlace;
}

/** Aggregated AI spend for one model during this run. */
export interface RunReportModelCost {
  model: string;
  costUsd: number;
  calls: number;
}

/** One AI cost entry recorded during this run. */
export interface RunReportCostEntry {
  at: IsoDateTime;
  phase: PhaseName;
  model?: string;
  costUsd: number;
}

/** AI spend recorded during this run only, totalled overall and per model. */
export interface RunReportCosts {
  totalUsd: number;
  byModel: RunReportModelCost[];
  entries: RunReportCostEntry[];
}

/** Pull request opened or updated during the run. */
export interface RunReportPullRequest {
  url: string;
  number?: number;
}

/** Summary of a post-apply or standalone `verify` check. */
export interface RunReportVerify {
  passed: boolean;
  summary: string;
}

/**
 * A second app's request to join the server OpsCrew created for a first app (feature 095), written
 * by `opscrew shares request` and read by `opscrew shares join` in the first app's project. Not
 * secret, and no server address.
 */
export interface RunReportJoinRequest {
  schemaVersion: 1;
  kind: "opscrew-join-request";
  /** The second app's name. */
  app: string;
  /** The second app's environment. */
  environment: string;
  /**
   * The second app's repository: `owner/repo` on GitHub, elsewhere its `https://` address without a
   * user name, password, query or fragment (`https://gitlab.com/group/project`).
   */
  repository: string;
  /** The second app's deploy key: `ssh-ed25519 <base64>`, no comment. */
  publicKey: string;
  /**
   * The first app it asks to join: its app key (absent: the repository's first app), its
   * environment and its name.
   */
  first: { app?: string; environment: string; name: string };
}

/** How far the test email of `opscrew mail test` came: never an address, a login or the server's text. */
export interface RunReportMailTest {
  /** Where it ended; `send` with `ok` means the mail server took the email. */
  stage: "dns" | "connect" | "tls" | "auth" | "send";
  ok: boolean;
  /** The mail server's three-digit answer, when it gave one. */
  code?: number;
}

/** A plan that can only be made once this run's plans are applied (`provision --plan-only`). */
export interface RunReportMorePlan {
  /** What it plans, for example `the host plan for the new server`. */
  plan: string;
  /** False when it needs an approval only in the case `when` names. */
  certain: boolean;
  when?: string;
}

/** Structured failure summary when `status` is `"failed"`. */
export interface RunReportFailure {
  code: string;
  step: string;
  firstLine: string;
  hint?: string;
}

/**
 * Versioned, redacted machine-readable report written by `opscrew --report <path>` (Feature 041).
 * Consumed by the hosted dashboard after a GitHub Actions `workflow_dispatch` run.
 */
export interface RunReport {
  schemaVersion: typeof RUN_REPORT_SCHEMA_VERSION;
  op: string;
  app?: string;
  environment: string;
  opscrewVersion: string;
  startedAt: IsoDateTime;
  finishedAt: IsoDateTime;
  status: RunReportStatus;
  summary?: string;
  plans: RunReportPlan[];
  changes: string[];
  secrets: RunReportSecret[];
  deletedSecrets: RunReportSecretDelete[];
  costs: RunReportCosts;
  pullRequest?: RunReportPullRequest;
  verify?: RunReportVerify;
  failure?: RunReportFailure;
  /** Feature 095: the join request `opscrew shares request` wrote. */
  joinRequest?: RunReportJoinRequest;
  /** The answer of `opscrew mail test`. Absent unless the test ran. */
  mailTest?: RunReportMailTest;
  /** Absent when no further plan follows these. */
  morePlans?: RunReportMorePlan[];
  nextSteps: string[];
}

/**
 * Captures secret writes and deletes during an Actions run by sealing values to GitHub's Actions
 * public key instead of calling GitHub's write-only Secrets API (which `GITHUB_TOKEN` cannot access).
 */
export interface SealedSecretSink {
  seal(name: string, value: string, place: RunReportSecretPlace): Promise<RunReportSecret>;
  recordDelete(name: string, place: RunReportSecretPlace): void;
  entries(): readonly RunReportSecret[];
  deletedEntries(): readonly RunReportSecretDelete[];
}
