/**
 * Standalone decision CLI bundled for the server (ADR 0042 D2).
 *
 * Runs inside the pinned Node image with `--network none --read-only` and no Docker socket or
 * mounts: reads one JSON document from stdin (capped at 256 KiB), runs the pure policy evaluator,
 * and writes one compact JSON decision line to stdout; with workers, one more per other party, none
 * of them a change. Zero side effects.
 */
import { exit, stderr, stdin, stdout } from "node:process";
import { evaluateControllerDecision } from "./decision";

const MAX_STDIN_BYTES = 256 * 1024;

async function readStdin(limitBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.byteLength;
    if (total > limitBytes) {
      throw new Error(`Input exceeds ${limitBytes} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  let raw: string;
  try {
    raw = await readStdin(MAX_STDIN_BYTES);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`${JSON.stringify({ error: msg })}\n`);
    exit(1);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    stderr.write(`${JSON.stringify({ error: "Input is not valid JSON." })}\n`);
    exit(1);
    return;
  }

  const result = evaluateControllerDecision(parsed);
  if (!result.ok) {
    stderr.write(`${JSON.stringify({ error: result.error })}\n`);
    exit(1);
    return;
  }

  for (const decision of [result.decision, ...(result.others ?? [])]) {
    stdout.write(`${JSON.stringify(decision)}\n`);
  }
}

await main();
