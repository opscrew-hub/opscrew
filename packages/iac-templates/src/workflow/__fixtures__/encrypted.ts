// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in the fake programs.
// Encrypted files of each tool, and the programs that open them in a deploy's script (feature 127).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type EncryptionTool, generateAgeIdentity } from "@opscrew/core";
import {
  ageEncrypt,
  dotenvxKeyPair,
  fakeSecret,
  gitCryptKey,
  openPgpMessage,
  sealDotenvx,
  sealGitCrypt,
} from "@opscrew/core/testing";
import { write } from "./sh";

/** The dotenv file of the plans here. */
export const FILE = ".env.production";

/** Runs the program of the command in this Node, as Docker does in the pinned image. */
export const DOCKER_READER = [
  "#!/bin/sh",
  'if [ -n "${NO_DOCKER:-}" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 125; fi',
  "key=",
  "while [ $# -gt 0 ]; do",
  '  case "$1" in',
  "    --mount)",
  '      from="${2#type=bind,source=}"; from="${from%%,target=*}"',
  '      if [ ! -e "$from" ]; then echo "no $from" >&2; exit 125; fi',
  '      case "$2" in *,target=/key,readonly) key=$from ;; *) program=$from ;; esac',
  "      shift 2 ;;",
  "    node) shift 2; break ;;",
  "    *) shift ;;",
  "  esac",
  "done",
  'echo "$*" >> "$WORK/reader.log"',
  "n=$#",
  'while [ "$n" -gt 0 ]; do',
  '  word=$1; shift; n=$((n - 1)); if [ "$word" = /key ]; then word=$key; fi; set -- "$@" "$word"',
  "done",
  'exec node "$program" "$@"',
].join("\n");

/** GnuPG with the key of the files in `$WORK/opens`, each the encrypted one, with `.plain` beside. */
export const GPG = [
  "#!/bin/sh",
  'cat > "$WORK/asked"',
  'for file in "$WORK"/opens/*.gpg; do',
  '  if cmp -s "$file" "$WORK/asked"; then',
  '    case "$*" in',
  '      *--status-fd*) printf "[GNUPG:] DECRYPTION_INFO 2 9\\n[GNUPG:] DECRYPTION_OKAY\\n" ;;',
  '      *) cat "$file.plain" ;;',
  "    esac",
  "    exit 0",
  "  fi",
  "done",
  'case "$*" in *--status-fd*) echo "[GNUPG:] NO_SECKEY 0123456789ABCDEF" ;; esac',
  "exit 2",
].join("\n");

export const secret = (name: string) => fakeSecret("generic-password", name);

export interface Sealed {
  file: string;
  content: Buffer;
  /** Puts the key that opens it on the runner. */
  addKey: (sops: string, work: string) => void;
}

/** `text` encrypted with `tool` and a new key; `name` tells two keys apart. */
export async function seal(tool: EncryptionTool, text: string, name = "1"): Promise<Sealed> {
  const given = (key: Buffer | string) => (sops: string) =>
    write(join(sops, "keys", tool, `${name}.key`), key);
  if (tool === "dotenvx") {
    const { privateKey, publicKey } = dotenvxKeyPair();
    const values = text
      .trim()
      .split("\n")
      .map((line) => {
        const [variable = "", value = ""] = line.split(/=(.*)/s);
        return `${variable}="${sealDotenvx(privateKey, value)}"`;
      });
    const content = `DOTENV_PUBLIC_KEY_PRODUCTION="${publicKey}"\n${values.join("\n")}\n`;
    return { file: FILE, content: Buffer.from(content), addKey: given(`${privateKey}\n`) };
  }
  if (tool === "git-crypt") {
    const key = gitCryptKey();
    return { file: FILE, content: sealGitCrypt(key, Buffer.from(text)), addKey: given(key.file) };
  }
  if (tool === "git-secret") {
    const content = Buffer.concat([openPgpMessage(), Buffer.from(name)]);
    const addKey = (sops: string, work: string) => {
      mkdirSync(join(sops, "gpg"), { recursive: true });
      write(join(work, "opens", `${name}.gpg`), content);
      write(join(work, "opens", `${name}.gpg.plain`), text);
    };
    return { file: `${FILE}.secret`, content, addKey };
  }
  const { identity, recipient } = generateAgeIdentity(undefined, { postQuantum: false });
  return {
    file: FILE,
    content: Buffer.from(ageEncrypt(Buffer.from(text), [recipient])),
    addKey: (sops) => write(join(sops, "age.key"), `${identity}\n`),
  };
}
