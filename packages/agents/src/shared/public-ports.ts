/**
 * User-facing warnings, status lines, and verify checks for `app.publicPorts` (feature 067):
 * - Plain-English warning when `dns.proxied: true` is paired with non-web public ports (web edge
 *   proxies only forward HTTP/HTTPS on 80/443).
 * - Plain-English mail guidance (reverse DNS / PTR, outbound TCP port 25 unblock, MX/SPF/DKIM/DMARC)
 *   whenever mail ports (25, 110, 143, 465, 587, 993, 995, 4190) are declared.
 * - Status block listing each declared public port and its optional container remapping / purpose.
 * - Verify checks reporting declared public ports, proxied-DNS and mail-PTR guidance, and TCP
 *   reachability probes against the server's public IPv4 address.
 */
import type { CheckResult } from "@opscrew/contracts";
import {
  allPublicPortsOf,
  type DeployPlan,
  formatPublicPort,
  hasMailPublicPorts,
  type PublicPort,
  publicPortsOf,
} from "@opscrew/plan-schema";
import type { TcpConnect } from "@opscrew/secops";
import { checkResult } from "./check-results";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

function describePublicPort(entry: PublicPort): string {
  return entry.purpose !== undefined
    ? `${formatPublicPort(entry)} (${entry.purpose})`
    : formatPublicPort(entry);
}

/**
 * Plain-English warnings and operational guidance for `app.publicPorts` shown during `provision`,
 * `status`, and `verify`. Empty when the plan declares no public ports, and for a mail server.
 */
export function publicPortsWarnings(plan: DeployPlan): string[] {
  // A mail server's own texts say what its mail needs, and its DNS is never proxied.
  if (plan.mailServer !== undefined) return [];
  const ports = allPublicPortsOf(plan);
  if (ports.length === 0) return [];
  const field = publicPortsOf(plan).length > 0 ? "app.publicPorts" : "companions[].publicPorts";
  const warnings: string[] = [];
  if (plan.dns.proxied) {
    const listed = ports.map((p) => `${p.port}/${p.protocol}`).join(", ");
    warnings.push(
      `Your domain is behind a web proxy (dns.proxied: true), which forwards only HTTP/HTTPS on ports 80 and 443. Clients connecting to ${field} (${listed}) must connect to the server's direct IP address or a DNS-only (proxied: false) hostname.`,
    );
  }
  if (hasMailPublicPorts(plan)) {
    warnings.push(
      `Mail ports are declared in ${field}. Before sending mail from this server: (1) set reverse DNS (PTR) for the server's public IPv4 (and IPv6, if used) in your server provider's console to match your mail hostname; (2) verify outbound TCP port 25 is unblocked on your provider account (many providers block it by default until unlocked via support); (3) publish MX, SPF, DKIM, and DMARC DNS records for your domain.`,
    );
  }
  return warnings;
}

/**
 * Status lines listing declared public ports (plus any proxied-DNS or mail-PTR notes) for
 * `opscrew status`. Empty when the plan declares no public ports.
 */
export function publicPortsStatusLines(plan: DeployPlan): string[] {
  const ports = allPublicPortsOf(plan);
  if (ports.length === 0) return [];
  const lines = ["Public ports:"];
  for (const entry of ports) {
    lines.push(`  - ${describePublicPort(entry)}`);
  }
  for (const warning of publicPortsWarnings(plan)) {
    lines.push(`  Note: ${warning}`);
  }
  return lines;
}

/**
 * Verify checks for declared public ports (features 067 and 070). Empty when the plan declares none.
 */
export async function publicPortsVerifyChecks(
  plan: DeployPlan,
  address: { ipv4: string } | undefined,
  options: { tcpConnect?: TcpConnect | undefined; timeoutMs?: number | undefined } = {},
): Promise<CheckResult[]> {
  const ports = allPublicPortsOf(plan);
  if (ports.length === 0) return [];

  const checks: CheckResult[] = [
    checkResult(
      "public-ports-declared",
      "Declared public ports outside the web edge",
      "info",
      "pass",
      `Plan declares ${ports.length === 1 ? "1 public port" : `${ports.length} public ports`}: ${ports.map(describePublicPort).join(", ")}.`,
    ),
  ];

  if (plan.dns.proxied) {
    checks.push(
      checkResult(
        "public-ports-proxied-dns",
        "Non-web public ports bypass the web proxy",
        "medium",
        "warn",
        `dns.proxied is enabled, so the web proxy only handles HTTP/HTTPS (80/443). Connect clients for ${ports.map((p) => `${p.port}/${p.protocol}`).join(", ")} to the server's direct IP or a DNS-only (proxied: false) hostname.`,
        {
          remediation:
            "Point non-web clients at a DNS-only A/AAAA record (for example mail.example.com or play.example.com with proxy off) or set dns.proxied: false.",
        },
      ),
    );
  }

  if (hasMailPublicPorts(plan) && plan.mailServer === undefined) {
    checks.push(
      checkResult(
        "public-ports-mail-ptr",
        "Mail server reverse DNS (PTR) and outbound port 25 checklist",
        "info",
        "warn",
        "Mail ports are open: configure reverse DNS (PTR) at your server provider to match your mail hostname, confirm outbound TCP port 25 is unblocked, and publish MX, SPF, DKIM, and DMARC records.",
        {
          remediation:
            "Set the PTR record in your provider's control panel and test outbound SMTP delivery after your first deploy.",
        },
      ),
    );
  }

  if (address !== undefined && options.tcpConnect !== undefined) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    for (const entry of ports) {
      if (entry.protocol !== "tcp") continue;
      const open = await options.tcpConnect(address.ipv4, entry.port, timeoutMs);
      const id = `public-port-${entry.port}-tcp`;
      const title = `Public port ${entry.port}/tcp is reachable`;
      if (open) {
        checks.push(
          checkResult(
            id,
            title,
            "medium",
            "pass",
            `Port ${entry.port}/tcp accepted a TCP connection on the server.`,
          ),
        );
      } else if (entry.port === 25) {
        checks.push(
          checkResult(
            id,
            title,
            "medium",
            "warn",
            "Port 25/tcp did not answer from this computer. Many residential and office ISPs block outbound TCP port 25; verify SMTP reachability from another host or mail tester.",
            {
              remediation:
                "Confirm the mail container is listening on port 25 and test from a host whose ISP permits outbound port 25.",
            },
          ),
        );
      } else {
        checks.push(
          checkResult(
            id,
            title,
            "medium",
            "fail",
            `Port ${entry.port}/tcp did not accept a TCP connection.`,
            {
              remediation:
                plan.mailServer !== undefined
                  ? `Look at mailcow's containers with \`opscrew status\`, and check that your provider's firewall allows ${entry.port}/tcp.`
                  : `Check that the app container is running and listening on port ${entry.containerPort ?? entry.port}/tcp, and that the server firewall allows ${entry.port}/tcp.`,
            },
          ),
        );
      }
    }
  }

  const udpPorts = ports.filter((entry) => entry.protocol === "udp");
  if (udpPorts.length > 0) {
    checks.push(
      checkResult(
        "public-ports-udp-unprobed",
        "UDP public ports are not probed remotely",
        "info",
        "skip",
        `UDP ${udpPorts.length === 1 ? "port" : "ports"} (${udpPorts.map((p) => `${p.port}/udp`).join(", ")}) aren't probed: OpsCrew can't tell a closed UDP port from a quiet one. Test with your app's client.`,
      ),
    );
  }

  return checks;
}
