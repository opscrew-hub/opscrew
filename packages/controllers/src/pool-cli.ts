/**
 * The pool program on `app`, bundled with its providers (feature 100, T10019; ADR 0042, amendment of
 * 2026-12-23, point 4). It runs in the pinned Node image with network access, read-only, without a
 * mount and without Docker's socket: one round from stdin to stdout, as `./pool-program` says. On
 * any failure it ends with exit code 1 and says nothing of what it was given.
 */
import { exit, stdin, stdout } from "node:process";
import { type PoolProvider, poolProgram } from "./pool-program";

const MAX_STDIN_BYTES = 4 * 1024 * 1024;

export async function runPoolCli(providers: readonly PoolProvider[]): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stdin) {
      const part = Buffer.from(chunk);
      total += part.byteLength;
      if (total > MAX_STDIN_BYTES) exit(1);
      chunks.push(part);
    }
    const lines = await poolProgram(Buffer.concat(chunks).toString("utf8"), providers);
    stdout.write(`${lines.join("\n")}\n`, () => exit(0));
  } catch {
    exit(1);
  }
}
