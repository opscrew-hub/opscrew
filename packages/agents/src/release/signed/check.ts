/**
 * Whether the signed releases on the app's server are still as they were approved (feature 123, FR-12312),
 * for `drift` and `secure`: a program, a list of keys, a timer or settings that somebody changed there, and
 * a way onto the server that needs no signature. Read-only, with the login that may become root.
 */
import {
  keyFingerprint,
  signedReleasesDifferences,
  signedReleasesFindings,
} from "@opscrew/connector-ssh-host";
import type { CheckResult } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, readTextIfExists } from "@opscrew/core";
import {
  SIGNED_RELEASE_SCRIPT,
  SIGNED_RELEASE_UNITS,
  signedReleaseFiles,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import type { HostDifference } from "../../drift/host";
import { commandFlags } from "../../environments/choice";
import { heldKeyFingerprint } from "../../provision/off-pipeline";
import { checkResult } from "../../shared/check-results";
import { type SignedReleasesServices, signedReleasesServer } from "./setup";

export interface SignedReleasesCheck {
  /** What isn't as it was approved, each as a few words. */
  changed: string[];
  /** Ways onto the server that need no signature, and what keeps the program from checking one. */
  ways: string[];
  /** The plan no longer has them, and the server still does. */
  left: boolean;
}

/** Looks at the server; `undefined` for an app that never had signed releases. */
export async function checkSignedReleases(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: SignedReleasesServices,
): Promise<SignedReleasesCheck | undefined> {
  const signed = plan.environment?.signedReleases;
  const record = plan.deployment.signedReleases;
  if (signed === undefined && record === undefined) return undefined;
  const { look } = await signedReleasesServer(deps, plan, services);
  if (signed === undefined) return { changed: [], ways: [], left: look.installed };
  if (record === undefined || !look.installed) {
    return { changed: ["all of it, which isn't set up there"], ways: [], left: false };
  }
  const files = signedReleaseFiles(plan, { ...record, deployment: record.id });
  const own = await readTextIfExists(deps.paths.files.deployKeyPub);
  const old = await heldKeyFingerprint(deps);
  const findings =
    own === undefined
      ? []
      : signedReleasesFindings(
          {
            app: plan.app.name,
            deployKey: keyFingerprint(own),
            oldKeys: old === undefined ? [] : [old],
          },
          look,
        );
  return {
    changed: [
      ...signedReleasesDifferences(
        {
          program: SIGNED_RELEASE_SCRIPT,
          service: SIGNED_RELEASE_UNITS["opscrew-signed-release@.service"] as string,
          timer: SIGNED_RELEASE_UNITS["opscrew-signed-release@.timer"] as string,
          allowedSigners: files.allowed_signers,
          knownHosts: files.known_hosts,
          settings: files.settings,
        },
        look,
      ),
      ...(typeof look.number === "number"
        ? []
        : ["the number of the last release, which is missing or broken"]),
    ],
    ways: findings.map(({ message }) => message),
    left: false,
  };
}

const TITLE = "The signed releases on the app's server";

/** What `drift` shows of them; a server that can't be read is one of `notes`. */
export async function signedReleasesDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: SignedReleasesServices | undefined,
  notes: string[],
): Promise<HostDifference[]> {
  let checked: SignedReleasesCheck | undefined;
  try {
    checked = await checkSignedReleases(deps, plan, services);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    notes.push(
      deps.redactor.redact(
        `OpsCrew could not check the signed releases on the app's server. ${errorText(error)}`,
      ),
    );
    return [];
  }
  if (checked === undefined) return [];
  const { changed, ways, left } = checked;
  const difference = (detail: string, restoredByProvision: boolean): HostDifference => ({
    area: "signed-releases",
    title: TITLE,
    detail,
    restoredByProvision,
  });
  return [
    ...(left
      ? [
          difference(
            "The plan no longer has them, and the server still releases what the old keys sign. Provision takes them off.",
            true,
          ),
        ]
      : []),
    ...(changed.length === 0
      ? []
      : [
          difference(
            `Not as you approved it: ${listText(changed)}. If you didn't change it, somebody was root there: see who can log in, and what ran since, before provision puts it back.`,
            true,
          ),
        ]),
    ...ways.map((way) => difference(way, false)),
  ];
}

/** What `secure` says of them; none for an app without them. */
export async function signedReleasesChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: SignedReleasesServices,
): Promise<CheckResult[]> {
  if (plan.environment?.signedReleases === undefined) return [];
  const { root, environment, app } = deps.paths;
  const provision = `\`opscrew provision${await commandFlags(root, environment, app)}\``;
  const result = (
    id: "program" | "way",
    status: CheckResult["status"],
    message: string,
    remediation?: string,
  ) =>
    checkResult(
      `signed-releases-${id}`,
      id === "program"
        ? "The server releases only as you approved it"
        : "Only your signature releases to the server",
      "high",
      status,
      message,
      remediation === undefined ? {} : { remediation },
    );
  let checked: SignedReleasesCheck | undefined;
  try {
    checked = await checkSignedReleases(deps, plan, services);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const why = deps.redactor.redact(
      `OpsCrew couldn't look at the signed releases there: ${errorText(error)}`,
    );
    return [result("program", "skip", why), result("way", "skip", why)];
  }
  const { changed = [], ways = [] } = checked ?? {};
  return [
    changed.length === 0
      ? result(
          "program",
          "pass",
          "The program, the keys that may sign, the timer and the settings are as you approved them.",
        )
      : result(
          "program",
          "fail",
          `Not as you approved it: ${listText(changed)}.`,
          `If you didn't change it, somebody was root on the server: see who can log in, and what ran since. ${provision} puts it back.`,
        ),
    ways.length === 0
      ? result(
          "way",
          "pass",
          "No runner is there, and only this app's own key opens the login deploy.",
        )
      : result(
          "way",
          "fail",
          ways.join(" "),
          `Take it away on the server, then run ${provision}: it says what is left.`,
        ),
  ];
}
