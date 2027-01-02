import type { LookupFunction } from "node:net";
import { CloudflareClient } from "@opscrew/connector-cloudflare";
import { type GitHubClient, parseGitHubRepo } from "@opscrew/connector-github";
import type { CheckResult, FetchLike, RemoteExec } from "@opscrew/contracts";
import {
  isUserFacingError,
  OpsCrewError,
  projectHomeFolderId,
  readTextIfExists,
  replaceNames,
  toPosixRelative,
} from "@opscrew/core";
import { homeMode, renderRunbook, tunnelMode } from "@opscrew/iac-templates";
import {
  companionsOf,
  type DeployPlan,
  environmentsOf,
  isManagedCloudTarget,
  isServerlessProvider,
  linuxGsmOf,
  readArtifact,
  releasedByUser,
  webProcessOf,
} from "@opscrew/plan-schema";
import { defaultTcpConnect, type TcpConnect } from "@opscrew/secops";
import { cloudOf } from "../clouds";
import type { PhaseDeps } from "../context";
import { withRanPlacement } from "../design/moves";
import { edgeCertificateNote } from "../dnssrv/edge";
import { builderBranch, followsBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { verifyHosting } from "../hosting/verify";
import type { LocalhostServices } from "../localhost/services";
import { verifyLocalhost } from "../localhost/verify";
import type { ReadNetworkServices } from "../network";
import { isOwnSwarmPlan } from "../own/swarm";
import { type OwnServerServices, readOwnServerRecord } from "../provision";
import { dockerFirstPasswordChecks } from "../provision/docker-first-password";
import { firstPasswordChecks } from "../provision/first-password";
import { committedTfvars, ownRenderFromTfvars } from "../provision/render";
import { withPlacement } from "../provision/servers";
import { readCloudflareRecord } from "../provision/shared-cloudflare";
import type { PortainerServices } from "../provision/types";
import {
  appServerShell,
  checkResult,
  committableUrl,
  editCheckText,
  gitClient,
  githubClientFromToken,
  hasDeployment,
  hidesServerAddress,
  lookupPublicAddresses,
  publicPortsVerifyChecks,
  type ServerAddress,
  serverAddress,
  summarizeChecks,
  writePlanIfChanged,
  writeRenderedFiles,
} from "../shared";
import { runPhase } from "../shared/phase-status";
import { sharedWebPortsCheck, siteWebPorts } from "../shares/web-ports";
import {
  deployShell,
  RECORD_CERTIFICATES,
  readRenewalFailure,
  recordCertificateCheck,
} from "../status/certificates";
import { originRenewalChecks } from "../status/origin-renewal";
import { hostCopiesCheck, pipelineGoneCheck } from "../status/server-secrets";
import { tuningChecks } from "../tuning";
import { behindLoginLine } from "./access";
import {
  type CloudflareRanges,
  checkDeployRun,
  type DeployRunInfo,
  reportChecks,
  runVerifyChecks,
  siteUrl,
  skippedSiteChecks,
  UNKNOWN_ADDRESS_REMEDIATION,
} from "./checks";
import { docker32BitChecks } from "./docker-32bit";
import { homeChecks } from "./home";
import { type MailDnsResolver, verifyMailServer } from "./mail-server";
import { monitoringChecks } from "./monitoring";
import {
  type DnsResolver,
  defaultDnsResolver,
  defaultTlsConnect,
  type FetchWithLookup,
  nodeFetchWithLookup,
  type TlsConnect,
} from "./net";
import { verifyOwnSwarm } from "./own-swarm";
import {
  hideRecordedPortainerAddress,
  hideRoute,
  portainerVerifyUrl,
  renderPortainerRunbook,
  withoutRoute,
} from "./portainer";
import { verifyPreviews } from "./previews";
import { appProcessCheck, appRunsLine, companionProcessChecks } from "./process";
import { checkLastRelease } from "./release-check";
import { verifySite } from "./serverless";
import { serverChecks } from "./servers";
import { checkWorkflowMatches } from "./workflow";

/** Network functions for `opscrew verify`; each defaults to a Node built-in adapter. */
export interface RunVerifyOptions {
  /** DNS lookups (default `node:dns/promises`). */
  resolver?: DnsResolver;
  /** A mail server's other lookups: MX, TXT, aliases and reverse DNS (default `node:dns/promises`). */
  mailResolver?: MailDnsResolver;
  /** HTTP client for the site and the GitHub/Cloudflare APIs (default `deps.fetch`). */
  fetch?: FetchLike;
  /** Certificate reader (default `node:tls`). */
  tlsConnect?: TlsConnect;
  /** TCP probe (default `node:net`). */
  tcpConnect?: TcpConnect;
  /** Whether this computer can reach IPv6 addresses (default: it has a global IPv6 address). */
  ipv6Route?: () => Promise<boolean>;
  /** Cloudflare edge ranges (default: read from Cloudflare's public `/ips` endpoint when proxied). */
  cloudflareRanges?: CloudflareRanges;
  /** Request timeout in milliseconds (default 10 s). */
  timeoutMs?: number;
  /**
   * The user's Portainer in web mode `proxy` only (refused otherwise): the address their reverse
   * proxy serves the app on, checked instead of the domain (needed when the plan has none). Never
   * committed: `deployment.url` is only ever `https://<domain>`.
   */
  url?: string;
  /**
   * The user's Portainer only: builds the fetch for a host this computer still holds an older
   * "no such name" answer for, connecting through the public resolver's addresses (default
   * `node:http`/`node:https` with a custom lookup; the host name stays for SNI and certificates).
   */
  fetchWithLookup?: FetchWithLookup;
  /** This computer's own host name lookup, asked first for such a host (default `dns.lookup`). */
  lookup?: LookupFunction;
  /**
   * The deploy user's shell on the server (default: `SshRemoteExec` with the deploy key), for
   * certbot's last renewal when a DNS-only certificate is not renewed in time.
   */
  remote?: (host: string) => RemoteExec;
  /** The user's Portainer, for the previews their preview gate lists (fakes in tests). */
  portainer?: PortainerServices;
  /** The private network's WireGuard read (default the host adapter's). */
  network?: ReadNetworkServices;
  /** The localhost target: this computer's requests and Docker (fakes in tests). */
  localhost?: LocalhostServices;
  /**
   * A server at home: the admin login's shell and the host adapter (default: SSH with the recorded
   * login, `inspectHost` and `detectHomeNetwork`; fakes in tests).
   */
  own?: Pick<OwnServerServices, "remote" | "homeDir" | "host">;
}

/** Outcome of {@link runVerify}. */
export interface VerifyResult {
  checks: CheckResult[];
  /** True when no check failed (warnings and skips are allowed). */
  passed: boolean;
  /** The site address that was checked; omitted for an app without a web process. */
  url?: string;
  /** Repo-relative path of the runbook that was written; none for a preview environment. */
  runbookPath?: string;
  /** The plan after verification (with `deployment.url`/`firstDeployAt` when passed). */
  plan: DeployPlan;
}

/**
 * The verify phase: checks DNS, HTTPS and the certificate, the HTTP→HTTPS redirect, the health
 * endpoint, security headers, that `.env`/`.git` are not served, that the origin cannot be reached
 * around Cloudflare, and the latest deploy run; with a private network (feature 018), every server,
 * every link and every published port (`serverChecks`). The server's address comes from
 * OpsCrew's local state (`serverAddress`). Writes `opscrew/RUNBOOK.md` (without the address behind Cloudflare's
 * proxy); when nothing fails, records `deployment.firstDeployAt` (once), with a domain
 * `deployment.url`, and with extra servers where each service runs (`deployment.placement`, when
 * none is recorded and no move is under way) in `opscrew/plan.yaml`, which stays as it is when
 * none changes. Marks `verify`. A site on Cloudflare's hosting or GitHub Pages is checked by
 * `verifySite`, which changes nothing and writes only its runbook. A preview environment is checked
 * by `verifyPreviews`, which writes nothing. An app on a hosting account is checked by
 * `verifyHosting`, which writes nothing.
 */
export async function runVerify(
  deps: PhaseDeps,
  options: RunVerifyOptions = {},
): Promise<VerifyResult> {
  return runPhase(deps, "verify", () => verify(deps, options));
}

async function verify(deps: PhaseDeps, options: RunVerifyOptions): Promise<VerifyResult> {
  const { paths, reporter } = deps;
  reporter.step("Verifying the deployment");

  const plan = await readArtifact("plan", paths.files.plan);
  if (plan.target.provider === "kubernetes") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "`opscrew verify` does not run server/SSH checks against a Kubernetes cluster target. Nothing was changed.",
      {
        hint: "Use `opscrew status`, `opscrew logs`, and `opscrew drift` to inspect Deployments, Pods, HPA, CronJobs, events, and live cluster state.",
      },
    );
  }
  if (plan.target.provider === "localhost") return verifyLocalhost(deps, plan, options.localhost);
  if (plan.target.provider === "hosting") {
    const result = await verifyHosting(
      deps,
      plan,
      options.fetch !== undefined ? { fetch: options.fetch } : {},
    );
    return withWorkflowCheck(deps, plan, options, result);
  }
  if (isManagedCloudTarget(plan.target)) {
    const { provider } = plan.target;
    const atCloud = await cloudOf(provider).verify(deps, {
      plan,
      ...(options.url === undefined ? {} : { url: options.url }),
    });
    const checks: CheckResult[] = atCloud.checks.map((c) =>
      checkResult(c.id, c.id, "high", c.login ? "skip" : c.ok ? "pass" : "fail", c.detail),
    );
    const url =
      options.url ??
      (plan.dns.domain === undefined
        ? `${provider}://${plan.app.name}`
        : `https://${plan.dns.domain}`);
    return withWorkflowCheck(deps, plan, options, { checks, passed: atCloud.ok, url, plan });
  }
  const portainer = plan.target.provider === "portainer";
  const ownProxy = plan.target.provider === "portainer" && plan.target.web.mode === "proxy";
  // ` --env <name>` for the commands verify names; `--env prod` beside other environments.
  const flag = await commandFlags(paths.root, paths.environment, paths.app);
  const serverless = isServerlessProvider(plan.target.provider);
  if (plan.environment?.previews !== undefined) {
    return verifyPreviews(deps, plan, { ...options, flag });
  }
  if (!ownProxy && options.url !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      portainer
        ? "An address to check is only for an app in your Portainer behind your own reverse proxy; this app is served through its domain, which OpsCrew checks. Nothing was checked."
        : `An address to check is only for an app in your Portainer behind your own reverse proxy; OpsCrew checks this deployment through its domain${serverless ? "" : " or its server"}. Nothing was checked.`,
      { hint: `Run \`opscrew verify${flag}\` without it.` },
    );
  }
  if (plan.mailServer !== undefined) {
    return verifyMailServer(deps, plan, plan.mailServer, { ...options, flag });
  }
  if (isOwnSwarmPlan(plan)) {
    return verifyOwnSwarm(deps, plan, {
      own: options.own,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    });
  }
  if (serverless) {
    const fetch = options.fetch ?? deps.fetch;
    return verifySite(deps, plan, {
      resolver: options.resolver ?? defaultDnsResolver,
      fetch,
      tlsConnect: options.tlsConnect ?? defaultTlsConnect,
      ...(await cloudflareRanges(deps, plan, fetch, options)),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      // Only GitHub Pages reads GitHub.
      github: plan.target.provider === "github-pages" ? await githubContext(deps, fetch) : {},
      flag,
    });
  }
  // The user's Portainer: no server address (OpsCrew never knows the host's), and its own address
  // is never printed, not even inside the route the user gave.
  if (portainer) await hideRecordedPortainerAddress(deps);
  // Through a Cloudflare Tunnel only the domain is checked: the server has no address to probe.
  const server = tunnelMode(plan) || portainer ? undefined : await serverAddress(deps, plan);
  // A server the user owns: terminal lines say "your server", never its addresses or login host.
  const hidden = plan.target.provider === "own" ? await ownServerNames(deps, plan, server) : [];
  const hasWeb = linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined;
  const fetch = options.fetch ?? deps.fetch;
  let github: Awaited<ReturnType<typeof githubContext>>;
  const deployRuns = async () => {
    if (!github.client || !github.repo) return undefined;
    const { owner, repo } = github.repo;
    // `workflowBranch`, reading the default branch only for a promoted plan, which runs there.
    const branch = followsBranch(plan)
      ? plan.cicd.branch
      : (await github.client.getRepo(owner, repo)).defaultBranch;
    const runs = await github.client.listWorkflowRuns(owner, repo, {
      workflowFile: plan.cicd.workflowPath,
      branch,
      perPage: 1,
    });
    return {
      branch,
      runs: runs.map(
        (run): DeployRunInfo => ({
          status: run.status,
          conclusion: run.conclusion,
          htmlUrl: run.htmlUrl,
          createdAt: run.createdAt,
        }),
      ),
    };
  };

  const lastRelease = releasedByUser(plan)
    ? () =>
        checkLastRelease(
          () => deployShell(deps, plan, options.remote ? { remote: options.remote } : {}),
          plan,
          flag,
        )
    : undefined;

  let url: string | undefined;
  let route: string[] = [];
  let checked: CheckResult[];
  let latestDeployAt: string | undefined;
  /** `opscrew maintenance on` closed the app: visitors get its page (feature 107). */
  let closed = false;
  /** Cloudflare Access's login page answered where the app's own answer is asked for. */
  let behindLogin = false;
  let appShell: RemoteExec | undefined;

  if (!hasWeb) {
    appShell = await processShell(deps, plan, server, options);
    if (server === undefined && appShell === undefined) {
      throw hasDeployment(plan)
        ? new OpsCrewError(
            "PHASE_PRECONDITION",
            "OpsCrew does not know the server's address on this computer, so it cannot check the app's process.",
            { hint: UNKNOWN_ADDRESS_REMEDIATION },
          )
        : new OpsCrewError(
            "PHASE_PRECONDITION",
            "OpsCrew does not know the server's address on this computer yet, so there is nothing to verify.",
            {
              hint: `Run \`opscrew provision${flag}\` first (on this computer, it records the address), merge its pull request, then run \`opscrew verify${flag}\`.`,
            },
          );
    }
    github = await githubContext(deps, fetch);
    const processCheck = await appProcessCheck(appShell, plan, { flag });
    if (appShell !== undefined) {
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action:
          linuxGsmOf(plan) !== undefined
            ? "check the LinuxGSM service (read-only)"
            : "check the app's container (read-only)",
        target: plan.target.provider === "own" ? "own server" : "server",
        decision: "allow",
      });
    }
    const deploy = await checkDeployRun({
      plan,
      deployRuns,
      ...(lastRelease === undefined ? {} : { lastRelease }),
    });
    checked = [...skippedSiteChecks(), processCheck, deploy.check];
    latestDeployAt = deploy.latestDeployAt;
  } else {
    const checkedUrl = portainer
      ? portainerVerifyUrl(plan, options.url, flag)
      : siteUrl(plan, server);
    // The user's own route (`--url`): registered before any check, so no output or result shows
    // it; messages call it "your route".
    route =
      portainer && options.url !== undefined && checkedUrl !== undefined
        ? hideRoute(deps.redactor, checkedUrl, plan.dns.domain)
        : [];
    if (checkedUrl === undefined) {
      // Deployed, but not from here (a fresh clone): provisioning here would create a second server.
      throw hasDeployment(plan)
        ? new OpsCrewError(
            "PHASE_PRECONDITION",
            "OpsCrew does not know the server's address on this computer, and without a domain there is nothing else to verify.",
            { hint: UNKNOWN_ADDRESS_REMEDIATION },
          )
        : new OpsCrewError(
            "PHASE_PRECONDITION",
            "OpsCrew does not know the server's address on this computer yet, so there is nothing to verify.",
            {
              hint: `Run \`opscrew provision${flag}\` first (on this computer, it records the address), merge its pull request, then run \`opscrew verify${flag}\`.`,
            },
          );
    }
    url = checkedUrl;
    github = await githubContext(deps, fetch);

    // A second app's site that its first app's firewall doesn't fit yet (108).
    const web = (await siteWebPorts(deps, plan))?.notice;
    const outcome = await runVerifyChecks({
      plan,
      flag,
      ...(web?.kind === "past" ? { pastCloudflare: web.reported } : {}),
      ...(server !== undefined ? { server } : {}),
      resolver: options.resolver ?? defaultDnsResolver,
      fetch,
      tlsConnect: options.tlsConnect ?? defaultTlsConnect,
      tcpConnect: options.tcpConnect ?? defaultTcpConnect,
      ...(options.ipv6Route !== undefined ? { ipv6Route: options.ipv6Route } : {}),
      now: deps.clock.now(),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(portainer ? { url } : {}),
      // The user's Portainer: a host this computer cannot find yet is looked up publicly (read-only
      // DNS over HTTPS), and the checks reach the site through that answer. Its addresses are
      // registered with the redactor, so no output or result names them.
      ...(portainer
        ? {
            publicDns: async (host: string) => {
              const answer = await lookupPublicAddresses(fetch, host);
              if (answer.state === "found") {
                for (const address of [...(answer.ipv4 ?? []), ...(answer.ipv6 ?? [])]) {
                  deps.redactor.addName(address, "public-address");
                }
              }
              return answer;
            },
            fetchWithLookup: options.fetchWithLookup ?? nodeFetchWithLookup,
            ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
          }
        : {}),
      ...(await cloudflareRanges(deps, plan, fetch, options)),
      renewalFailure: async () =>
        readRenewalFailure(
          deps,
          plan,
          await deployShell(deps, plan, options.remote ? { remote: options.remote } : {}),
        ),
      deployRuns,
      ...(lastRelease === undefined ? {} : { lastRelease }),
    });
    latestDeployAt = outcome.latestDeployAt;
    closed = outcome.closed;
    behindLogin = outcome.behindLogin;
    // A server at home: the outside check, and over SSH the updater and the power (plan 13.).
    checked = homeMode(plan)
      ? await homeChecks(deps, plan, {
          checks: outcome.checks,
          siteUnreachable: outcome.siteUnreachable,
          behindLogin,
          resolver: options.resolver ?? defaultDnsResolver,
          github,
          services: options.own,
          flag,
        })
      : outcome.checks;
    // Past Cloudflare's proxy is `origin-not-direct`'s, which tries it.
    if (web?.kind !== "past") checked = [...checked, ...sharedWebPortsCheck(web)];
  }
  const say = (text: string) =>
    deps.redactor.redact(withoutRoute(replaceNames(text, hidden, "your server"), route));

  // The app's Cloudflare record: its certificates, or how to fix it when it is damaged.
  try {
    checked.push(
      ...recordCertificateCheck(plan, await readCloudflareRecord(deps.paths), deps.clock),
    );
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    checked.push(
      checkResult(
        RECORD_CERTIFICATES.id,
        RECORD_CERTIFICATES.title,
        "medium",
        "warn",
        error.message,
        {
          ...(error.hint !== undefined ? { remediation: error.hint } : {}),
        },
      ),
    );
  }
  // The certificate the server gets by DNS-01 for the edge in front of it (#607).
  checked.push(
    ...(await originRenewalChecks(
      deps,
      plan,
      () => deployShell(deps, plan, options.remote ? { remote: options.remote } : {}),
      flag,
    )),
  );
  // An edge that has no certificate for the domain yet (#599): HTTPS isn't ready there.
  const edgeNote = edgeCertificateNote(plan);
  if (edgeNote !== undefined) {
    checked.push(
      checkResult(
        "edge-certificate",
        "The edge has the domain's certificate",
        "high",
        "fail",
        edgeNote.problem,
        { remediation: edgeNote.fix },
      ),
    );
  }
  // An app with a private network (feature 018): every server, every link, every published port.
  checked.push(
    ...(await serverChecks(deps, plan, {
      closed,
      ...(options.remote !== undefined ? { remote: options.remote } : {}),
      ...(options.network !== undefined ? { network: options.network } : {}),
      flag,
    })),
  );
  // Docker 29.4.2, in which 32-bit programs can't use the network (#653).
  checked.push(
    ...(await docker32BitChecks(
      deps,
      plan,
      () => deployShell(deps, plan, options.remote ? { remote: options.remote } : {}),
      flag,
    )),
  );
  // The kernel settings of `tuning` (feature 106), on every server that has any.
  checked.push(
    ...(await tuningChecks(deps, plan, {
      ...(options.remote !== undefined ? { remote: options.remote } : {}),
      flag,
    })),
  );
  // A bare-metal game that LinuxGSM would start with a public password.
  checked.push(
    ...(await firstPasswordChecks(deps, plan, {
      ...(options.remote !== undefined ? { remote: options.remote } : {}),
      flag,
    })),
  );
  // The same for a game in Docker, from its container.
  checked.push(
    ...(await dockerFirstPasswordChecks(
      deps,
      plan,
      () => deployShell(deps, plan, options.remote ? { remote: options.remote } : {}),
      flag,
    )),
  );
  // Self-hosted monitoring (feature 020): the stack runs, and every server's figures arrive.
  checked.push(
    ...(await monitoringChecks(deps, plan, {
      ...(options.remote !== undefined ? { remote: options.remote } : {}),
      flag,
    })),
  );
  // Declared public ports outside the web edge (features 067 and 070): listing, proxied-DNS/PTR guidance, TCP probes.
  checked.push(
    ...(await publicPortsVerifyChecks(plan, server, {
      tcpConnect: options.tcpConnect ?? defaultTcpConnect,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })),
  );
  // Multi-container companion services (feature 070): container running & health status over SSH.
  if (!portainer && companionsOf(plan).length > 0) {
    const companionShell = appShell ?? (await processShell(deps, plan, server, options));
    checked.push(...(await companionProcessChecks(companionShell, plan, { flag })));
    if (companionShell !== undefined) {
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: "check the companion containers (read-only)",
        target: plan.target.provider === "own" ? "own server" : "server",
        decision: "allow",
      });
    }
  }
  // Generated workflow integrity (feature 061, FR-6105): compare what runs on GitHub with the marker.
  const workflowCheck = await checkWorkflowMatches({
    root: paths.root,
    plan,
    github,
    flag,
  });
  if (workflowCheck !== undefined) checked.push(workflowCheck);
  // What the Git host still has of the deploy secrets the app's server keeps (feature 122).
  const hostCopies = await hostCopiesCheck(deps, plan, github);
  if (hostCopies !== undefined) checked.push(hostCopies);
  // And whether it still has a part in what runs there, for an app its user releases (feature 123).
  const gone = await pipelineGoneCheck(deps, plan, {
    github,
    ...(options.remote === undefined ? {} : { services: { remote: options.remote } }),
  });
  if (gone !== undefined) checked.push(gone);
  // The route reads as "your route"; addresses a public resolver gave (and other registered
  // names) are masked.
  const checks = checked.map((check) =>
    editCheckText(check, (text) => deps.redactor.redact(withoutRoute(text, route))),
  );
  reportChecks(reporter, checks, say);
  const passed = checks.every((check) => check.status !== "fail");

  let current = plan;
  if (passed) {
    // Only a domain URL is committed; without a domain the URL is the server's IP address (or, in
    // the user's Portainer, their own route, which is never committed). An app without a web
    // process commits no URL (FR-6810).
    const { url: _url, ...deployment } = plan.deployment;
    const committed = !hasWeb
      ? undefined
      : portainer
        ? plan.dns.domain !== undefined
          ? `https://${plan.dns.domain}`
          : undefined
        : url === undefined
          ? undefined
          : committableUrl(url);
    const firstDeployAt = deployment.firstDeployAt ?? latestDeployAt;
    current = {
      ...plan,
      deployment: {
        ...deployment,
        ...(committed !== undefined ? { url: committed } : {}),
        ...(firstDeployAt !== undefined ? { firstDeployAt } : {}),
      },
    };
    // Where each service runs, when none is recorded yet and no move is under way: a recorded one
    // changes only with a move, so a placement edited by hand never reads as done.
    // A native game deployed before 093 records what ran, never a server edited by hand (093).
    if (deployment.placement === undefined) {
      current =
        linuxGsmOf(current) !== undefined
          ? await withRanPlacement(deps, current)
          : withPlacement(current);
    }
    await writePlanIfChanged(deps, current);
  }

  // The runbook is committed: it shows the address only when the domain is not behind
  // Cloudflare's proxy (or there is no domain, so the app is served on the address).
  // A server the user owns never has its address committed, in any mode (FR-902).
  const shown =
    server !== undefined && current.target.provider !== "own" && !hidesServerAddress(current)
      ? server
      : undefined;
  // A server the user owns: the SSH port provision used. Public mode logs in on the recorded
  // login port, which differs from sshd's when a router forwards it (2222 to 22); tunnel mode
  // uses sshd's own port, as the last provision committed it (`ssh_port`, written only there).
  const sshPort = current.target.provider === "own" ? await ownSshPort(deps, current) : undefined;
  const repo = github.repo ?? { owner: "<owner>", repo: "<repo>" };
  // Beside other environments, prod's runbook names `--env prod` in its commands.
  const environments = await environmentsOf(paths.root, paths.app);
  const runbook = portainer
    ? renderPortainerRunbook(current, {
        opscrewVersion: deps.version,
        github: repo,
        projectId: projectHomeFolderId(paths) ?? paths.projectId,
        environments,
        flag,
      })
    : renderRunbook(current, {
        opscrewVersion: deps.version,
        github: repo,
        environments,
        builderBranch: await builderBranch(paths, current),
        deploySshPublicKey: (await readTextIfExists(paths.files.deployKeyPub))?.trim() ?? "",
        projectId: projectHomeFolderId(paths) ?? paths.projectId,
        ...(shown !== undefined ? { serverIpv4: shown.ipv4 } : {}),
        ...(shown?.ipv6 !== undefined ? { serverIpv6: shown.ipv6 } : {}),
        ...(sshPort !== undefined ? { sshPort } : {}),
      });
  // The environment's own runbook, beside its plan (prod's `opscrew/RUNBOOK.md`).
  const runbookPath = toPosixRelative(paths.root, paths.files.runbook);
  await writeRenderedFiles(paths.root, [{ ...runbook, path: runbookPath }], {
    version: deps.version,
  });

  const summary = summarizeChecks(checks);
  if (passed) {
    reporter.success(
      say(
        closed
          ? `${url} is closed for maintenance (${summary}). Open it with \`opscrew maintenance off${flag}\`. Runbook: ${runbookPath}`
          : behindLogin
            ? `${behindLoginLine(url ?? "", summary, flag)} Runbook: ${runbookPath}`
            : hasWeb
              ? `${url} is live and healthy (${summary}). Runbook: ${runbookPath}`
              : `${appRunsLine(plan.app.name, checks, summary)} Runbook: ${runbookPath}`,
      ),
    );
  } else {
    reporter.error(
      say(
        `Verification found problems (${summary}). Fix them and run \`opscrew verify${flag}\` again.`,
      ),
    );
    reporter.info(say(`Runbook: ${runbookPath}`));
  }
  await deps.state.markPhase("verify", passed ? "ok" : "failed", say(summary));
  return {
    checks,
    passed,
    ...(url !== undefined ? { url } : {}),
    runbookPath,
    plan: current,
  };
}

/**
 * Deploy user's shell for `appProcessCheck`: prefers `deployShell`, and when a caller injects
 * `options.remote` alongside a recorded server address, connects through `appServerShell`.
 */
async function processShell(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: ServerAddress | undefined,
  options: RunVerifyOptions,
): Promise<RemoteExec | undefined> {
  const shell = await deployShell(deps, plan, options.remote ? { remote: options.remote } : {});
  if (shell !== undefined) return shell;
  if (options.remote !== undefined && server !== undefined) {
    return appServerShell(deps, plan, { host: server.ipv4, port: 22 }, { remote: options.remote });
  }
  return undefined;
}

/** Appends the running-workflow integrity check (FR-6105) to early-return verify results. */
async function withWorkflowCheck(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RunVerifyOptions,
  result: VerifyResult,
): Promise<VerifyResult> {
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const github = await githubContext(deps, options.fetch ?? deps.fetch);
  const workflowCheck = await checkWorkflowMatches({
    root: deps.paths.root,
    plan,
    github,
    flag,
  });
  if (workflowCheck === undefined) return result;
  const redact = (text: string) => deps.redactor.redact(text);
  const redacted = editCheckText(workflowCheck, redact);
  reportChecks(deps.reporter, [redacted], redact);
  return {
    ...result,
    checks: [...result.checks, redacted],
    passed: result.passed && redacted.status !== "fail",
  };
}

/** The SSH port the runbook names for a server the user owns (never its address, FR-902). */
async function ownSshPort(deps: PhaseDeps, plan: DeployPlan): Promise<number | undefined> {
  const committed = async () =>
    ownRenderFromTfvars(await committedTfvars(deps.paths.root, plan)).sshPort;
  if (tunnelMode(plan)) return committed();
  const connection = await readOwnServerRecord(deps.paths).catch(() => undefined);
  return connection?.port ?? (await committed());
}

/**
 * The addresses and login host name of a server the user owns, from OpsCrew's local state. A
 * server at home keeps its login, its address on the home network, which the router lines name.
 */
async function ownServerNames(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: ServerAddress | undefined,
): Promise<string[]> {
  const connection = await readOwnServerRecord(deps.paths).catch(() => undefined);
  return [
    server?.ipv4,
    server?.ipv6,
    homeMode(plan) ? undefined : connection?.host,
    connection?.publicIpv4,
    connection?.publicIpv6,
  ].filter((name): name is string => name !== undefined && name !== "");
}

interface GitHubContext {
  client?: GitHubClient;
  repo?: { owner: string; repo: string };
}

/** GitHub repository (from the `origin` remote) and an API client when a token is available. */
export async function githubContext(deps: PhaseDeps, fetch: FetchLike): Promise<GitHubContext> {
  const out: GitHubContext = {};
  try {
    const remote = await gitClient(deps).remoteUrl();
    const repo = remote ? parseGitHubRepo(remote) : undefined;
    if (repo) out.repo = repo;
  } catch {
    // Not a git repository or git is missing: the deploy-run check reports it.
  }
  const client = await githubClientFromToken({ ...deps, fetch });
  if (client) out.client = client;
  return out;
}

/** Cloudflare edge ranges for the proxied DNS check; omitted (with a note) when unavailable. */
async function cloudflareRanges(
  deps: PhaseDeps,
  plan: DeployPlan,
  fetch: FetchLike,
  options: RunVerifyOptions,
): Promise<{ cloudflareRanges?: CloudflareRanges }> {
  if (options.cloudflareRanges) return { cloudflareRanges: options.cloudflareRanges };
  // A site on GitHub Pages is checked against them too: its records must not be proxied.
  const serverless = isServerlessProvider(plan.target.provider);
  if (plan.dns.provider !== "cloudflare" || (!plan.dns.proxied && !serverless)) return {};
  try {
    const ranges = await new CloudflareClient({ fetch, version: deps.version }).getIpRanges();
    return { cloudflareRanges: ranges };
  } catch {
    deps.reporter.info(
      serverless
        ? "Could not read Cloudflare's IP ranges, so the DNS check does not compare the addresses with them."
        : "Could not read Cloudflare's IP ranges; the DNS check only makes sure the server's IP is not published.",
    );
    return {};
  }
}
