import { randomUUID } from "node:crypto";
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  type ElicitRequestFormParams,
  type ElicitResult,
  type InputRequiredResult,
  inputRequired,
  type McpServer,
  type ServerContext,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { canonicalJson, sha256Hex } from "@opscrew/core";
import { z } from "zod";

const DIALOG_TIMEOUT = 30 * 60_000;
const MAX_PENDING = 64;

export interface CallExtra {
  supportsForms: boolean;
  clientName?: string;
  elicit(form: ElicitRequestFormParams): Promise<ElicitResult>;
  /** The request the call answers now: after a 2026-07-28 dialog round, the round that resumed it. */
  readonly mcpReq: ServerContext["mcpReq"];
}

type Round = CallToolResult | InputRequiredResult;
interface Pending {
  binding: string;
  expiresAt: number;
  resume(answer: ElicitResult, request: ServerContext["mcpReq"]): Promise<Round>;
  cancel(): void;
}
interface Connection {
  closed: boolean;
  pending: Map<string, Pending>;
}
const connections = new WeakMap<McpServer, Connection>();

/** Validate the opaque, one-use handle against this stdio connection before SDK dispatch. */
export function verifyDialogState(server: McpServer, token: string): void {
  const dialog = connections.get(server)?.pending.get(token);
  if (dialog && Date.now() < dialog.expiresAt) return;
  dialog?.cancel();
  throw new Error("Invalid or expired dialog.");
}

/** Discard unanswered forms and let their suspended operations unwind as cancelled. */
export function closeDialogs(server: McpServer): void {
  const connection = connections.get(server);
  if (!connection) return;
  connection.closed = true;
  for (const dialog of connection.pending.values()) dialog.cancel();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const envelopeFields = z.object({
  [CLIENT_INFO_META_KEY]: z.object({ name: z.string() }).optional(),
  [CLIENT_CAPABILITIES_META_KEY]: z.object({
    elicitation: z
      .object({ form: z.object({}).optional(), url: z.object({}).optional() })
      .optional(),
  }),
});

// Match the wire's primitive form content. Each tool additionally validates its own fields.
const formResponse = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z
    .record(z.string(), z.union([z.string(), z.boolean(), z.number(), z.array(z.string())]))
    .optional(),
});

function refused(): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Invalid, expired, or already answered OpsCrew dialog. Start a new tool call.",
      },
    ],
  };
}

/**
 * Keep the actual operation suspended across 2026 input_required rounds. Starting it again on
 * each answer could repeat an earlier, already approved deployment step.
 */
function startOperation(
  connection: Connection,
  binding: string,
  first: ServerContext["mcpReq"],
  run: (
    elicit: CallExtra["elicit"],
    request: () => ServerContext["mcpReq"],
  ) => Promise<CallToolResult>,
): Promise<Round> {
  let request = first;
  let round = deferred<Round>();
  let cancelled = false;
  function ask(form: ElicitRequestFormParams): Promise<ElicitResult> {
    if (
      cancelled ||
      connection.closed ||
      request.signal.aborted ||
      connection.pending.size >= MAX_PENDING
    ) {
      return Promise.resolve({ action: "cancel" });
    }
    const token = randomUUID();
    const result = inputRequired({
      inputRequests: { form: inputRequired.elicit(form) },
      requestState: token,
    });
    const answer = deferred<ElicitResult>();
    const currentSignal = request.signal;
    const timer = setTimeout(cancel, DIALOG_TIMEOUT);
    timer.unref();

    function remove() {
      connection.pending.delete(token);
      clearTimeout(timer);
      currentSignal.removeEventListener("abort", cancel);
    }
    function cancel() {
      remove();
      cancelled = true;
      answer.resolve({ action: "cancel" });
    }
    connection.pending.set(token, {
      binding,
      expiresAt: Date.now() + DIALOG_TIMEOUT,
      cancel,
      resume(reply, next) {
        remove();
        request = next;
        round = deferred<Round>();
        answer.resolve(request.signal.aborted ? { action: "cancel" } : reply);
        return round.promise;
      },
    });
    currentSignal.addEventListener("abort", cancel, { once: true });
    round.resolve(result);
    return answer.promise;
  }
  // A single tools/call reply can expose one round. Queue overlapping form requests from the
  // same operation so each gets its own response and timeout.
  let previousAnswer = Promise.resolve();
  function elicit(form: ElicitRequestFormParams) {
    const answer = previousAnswer.then(() => ask(form));
    previousAnswer = answer.then(
      () => {},
      () => {},
    );
    return answer;
  }
  const firstRound = round.promise;
  void Promise.resolve()
    .then(() => run(elicit, () => request))
    .then(
      (result) => round.resolve(result),
      (error: unknown) => round.reject(error),
    );
  return firstRound;
}

interface DialogConfig<S extends z.ZodObject> {
  inputSchema: S;
  title?: string;
  description?: string;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
}

export function registerDialogTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  config: DialogConfig<z.ZodObject<Shape>>,
  callback: (args: z.output<z.ZodObject<Shape>>, extra: CallExtra) => Promise<CallToolResult>,
): void {
  let connection = connections.get(server);
  if (!connection) {
    connection = { closed: false, pending: new Map() };
    connections.set(server, connection);
  }
  const dialogs = connection;

  async function handle(args: z.output<z.ZodObject<Shape>>, ctx: ServerContext): Promise<Round> {
    if (dialogs.closed) return refused();
    const request = ctx.mcpReq;
    if (server.server.getNegotiatedProtocolVersion() !== "2026-07-28") {
      const capability = server.server.getClientCapabilities()?.elicitation;
      return callback(args, {
        supportsForms:
          !!capability && (capability.form !== undefined || capability.url === undefined),
        clientName: server.server.getClientVersion()?.name,
        mcpReq: request,
        elicit: (form) =>
          request.elicitInput(form, {
            timeout: DIALOG_TIMEOUT,
            signal: request.signal,
            relatedRequestId: request.id,
          }),
      });
    }
    const fields = envelopeFields.safeParse(request.envelope).data;
    const clientName = fields?.[CLIENT_INFO_META_KEY]?.name;
    const capability = fields?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
    const supportsForms =
      !!capability && (capability.form !== undefined || capability.url === undefined);
    const binding = sha256Hex(canonicalJson({ name, args, clientName }));
    const state = request.requestState();
    if (
      state !== undefined ||
      request.inputResponses !== undefined ||
      request.droppedInputResponseKeys?.length
    ) {
      if (!supportsForms || typeof state !== "string" || request.droppedInputResponseKeys?.length)
        return refused();
      const pending = dialogs.pending.get(state);
      if (!pending || pending.binding !== binding) return refused();
      const responses = request.inputResponses;
      if (!responses || Object.keys(responses).length !== 1 || !Object.hasOwn(responses, "form"))
        return refused();
      const answer = formResponse.safeParse(responses.form);
      if (!answer.success) return refused();
      return pending.resume(answer.data, request);
    }
    return startOperation(dialogs, binding, request, (elicit, current) =>
      callback(args, {
        supportsForms,
        clientName,
        elicit,
        get mcpReq() {
          return current();
        },
      }),
    );
  }
  server.registerTool(name, config, handle);
}
