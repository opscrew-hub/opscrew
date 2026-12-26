import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { askApp, awaitApp } from "./managed-probe";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const how = {
  minutes: 1,
  served: true,
  what: "The app didn't answer",
  unchanged: "It stays.",
  hint: "Look.",
};

describe("the app at the cloud's own address (feature 104)", () => {
  it("asks the address without a domain over plain HTTP", async () => {
    const asked: (string | undefined)[] = [];
    const server = createServer((request, answer) => {
      asked.push(request.url, request.headers.host);
      answer.statusCode = 204;
      answer.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(await askApp({ address, path: "/healthz" })).toBe(204);
    expect(asked).toEqual(["/healthz", address]);
    // A domain is asked over HTTPS alone, which this server doesn't speak.
    await expect(askApp({ address, domain: "shop.example.com", path: "/" })).rejects.toThrow();
  });

  it("waits until it answers well, and says the last answer otherwise", async () => {
    let now = 0;
    const answers = [503, 503, 200];
    const services = {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
      cloudProbe: async () => answers.shift() ?? 503,
    };
    await awaitApp(services, { address: "lb.example", path: "/" }, how);
    await expect(awaitApp(services, { address: "lb.example", path: "/" }, how)).rejects.toThrow(
      "The app didn't answer within 1 minutes: it answered / with status 503. It stays.",
    );
    // Before the first deploy any answer over a valid certificate will do.
    await awaitApp(services, { address: "lb.example", path: "/" }, { ...how, served: false });
  });
});
