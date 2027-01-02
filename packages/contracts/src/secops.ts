import type { IsoDateTime, Severity } from "./common";
import type { CommandRunner, FetchLike } from "./io";

export type FindingCategory =
  | "secret"
  | "supabase"
  | "firebase"
  | "dependency"
  | "config"
  | "iac"
  | "host"
  | "exposure";

export interface Finding {
  /** Stable id: hash of ruleId + file + line + evidence fingerprint. */
  id: string;
  ruleId: string;
  title: string;
  severity: Severity;
  category: FindingCategory;
  /** Repo-relative POSIX path. */
  file?: string;
  line?: number;
  /** Masked evidence, never the full secret (for example `ghp_…(40 chars)`). */
  evidence?: string;
  /** What is wrong and why it matters, in plain English. */
  description: string;
  /** What to do about it, in plain English. */
  remediation: string;
  references?: string[];
  /** Scanner id that produced the finding, for example `opscrew-secrets`, `gitleaks`, `osv`. */
  source: string;
}

export interface ScanContext {
  /** Absolute project root. */
  rootDir: string;
  /** Repo-relative POSIX paths to scan (ignored and oversized files already removed). */
  files: readonly string[];
  /**
   * Files in the folders of editors and coding agents: not the app's, so only the secret scan reads
   * them. Those Git tracks, or every one where Git can't tell.
   */
  toolFiles?: readonly string[];
  /**
   * Folders that aren't the app's: checkouts of their own, and those of editors and coding agents.
   * A scanner that walks the project by itself leaves out what it finds there.
   */
  foreignFolders?: readonly string[];
  /** Repo-relative POSIX paths tracked by git, when the project is a git repository. */
  gitTracked?: ReadonlySet<string>;
  readFile(relativePath: string): Promise<string>;
  /** When true, scanners MUST NOT use the network. */
  offline: boolean;
  fetch: FetchLike;
  runner: CommandRunner;
}

export interface Scanner {
  readonly id: string;
  readonly kind: "builtin" | "external";
  /** External scanners return false when their binary is not installed. */
  isAvailable(context: ScanContext): Promise<boolean>;
  scan(context: ScanContext): Promise<Finding[]>;
}

export interface ScannerStatus {
  id: string;
  status: "ran" | "skipped" | "failed";
  /** Why it was skipped or how it failed, in plain English. */
  reason?: string;
  durationMs?: number;
}

export interface ScanReport {
  tool: "opscrew";
  version: string;
  /** Project directory name (never an absolute path, so reports are shareable). */
  project: string;
  startedAt: IsoDateTime;
  finishedAt: IsoDateTime;
  findings: Finding[];
  scanners: ScannerStatus[];
  counts: Record<Severity, number>;
  /**
   * Findings left out of `findings`: in test code or in a path `opscrew/scan.yaml` ignores. Set
   * only when one was.
   */
  ignored?: IgnoredFindings;
}

/**
 * What a scan left out, counted so nothing is ignored silently. A secret the scan recognises is
 * never left out.
 */
export interface IgnoredFindings {
  total: number;
  /** Findings left out per rule id. */
  byRule: Record<string, number>;
  /** Findings left out because they are in test code. */
  testCode: number;
  /** Each `opscrew/scan.yaml` entry, in file order, with the findings it left out. */
  entries: Array<{ paths: string[]; rules?: string[]; reason: string; count: number }>;
}

/** Result of one verification or hardening check against a live deployment. */
export interface CheckResult {
  id: string;
  title: string;
  status: "pass" | "fail" | "warn" | "skip";
  severity: Severity;
  message: string;
  remediation?: string;
  /** Host, URL or resource checked. */
  target?: string;
  /** The external tool that produced it (`lynis`, `ssh-audit`, `testssl`); absent for OpsCrew's own checks. */
  source?: string;
  /** Known noise: why it is set apart. Such a result is listed separately and not counted. */
  noise?: string;
}
