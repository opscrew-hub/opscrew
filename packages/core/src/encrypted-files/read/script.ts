/**
 * The reader as a program: `node read-encrypted.mjs <tool> <key file or folder> <name>`. Of a folder
 * each file is a key file, and the one that opens the encrypted file counts: a runner keeps an
 * earlier key beside a new one, for a rollback to an older commit. The encrypted file comes on
 * standard input and the plain one leaves on standard output, which stays empty when anything fails.
 * `name` is the file's path in the repository, for the one message on standard error.
 *
 * A deploy uses it in three more ways, each with the file on standard input too (T12704):
 * - `--tool <name>` writes which tool encrypted the file, and nothing for none;
 * - `--dotenv` after the name writes the plain file's variables as `dotenvVariables` does;
 * - `--plain <name>` does that for a file that is open already, as GnuPG gives it.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { type ErrorCode, OpsCrewError } from "../../errors";
import { encryptedWith } from "../tools";
import { isReaderTool, type ReaderTool, readEncryptedFile } from "./index";
import { dotenvVariables } from "./values";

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

/** The key files at `path`: the file itself, or each in the folder, but for one that is being written. */
async function keysAt(path: string): Promise<Buffer[]> {
  if (!(await stat(path)).isDirectory()) return [await readFile(path)];
  const names = (await readdir(path)).filter((name) => !name.startsWith(".")).sort();
  return Promise.all(names.map((name) => readFile(join(path, name))));
}

/** What the first of `keys` that opens the file gives; else what the last one was told. */
async function readWith(
  tool: ReaderTool,
  file: string,
  content: Buffer,
  keys: readonly Buffer[],
): Promise<Buffer> {
  let refused: unknown;
  for (const key of keys) {
    try {
      return await readEncryptedFile(tool, { file, content, key });
    } catch (error) {
      const code = error instanceof OpsCrewError ? error.code : undefined;
      if (code === "SECRETS_KEY_REJECTED") refused = error;
      else if (code === "CREDENTIALS_INVALID") refused ??= error;
      else throw error;
    }
  }
  throw refused;
}

interface Request {
  file: string;
  /** Where the key is, for a file that is still encrypted. */
  keyFile?: string;
  /** What the program writes for the file on standard input. */
  answer: (content: Buffer, keys: readonly Buffer[]) => Buffer | Promise<Buffer>;
}

/** What `args` ask for; undefined for anything else. */
function request(args: readonly string[]): Request | undefined {
  const [first = "", second, third, option, ...more] = args;
  if (second === undefined || more.length > 0) return undefined;
  if (third === undefined) {
    const file = second;
    if (first === "--plain") return { file, answer: (content) => dotenvVariables(file, content) };
    if (first !== "--tool") return undefined;
    return {
      file,
      answer: (content) => Buffer.from(`${encryptedWith(file, content.toString("utf8")) ?? ""}\n`),
    };
  }
  if (!isReaderTool(first) || (option !== undefined && option !== "--dotenv")) return undefined;
  return {
    file: third,
    keyFile: second,
    answer: async (content, keys) => {
      const plain = await readWith(first, third, content, keys);
      return option === undefined ? plain : dotenvVariables(third, plain);
    },
  };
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
  const asked = request(args);
  if (asked === undefined) {
    return stop(
      READER_EXIT.failed,
      "Usage: read-encrypted.mjs <dotenvx|git-crypt|age> <key file or folder> <name> [--dotenv]",
    );
  }
  const { file, keyFile, answer } = asked;
  const keys = keyFile === undefined ? [] : await keysAt(keyFile).catch((): Buffer[] => []);
  if (keyFile !== undefined && keys.length === 0) {
    return stop(READER_EXIT.noKey, `The key for ${file} is missing or can't be read.`);
  }
  try {
    const parts: Buffer[] = [];
    for await (const part of stdin) parts.push(Buffer.from(part));
    const written = await answer(Buffer.concat(parts), keys);
    await new Promise<void>((resolve, reject) => {
      stdout.write(written, (error) => (error ? reject(error) : resolve()));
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
