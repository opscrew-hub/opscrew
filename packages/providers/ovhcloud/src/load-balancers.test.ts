import { Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { OVHCLOUD_API_URL, OVHCLOUD_TOKEN_URL, OvhcloudClient } from "./client";
import { ovhcloudLoadBalancerApi } from "./load-balancers";

// The answers below have the form of OVHcloud's published API v2 (eu.api.ovh.com/v2/publicCloud.json:
// `publicCloud.loadbalancer`, `publicCloud.keyManager`).

const CREDENTIALS = {
  clientId: fakeToken("{{hex:16}}", "lb-id"),
  clientSecret: fakeToken("{{hex:32}}", "lb-secret"),
  projectId: fakeToken("{{hex:32}}", "lb-project"),
};
const PROJECT = `/v2/publicCloud/project/${CREDENTIALS.projectId}`;
const LB = "11111111-2222-4333-8444-555555555555";
const POOL = "22222222-2222-4333-8444-555555555555";
const SECRETS = `${PROJECT}/keyManager/secret`;
const CONTAINERS = `${PROJECT}/keyManager/container`;
const CERTIFICATE_SECRET = "33333333-2222-4333-8444-555555555555";
const KEY_SECRET = "44444444-2222-4333-8444-555555555555";
const CONTAINER = "55555555-2222-4333-8444-555555555555";
/** Stand for the certificate and its key: nothing here reads them. */
const CERTIFICATE = "the origin certificate";
const KEY = fakeToken("{{hex:64}}", "lb-key");

interface Call {
  method: string;
  path: string;
  query: string;
  body: { targetSpec?: Record<string, unknown> } | undefined;
}

/** An API of answers by `METHOD /path`; a function answers by the request's body. */
function api(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const waits: number[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === OVHCLOUD_TOKEN_URL) {
      return Response.json({
        access_token: fakeToken("{{hex:40}}", "lb-access"),
        token_type: "Bearer",
        expires_in: 3599,
      });
    }
    expect(url.startsWith(OVHCLOUD_API_URL)).toBe(true);
    const { pathname, search } = new URL(url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: pathname, query: search, body });
    const found = answers[`${method} ${pathname}`];
    const answer =
      typeof found === "function"
        ? found(body)
        : Array.isArray(found) && method === "GET" && found[0]?.once === true
          ? found.shift()?.answer
          : found;
    if (answer === undefined) return Response.json({ message: "Not found" }, { status: 404 });
    return answer instanceof Response ? answer : Response.json(answer);
  };
  const redactor = new Redactor();
  const client = new OvhcloudClient({
    credentials: CREDENTIALS,
    redactor,
    fetch,
    now: () => 0,
  });
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  return { calls, waits, redactor, balancers: ovhcloudLoadBalancerApi(client, sleep, redactor) };
}

const member = (address: string, operatingStatus: string | null) => ({
  id: "66666666-2222-4333-8444-555555555555",
  resourceStatus: "READY",
  targetSpec: { address, protocolPort: 18090 },
  currentState: { address, operatingStatus, provisioningStatus: "ACTIVE", protocolPort: 18090 },
});

describe("the health of an OVHcloud load balancer's members", () => {
  const health = (resourceStatus: string, members: unknown[]) =>
    api({
      [`GET ${PROJECT}/loadbalancer/${LB}`]: {
        id: LB,
        resourceStatus,
        currentState: { operatingStatus: "ONLINE", provisioningStatus: "ACTIVE" },
      },
      [`GET ${PROJECT}/loadbalancer/${LB}/pool`]: [{ id: POOL, resourceStatus: "READY" }],
      [`GET ${PROJECT}/loadbalancer/${LB}/pool/${POOL}/member`]: members,
    }).balancers.health(LB);

  it("is healthy when the balancer is ready and every member is online", async () => {
    expect(
      await health("READY", [member("10.126.1.10", "ONLINE"), member("10.126.1.11", "ONLINE")]),
    ).toEqual({
      id: LB,
      status: "ACTIVE",
      allHealthy: true,
      targets: [
        { targetId: "10.126.1.10", healthy: true, status: "ONLINE" },
        { targetId: "10.126.1.11", healthy: true, status: "ONLINE" },
      ],
    });
  });

  it("isn't for any other status, one nobody checks among them, nor without members", async () => {
    for (const status of ["NO_MONITOR", "DEGRADED", "DRAINING", "ERROR", "OFFLINE", null]) {
      const answer = await health("READY", [
        member("10.126.1.10", "ONLINE"),
        member("10.126.1.11", status),
      ]);
      expect(answer.allHealthy, String(status)).toBe(false);
      expect(answer.targets[1]?.healthy).toBe(false);
    }
    expect((await health("UPDATING", [member("10.126.1.10", "ONLINE")])).allHealthy).toBe(false);
    expect((await health("READY", [])).allHealthy).toBe(false);
  });

  it("refuses what isn't an id", async () => {
    await expect(api({}).balancers.health("../instance")).rejects.toThrow(
      /not an OVHcloud load balancer id/,
    );
  });
});

describe("the certificate of an OVHcloud load balancer", () => {
  const input = {
    name: "shop-lb-origin",
    certificate: CERTIFICATE,
    privateKey: KEY,
    location: "GRA11",
  };
  type Spec = { targetSpec: { name: string; secretType?: string; metadata?: object } };
  const madeSecret = ({ targetSpec: { name, secretType, metadata } }: Spec) => ({
    id: secretType === "PRIVATE" ? KEY_SECRET : CERTIFICATE_SECRET,
    resourceStatus: "READY",
    currentState: { name, secretType, metadata, status: "ACTIVE" },
  });
  const REFS = [
    { name: "certificate", secret: { id: CERTIFICATE_SECRET } },
    { name: "private_key", secret: { id: KEY_SECRET } },
  ];
  const container = (resourceStatus = "READY") => ({
    id: CONTAINER,
    resourceStatus,
    currentState:
      resourceStatus === "CREATING"
        ? null
        : {
            name: "shop-lb-origin",
            type: "CERTIFICATE",
            status: "ACTIVE",
            secretRefs: REFS,
          },
  });

  it("goes into the Key Manager of the servers' region as two secrets in one container", async () => {
    const { balancers, calls, waits } = api({
      [`GET ${SECRETS}`]: [],
      [`POST ${SECRETS}`]: madeSecret,
      [`GET ${CONTAINERS}`]: [],
      [`POST ${CONTAINERS}`]: container("CREATING"),
      [`GET ${CONTAINERS}/${CONTAINER}`]: container(),
    });
    expect(await balancers.uploadCertificate?.(input)).toEqual({
      id: CONTAINER,
      name: "shop-lb-origin",
    });
    const posted = calls.filter(({ method }) => method === "POST").map(({ body }) => body);
    const label = { "opscrew-certificate-sha256": expect.stringMatching(/^[0-9a-f]{64}$/) };
    const base64 = (text: string) => Buffer.from(`${text}\n`).toString("base64");
    expect(posted).toEqual([
      {
        targetSpec: {
          location: { region: "GRA11" },
          name: "shop-lb-origin-certificate",
          secretType: "CERTIFICATE",
          payload: base64(CERTIFICATE),
          payloadContentType: "TEXT_PLAIN",
          metadata: label,
        },
      },
      {
        targetSpec: {
          location: { region: "GRA11" },
          name: "shop-lb-origin-key",
          secretType: "PRIVATE",
          payload: base64(KEY),
          payloadContentType: "TEXT_PLAIN",
          metadata: label,
        },
      },
      {
        targetSpec: {
          location: { region: "GRA11" },
          name: "shop-lb-origin",
          type: "CERTIFICATE",
          secretRefs: REFS,
        },
      },
    ]);
    expect(waits).toHaveLength(1);
    expect(calls.find(({ path }) => path === SECRETS)?.query).toBe("?region=GRA11");
  });

  it("makes only what an interrupted run left out, and nothing for another certificate's", async () => {
    const first = api({ [`GET ${SECRETS}`]: [], [`POST ${SECRETS}`]: madeSecret });
    await expect(first.balancers.uploadCertificate?.(input)).rejects.toThrow();
    const specs = first.calls.flatMap(({ path, body }) =>
      path === SECRETS && body !== undefined ? [body as Spec] : [],
    );
    const again = api({
      [`GET ${SECRETS}`]: specs.map(madeSecret),
      [`POST ${SECRETS}`]: madeSecret,
      [`GET ${CONTAINERS}`]: [container()],
    });
    expect(await again.balancers.uploadCertificate?.(input)).toMatchObject({ id: CONTAINER });
    expect(again.calls.every(({ method }) => method === "GET")).toBe(true);

    await again.balancers.uploadCertificate?.({ ...input, certificate: "a renewed certificate" });
    expect(
      again.calls.filter(({ method, path }) => method === "POST" && path === SECRETS),
    ).toHaveLength(2);
  });

  it("says when OVHcloud didn't take it, without the key", async () => {
    const { balancers } = api({
      [`GET ${SECRETS}`]: [],
      [`POST ${SECRETS}`]: (body: Spec) => ({ ...madeSecret(body), resourceStatus: "ERROR" }),
    });
    const refused = await balancers.uploadCertificate?.(input).catch((error: Error) => error);
    expect(String(refused)).toMatch(/did not take the secret "shop-lb-origin-certificate"/);
    expect(JSON.stringify(refused)).not.toContain(KEY);
  });

  it("masks the key's base64 form when OVHcloud repeats the request in its error", async () => {
    const payload = Buffer.from(`${KEY}\n`).toString("base64");
    const { balancers, redactor } = api({
      [`GET ${SECRETS}`]: [],
      // It takes the certificate and refuses the key.
      [`POST ${SECRETS}`]: (body: Spec) =>
        body.targetSpec.secretType === "PRIVATE"
          ? Response.json({ message: `refused: ${JSON.stringify(body)}` }, { status: 400 })
          : madeSecret(body),
    });
    const refused = await balancers.uploadCertificate?.(input).catch((error: Error) => error);
    expect(String(refused)).toMatch(/refused: .*\[REDACTED:load balancer certificate key\]/);
    expect(JSON.stringify([String(refused), refused])).not.toContain(payload);
    expect(redactor.redact(`payload ${payload}`)).not.toContain(payload);
  });

  it("is deleted with its secrets, and gone already is fine", async () => {
    const deleted = { resourceStatus: "DELETING" };
    const { balancers, calls } = api({
      [`GET ${CONTAINERS}/${CONTAINER}`]: container(),
      [`DELETE ${CONTAINERS}/${CONTAINER}`]: { id: CONTAINER, ...deleted },
      [`DELETE ${SECRETS}/${CERTIFICATE_SECRET}`]: { id: CERTIFICATE_SECRET, ...deleted },
    });
    // The key's secret answers 404: somebody deleted it.
    expect(await balancers.deleteCertificate?.(CONTAINER)).toBe(true);
    expect(calls.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual([
      `${CONTAINERS}/${CONTAINER}`,
      `${SECRETS}/${CERTIFICATE_SECRET}`,
      `${SECRETS}/${KEY_SECRET}`,
    ]);
    expect(await api({}).balancers.deleteCertificate?.(CONTAINER)).toBe(false);
    expect(await api({}).balancers.deleteCertificate?.("shop-lb-origin")).toBe(false);
  });

  it("still deletes the key when another part of it stays, and names that part", async () => {
    const { balancers, calls } = api({
      [`GET ${CONTAINERS}/${CONTAINER}`]: container(),
      [`DELETE ${CONTAINERS}/${CONTAINER}`]: { id: CONTAINER, resourceStatus: "DELETING" },
      [`DELETE ${SECRETS}/${CERTIFICATE_SECRET}`]: () =>
        Response.json({ message: "not allowed" }, { status: 403 }),
    });
    await expect(balancers.deleteCertificate?.(CONTAINER)).rejects.toMatchObject({
      hint: `Delete these secrets there by hand: ${CERTIFICATE_SECRET}.`,
    });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: `${SECRETS}/${KEY_SECRET}` });
  });
});
