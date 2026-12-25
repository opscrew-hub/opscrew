/**
 * One console command over Satisfactory's HTTPS API (#601), on TCP at the game's own port: one
 * request with a token the game made, and one whole answer. The game signs its certificate itself,
 * so nothing in it says who answers; the caller checks that the game's own user holds the port and
 * reaches it only inside the server.
 */
import { mayHaveRun, notSent, type RconRefusalCode } from "../game-rcon/receipt";
import { answerResult } from "./answer";
import type { ConsoleResult } from "./console";

export const HTTPS_LIMITS = {
  /** How long the connection may take. */
  loginMs: 5_000,
  answerMs: 15_000,
  maxAnswerBytes: 16_384,
  maxReadBytes: 1_048_576,
} as const;

interface HttpsResponse {
  readonly statusCode?: number | undefined;
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface HttpsSocket {
  readonly connecting: boolean;
  once(event: "connect", listener: () => void): unknown;
}

interface HttpsRequest {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "socket", listener: (socket: HttpsSocket) => void): unknown;
  end(body: Uint8Array): unknown;
  destroy(): unknown;
}

export interface HttpsOptions {
  /** Node's `https.request`, or a fake in tests. */
  readonly request: (
    options: {
      readonly host: string;
      readonly port: number;
      readonly path: string;
      readonly method: "POST";
      readonly headers: Record<string, string | number>;
      readonly agent: false;
      readonly rejectUnauthorized: false;
    },
    onResponse: (response: HttpsResponse) => void,
  ) => HttpsRequest;
  readonly host: string;
  readonly port: number;
  readonly mask?: (text: string) => string;
  readonly limits?: { readonly [K in keyof typeof HTTPS_LIMITS]: number };
}

/** `body`'s own `name`, whatever its case: the game's documentation and its answers differ in it. */
function member(body: unknown, name: string): unknown {
  if (body === null || typeof body !== "object") return undefined;
  const found = Object.entries(body).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return found?.[1];
}

/** What the game's answer says and whether the command failed; `undefined` when it isn't the API's. */
function answerOf(
  status: number,
  bytes: Buffer,
): { readonly text: string; readonly failed: boolean } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  const code = member(body, "errorCode");
  if (typeof code === "string") {
    const words = member(body, "errorMessage");
    const text = typeof words === "string" && words !== "" ? `${code}: ${words}` : code;
    return { text, failed: true };
  }
  const data = member(body, "data");
  const said = member(data, "CommandResult");
  if (status !== 200 || typeof said !== "string") return undefined;
  const failed = member(data, "ReturnValue") === false;
  return { text: failed && said.trim() === "" ? "The game gave no reason." : said, failed };
}

/** Sends `command` once and reads its answer. Never rejects. */
export function runHttpsCommand(
  { request, host, port, mask = (text) => text, limits = HTTPS_LIMITS }: HttpsOptions,
  command: string,
  token: string,
): Promise<ConsoleResult> {
  return new Promise((resolve) => {
    let sent: HttpsRequest | undefined;
    let connected = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const finish = (result: ConsoleResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sent?.destroy();
      } catch {
        // Already gone.
      }
      resolve(result);
    };
    const end = (code: RconRefusalCode) => finish(connected ? mayHaveRun(code) : notSent(code));
    const onResponse = (response: HttpsResponse) => {
      const status = response.statusCode ?? 0;
      if (status === 401 || status === 403) return finish(notSent("login-refused"));
      const parts: Uint8Array[] = [];
      let size = 0;
      response.on("error", () => end("closed-after-send"));
      response.on("data", (chunk) => {
        parts.push(chunk);
        size += chunk.length;
        if (size > limits.maxReadBytes) end("oversized");
      });
      response.on("end", () => {
        const said = answerOf(status, Buffer.concat(parts));
        if (said === undefined) return end("malformed");
        const o = { mask, secret: token, maxBytes: limits.maxAnswerBytes };
        finish({ ...answerResult(said.text, o), ...(said.failed ? { failed: true } : {}) });
      });
      response.on("close", () => end("closed-after-send"));
    };
    timer = setTimeout(() => end("unreachable"), limits.loginMs);
    try {
      const body = Buffer.from(
        JSON.stringify({ function: "RunCommand", data: { Command: command } }),
      );
      sent = request(
        {
          host,
          port,
          path: "/api/v1",
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "Content-Length": body.length,
          },
          agent: false,
          rejectUnauthorized: false,
        },
        onResponse,
      );
      sent.on("error", () => end(connected ? "closed-after-send" : "unreachable"));
      sent.on("socket", (socket) => {
        const onConnect = () => {
          connected = true;
          clearTimeout(timer);
          timer = setTimeout(() => end("timeout-after-send"), limits.answerMs);
        };
        if (socket.connecting) socket.once("connect", onConnect);
        else onConnect();
      });
      sent.end(body);
    } catch {
      end("unreachable");
    }
  });
}
