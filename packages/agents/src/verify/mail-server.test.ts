import type { CheckResult } from "@opscrew/contracts";
import { writeArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DKIM_VALUE, type MailProject, mailProject } from "../provision/__fixtures__/mail-server";
import { recordServerAddress } from "../shared";
import { OWN_IPV4 } from "../testing";
import type { MailDnsResolver } from "./mail-server";
import { type RunVerifyOptions, runVerify } from "./run";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

const DNS: MailDnsResolver = {
  resolveMx: async () => [{ exchange: "mail.example.com.", priority: 10 }],
  resolveTxt: async (name) =>
    name.startsWith("_dmarc.")
      ? [["v=DMARC1; p=quarantine"]]
      : name.startsWith("dkim.")
        ? // A long key comes in pieces.
          [[DKIM_VALUE.slice(0, 20), DKIM_VALUE.slice(20)]]
        : [["v=spf1 mx -all"], ["some-other=text"]],
  resolveCname: async () => ["mail.example.com"],
  reverse: async () => ["mail.example.com"],
};

/** `verify` of a provisioned mail server on which everything is as it should, but for `change`. */
async function verify(
  o: {
    change?: (s: MailProject) => void;
    dns?: Partial<MailDnsResolver>;
    options?: Partial<RunVerifyOptions>;
    port25?: boolean;
  } = {},
) {
  const s = await mailProject();
  await writeArtifact("plan", s.deps.paths.files.plan, {
    ...s.plan,
    deployment: { ...s.plan.deployment, lastApplyAt: "2026-12-20T10:00:00.000Z" },
  });
  await recordServerAddress(s.deps.paths, { ipv4: OWN_IPV4 });
  Object.assign(s.mailcow, { installed: true, secured: true, published: "refused", ports: "open" });
  o.change?.(s);
  const ports: number[] = [];
  const result = await runVerify(s.deps, {
    remote: (host) => ({
      host,
      run: async (command, options) =>
        (o.port25 === false && command.includes("/dev/tcp/")
          ? { exitCode: 1, stdout: "", stderr: "" }
          : s.mailcow.answer(command, options?.input)) ?? { exitCode: 0, stdout: "", stderr: "" },
    }),
    resolver: { resolve4: async () => [OWN_IPV4], resolve6: async () => [] },
    mailResolver: { ...DNS, ...o.dns },
    tlsConnect: async (_host, { port }) => {
      ports.push(port ?? 443);
      return {
        subjectAltNames: ["mail.example.com"],
        validFrom: "2026-09-01T00:00:00.000Z",
        validTo: "2026-12-30T00:00:00.000Z",
        issuer: "Let's Encrypt",
      };
    },
    ...o.options,
  });
  const by = (id: string) => result.checks.find((check) => check.id === id) as CheckResult;
  return { s, result, by, ports };
}

describe("verify of a mail server (FR-10309, FR-10310)", () => {
  it("passes when mailcow, its records, its certificates and reverse DNS are right", async () => {
    const { result, ports } = await verify();
    expect(result.checks.filter((c) => c.status !== "pass")).toEqual([]);
    expect(result.passed).toBe(true);
    expect(ports).toEqual([443, 465, 993, 995]);
    expect(result.url).toBe("https://mail.example.com");
  });

  it("fails while mailcow accepts its published password, or does not say", async () => {
    for (const published of ["accepted", "unknown"] as const) {
      const { result, by } = await verify({
        change: (s) => {
          s.mailcow.published = published;
        },
      });
      expect(by("mailcow-published-password")).toMatchObject({
        status: "fail",
        severity: "critical",
      });
      expect(result.passed).toBe(false);
    }
  });

  it("names each record that is missing or someone else's", async () => {
    const { by } = await verify({
      dns: {
        resolveMx: async () => [{ exchange: "mx.example.net", priority: 1 }],
        resolveTxt: async () => [],
        reverse: async () => ["host-20.example.net"],
      },
    });
    expect(by("mail-dns-mx")).toMatchObject({ status: "fail" });
    expect(by("mail-dns-mx").message).toContain("mx.example.net");
    for (const id of ["mail-dns-spf", "mail-dns-dmarc", "mail-dns-dkim"]) {
      expect(by(id).status).toBe("fail");
    }
    expect(by("mail-reverse-dns")).toMatchObject({ status: "fail" });
  });

  it("only warns when port 25 is blocked, since mail still arrives", async () => {
    const { result, by } = await verify({ port25: false });
    expect(by("mail-outgoing-port-25").status).toBe("warn");
    expect(result.passed).toBe(true);
  });

  it("fails on mailcow's own certificate", async () => {
    const { by } = await verify({
      options: {
        tlsConnect: async () => ({
          subjectAltNames: ["mail.example.com"],
          validFrom: "2026-09-01T00:00:00.000Z",
          validTo: "2027-09-01T00:00:00.000Z",
          issuer: "mailcow",
        }),
      },
    });
    expect(by("mail-certificate-443").status).toBe("fail");
    expect(by("mail-certificate-993").message).toContain("makes for itself");
  });

  it("fails a stopped container, and goes on when the server can't be read", async () => {
    const down = await verify({
      change: (s) => {
        s.mailcow.containers = ["dovecot-mailcow exited Exited (1)"];
      },
    });
    expect(down.by("mailcow-containers").message).toContain("dovecot-mailcow (exited)");
    const gone = await verify({
      options: {
        remote: (host) => ({
          host,
          run: async () => {
            throw new Error("timed out");
          },
        }),
      },
    });
    expect(gone.by("mailcow-containers").status).toBe("fail");
    expect(gone.by("mail-dns-mx").status).toBe("pass");
  });
});
