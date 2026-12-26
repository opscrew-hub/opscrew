/**
 * The app at its cloud's own address (feature 104), before its domain leads there: over HTTPS with
 * the domain's name and a certificate that public authorities vouch for, as a browser would ask.
 */
import type { IncomingMessage } from "node:http";
import { request as askHttp } from "node:http";
import { request as askHttps } from "node:https";
import { errorText, OpsCrewError } from "@opscrew/core";
import { pollUntil } from "../shared/wait";
import type { RetargetServices } from "./types";

const TIMEOUT_MS = 15_000;
const POLL_MS = 10_000;

/** Where the app is asked: the cloud's address, and the domain it is asked for. */
export interface CloudProbeInput {
  /** A host name or an address, perhaps as a URL. */
  readonly address: string;
  /** Without one the app is asked as its address says, over plain HTTP by default. */
  readonly domain?: string | undefined;
  readonly path: string;
}

/** The status that the app answers. It throws without an answer or without a valid certificate. */
export type CloudProbe = (input: CloudProbeInput) => Promise<number>;

/** {@link CloudProbe} over the network. */
export const askApp: CloudProbe = ({ address, domain, path }) => {
  const url = new URL(address.includes("://") ? address : `http://${address}`);
  const https = domain !== undefined || url.protocol === "https:";
  const options = {
    host: url.hostname,
    port: url.port === "" ? (https ? 443 : 80) : Number(url.port),
    path,
    timeout: TIMEOUT_MS,
    headers: { host: domain ?? url.host, "user-agent": "opscrew" },
  };
  return new Promise((resolve, reject) => {
    const answered = (answer: IncomingMessage) => {
      answer.resume();
      resolve(answer.statusCode ?? 0);
    };
    const asked = https
      ? askHttps({ ...options, servername: domain ?? url.hostname }, answered)
      : askHttp(options, answered);
    asked.on("timeout", () => asked.destroy(new Error("no answer within 15 seconds")));
    asked.on("error", reject);
    asked.end();
  });
};

const good = (status: number) => status >= 200 && status < 300;

/**
 * Asks the app until it answers (`served`: with success), for `minutes`.
 * @throws OpsCrewError `COMMAND_FAILED` with the last answer.
 */
export async function awaitApp(
  services: Pick<RetargetServices, "cloudProbe" | "sleep" | "now">,
  input: CloudProbeInput,
  how: { minutes: number; served: boolean; what: string; unchanged: string; hint: string },
): Promise<void> {
  const probe = services.cloudProbe ?? askApp;
  let last = "it didn't answer";
  const ok = await pollUntil(
    async () => {
      try {
        const status = await probe(input);
        last = `it answered ${input.path} with status ${status}`;
        return !how.served || good(status) ? true : undefined;
      } catch (error) {
        last = errorText(error);
        return undefined;
      }
    },
    {
      timeoutMs: how.minutes * 60_000,
      intervalMs: POLL_MS,
      ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
      ...(services.now === undefined ? {} : { now: services.now }),
    },
  );
  if (ok === true) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${how.what} within ${how.minutes} minutes: ${last}. ${how.unchanged}`,
    { hint: how.hint },
  );
}
