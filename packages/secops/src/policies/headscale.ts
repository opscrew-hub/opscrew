import type { PolicyResult, Severity } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { headscaleOf } from "@opscrew/plan-schema";
import { parse } from "yaml";

/** Files passed to {@link evaluateHeadscalePolicies} before approving a Headscale host plan. */
export interface HeadscalePolicyInput {
  /** Rendered `compose.yaml` for the `opscrew-headscale` Compose project. */
  composeYaml: string;
  /** Rendered `config.yaml` for Headscale. */
  configYaml: string;
  /** Rendered edge proxy site file contents (`opscrew-headscale.caddy`, `.conf`, or `.vhconf`). */
  proxyFiles: readonly { filename: string; content: string }[];
  /** Optional initial or managed `policy.hujson` document. */
  policyJson?: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bhskey-[A-Za-z0-9_-]{8,}\b/,
  /\btskey-[A-Za-z0-9_-]{8,}\b/,
  /BEGIN [A-Z ]*PRIVATE KEY/,
];

function policy(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
): PolicyResult {
  return { policyId, title, severity, passed, message, resource: "headscale" };
}

interface ParsedCompose {
  services?: Record<
    string,
    {
      image?: unknown;
      ports?: unknown;
      read_only?: unknown;
      cap_drop?: unknown;
      security_opt?: unknown;
    }
  >;
}

function publishesPortOnPublicInterface(
  ports: unknown,
  containerPorts: readonly number[],
): boolean {
  if (!Array.isArray(ports)) return false;
  for (const entry of ports) {
    const text = String(entry).trim();
    const matchesTarget = containerPorts.some(
      (port) =>
        text.endsWith(`:${port}`) ||
        text.endsWith(`:${port}/tcp`) ||
        text.endsWith(`:${port}/udp`) ||
        text === String(port),
    );
    if (!matchesTarget) continue;
    if (text.startsWith("127.0.0.1:") || text.startsWith("[::1]:")) continue;
    return true;
  }
  return false;
}

function isLoopbackAddr(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return trimmed.startsWith("127.0.0.1:") || trimmed.startsWith("[::1]:");
}

/**
 * Deterministic SecOps policy checks for the self-hosted Headscale coordinator add-on
 * (`plan.headscale`, feature 056 PR 2 / T5609). Callers stop on any failed `critical` or `high`
 * check before requesting human approval.
 */
export function evaluateHeadscalePolicies(
  deployPlan: DeployPlan,
  input: HeadscalePolicyInput,
): PolicyResult[] {
  const headscale = headscaleOf(deployPlan);
  if (headscale === undefined) return [];

  let composeDoc: ParsedCompose = {};
  try {
    composeDoc = (parse(input.composeYaml) ?? {}) as ParsedCompose;
  } catch {
    return [
      policy(
        "headscale-compose-valid",
        "Headscale Compose file is valid YAML",
        "critical",
        false,
        "The rendered Headscale compose.yaml could not be parsed as YAML.",
      ),
    ];
  }

  let configDoc: Record<string, unknown> = {};
  try {
    configDoc = (parse(input.configYaml) ?? {}) as Record<string, unknown>;
  } catch {
    return [
      policy(
        "headscale-config-valid",
        "Headscale config.yaml is valid YAML",
        "critical",
        false,
        "The rendered Headscale config.yaml could not be parsed as YAML.",
      ),
    ];
  }

  const svc = composeDoc.services?.headscale;
  const results: PolicyResult[] = [];

  // 1. Pinned Headscale release image (never :latest or floating tag)
  const image = typeof svc?.image === "string" ? svc.image : "";
  const pinnedImage =
    /^ghcr\.io\/juanfont\/headscale:v\d+\.\d+\.\d+(?:@sha256:[0-9a-f]{64})?$/.test(image);
  results.push(
    policy(
      "headscale-image-pinned",
      "Headscale uses a pinned official release image",
      "high",
      pinnedImage,
      pinnedImage
        ? `Headscale runs pinned image ${image.split("@")[0]}.`
        : `Headscale image "${image}" must be pinned to ghcr.io/juanfont/headscale:v<major>.<minor>.<patch> (never :latest).`,
    ),
  );

  // 2. Internal HTTP (8080), metrics (9090), and gRPC (50443) ports never published publicly
  const publicPort = publishesPortOnPublicInterface(svc?.ports, [8080, 9090, 50443]);
  results.push(
    policy(
      "headscale-no-public-ports",
      "Headscale ports are not exposed directly on the host",
      "critical",
      !publicPort,
      !publicPort
        ? "Headscale ports 8080, 9090, and 50443 are not published publicly; traffic enters only through the HTTPS reverse proxy."
        : "Headscale publishes port 8080, 9090, or 50443 directly on the host; remove public port mappings.",
    ),
  );

  // 3. Container hardening (read_only, cap_drop: ALL, no-new-privileges)
  const capDrop = Array.isArray(svc?.cap_drop) ? svc.cap_drop.map(String) : [];
  const secOpt = Array.isArray(svc?.security_opt) ? svc.security_opt.map(String) : [];
  const containerHardened =
    svc?.read_only === true && capDrop.includes("ALL") && secOpt.includes("no-new-privileges:true");
  results.push(
    policy(
      "headscale-container-hardened",
      "Headscale container runs read-only with dropped capabilities",
      "high",
      containerHardened,
      containerHardened
        ? "Headscale runs with read_only: true, cap_drop: [ALL], and no-new-privileges:true."
        : "Headscale container must set read_only: true, cap_drop: [ALL], and security_opt: [no-new-privileges:true].",
    ),
  );

  // 4. gRPC and metrics restricted to container loopback; grpc_allow_insecure is false
  const grpcAndMetricsSafe =
    isLoopbackAddr(configDoc.metrics_listen_addr) &&
    isLoopbackAddr(configDoc.grpc_listen_addr) &&
    configDoc.grpc_allow_insecure === false;
  results.push(
    policy(
      "headscale-grpc-loopback-only",
      "Headscale gRPC and metrics listeners stay on loopback",
      "critical",
      grpcAndMetricsSafe,
      grpcAndMetricsSafe
        ? "Headscale binds metrics (127.0.0.1:9090) and gRPC (127.0.0.1:50443, grpc_allow_insecure: false) to loopback only."
        : "Headscale metrics_listen_addr and grpc_listen_addr must stay on 127.0.0.1 with grpc_allow_insecure: false.",
    ),
  );

  // 5. No plaintext secrets in rendered Compose, config, proxy, or policy files
  const combined = [
    input.composeYaml,
    input.configYaml,
    ...input.proxyFiles.map((f) => f.content),
    input.policyJson ?? "",
  ].join("\n");
  const hasSecret = SECRET_PATTERNS.some((pattern) => pattern.test(combined));
  results.push(
    policy(
      "headscale-no-plaintext-secrets",
      "No pre-auth keys or private keys appear in rendered files",
      "critical",
      !hasSecret,
      !hasSecret
        ? "No Headscale/Tailscale auth keys or private keys appear in rendered Compose, config, or proxy files."
        : "Secret-shaped key material was detected in rendered Headscale files; keys must never be written into configs or plans.",
    ),
  );

  // 6. Reverse proxy routes headscale.hostname to opscrew-headscale:8080 with HSTS
  const proxyCombined = input.proxyFiles.map((f) => f.content).join("\n");
  const proxyHardened =
    input.proxyFiles.length > 0 &&
    proxyCombined.includes(headscale.hostname) &&
    proxyCombined.includes("opscrew-headscale:8080") &&
    proxyCombined.includes("Strict-Transport-Security");
  results.push(
    policy(
      "headscale-proxy-hardened",
      "Reverse proxy serves Headscale over HTTPS with HSTS",
      "high",
      proxyHardened,
      proxyHardened
        ? `Reverse proxy routes ${headscale.hostname} to opscrew-headscale:8080 with Strict-Transport-Security.`
        : `Reverse proxy configuration must route ${headscale.hostname} to opscrew-headscale:8080 with HSTS enabled.`,
    ),
  );

  // 7. Initial/managed policy never uses Tailscale-only autogroup:admin
  if (input.policyJson !== undefined) {
    const usesUnsupportedAutogroup = input.policyJson.includes("autogroup:admin");
    results.push(
      policy(
        "headscale-policy-no-autogroup-admin",
        "Headscale policy uses explicit admin groups (no autogroup:admin)",
        "high",
        !usesUnsupportedAutogroup,
        !usesUnsupportedAutogroup
          ? "Headscale ACL policy uses explicit admin groups instead of unsupported autogroup:admin."
          : "Headscale does not support autogroup:admin; use group:opscrew-admins instead.",
      ),
    );
  }

  return results;
}
