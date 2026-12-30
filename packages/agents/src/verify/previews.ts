/**
 * `opscrew verify --env <preview>` (FR-2221, plan.md 8.): a preview environment has no hostname
 * of its own, so verify checks its server (it answers and lists its previews through the preview
 * command) and each running preview's address as the server lists it (`pr-<n>-<random>.<zone>`:
 * the certificate Cloudflare's proxy serves there, and its health endpoint, or with
 * `security.cloudflareAccess` that Cloudflare Access asks for a login there); below the app's zone,
 * also the previews' advanced certificate pack and Total TLS (`appZoneChecks`). It
 * writes no runbook and records nothing in plan.yaml: previews come and go with pull requests.
 */
import type { CheckResult } from "@opscrew/contracts";
import { errorText, isUserFacingError, plural } from "@opscrew/core";
import { hasPreviewGate, previewGateHostname, previewGateUrl } from "@opscrew/iac-templates";
import { type DeployPlan, webProcessOf } from "@opscrew/plan-schema";
import { defaultTcpConnect } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { appZoneChecks, appZoneDomain } from "../previews/app-zone";
import { listPreviews, type Preview, type PreviewList } from "../previews/list";
import { previewPlace, previewShell, requirePreviews } from "../previews/remote";
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import { checkResult, summarizeChecks } from "../shared";
import { originRenewalChecks } from "../status/origin-renewal";
import { checkHealth, checkTls, reportChecks, type VerifyCheckContext } from "./checks";
import { defaultDnsResolver, defaultTlsConnect } from "./net";
import type { RunVerifyOptions, VerifyResult } from "./run";

/** Whether `location` is the login page of Cloudflare Access, which every account's team domain ends in. */
function isAccessLogin(location: string | null): boolean {
  if (location === null || !URL.canParse(location)) return false;
  const { protocol, hostname } = new URL(location);
  return protocol === "https:" && hostname.endsWith(".cloudflareaccess.com");
}

/**
 * The checks of a preview behind Cloudflare Access (`security.cloudflareAccess`), at `address`. No
 * path of a preview goes around the login, so what a visitor without one gets says nothing of the
 * app: it must be Access's login page, and the app's own answer is left out.
 */
async function accessChecks(address: string, ctx: VerifyCheckContext): Promise<CheckResult[]> {
  const id = "preview-access";
  const title = "Cloudflare Access asks for a login";
  const target = `${address}${webProcessOf(ctx.plan)?.healthPath ?? "/"}`;
  const failed = (message: string) =>
    checkResult(id, title, "critical", "fail", message, {
      target,
      remediation: `Run \`opscrew provision${ctx.flag ?? ""}\`: it puts Access back in front of the previews. Then look at Zero Trust → Access → Applications in the Cloudflare dashboard.`,
    });
  const health = checkResult(
    "health-endpoint",
    "Health endpoint answers 200",
    "high",
    "skip",
    "Not checked: Cloudflare Access is in front of the preview, and OpsCrew has no login there.",
    { target },
  );
  try {
    const response = await ctx.fetch(target, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(ctx.timeoutMs ?? 10_000),
    });
    await response.body?.cancel().catch(() => undefined);
    const { status } = response;
    if (status >= 300 && status < 400 && isAccessLogin(response.headers.get("location"))) {
      const message = `${target} sends a visitor without a login to Cloudflare Access.`;
      return [checkResult(id, title, "critical", "pass", message, { target }), health];
    }
    return [
      failed(
        status < 500
          ? `${target} answered HTTP ${status} without a login, so whoever knows the address gets past Cloudflare Access.`
          : `${target} answered HTTP ${status} instead of Cloudflare Access's login page.`,
      ),
      health,
    ];
  } catch (error) {
    return [failed(`Could not reach ${target}: ${errorText(error)}.`), health];
  }
}

/**
 * The checks of one preview: its state, then (when it runs) its certificate and its health, or
 * Cloudflare Access in front of it.
 */
async function previewChecks(p: Preview, ctx: VerifyCheckContext): Promise<CheckResult[]> {
  const read = `Read its lines with \`opscrew preview logs ${p.number}${ctx.flag ?? ""}\``;
  const logs = `${read}; a new push to its pull request tries again.`;
  /** `check` of the preview: its title names it, and a failure says to read its lines. */
  const ofPreview = (check: CheckResult): CheckResult => ({
    ...check,
    title: `pr-${p.number}: ${check.title}`,
    ...(check.status === "fail" && check.id !== "preview-access"
      ? { remediation: `${read}, and its pull request's preview job in GitHub Actions.` }
      : {}),
  });
  const { address } = p;
  if (p.state === "removing") {
    const why = `pr-${p.number} is to be removed, but some of it is still there.`;
    return [
      checkResult("preview-state", `pr-${p.number} is removed`, "low", "warn", why, {
        remediation: `OpsCrew's previews remove it within the hour; if it stays, run \`opscrew preview destroy ${p.number}${ctx.flag ?? ""}\`.`,
      }),
    ];
  }
  if (p.state === "failed" || address === undefined) {
    const why =
      p.state === "failed"
        ? `pr-${p.number}'s last deploy failed, so it is not served.`
        : `pr-${p.number} has no address on the preview server, so it is not served.`;
    return [
      checkResult("preview-state", `pr-${p.number} runs`, "medium", "warn", why, {
        remediation: logs,
        ...(address === undefined ? {} : { target: address }),
      }),
    ];
  }
  const host = new URL(address).hostname;
  return [
    ...(p.state === "seed-failed"
      ? [
          checkResult(
            "preview-seed",
            `pr-${p.number}'s seed ran`,
            "low",
            "warn",
            `pr-${p.number} runs, but its seed command failed, so its databases may be empty.`,
            { remediation: logs, target: address },
          ),
        ]
      : []),
    ofPreview(await checkTls(host, ctx)),
    ...(ctx.plan.security.cloudflareAccess === undefined
      ? [await checkHealth(address, ctx)]
      : await accessChecks(address, ctx)
    ).map(ofPreview),
  ];
}

/**
 * The server's check: it answers over SSH, and its preview command lists the previews. On a Docker
 * Swarm in the user's Portainer, the preview gate's, through Portainer.
 */
function serverCheck(plan: DeployPlan, list: PreviewList | undefined, error: unknown): CheckResult {
  const id = "preview-server";
  const title = `The ${previewPlace(plan)} answers and lists its previews`;
  if (list !== undefined) {
    return checkResult(
      id,
      title,
      "high",
      "pass",
      `${plural(list.count, "preview")} of at most ${list.cap} on the ${hasPreviewGate(plan) ? "Docker Swarm" : "server"}.`,
    );
  }
  const said = isUserFacingError(error) ? error : undefined;
  return checkResult(id, title, "high", "fail", errorText(error), {
    ...(said?.hint !== undefined ? { remediation: said.hint } : {}),
  });
}

/**
 * The preview gate from outside, as GitHub reaches it: it answers at its address, and refuses a
 * request without its token. It reads no token, and asks for nothing the gate would do.
 */
async function gateCheck(
  plan: DeployPlan,
  ctx: VerifyCheckContext,
  flag: string,
): Promise<CheckResult> {
  const id = "preview-gate";
  const title = "The preview gate refuses a request without its token";
  const host = previewGateHostname(plan);
  const failed = (message: string) =>
    checkResult(id, title, "critical", "fail", message, {
      target: host,
      remediation: `Look at the gate's stack in Portainer, then run \`opscrew provision${flag}\`.`,
    });
  let status: number;
  try {
    const response = await ctx.fetch(previewGateUrl(plan), {
      method: "POST",
      body: "list",
      redirect: "manual",
      signal: AbortSignal.timeout(ctx.timeoutMs ?? 10_000),
    });
    status = response.status;
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    return failed(`${host} did not answer, so GitHub Actions can't reach it: ${errorText(error)}`);
  }
  if (status === 401) {
    return checkResult(id, title, "critical", "pass", `${host} answered HTTP 401.`, {
      target: host,
    });
  }
  return failed(
    status >= 200 && status < 300
      ? `${host} answered a request without its token (HTTP ${status}).`
      : `${host} answered HTTP ${status} instead of the gate's own refusal (HTTP 401), so GitHub Actions can't reach the gate.`,
  );
}

/**
 * The checks of previews below the app's zone (`appZoneChecks`) through the Cloudflare token's
 * client, read-only; one failed check when the token is missing or Cloudflare refuses.
 */
async function zoneChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RunVerifyOptions & { flag: string },
): Promise<CheckResult[]> {
  try {
    // The client drift uses; without a token, its `CREDENTIALS_MISSING` is the failed check.
    const client = sharedCloudflareClient({ ...deps, fetch: options.fetch ?? deps.fetch }, {});
    return await appZoneChecks(client, plan, `opscrew provision${options.flag}`);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [
      checkResult(
        "previews-certificate",
        "The previews' certificate is active and Total TLS is off",
        "high",
        "fail",
        errorText(error),
        {
          ...(error.hint !== undefined ? { remediation: error.hint } : {}),
        },
      ),
    ];
  }
}

/**
 * Verifies a preview environment (see the module's comment), marks `verify`, and returns its
 * checks; `url` is the previews' address pattern, `https://pr-<number>-<random>.<zone>`. Read-only.
 */
export async function verifyPreviews(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RunVerifyOptions & { flag: string },
): Promise<VerifyResult> {
  const { reporter } = deps;
  const { domain } = requirePreviews(plan, deps.paths.environment, "opscrew verify");
  const { remote, portainer } = options;
  const shellServices = {
    ...(remote === undefined ? {} : { remote }),
    ...(portainer === undefined ? {} : { portainer }),
  };
  let list: PreviewList | undefined;
  let failure: unknown;
  try {
    list = await listPreviews(deps, plan, { services: shellServices });
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    failure = error;
  }
  const ctx: VerifyCheckContext = {
    plan,
    resolver: options.resolver ?? defaultDnsResolver,
    fetch: options.fetch ?? deps.fetch,
    tlsConnect: options.tlsConnect ?? defaultTlsConnect,
    tcpConnect: options.tcpConnect ?? defaultTcpConnect,
    now: deps.clock.now(),
    deployRuns: async () => undefined,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    flag: options.flag,
  };
  const checks = [serverCheck(plan, list, failure)];
  if (hasPreviewGate(plan)) checks.push(await gateCheck(plan, ctx, options.flag));
  // Below the app's zone: the previews' certificate pack and Total TLS (FR-2232).
  if (appZoneDomain(plan) !== undefined) {
    checks.push(...(await zoneChecks(deps, plan, options)));
  }
  // With OpsCrew Managed DNS the server renews the previews' wildcard certificate itself (#607).
  checks.push(
    ...(await originRenewalChecks(
      deps,
      plan,
      () => previewShell(deps, plan, shellServices),
      options.flag,
    )),
  );
  for (const p of list?.previews ?? []) checks.push(...(await previewChecks(p, ctx)));
  const shown = checks.map((check) => ({
    ...check,
    message: deps.redactor.redact(check.message),
  }));
  reportChecks(reporter, shown);
  const passed = shown.every((check) => check.status !== "fail");
  const summary = summarizeChecks(shown);
  if (passed)
    reporter.success(`The ${previewPlace(plan)} and its previews are healthy (${summary}).`);
  else {
    reporter.error(
      `Verification found problems (${summary}). Fix them and run \`opscrew verify${options.flag}\` again.`,
    );
  }
  await deps.state.markPhase("verify", passed ? "ok" : "failed", summary);
  return { checks: shown, passed, url: `https://pr-<number>-<random>.${domain}`, plan };
}
