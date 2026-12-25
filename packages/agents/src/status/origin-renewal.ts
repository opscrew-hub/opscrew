/**
 * The certificate a server gets by DNS-01 and renews itself (#607): an app's behind an edge that
 * checks it, or the previews' wildcard with OpsCrew Managed DNS. No visitor sees when it ends, so
 * `status` and `verify` read its dates and the last renewal's result on the server, as `deploy`
 * and read-only.
 */
import { X509Certificate } from "node:crypto";
import { EDGE_DIR } from "@opscrew/connector-ssh-host";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { plural } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  originCertificateFolder,
  proxyingEdge,
  shellQuote,
  usesDns01OriginCertificate,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { daysLeft } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { checkResult } from "../shared";

/** What the server said of the certificate it renews. */
export interface OriginRenewal {
  /** The line for `status`. */
  line: string;
  status: "pass" | "warn" | "fail";
  /** What is wrong; undefined on a pass. */
  problem?: string;
  fix?: string;
}

/** The certificate's file and the systemd unit that renews it; undefined for every other plan. */
function renewalOf(
  plan: DeployPlan,
): { file: string; unit: string; name: string; previews?: true } | undefined {
  const app = plan.app.name;
  if (plan.environment?.previews !== undefined) {
    return plan.dns.provider === "dnssrv"
      ? {
          file: `${EDGE_DIR}/tls/${app}/origin.pem`,
          unit: `opscrew-dnssrv-tls@${app}.service`,
          name: "The previews' certificate",
          previews: true,
        }
      : undefined;
  }
  if (!usesDns01OriginCertificate(plan)) return undefined;
  return {
    file: `${EDGE_DIR}/tls/${originCertificateFolder(plan)}/origin.pem`,
    unit: `opscrew-app-tls@${app}.service`,
    name: `The server's certificate for ${edgeProvider(proxyingEdge(plan) ?? "").displayName}`,
  };
}

/** What to do about a renewal that fails: usually its token ended or was taken back. */
function renewalFix(plan: DeployPlan, unit: string, flag: string): string {
  const { provider } = plan.dns;
  const variable =
    provider === "dnssrv"
      ? "OPSCREW_DNSSRV_ACME_TOKEN"
      : (edgeProvider(provider).acmeDns01?.envVar ?? "the token");
  const where =
    provider === "dnssrv"
      ? "in the OpsCrew dashboard"
      : `at ${edgeProvider(provider).acmeDns01?.createUrl}`;
  return `Check ${where} that the token of ${variable} still works. If it ended, make a new one, set ${variable} and run \`opscrew provision${flag}\`, which puts it on the server. The reason is in the server's log: \`sudo journalctl -u ${unit} -n 50\`.`;
}

/**
 * Reads the certificate and its last renewal over `remote`; undefined when the plan has none.
 * Overdue is two days past a third of its lifetime left, when certbot renews. `remote` undefined:
 * this computer can't reach the server, a warning.
 */
export async function readOriginRenewal(
  deps: Pick<PhaseDeps, "audit" | "clock">,
  plan: DeployPlan,
  remote: () => Promise<RemoteExec | undefined>,
  flag = "",
): Promise<OriginRenewal | undefined> {
  const renewal = renewalOf(plan);
  const { lastApplyAt, destroyedAt } = plan.deployment;
  if (renewal === undefined || lastApplyAt === undefined || destroyedAt !== undefined) {
    return undefined;
  }
  const { file, unit, name } = renewal;
  const unread = (why: string): OriginRenewal => ({
    line: `  ${name}: could not be read (${why})`,
    status: "warn",
    problem: `${name} could not be read: ${why}.`,
    fix: "Run this on the computer that ran `opscrew provision`, and check that the server answers.",
  });
  let stdout: string;
  try {
    const shell = await remote();
    if (shell === undefined) return unread("OpsCrew has no login to the server on this computer");
    const result = await shell.run(
      `if [ -s ${shellQuote(file)} ]; then cat ${shellQuote(file)}; else echo missing; fi; echo "renewal=$(systemctl show -p Result --value ${shellQuote(unit)} 2>/dev/null || true)"`,
      { timeoutMs: 30_000 },
    );
    if (result.exitCode !== 0) return unread("the server did not answer");
    stdout = result.stdout;
  } catch {
    return unread("the server did not answer");
  }
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the server certificate's dates and its last renewal (read-only)",
    target: "server",
    decision: "allow",
  });
  const fix = renewalFix(plan, unit, flag);
  const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(stdout)?.[0];
  if (pem === undefined && renewal.previews !== true) {
    // An app deployed before OpsCrew renewed through the DNS: its site has another certificate.
    return {
      line: `  ${name}: not set up yet`,
      status: "warn",
      problem: `The server doesn't renew ${plan.dns.domain}'s certificate through the domain's DNS yet. The site keeps the certificate it has until that ends, and the server can't renew that one behind the edge.`,
      fix: `Run \`opscrew provision${flag}\`: it gets the certificate and its renewal, and the deploy that follows uses them. ${fix}`,
    };
  }
  if (pem === undefined) {
    return {
      line: `  ${name}: missing`,
      status: "fail",
      problem: `${name} is missing on the server, so visitors get an error.`,
      fix: `Run \`opscrew provision${flag}\`: it gets the certificate. ${fix}`,
    };
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    return unread("the file on the server is not a certificate");
  }
  const now = deps.clock.now();
  const [from, to] = [new Date(cert.validFrom), new Date(cert.validTo)];
  const until = to.toISOString().slice(0, 10);
  const days = daysLeft(to.toISOString(), now);
  const line = `  ${name}: expires ${until} (${plural(days, "day")} left)`;
  const last = /^renewal=(.*)$/m.exec(stdout)?.[1]?.trim() ?? "";
  if (to <= now) {
    const problem = `${name} ended on ${until}, so visitors get an error.`;
    return { line, status: "fail", problem, fix };
  }
  const lifetime = (to.getTime() - from.getTime()) / 86_400_000;
  if (last !== "" && last !== "success") {
    const problem = `The last renewal of the certificate failed; it ends on ${until} (${plural(days, "day")} left), and visitors get an error from then on.`;
    return { line, status: "warn", problem, fix };
  }
  if (days < lifetime / 3 - 2) {
    const problem = `${name} should have been renewed by now; it ends on ${until} (${plural(days, "day")} left), and visitors get an error from then on.`;
    return { line, status: "warn", problem, fix };
  }
  return { line, status: "pass" };
}

/** {@link readOriginRenewal} as a check of `verify`; none for a plan without such a certificate. */
export async function originRenewalChecks(
  deps: Pick<PhaseDeps, "audit" | "clock">,
  plan: DeployPlan,
  remote: () => Promise<RemoteExec | undefined>,
  flag: string,
): Promise<CheckResult[]> {
  const read = await readOriginRenewal(deps, plan, remote, flag);
  if (read === undefined) return [];
  return [
    checkResult(
      "origin-certificate-renewal",
      "The server renews its own certificate",
      "high",
      read.status,
      read.problem ?? `${read.line.trim()}.`,
      read.fix === undefined ? {} : { remediation: read.fix },
    ),
  ];
}
