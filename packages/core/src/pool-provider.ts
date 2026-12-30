/**
 * What the provider packages share to make and delete an app's servers on demand (`ServerPoolApi` in
 * `@opscrew/contracts`; feature 100, T10012): requests whose failures say whether anything can have
 * been done, a create that is never sent twice, and the words for what a pool's credential reaches
 * besides the pool.
 */

import { createHash, generateKeyPairSync } from "node:crypto";
import type {
  CreatedServer,
  CreateServerRequest,
  FetchLike,
  ProviderRedactor,
  ServerPoolOptions,
} from "@opscrew/contracts";
import type { z } from "zod";
import { OpsCrewError } from "./errors";
import {
  CONNECTION_HINT,
  changedApiHint,
  type JsonClient,
  jsonClient,
  RATE_LIMIT_HINT,
  type RequestFailure,
  requestJson,
  statusPageHint,
} from "./http";
import { durationText, fewText, listText } from "./text";
import { realSleep } from "./time";

/** How long one request may take before it counts as failed (and a read is repeated). */
const REQUEST_TIMEOUT_MS = 20_000;

/** How often something is looked for after a lost answer, and the wait before each look. */
const LOOKS = 3;
const LOOK_DELAY_MS = 5_000;

/**
 * How long a server may take to show up on the list after a create that got no clear answer. Where a
 * provider gives a server's SSH key only once, that key keeps the server's name for as long.
 */
export const NAME_HELD_MS = 15 * 60_000;

/** How many things of others a probe names. It names all that carry this app's names. */
const MAX_NAMED = 10;

/**
 * A request that a provider refused, or gave no clear answer to. `status` is what it answered, and is
 * absent when no answer came or it couldn't be read: a change may then have been made.
 */
export class PoolRequestError extends OpsCrewError {
  readonly status?: number;
  /** The provider's own code, such as `permissions_denied`. */
  readonly apiCode?: string;

  constructor(
    code: OpsCrewError["code"],
    message: string,
    options: {
      hint?: string;
      cause?: unknown;
      status?: number | undefined;
      apiCode?: string | undefined;
    } = {},
  ) {
    super(code, message, options);
    if (options.status !== undefined) this.status = options.status;
    if (options.apiCode !== undefined) this.apiCode = options.apiCode;
  }

  /** True when the provider answered that it didn't do it, so nothing was changed. */
  get refused(): boolean {
    const { status = 0 } = this;
    return status >= 400 && status < 500 && status !== 408;
  }
}

/** Whether the provider answered that it didn't do it. */
export function isPoolRefusal(error: unknown): error is PoolRequestError {
  return error instanceof PoolRequestError && error.refused;
}

/**
 * A create that made a server which can't stay: it was deleted again, or `message` says why not. The
 * server is billed all the same, so where each started hour is billed whole, the next create waits for
 * the end of that hour.
 */
export class UnusableServerError extends OpsCrewError {
  /** When the provider made the server (ISO 8601), by its own clock. */
  readonly madeAt: string;

  constructor(message: string, options: { hint: string; madeAt: string; cause?: unknown }) {
    super("PROVIDER_ERROR", message, options);
    this.madeAt = options.madeAt;
  }
}

/** What a provider says when it refuses a request. */
export interface PoolRefusalWords {
  /** Its own code, such as `permissions_denied`. */
  code?: string | undefined;
  message?: string | undefined;
  /** What to do about it, where the status alone would give the wrong advice. */
  hint?: string | undefined;
}

export interface PoolClientOptions
  extends Pick<ServerPoolOptions, "fetch" | "sleep" | "now" | "version"> {
  /** The provider as errors name it. */
  provider: string;
  baseUrl: string;
  /** The headers that carry the credential, asked for before each request. */
  headers: () => Record<string, string> | Promise<Record<string, string>>;
  /** What to do when the provider refuses the credential, or what it asks for. */
  credentialHint: string;
  /** The provider's page on its own outages. */
  statusPage: string;
  /** Takes every secret out of what the provider answers. */
  redactor: ProviderRedactor;
  /** The provider's own code and words in the body of an error. */
  readError(body: unknown): PoolRefusalWords;
}

export interface PoolRequest {
  query?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as it is, as plain text. */
  text?: string;
  /** Sent with the headers that carry the credential. */
  headers?: Record<string, string>;
}

/**
 * A provider's JSON API with one credential. Reads are repeated after a server error or a lost
 * connection; a change is sent once, except after a 429, which the provider didn't accept.
 */
export class PoolClient {
  /** The provider's own clock at its last answer (ISO 8601); undefined while it said none. */
  answeredAt: string | undefined;
  readonly #options: PoolClientOptions;
  readonly #http: JsonClient;

  constructor(options: PoolClientOptions) {
    this.#options = options;
    const now = options.now;
    this.#http = jsonClient(
      {
        ...(options.fetch !== undefined && { fetch: options.fetch }),
        ...(options.sleep !== undefined && { sleep: options.sleep }),
        ...(now !== undefined && { now: () => now().getTime() }),
      },
      {
        timeoutMs: REQUEST_TIMEOUT_MS,
        retry: {
          serverErrors: 2,
          serverErrorDelayMs: (attempt) => 2 ** attempt * 1000,
          rateLimits: 3,
          rateLimitDelayMs: (attempt) => 2 ** attempt * 1000,
        },
      },
    );
  }

  /** Reads `path` and returns what `schema` keeps of the answer. */
  async read<S extends z.ZodType>(
    path: string,
    schema: S,
    query?: Record<string, string>,
  ): Promise<z.infer<S>> {
    return (await this.send("GET", path, schema, query === undefined ? {} : { query })).data;
  }

  /**
   * Sends one request and returns what `schema` keeps of the answer, with its headers.
   * @throws PoolRequestError for any other answer, or none.
   */
  async send<S extends z.ZodType>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    schema: S,
    request: PoolRequest = {},
  ): Promise<{ data: z.infer<S>; headers: Headers }> {
    const { baseUrl, version } = this.#options;
    const headers = await this.#options.headers();
    let answered = new Headers();
    // A client of its own, so that requests at the same time don't take each other's headers.
    const fetch: FetchLike = async (input, init) => {
      const response = await this.#http.fetch(input, init);
      answered = response.headers;
      const date = Date.parse(answered.get("date") ?? "");
      if (!Number.isNaN(date)) this.answeredAt = new Date(date).toISOString();
      return response;
    };
    const data = await requestJson(
      { ...this.#http, fetch },
      {
        url: `${baseUrl}${path}`,
        method,
        headers: {
          "User-Agent": version === undefined ? "opscrew" : `opscrew/${version}`,
          ...headers,
          ...request.headers,
        },
        ...(request.query !== undefined && { query: request.query }),
        ...(request.body !== undefined && { body: request.body }),
        ...(request.text !== undefined && { text: request.text }),
        schema,
        fail: (failure) => this.#error(failure, `${method} ${path}`),
      },
    );
    return { data, headers: answered };
  }

  async #error(failure: RequestFailure, request: string): Promise<PoolRequestError> {
    const { provider } = this.#options;
    switch (failure.kind) {
      case "unreachable": {
        const { timedOut, cause, idempotent } = failure;
        return new PoolRequestError(
          "PROVIDER_ERROR",
          timedOut
            ? `The ${provider} API did not answer within ${durationText(this.#http.timeoutMs)} (${request}).`
            : idempotent
              ? `Could not reach the ${provider} API (${request}).`
              : `Lost the connection to the ${provider} API (${request}).`,
          {
            hint: idempotent
              ? timedOut
                ? statusPageHint(this.#options.statusPage)
                : CONNECTION_HINT
              : `The change may still have been made: look at ${provider}'s console before trying again.`,
            cause,
          },
        );
      }
      case "invalid-json":
        return new PoolRequestError(
          "PROVIDER_ERROR",
          `${provider} returned invalid JSON for ${request}.`,
          { hint: changedApiHint(provider), cause: failure.cause },
        );
      case "unexpected":
        return new PoolRequestError(
          "PROVIDER_ERROR",
          `${provider} returned an unexpected answer for ${request}: ${failure.issues}`,
          { hint: changedApiHint(provider) },
        );
      case "status":
        return this.#statusError(failure.response, request);
    }
  }

  async #statusError(response: Response, request: string): Promise<PoolRequestError> {
    const { provider, redactor, credentialHint, statusPage } = this.#options;
    const { status } = response;
    let said: PoolRefusalWords = {};
    try {
      said = this.#options.readError(await response.json());
    } catch {
      // No JSON: the status says what there is to say.
    }
    const answered = { status, apiCode: said.code };
    const words = said.message ?? said.code ?? response.statusText;
    // Redacted before the cut, so that no part of a secret is left.
    const detail = redactor.redact(words).replace(/\s+/g, " ").trim().slice(0, 300);
    const message = `${provider} API request ${request} failed (HTTP ${status})${detail === "" ? "" : `: ${detail.replace(/\.$/, "")}`}.`;
    if (status === 401) {
      return new PoolRequestError("CREDENTIALS_INVALID", message, {
        hint: said.hint ?? credentialHint,
        ...answered,
      });
    }
    return new PoolRequestError("PROVIDER_ERROR", message, {
      hint:
        said.hint ??
        (status === 429
          ? RATE_LIMIT_HINT
          : status === 403
            ? credentialHint
            : status === 404
              ? `It may have been deleted: look at ${provider}'s console.`
              : status === 409 || status === 423
                ? "Something else may still be running on it: try again in a minute."
                : status < 500
                  ? `${provider} refused the request as sent: fix what it named above, then try again.`
                  : statusPageHint(statusPage)),
      ...answered,
    });
  }
}

/**
 * Creates something with one request. When that fails, it may have been made all the same (a lost
 * answer), or by someone else at the same time, so it is looked for before the failure is passed on.
 * It is always the create's own failure: a caller that reads it as "refused, so there is nothing" must
 * not get that from a look that was refused.
 */
export async function createOnce<T>(options: {
  create: () => Promise<T>;
  find: () => Promise<T | undefined>;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}): Promise<T> {
  const { create, find, sleep = realSleep } = options;
  const look = async () => {
    try {
      return await find();
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      return undefined;
    }
  };
  try {
    return await create();
  } catch (error) {
    if (isPoolRefusal(error)) {
      const found = await look();
      if (found !== undefined) return found;
      throw error;
    }
    for (let looks = 0; looks < LOOKS; looks += 1) {
      await sleep(LOOK_DELAY_MS);
      const found = await look();
      if (found !== undefined) return found;
    }
    throw error;
  }
}

/**
 * The steps of a delete. Each is tried, whatever became of the one before it: the list says afterwards
 * what is left, and `problem` says why, when waiting alone won't change that.
 */
export class DeleteSteps {
  readonly #notYet: readonly string[];
  #refusal: PoolRequestError | undefined;
  #unanswered: PoolRequestError | undefined;

  /** `notYet`: the provider's codes for a delete that has to wait until something else is done. */
  constructor(notYet: readonly string[]) {
    this.#notYet = notYet;
  }

  async run(change: () => Promise<unknown>): Promise<void> {
    try {
      await change();
    } catch (error) {
      if (!(error instanceof PoolRequestError)) throw error;
      if (!error.refused) this.#unanswered ??= error;
      else if (error.status !== 404 && !this.#notYet.includes(error.apiCode ?? "")) {
        this.#refusal ??= error;
      }
    }
  }

  get problem(): PoolRequestError | undefined {
    return this.#refusal ?? this.#unanswered;
  }
}

/** Runs what may as well stay undone: a refusal or a lost answer changes nothing. */
export async function quietly(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof PoolRequestError)) throw error;
  }
}

/**
 * A new SSH public key in OpenSSH's format, whose private half is gone once this returns: for a
 * provider that wants a key on every server, where nobody is to sign in with one.
 */
export function publicKeyOfNobody(comment: string): string {
  const { x = "" } = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
  return openSshLine(Buffer.from(x, "base64url"), comment);
}

/**
 * The one SSH public key of a `name`, in OpenSSH's format, so that a provider's list of keys says
 * whether that name was taken. It is a hash and was never made from a private key, so nobody has one
 * that fits.
 */
export function publicKeyOfName(name: string): string {
  return openSshLine(createHash("sha256").update(`opscrew pool ${name}`).digest(), name);
}

/** An Ed25519 public key as a line of an `authorized_keys` file. */
function openSshLine(key: Buffer, comment: string): string {
  const type = "ssh-ed25519";
  const parts = [Buffer.from(type), key].flatMap((part) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.length);
    return [length, part];
  });
  return `${type} ${Buffer.concat(parts).toString("base64")} ${comment}`;
}

/** `created`, when it is the server that `request` asks for in `location`. */
export function requireAsked(
  provider: string,
  created: CreatedServer,
  { name, serverType }: Pick<CreateServerRequest, "name" | "serverType">,
  location: string,
): CreatedServer {
  if (created.serverType === serverType && created.location === location) return created;
  throw new OpsCrewError(
    "PROVIDER_ERROR",
    `The pool already has a server ${name} at ${provider}, a ${created.serverType} in ${created.location}, not a ${serverType} in ${location}.`,
    { hint: "It has to be deleted before one of another type or location is created." },
  );
}

/**
 * The stop of a create while an earlier one of the same server, which left its SSH key, may still
 * bring that server. `madeAt` is when that key was made, where OpsCrew can still tell.
 */
export function serverMayExist(
  provider: string,
  name: string,
  key: { name: string; madeAt: string | undefined },
): OpsCrewError {
  return new OpsCrewError(
    "PROVIDER_ERROR",
    `${provider} may have made the server ${name} already, but doesn't show it yet, so OpsCrew makes no second one.`,
    {
      hint:
        key.madeAt === undefined
          ? `Look in ${provider}'s control panel. If the server isn't there, delete the SSH key ${key.name}, then try again.`
          : `Its SSH key ${key.name} was made at ${key.madeAt}. A quarter of an hour after that, OpsCrew takes it that there is no server.`,
    },
  );
}

/** The stop after deleting the SSH key of an earlier create that never brought its server. */
export function keyWithoutServer(provider: string, name: string): OpsCrewError {
  return new OpsCrewError(
    "PROVIDER_ERROR",
    `An earlier create of the server ${name} at ${provider} left its SSH key without a server. OpsCrew deleted the key.`,
    { hint: "The name is free again in about a minute: try again then." },
  );
}

/** The stop when the provider hasn't finished deleting the server that had the name. */
export function stillDeleting(provider: string, name: string): OpsCrewError {
  return new OpsCrewError("PROVIDER_ERROR", `${provider} is still deleting the server ${name}.`, {
    hint: "Try again in a minute.",
  });
}

/** Runs `run` for each of `items`, at most `size` at the same time, and keeps their order. */
export async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let from = 0; from < items.length; from += size) {
    out.push(...(await Promise.all(items.slice(from, from + size).map(run))));
  }
  return out;
}

/** Something that a pool's credential reaches, as the provider names it. */
export interface FoundThing {
  /** What it is: `server`. */
  what: string;
  id?: string | number | undefined;
  name?: string | null | undefined;
}

/** What a pool's credential reaches besides the pool, collected by the package's `probe`. */
export class OutsidePool {
  readonly #others = new Set<string>();
  readonly #namesakes = new Set<string>();

  /** `namesake`: it carries this app's and environment's names, but not the pool's id. */
  add({ what, id, name }: FoundThing, namesake = false): void {
    const text = !name
      ? `${id ?? "without a name"}`
      : id === undefined
        ? name
        : `${name} (id ${id})`;
    (namesake ? this.#namesakes : this.#others).add(`${what} ${text}`);
  }

  /**
   * Why the install stops, in plain English; undefined when nothing was found. `token`: the variable
   * that holds the credential. `fix`: how to make one that reaches the pool alone, as a sentence.
   */
  reason(words: {
    token: string;
    app: string;
    environment: string;
    poolId: string;
    /** Where the names of the app stand: `tags`. */
    marks: string;
    fix: string;
  }): string | undefined {
    const { token, app, environment, poolId, marks, fix } = words;
    const others = [...this.#others];
    const said: string[] = [];
    if (others.length > 0) {
      said.push(
        `${token} reaches more than the servers of this pool: ${fewText(others, MAX_NAMED)}. Whoever has it could change or delete them. ${fix}`,
      );
    }
    if (this.#namesakes.size > 0) {
      said.push(
        `${token} reaches ${listText([...this.#namesakes])} with the ${marks} of ${app} (${environment}), but without the id of this pool (${poolId}), so this pool didn't make them.`,
      );
    }
    return said.length === 0 ? undefined : said.join(" ");
  }
}
