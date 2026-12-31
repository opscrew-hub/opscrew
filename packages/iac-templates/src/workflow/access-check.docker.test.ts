/**
 * Real Docker test of how Bitbucket's check from outside reads an answer (#756): what the BusyBox
 * `wget` of its deploy's own image prints of a redirect, a page and an error. Runs only with
 * `OPSCREW_DOCKER_TESTS=1`.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { skipReason } from "./__fixtures__/sh";
import { wgetAnswer } from "./access-check";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping BusyBox's answers on Docker: ${reason}`);

const LOGIN = "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com?kid=a1";

/** What {@link wgetAnswer} prints of a server that says `head` once, in a container of its own. */
function answerOf(head: string): string {
  const script = [
    `printf '${head}Connection: close\\r\\n\\r\\n' | nc -l -p 8080 > /dev/null &`,
    "until netstat -ltn | grep -q ':8080 '; do sleep 1; done",
    wgetAnswer("http://127.0.0.1:8080/"),
  ].join("\n");
  const image = ["--entrypoint", "sh", IMAGES.dockerCli.ref, "-s"];
  const args = ["run", "--rm", "-i", "--network", "none", ...image];
  const { status, stdout, stderr } = spawnSync("docker", args, { input: script, encoding: "utf8" });
  expect(status, stderr).toBe(0);
  return stdout;
}

describe.skipIf(reason !== undefined)("BusyBox's wget", () => {
  it("gives a redirect's status and where it leads, though it follows it", () => {
    expect(answerOf(`HTTP/1.1 302 Found\\r\\nLocation: ${LOGIN}\\r\\n`)).toBe(`302 ${LOGIN}\n`);
    expect(answerOf(`HTTP/1.1 302 Found\\r\\nlocation: ${LOGIN}\\r\\n`)).toBe(`302 ${LOGIN}\n`);
  }, 120_000);

  it("gives the status alone of a page and of an error", () => {
    expect(answerOf("HTTP/1.1 200 OK\\r\\n")).toBe("200 \n");
    expect(answerOf("HTTP/1.1 502 Bad Gateway\\r\\n")).toBe("502 \n");
  }, 120_000);
});
