import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { FAILED_DEPLOY_DIR } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import { FakeKeptFiles } from "../testing/logs";
import type { LogLine, LogRead } from "./lines";
import { readLogs } from "./read";

const FULL = 16_384;
const time = (second: number) => `2026-10-11T11:00:0${second}.000000123Z`;

/** The bytes `docker logs --timestamps` writes for `text`, logged at `second`, by entry. */
function entries(second: number, text: string): string[] {
  const bytes = Buffer.from(text);
  const out: string[] = [];
  let start = 0;
  for (; bytes.length - start >= FULL; start += FULL) {
    out.push(`${time(second)} ${bytes.toString("utf8", start, start + FULL)}`);
  }
  return [...out, `${time(second)} ${bytes.toString("utf8", start)}\n`];
}

/** `value` in a line whose 16,384th byte falls after `before` bytes of it. */
const across = (value: string, before: number) => `${"a".repeat(FULL - before - 1)} ${value} end`;

async function collect(read: LogRead): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  for await (const line of read) lines.push(line);
  return lines;
}

/** A server whose Docker answers a read with `stdout`, and a follow with `followed`. */
async function server(stdout: string, followed: string[] = []) {
  const deps = await createTestPhaseDeps();
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const remote = (host: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      if (command.startsWith("docker ps"))
        return { exitCode: 0, stdout: "shop-app-1\n", stderr: "" };
      if (!command.includes("--follow")) return { exitCode: 0, stdout, stderr: "" };
      for (const line of followed) options?.onLine?.("stdout", line);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  return { deps, services: { remote } };
}

/** Registers `value` as one of the app's generated values. */
async function generated(deps: Parameters<typeof generatedValuesFile>[0], value: string) {
  const file = generatedValuesFile(deps);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ env: { SESSION_SECRET: value } })}\n`);
}

const token = fakeSecret("github-token", "long-lines");
const plan = testPlan({ deployed: true });

describe("readLogs of a line longer than one log entry", () => {
  it("masks a token and a known value in the joined line", async () => {
    const value = "session-value-not-shaped-like-a-token-0003";
    const text = [...entries(1, across(token, 20)), ...entries(2, across(value, 9))].join("");
    const { deps, services } = await server(text);
    await generated(deps, value);
    const lines = await collect(await readLogs(deps, plan, { services }));
    expect(lines.map((line) => line.text)).toEqual([
      expect.stringMatching(/^a+ \[REDACTED:github-token\] end$/),
      expect.stringMatching(/^a+ \[REDACTED:[^\]]+\] end$/),
    ]);
  });

  it("masks a known value when one of its characters was split", async () => {
    const value = "sëssion-välue-0004-€-x";
    for (const before of [2, Buffer.byteLength("sëssion-v") + 1, Buffer.byteLength(value) - 3]) {
      const { deps, services } = await server(entries(1, across(value, before)).join(""));
      await generated(deps, value);
      const [line] = await collect(await readLogs(deps, plan, { services }));
      expect(line?.text, String(before)).toMatch(/^a+ \[REDACTED:[^\]]+\] end$/);
    }
  });

  it("masks a followed line, also with another line between its entries", async () => {
    const [head, rest] = entries(1, across(token, 20)) as [string, string];
    const { deps, services } = await server(entries(0, "first").join(""), [
      `${head}${rest.trimEnd()}`,
      `${entries(2, across(token, 7))[0]}${time(3)} other`,
      entries(2, across(token, 7))[1]?.trimEnd() ?? "",
    ]);
    const lines = await collect(await readLogs(deps, plan, { services, follow: true }));
    expect(lines.map((line) => line.text)).toEqual([
      "first",
      expect.stringMatching(/^a+ \[REDACTED:github-token\] end$/),
      "other",
      expect.stringMatching(/^a+ \[REDACTED:github-token\] end$/),
    ]);
  });

  it("leaves out a line the tail starts inside, one not finished, and one the runner cut", async () => {
    const [head, rest] = entries(1, across(token, 20)) as [string, string];
    const before = entries(0, "before").join("");
    const second = entries(2, across(token, 20))[1] as string;
    const cases: [string, number, number][] = [
      [`${rest}${entries(2, "next").join("")}${entries(3, "last").join("")}`, 1, 1],
      [`${rest}${second}${[3, 4, 5].map((n) => entries(n, "next").join("")).join("")}`, 3, 3],
      [`${rest}${entries(2, "next").join("")}${time(3)} x\n[output truncated]`, 200, 1],
      [`${before}${head}`, 200, 2],
      [`${before}${time(1)} x ${token.slice(0, 20)}\n[output truncated]`, 200, 1],
    ];
    for (const [text, tail, count] of cases) {
      const { deps, services } = await server(text);
      const lines = await collect(await readLogs(deps, plan, { services, tail }));
      expect(lines).toHaveLength(count);
      expect(JSON.stringify(lines)).not.toContain(token.slice(0, 20));
      expect(JSON.stringify(lines)).not.toContain(token.slice(20));
    }
  });

  it("masks it in a failed deploy's kept lines, both streams in one file", async () => {
    const [head, rest] = entries(1, across(token, 20)) as [string, string];
    const masked = expect.stringMatching(/^a+ \[REDACTED:github-token\] end$/);
    // The second time, the runner's own limit cut the file, whose oldest line may be cut too.
    const cases: [string, unknown[]][] = [
      ["", [masked, "error", "next"]],
      [`${time(4)} x ${token.slice(0, 20)}\n[output truncated]`, ["next"]],
    ];
    const folder = `/srv/apps/shop/${FAILED_DEPLOY_DIR}`;
    for (const [cut, shown] of cases) {
      const files = new FakeKeptFiles({
        [`${folder}/about`]: `image=ghcr.io/acme/shop@sha256:${"a".repeat(64)}\ntime=2026-10-11T11:01:00Z\nfailed=health\n`,
        [`${folder}/app.log`]: `${head}${entries(2, "error").join("")}${rest}${entries(3, "next").join("")}${cut}`,
      });
      const { deps } = await server("");
      const services = { remote: (host: string) => files.remote(host) };
      const lines = await collect(await readLogs(deps, plan, { services, failed: true }));
      expect(lines.map((line) => line.text)).toEqual(shown);
    }
  });
});
