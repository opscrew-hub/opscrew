/**
 * The verifier's HTTP server, which Caddy's `forward_auth` asks about each link (FR-7616):
 * `GET /verify` answers 204 or 403 from the two forwarded headers alone, `GET /healthz` 204, and
 * anything else 404, always with an empty body. It keeps counts by reason and never a path, query
 * or key id.
 */
import { createServer, type Server } from "node:http";
import { type LinkKeys, type RefusalReason, verifyLink } from "./verify";

/** Why a request to `/verify` was answered as it was: a refusal, `no-keys`, or `ok`. */
type Outcome = RefusalReason | "no-keys" | "ok";

/**
 * A verifier server, not yet listening. `report()` gives the counts by outcome since the last
 * report (`links: ok=2 method=1`), or `undefined` when there were none.
 */
export function createVerifierServer(deps: {
  /** The current keys, `undefined` while the keys file is missing or malformed. */
  keys: () => Promise<LinkKeys | undefined>;
  /** The time in milliseconds. */
  now: () => number;
}): { server: Server; report: () => string | undefined } {
  let counts = new Map<Outcome, number>();

  const verify = async (method: unknown, uri: unknown): Promise<boolean> => {
    const keys = await deps.keys();
    const verdict =
      keys === undefined
        ? undefined
        : verifyLink({
            method: typeof method === "string" ? method : "",
            uri: typeof uri === "string" ? uri : "",
            now: Math.floor(deps.now() / 1000),
            keys,
          });
    const outcome: Outcome = verdict === undefined ? "no-keys" : verdict.ok ? "ok" : verdict.reason;
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
    return verdict?.ok === true;
  };

  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const answer = (status: number): void => {
      res.writeHead(status).end();
    };
    if (req.method !== "GET") return answer(404);
    if (path === "/healthz") return answer(204);
    if (path !== "/verify") return answer(404);
    verify(req.headers["x-forwarded-method"], req.headers["x-forwarded-uri"]).then(
      (ok) => answer(ok ? 204 : 403),
      () => answer(403),
    );
  });

  const report = (): string | undefined => {
    if (counts.size === 0) return undefined;
    const line = [...counts].map(([outcome, count]) => `${outcome}=${count}`).join(" ");
    counts = new Map();
    return `links: ${line}`;
  };

  return { server, report };
}
