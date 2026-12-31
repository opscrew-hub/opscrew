/**
 * The look for an old server that may be gone (feature 105), over this computer's own network: what
 * a port and a web server at an address say to `defaultLostProbe`. What the move makes of the
 * answers is in lost.test.ts.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { askOldSide, defaultLostProbe, type WebQuestion } from "./lost-check";

const HERE = "127.0.0.1";
const DOMAIN = "shop.example.com";
const open: { server: Server; sockets: Set<Socket> }[] = [];

/** Starts `server` on a free port of this computer, closed after the test. */
async function listening(server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    // The look hangs up as soon as it knows enough.
    socket.on("error", () => undefined);
  });
  open.push({ server, sockets });
  await new Promise<void>((resolve) => server.listen(0, HERE, resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const { server, sockets } of open.splice(0)) {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

const ask = (port: number, more: Partial<WebQuestion> = {}) =>
  defaultLostProbe.web({
    address: HERE,
    port,
    tls: false,
    domain: DOMAIN,
    path: "/healthz",
    timeoutMs: 2_000,
    ...more,
  });

describe("defaultLostProbe", () => {
  it("tells a port that accepts from one that refuses", async () => {
    const port = await listening(createServer());
    expect(await defaultLostProbe.port(HERE, port, 2_000)).toBe("open");
    const { server } = open.splice(0)[0] ?? {};
    await new Promise((resolve) => server?.close(resolve));
    expect(await defaultLostProbe.port(HERE, port, 2_000)).toBe("refused");
    expect(await ask(port)).toEqual({ kind: "refused" });
  });

  it("asks for the health path under the app's name, and follows no redirect", async () => {
    const seen: string[] = [];
    const port = await listening(
      createHttpServer((request, response) => {
        seen.push(`${request.headers.host} ${request.url}`);
        response.writeHead(308, { Location: `https://${DOMAIN}/healthz` }).end();
      }),
    );
    expect(await ask(port)).toEqual({
      kind: "answered",
      status: 308,
      location: `https://${DOMAIN}/healthz`,
    });
    expect(seen).toEqual([`${DOMAIN} /healthz`]);
  });

  it("counts a port that accepts and says nothing as an answer", async () => {
    const port = await listening(createServer());
    expect(await ask(port, { timeoutMs: 200 })).toEqual({ kind: "answered" });
    // TLS spoken to something that isn't a TLS server.
    const plain = await listening(createServer((socket) => socket.end("hello\r\n")));
    expect(await ask(plain, { tls: true })).toEqual({ kind: "answered" });
  });

  it.skipIf(!findExecutable("openssl"))(
    "reads whose certificate it is, also of one no browser trusts",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "opscrew-lost-tls-"));
      try {
        const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
        const made = await new NodeCommandRunner().run("openssl", [
          ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"],
          ...["-nodes", "-days", "1", "-keyout", key, "-out", cert],
          ...["-subj", `/CN=${DOMAIN}`, "-addext", `subjectAltName=DNS:${DOMAIN}`],
        ]);
        expect(made.exitCode, made.stderr).toBe(0);
        const port = await listening(
          createHttpsServer(
            { key: await readFile(key), cert: await readFile(cert) },
            (_request, response) => response.writeHead(502).end(),
          ),
        );
        expect(await ask(port, { tls: true })).toEqual({
          kind: "answered",
          status: 502,
          certified: true,
        });
        expect(await ask(port, { tls: true, domain: "other.example.com" })).toMatchObject({
          status: 502,
          certified: false,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("askOldSide through a domain behind Cloudflare Access (#756)", () => {
  it("doesn't call a server lost, or there, because the login page answers", async () => {
    const deps = await createTestPhaseDeps();
    const location = `https://acme.cloudflareaccess.com/cdn-cgi/access/login/${DOMAIN}`;
    deps.fetch = async () => new Response(null, { status: 302, headers: { location } });
    const base = testPlan({ domain: DOMAIN });
    const plan = { ...base, security: { ...base.security, httpAllowedFrom: "edge" as const } };
    const look = (confirmedOff: boolean) =>
      askOldSide({
        deps,
        services: {
          lostProbe: {
            port: async (host) => (host === "github.com" ? "open" : "silent"),
            web: async () => ({ kind: "silent" }),
          },
          sleep: async () => {},
        },
        plan,
        target: plan.target,
        address: { ipv4: "203.0.113.10" },
        domain: true,
        tries: 1,
        confirmedOff,
      });
    const why = "so OpsCrew can't tell whether your old server still serves the app.";
    expect(await look(false)).toMatchObject({
      kind: "unclear",
      why: expect.stringContaining(why),
      machine: true,
    });
    // The user's word settles it.
    const lost = await look(true);
    expect(lost).toMatchObject({ kind: "lost", proof: "silent" });
    expect(lost.kind === "lost" ? lost.lines.join(" ") : "").toContain(why);
  });
});
