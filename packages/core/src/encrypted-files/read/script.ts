/**
 * The reader as a program: `node read-encrypted.mjs <tool> <key file> <name>`. The encrypted file
 * comes on standard input and the plain one leaves on standard output, which stays empty when
 * anything fails. `name` is the file's path in the repository, for the one message on standard error.
 */
import { readFile } from "node:fs/promises";
import { type ErrorCode, OpsCrewError } from "../../errors";
import { isReaderTool, readEncryptedFile } from "./index";

/** What the program ends with. 0: all of the plain content is on standard output. */
export const READER_EXIT = {
  /** The file is plain, damaged, or has a value that can't be used. */
  file: 1,
  /** It was started wrongly, or something else failed. */
  failed: 2,
  /** The key file is missing, can't be read, or holds no key of the tool's. */
  noKey: 3,
  /** The key doesn't open the file. */
  wrongKey: 4,
} as const;

const EXIT_OF: Partial<Record<ErrorCode, number>> = {
  ARTIFACT_INVALID: READER_EXIT.file,
  CREDENTIALS_INVALID: READER_EXIT.noKey,
  SECRETS_KEY_REJECTED: READER_EXIT.wrongKey,
};

/** The streams the program uses: those of `process`. */
export interface ReaderStreams {
  stdin: AsyncIterable<Buffer | string>;
  stdout: { write(data: Buffer, done: (error?: Error | null) => void): unknown };
  stderr: { write(text: string): unknown };
}

/** Runs the program and gives its exit code. */
export async function runEncryptedReader(
  args: readonly string[],
  { stdin, stdout, stderr }: ReaderStreams,
): Promise<number> {
  const stop = (code: number, message: string): number => {
    stderr.write(`${message}\n`);
    return code;
  };
  const [tool = "", keyFile, file, ...more] = args;
  if (!isReaderTool(tool) || keyFile === undefined || file === undefined || more.length > 0) {
    return stop(
      READER_EXIT.failed,
      "Usage: read-encrypted.mjs <dotenvx|git-crypt|age> <key file> <name>",
    );
  }
  let key: Buffer;
  try {
    key = await readFile(keyFile);
  } catch {
    return stop(READER_EXIT.noKey, `The key for ${file} is missing or can't be read.`);
  }
  try {
    const parts: Buffer[] = [];
    for await (const part of stdin) parts.push(Buffer.from(part));
    const plain = await readEncryptedFile(tool, { file, content: Buffer.concat(parts), key });
    await new Promise<void>((resolve, reject) => {
      stdout.write(plain, (error) => (error ? reject(error) : resolve()));
    });
    return 0;
  } catch (error) {
    if (!(error instanceof OpsCrewError)) {
      // Its message is nobody's to check, so it stays out of the log.
      return stop(READER_EXIT.failed, `OpsCrew's reader failed on ${file}.`);
    }
    const hint = error.hint === undefined ? "" : ` ${error.hint}`;
    return stop(EXIT_OF[error.code] ?? READER_EXIT.failed, `${error.message}${hint}`);
  }
}
