/**
 * The tools that encrypt files in a repository, one row for each (feature 127, D10): how a file of
 * it is recognised, whose key opens it, what opens it in a deploy, and what the user runs. Code
 * outside this folder reads the row and never compares a tool's name.
 */

export type EncryptionTool = "SOPS" | "dotenvx" | "git-crypt" | "git-secret" | "age";

const BASE64 = "(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)";
/** A value as SOPS encrypts it. */
export const SOPS_VALUE = new RegExp(
  `^ENC\\[AES256_GCM,data:${BASE64},iv:${BASE64},tag:${BASE64},type:(?:str|int|float|bool|bytes|comment)\\]$`,
);
const DOTENVX_VALUE = new RegExp(`^encrypted:(${BASE64})$`);
/** A dotenvx value is a public key (33 bytes or more), a nonce and a tag, before the content. */
const DOTENVX_MIN_BYTES = 65;

/** A file age encrypted, in its text form. */
export const AGE_ARMOR =
  /^-----BEGIN AGE ENCRYPTED FILE-----\n[A-Za-z0-9+/=\n]+\n-----END AGE ENCRYPTED FILE-----\n?$/;
/** An OpenPGP message in its text form. */
export const PGP_ARMOR =
  /^-----BEGIN PGP MESSAGE-----\n(?:[\w-]+: [^\n]*\n)*\n?(?:[A-Za-z0-9+/]{1,76}={0,2}\n)+(?:=[A-Za-z0-9+/]{4}\n)?-----END PGP MESSAGE-----\n?$/;

const GIT_CRYPT_HEADER = "\0GITCRYPT\0";
/**
 * An OpenPGP message to a public key, read as UTF-8, where its first byte is no character: that
 * packet's tag, one to three bytes of length, and version 3.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the packet's version is this byte.
const PGP_BINARY = /^\ufffd[\s\S]{1,3}\u0003/;

/** The variable that names the key file of `environment.encryptedEnvFile` for `provision`. */
export const KEY_FILE_VARIABLE = "OPSCREW_APP_ENV_KEY_FILE";

/** Whether the file that a tool encrypted as a whole is all there, as far as that shows. */
type Wholeness = "intact" | "damaged";
const wholeness = (intact: boolean): Wholeness => (intact ? "intact" : "damaged");
const lf = (text: string) => text.replaceAll("\r\n", "\n");

/** What a tool that encrypts each value, and not the whole file, leaves readable. */
export interface ReadableFile {
  /** Whether the tool encrypted `value`, whole and undamaged. */
  isEncrypted: (value: string) => boolean;
  /** What shows in a dotenv file that the tool wrote it, whether or not all of it is there. */
  mark: RegExp;
  /** The end of a name whose value the tool leaves plain on purpose. */
  plainSuffix: string;
  /** What to do so that a plain value in `file` is encrypted, as the end of a sentence. */
  encryptPlain: (file: string) => string;
  /** How a variable goes out of `file`, after "Remove it from <file> ". */
  removeWith: (file: string) => string;
}

/** One tool's row. */
export interface EncryptionToolFacts {
  /**
   * For a tool that encrypts the whole file, in which no name can be read: how its file is
   * recognised from its name and its content read as UTF-8; undefined for any other file.
   */
  whole?: (path: string, text: string) => Wholeness | undefined;
  /** For a tool that encrypts value by value, so that the names can be read. */
  readable?: ReadableFile;
  /**
   * Whose key opens a file: `own` when each reader has a key pair of its own, so that a runner can
   * make one whose private half never leaves it, and `shared` when everyone who reads the file holds
   * the same key, so that a runner needs a copy of it (FR-12703).
   */
  key: "own" | "shared";
  /** What that key is called, after "its" or "the". */
  keyName: string;
  /**
   * For a `shared` key: the environment variables the tool itself reads the key of a file with this
   * content from, the surest first. Absent for a tool that takes a key file alone.
   */
  keyVariables?: (text: string) => readonly string[];
  /**
   * What opens a file in a deploy: the tool's own pinned program, GnuPG, or OpsCrew's reader
   * (`readEncryptedFile`), which never runs or expands anything in a file (D1, D3, D4).
   */
  opensWith: "sops" | "gpg" | "reader";
  /**
   * Whether it encrypts a file of any kind, which an app can read as a file
   * (`environment.encryptedFiles`), and not only the variables of a dotenv file.
   */
  anyFile: boolean;
  /** The Ubuntu packages `opensWith` needs on the runner's machine; none for what OpsCrew brings. */
  packages?: readonly string[];
  /**
   * For a tool that opens the repository's files where they are: the command. On a computer with
   * the key the file is then plain text, and only what Git stores is encrypted.
   */
  opensInPlace?: string;
  /** How the values in `file` change, after "change them ". */
  change: (file: string) => string;
  /** How a dotenv file becomes `file`, encrypted, as the start of a sentence. */
  encrypt: (file: string) => string;
  /**
   * How the runner gets to read `file`; the runner's public key is at hand for an `own` key, and
   * `email` is the one in it, for a tool that names a reader that way.
   */
  addKey: (file: string, email?: string) => string;
  /** How `file` gets closed to a key it was open to (`email` as above). Its values need replacing too. */
  replaceKey: (file: string, email?: string) => string;
}

export const ENCRYPTION_TOOLS: Readonly<Record<EncryptionTool, EncryptionToolFacts>> = {
  SOPS: {
    readable: {
      isEncrypted: (value) => SOPS_VALUE.test(value),
      mark: /^sops_mac=|ENC\[AES256_GCM,/m,
      plainSuffix: "_unencrypted",
      encryptPlain: (file) => `take its line out and add it again with \`sops edit ${file}\``,
      removeWith: (file) => `with \`sops edit ${file}\``,
    },
    key: "own",
    keyName: "age key",
    opensWith: "sops",
    anyFile: true,
    change: (file) => `with \`sops edit ${file}\``,
    encrypt: (file) =>
      `Encrypt ${file} with SOPS and age (\`sops encrypt --input-type dotenv --output-type dotenv\`)`,
    addKey: (file) => `Add its public key to .sops.yaml and run \`sops updatekeys ${file}\``,
    replaceKey: (file) =>
      `Take its public key out of .sops.yaml and run \`sops updatekeys ${file}\`, then \`sops rotate -i ${file}\``,
  },
  dotenvx: {
    readable: {
      isEncrypted: (value) => {
        const bytes = DOTENVX_VALUE.exec(value)?.[1];
        return bytes !== undefined && Buffer.byteLength(bytes, "base64") >= DOTENVX_MIN_BYTES;
      },
      mark: /^\s*(?:export\s+)?DOTENV_PUBLIC_KEY\w*\s*=|=\s*["'`]?encrypted:/m,
      plainSuffix: "_PLAIN",
      encryptPlain: (file) => `run \`dotenvx encrypt -f ${file}\``,
      removeWith: () => "by deleting its line",
    },
    key: "shared",
    keyName: "private key",
    keyVariables: (text) => [
      ...new Set([
        ...[...text.matchAll(/^\s*(?:export\s+)?DOTENV_PUBLIC_KEY(\w*)\s*=/gm)].map(
          ([, environment]) => `DOTENV_PRIVATE_KEY${environment}`,
        ),
        "DOTENV_PRIVATE_KEY",
      ]),
    ],
    opensWith: "reader",
    anyFile: false,
    change: (file) => `with \`dotenvx set <name> <value> -f ${file}\``,
    encrypt: (file) => `Encrypt ${file} with \`dotenvx encrypt -f ${file}\``,
    addKey: (file) =>
      `Give OpsCrew the DOTENV_PRIVATE_KEY of ${file}, which dotenvx keeps in .env.keys`,
    replaceKey: (file) =>
      `Run \`dotenvx decrypt -f ${file}\`, take its DOTENV_PUBLIC_KEY line out and its key out of .env.keys, then run \`dotenvx encrypt -f ${file}\`, which makes a new key`,
  },
  "git-crypt": {
    whole: (_path, text) =>
      text.startsWith(GIT_CRYPT_HEADER)
        ? wholeness(text.length > GIT_CRYPT_HEADER.length)
        : undefined,
    key: "shared",
    keyName: "key file",
    opensWith: "reader",
    anyFile: true,
    opensInPlace: "git-crypt unlock",
    change: (file) => `in ${file} itself once \`git-crypt unlock\` has opened it`,
    encrypt: (file) =>
      `Set ${file} to \`filter=git-crypt diff=git-crypt\` in .gitattributes before you add it to Git`,
    addKey: () =>
      "Write the repository's key to a file outside it with `git-crypt export-key <file>` and give OpsCrew that file",
    replaceKey: (file) =>
      `git-crypt can't replace a key: remove it from the repository, set it up again with \`git-crypt init\`, and commit ${file} again`,
  },
  "git-secret": {
    // Its content is any OpenPGP message's, so the name says whose it is.
    whole: (path, text) => {
      if (!/\.secret$/i.test(path)) return undefined;
      if (/^-----BEGIN PGP MESSAGE-----\r?\n/.test(text)) {
        return wholeness(PGP_ARMOR.test(lf(text)));
      }
      return PGP_BINARY.test(text) ? "intact" : undefined;
    },
    key: "own",
    keyName: "GnuPG key",
    opensWith: "gpg",
    anyFile: true,
    packages: ["gnupg"],
    change: (file) =>
      `in ${file.replace(/\.secret$/i, "")} after \`git secret reveal\`, then run \`git secret hide\``,
    encrypt: (file) =>
      `Encrypt ${file.replace(/\.secret$/i, "")} with \`git secret add\` and \`git secret hide\`, which write ${file}`,
    addKey: (file, email = "<its email>") =>
      `Import its public key with \`gpg --import\`, then run \`git secret tell ${email}\` and \`git secret hide\`, which writes ${file} again`,
    replaceKey: (file, email = "<its email>") =>
      `Run \`git secret removeperson ${email}\` and \`git secret hide\`, which writes ${file} again`,
  },
  age: {
    whole: (_path, text) => {
      if (text.startsWith("age-encryption.org/v1\n")) return wholeness(text.includes("\n--- "));
      return /^-----BEGIN AGE ENCRYPTED FILE-----\r?\n/.test(text)
        ? wholeness(AGE_ARMOR.test(lf(text)))
        : undefined;
    },
    key: "own",
    keyName: "age key",
    opensWith: "reader",
    anyFile: true,
    change: () => "in the plain file, then encrypt it again",
    encrypt: (file) =>
      `Encrypt the plain file with \`age -R <public keys> -o ${file} <plain file>\``,
    addKey: (file) =>
      `Encrypt ${file} again from the plain file, with its public key as one more \`-r\``,
    replaceKey: (file) => `Encrypt ${file} again from the plain file, without its public key`,
  },
};

/**
 * The tool that encrypted the dotenv file at `path`, whose content read as UTF-8 is `text`, as a
 * deploy tells it; undefined for a file of none. It says nothing about whether the file is whole:
 * what opens it does.
 */
export function encryptedWith(path: string, text: string): EncryptionTool | undefined {
  const tools = Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[];
  return (
    tools.find((tool) => ENCRYPTION_TOOLS[tool].whole?.(path, text) !== undefined) ??
    tools.find((tool) => ENCRYPTION_TOOLS[tool].readable?.mark.test(text))
  );
}
