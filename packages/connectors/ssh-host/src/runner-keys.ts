// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * The keys a runner opens encrypted repository files with, besides SOPS's (feature 127, FR-12703,
 * D3, D5). They are the other kinds of the `runner-sops` step, in the same folder of the runner,
 * `/srv/runners/<app>/.sops`, which only the login deploy enters:
 * - `age`: the age key of 116, made on the runner, without the program `sops`.
 * - `gpg`: a GnuPG home of its own (`gpg/`) with one key that has no expiry date, made on the runner.
 *   Its public half is in `gpg.pub`, its fingerprint and email in `gpg.id`.
 * - `given`: the one key everyone who reads the files holds (`keys/<tool>/<id>.key`). The plan names
 *   it by its public half or its fingerprint; the key itself arrives on standard input alone. An
 *   earlier one stays beside it, so that a rollback to an older commit still opens that one's file.
 * - `keep`: what is there stays, and nothing is planned.
 * Removing the step's folder removes all of them.
 */
import {
  ENCRYPTION_TOOLS,
  isSharedKeyTool,
  listText,
  type SharedKeyTool,
  upperFirst,
} from "@opscrew/core";
import { z } from "zod";
import { RUNNERS_DIR, runnerDir } from "./constants";
import type { RunnerSopsFact } from "./facts";
import { APT_FUNCTIONS, buildScript } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  type DesiredRunnerKey,
  type HostStep,
  RunnerKeyIdSchema,
  SharedKeyToolSchema,
} from "./types";

/** The step's folder under `/srv/runners/<app>`. */
export const RUNNER_SOPS_DIR_NAME = ".sops";

/** `/srv/runners/<app>/.sops` for `app`. */
export function runnerSopsDir(app: string): string {
  return `${runnerDir(app)}/${RUNNER_SOPS_DIR_NAME}`;
}

/** The kinds of {@link DesiredRunnerKey} besides SOPS. */
export type RunnerKeyKind = Extract<DesiredRunnerKey, { kind: string }>;

/** Where the keys are on the runner. A deploy gives `given` to the reader as its folder of keys. */
export function runnerKeyPaths(app: string): {
  ageKey: string;
  agePub: string;
  gpgHome: string;
  gpgPub: string;
  gpgId: string;
  given: (tool: SharedKeyTool) => string;
} {
  const dir = runnerSopsDir(app);
  return {
    ageKey: `${dir}/age.key`,
    agePub: `${dir}/age.pub`,
    gpgHome: `${dir}/gpg`,
    gpgPub: `${dir}/gpg.pub`,
    gpgId: `${dir}/gpg.id`,
    given: (tool) => `${dir}/keys/${tool}`,
  };
}

const FINGERPRINT = "[0-9A-F]{40}";
const EMAIL = "opscrew-runner-[0-9a-f]{8}@[a-z0-9-]{1,41}\\.invalid";
/** The public half of a runner's GnuPG key. */
const GpgKeySchema = z.object({
  fingerprint: z.string().regex(new RegExp(`^${FINGERPRINT}$`)),
  email: z.string().regex(new RegExp(`^${EMAIL}$`)),
});

/** A runner's GnuPG key as the user imports it. */
export interface RunnerGpgKey extends z.infer<typeof GpgKeySchema> {
  /** The public key in its text form. */
  publicKey: string;
}

/** A key a removal took off the runner, by what names it: never the key. */
export type RemovedRunnerKey =
  | { kind: "age"; id: string }
  | { kind: "gpg"; id: string; email: string }
  | { kind: "given"; tool: SharedKeyTool; id: string };

/**
 * A line for each key but SOPS's: `gpg <app> <whole> <fingerprint> <email>` and `given <app> <tool>
 * <id> <whole>`. A key's content never leaves the runner: a given one is `yes` when it is for deploy
 * alone and has the SHA-256 in its name, or for one named by its public half, a key's form.
 */
export const RUNNER_KEYS_SNIPPET = `if [ -d "${RUNNERS_DIR}" ] && [ ! -L "${RUNNERS_DIR}" ]; then
  for d in "${RUNNERS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    sd="$d/${RUNNER_SOPS_DIR_NAME}"
    if [ -L "$d" ] || [ -L "$sd" ] || [ ! -d "$sd" ]; then continue; fi
    if [ ! -L "$sd/gpg" ] && [ -d "$sd/gpg" ]; then
      w=no
      if [ "$(stat -c %a "$sd/gpg")" = 700 ] && [ -s "$sd/gpg.pub" ] &&
        [ -n "$(find "$sd/gpg/private-keys-v1.d" -name '*.key' -size +0 2>/dev/null | head -n 1)" ]; then w=yes; fi
      echo "gpg \${d##*/} $w $(head -n 1 "$sd/gpg.id" 2>/dev/null)"
    fi
    for k in "$sd"/keys/*/*.key; do
      if [ -L "$k" ] || [ ! -f "$k" ]; then continue; fi
      t=\${k%/*} i=\${k##*/} w=no
      i=\${i%.key}
      if [ "$(stat -c %a "$k")" = 600 ]; then
        case "\${#i}" in
          64) if [ "$(sha256sum "$k" | cut -d ' ' -f 1)" = "$i" ]; then w=yes; fi ;;
          66) if [ "$(wc -l < "$k")" -eq 1 ] && grep -qxE '[0-9a-f]{64}' "$k"; then w=yes; fi ;;
        esac
      fi
      echo "given \${d##*/} \${t##*/} $i $w"
    done
  done
fi`;

/** What {@link RUNNER_KEYS_SNIPPET} printed, by app; lines that make no sense are left out. */
export function parseRunnerKeys(text: string): Map<string, Pick<RunnerSopsFact, "gpg" | "given">> {
  const found = new Map<string, Pick<RunnerSopsFact, "gpg" | "given">>();
  for (const line of text.split(/\r?\n/)) {
    const [what, app = "", ...rest] = line.trim().split(/\s+/);
    if (!AppNameSchema.safeParse(app).success) continue;
    const fact = found.get(app) ?? {};
    if (what === "gpg") {
      const [whole, fingerprint, email] = rest;
      const key = GpgKeySchema.safeParse({ fingerprint, email });
      fact.gpg = key.success ? { whole: whole === "yes", ...key.data } : { whole: false };
    } else if (what === "given") {
      const [tool = "", id, whole] = rest;
      const known = RunnerKeyIdSchema.safeParse(id);
      if (!isSharedKeyTool(tool) || !known.success) continue;
      fact.given = [...(fact.given ?? []), { tool, id: known.data, whole: whole === "yes" }];
    } else continue;
    found.set(app, fact);
  }
  return found;
}

/** `runner.gpgKey=<fingerprint> <email> <base64 of the public key>` of an apply. */
export function parseRunnerGpgKey(stdout: string): RunnerGpgKey | undefined {
  const [, fingerprint, email, data = ""] =
    /^runner\.gpgKey=(\S+) (\S+) ([A-Za-z0-9+/=]+)$/m.exec(stdout) ?? [];
  const key = GpgKeySchema.safeParse({ fingerprint, email });
  const publicKey = Buffer.from(data, "base64").toString("latin1");
  return key.success && /^-----BEGIN PGP PUBLIC KEY BLOCK-----[\n\w+/=:. -]+$/.test(publicKey)
    ? { ...key.data, publicKey: publicKey.trim() }
    : undefined;
}

/** The `runner.removedKey=<kind> …` lines of a removal. */
export function parseRemovedRunnerKeys(stdout: string): RemovedRunnerKey[] {
  return [...stdout.matchAll(/^runner\.removedKey=(.+)$/gm)].flatMap(
    ([, text = ""]): RemovedRunnerKey[] => {
      const [kind, a = "", b = ""] = text.split(" ");
      if (kind === "age" && /^age1[a-z0-9]+$/.test(a)) return [{ kind, id: a }];
      const gpg = GpgKeySchema.safeParse({ fingerprint: a, email: b });
      if (kind === "gpg" && gpg.success) {
        return [{ kind, id: gpg.data.fingerprint, email: gpg.data.email }];
      }
      const id = RunnerKeyIdSchema.safeParse(b);
      return kind === "given" && isSharedKeyTool(a) && id.success
        ? [{ kind, tool: a, id: id.data }]
        : [];
    },
  );
}

const givenName = (tool: SharedKeyTool) => `${tool} ${ENCRYPTION_TOOLS[tool].keyName}`;

/** A key on a runner by what names it. */
type NamedKey = { kind: "age" | "gpg" } | { kind: "given"; tool: SharedKeyTool; id: string };

/** The keys on a runner in words, but the one `but` picks; SOPS's age key is `age`. */
export function runnerKeyNames(
  fact: RunnerSopsFact | undefined,
  but?: (key: NamedKey) => boolean,
): string[] {
  const shown = (key: NamedKey) => but?.(key) !== true;
  return [
    ...(fact?.keyPresent === true && shown({ kind: "age" }) ? ["the runner's age key"] : []),
    ...(fact?.gpg !== undefined && shown({ kind: "gpg" }) ? ["the runner's GnuPG key"] : []),
    ...(fact?.given ?? [])
      .filter(({ tool, id }) => shown({ kind: "given", tool, id }))
      .map(({ tool, id }) => `the ${givenName(tool)} ${id}`),
  ];
}

const ROLLBACK = "so that a rollback to an older commit still opens its file";

const TITLES = {
  age: (app: string) => `Make the runner's age key for "${app}"`,
  gpg: (app: string) => `Make the runner's GnuPG key for "${app}"`,
  given: (app: string) => `Give the runner of "${app}" its copy of the key for the encrypted file`,
};

/** The step while the host has findings that stop the plan; none for `keep`. */
export function blockedRunnerKeyStep(
  app: string,
  desired: RunnerKeyKind,
  reason: string,
): HostStep[] {
  if (desired.kind === "keep") return [];
  const title = TITLES[desired.kind](app);
  return [{ id: "runner-sops", title, state: "blocked", params: {}, reason, scope: "app" }];
}

/**
 * Plans the step for a kind of key besides SOPS's. `gpg` says whether the host has the program; only
 * a step that runs as root can install it. Undefined for `keep`.
 */
export function runnerKeyStep(
  app: string,
  desired: RunnerKeyKind,
  fact: RunnerSopsFact | undefined,
  host: { gpg: boolean | undefined; runAs: "root" | "login" },
): HostStep | undefined {
  if (desired.kind === "keep") return undefined;
  const title = TITLES[desired.kind](app);
  const step = (
    title: string,
    state: HostStep["state"],
    reason: string,
    params: HostStep["params"] = {},
  ): HostStep => ({
    id: "runner-sops",
    title,
    state,
    params:
      state === "blocked"
        ? {}
        : {
            app,
            user: "deploy",
            ...(host.runAs === "login" ? { runAs: "login" } : {}),
            kind: desired.kind,
            ...params,
          },
    reason,
    scope: "app",
  });
  const paths = runnerKeyPaths(app);
  const staying = (but: (key: NamedKey) => boolean) => {
    const names = runnerKeyNames(fact, but);
    if (names.length === 0) return "";
    return ` ${upperFirst(listText(names))} ${names.length === 1 ? "stays" : "stay"} there too, ${ROLLBACK}.`;
  };
  if (desired.kind === "age") {
    if (fact?.keyPresent === true && fact.keyMode === "600" && fact.recipient !== null) {
      return step(title, "in-place", `Already made (public key ${fact.recipient}).`);
    }
    return step(
      title,
      "change",
      `As deploy, ${fact?.keyPresent === true ? "checks and keeps the age key at" : "makes an age key on this runner at"} ${paths.ageKey} (mode 0600, readable by deploy alone; the private key never leaves the runner) and prints only its public key.${staying(({ kind }) => kind === "age")}`,
    );
  }
  if (desired.kind === "gpg") {
    const found = fact?.gpg;
    if (found?.whole === true && host.gpg !== false) {
      return step(
        title,
        "in-place",
        `Already made (${found.email}, fingerprint ${found.fingerprint}).`,
      );
    }
    if (host.gpg === false && host.runAs === "login") {
      return step(
        title,
        "blocked",
        "The server has no program gpg, which opens the encrypted file, and the login deploy can't install it. Install it there as root (`apt-get install gnupg`), then run the command again.",
      );
    }
    const install = host.gpg === false ? "Installs the package gnupg. " : "";
    return step(
      title,
      "change",
      `${install}As deploy, ${found === undefined ? "makes a GnuPG home on this runner with one key that has no expiry date, at" : "checks the GnuPG home and keeps the key in it, at"} ${paths.gpgHome} (mode 0700, readable by deploy alone; the private key never leaves the runner) and prints only its public key.${staying(({ kind }) => kind === "gpg")}`,
      host.gpg === false ? { install: true } : {},
    );
  }
  const { tool, id } = desired;
  const name = givenName(tool);
  if (fact?.given?.some((key) => key.tool === tool && key.id === id && key.whole) === true) {
    return step(title, "in-place", `Already there (${id}).`, { tool, id });
  }
  return step(
    title,
    "change",
    `As deploy, writes the ${name} ${id} to ${paths.given(tool)} (mode 0600, readable by deploy alone). It goes to the runner over SSH on standard input, and this plan doesn't hold it. Everyone who reads the file has this same key; the Git host never gets it.${staying((key) => key.kind === "given" && key.tool === tool && key.id === id)}`,
    { tool, id },
  );
}

const BaseParams = z.object({
  app: AppNameSchema,
  user: z.literal("deploy"),
  runAs: z.literal("login").optional(),
});
const KeyParamsSchema = z.discriminatedUnion("kind", [
  BaseParams.extend({ kind: z.literal("age") }),
  BaseParams.extend({ kind: z.literal("gpg"), install: z.literal(true).optional() }),
  BaseParams.extend({
    kind: z.literal("given"),
    tool: SharedKeyToolSchema,
    id: RunnerKeyIdSchema,
  }),
]);

/** The parameters of a step of these kinds; undefined when they are none. */
export function runnerKeyParams(params: unknown): z.infer<typeof KeyParamsSchema> | undefined {
  return KeyParamsSchema.safeParse(params).data;
}

const MINUTE = 60_000;

/** Shell: the step's folder, made for deploy alone. `no_links` and `fail` are `helpers`. */
const FOLDER = `[ -d "$RUNNERS_DIR" ] && [ -w "$RUNNERS_DIR" ] ||
  fail "$RUNNERS_DIR is missing or not writable by deploy, so OpsCrew did not write the runner's key."
install -d -m 0750 "$DIR"
install -d -m 0700 "$SOPS_DIR"
chmod 0700 "$SOPS_DIR"`;

/** Shell: ends the agent that gpg started for the home `$1`, whose socket would outlive it. */
const GPG_KILL = `gpg_kill() { GNUPGHOME="$1" gpgconf --kill all >/dev/null 2>&1 || true; }`;

const GPG_STATE = `check_state() {
  [ ! -L "$GPG_HOME" ] && [ -d "$GPG_HOME" ] || return 1
  [ "$(stat -c %a "$GPG_HOME" 2>/dev/null)" = "700" ] || return 1
  [ -n "$(find "$GPG_HOME/private-keys-v1.d" -name '*.key' -size +0 2>/dev/null | head -n 1)" ] || return 1
  [ ! -L "$GPG_PUB" ] && [ -s "$GPG_PUB" ] || return 1
  [ ! -L "$GPG_ID" ] && grep -qxE '${FINGERPRINT} ${EMAIL}' "$GPG_ID" || return 1
  command -v gpg >/dev/null 2>&1
}`;

/**
 * Makes the key in a new home beside the real one, which a run that is cut off never leaves half made,
 * and keeps a home that has a key. An EdDSA key that signs, which GnuPG wants for the first one, and
 * an ECDH key that files are encrypted to; the random part of its email tells two runners' keys
 * apart in one `git secret tell`.
 */
const GPG_APPLY = `command -v gpg >/dev/null 2>&1 || fail "This runner has no program gpg. Install the package gnupg as root, then try again."
${GPG_KILL}
secret_key() { gpg --homedir "$1" --batch --no-tty --with-colons --list-secret-keys 2>/dev/null; }
new="$SOPS_DIR/.gpg.new"
trap 'gpg_kill "$new"; gpg_kill "$GPG_HOME"; rm -rf "$new" "$GPG_PUB.new" "$GPG_ID.new"' EXIT
rm -rf "$new"
if [ -d "$GPG_HOME" ]; then chmod 0700 "$GPG_HOME"; fi
if [ ! -d "$GPG_HOME" ] || ! secret_key "$GPG_HOME" | grep -q '^sec:'; then
  if [ -n "$(find "$GPG_HOME/private-keys-v1.d" -name '*.key' -size +0 2>/dev/null | head -n 1)" ]; then
    fail "The runner's GnuPG home $GPG_HOME has a key that gpg can't read, so OpsCrew left it as it is."
  fi
  mkdir -m 0700 "$new"
  part=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \\n')
  cat > "$new/key.params" <<OPSCREW_GPG_KEY
%no-protection
Key-Type: eddsa
Key-Curve: ed25519
Key-Usage: sign
Subkey-Type: ecdh
Subkey-Curve: cv25519
Subkey-Usage: encrypt
Name-Real: OpsCrew runner of $APP
Name-Email: opscrew-runner-$part@$APP.invalid
Expire-Date: 0
%commit
OPSCREW_GPG_KEY
  gpg --homedir "$new" --batch --no-tty --quiet --gen-key "$new/key.params" >/dev/null 2>&1 ||
    fail "gpg could not make a key for the runner."
  rm -f "$new/key.params"
  gpg_kill "$new"
  rm -rf "$GPG_HOME"
  mv "$new" "$GPG_HOME"
fi
listed=$(secret_key "$GPG_HOME")
fpr=$(printf '%s\\n' "$listed" | awk -F: '$1 == "fpr" { print $10; exit }')
mail=$(printf '%s\\n' "$listed" | awk -F: '$1 == "uid" { print $10; exit }' | sed -n 's/^.*<\\([^<>]*\\)>$/\\1/p')
gpg --homedir "$GPG_HOME" --batch --no-tty --armor --export "$fpr" > "$GPG_PUB.new" 2>/dev/null && [ -s "$GPG_PUB.new" ] ||
  fail "gpg could not write the runner's public key."
echo "$fpr $mail" > "$GPG_ID.new"
chmod 0644 "$GPG_PUB.new" "$GPG_ID.new"
mv -f "$GPG_PUB.new" "$GPG_PUB"
mv -f "$GPG_ID.new" "$GPG_ID"
echo "runner.gpgKey=$fpr $mail $(base64 < "$GPG_PUB" | tr -d '\\n')"`;

/** The key at `$1` is whole: its SHA-256 is its id, or its id is a public key and it has a key's form. */
const GIVEN_WHOLE = `whole() {
  [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c %a "$1" 2>/dev/null)" = "600" ] || return 1
  case "\${#KEY_ID}" in
    64) [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$KEY_ID" ] ;;
    *) [ "$(wc -l < "$1")" -eq 1 ] && grep -qxE '[0-9a-f]{64}' "$1" ;;
  esac
}
check_state() { whole "$KEYS_DIR/$KEY_ID.key"; }`;

const GIVEN_APPLY = `install -d -m 0700 "$SOPS_DIR/keys" "$KEYS_DIR"
chmod 0700 "$SOPS_DIR/keys" "$KEYS_DIR"
# A line cut off by a lost connection has no end, and read says so.
read -r data && [ -n "$data" ] || fail "The key didn't arrive on standard input, so nothing was written."
new="$KEYS_DIR/.new.$$"
trap 'rm -f "$new"' EXIT
printf '%s' "$data" | base64 -d > "$new" 2>/dev/null && chmod 0600 "$new" && whole "$new" ||
  fail "The key didn't arrive as planned, so nothing was written."
mv -f "$new" "$KEYS_DIR/$KEY_ID.key"`;

/** Shell of a removal: names each key that goes, and never prints one. */
export const RUNNER_KEYS_REMOVED = `if [ ! -L "$SOPS_DIR/gpg.id" ] && [ -f "$SOPS_DIR/gpg.id" ]; then
  echo "runner.removedKey=gpg $(head -n 1 "$SOPS_DIR/gpg.id")"
fi
if [ -d "$SOPS_DIR/gpg" ]; then GNUPGHOME="$SOPS_DIR/gpg" gpgconf --kill all >/dev/null 2>&1 || true; fi
for key in "$SOPS_DIR"/keys/*/*.key; do
  if [ -L "$key" ] || [ ! -f "$key" ]; then continue; fi
  name=\${key##*/} tool=\${key%/*}
  echo "runner.removedKey=given \${tool##*/} \${name%.key}"
done`;

/** The check, apply and verify scripts of a step of these kinds, all run as deploy. */
export function runnerKeyScripts(
  params: NonNullable<ReturnType<typeof runnerKeyParams>>,
  /** The shell functions `fail` and `no_links`, and what makes an age key. */
  shared: { helpers: string; ageState: string; ageKey: string },
): StepScripts {
  const { app, kind } = params;
  const paths = runnerKeyPaths(app);
  const base = { APP: app, RUNNERS_DIR, DIR: runnerDir(app), SOPS_DIR: runnerSopsDir(app) };
  const given = kind === "given" ? params : undefined;
  const { values, state, apply, links, doing } = {
    age: {
      values: { KEY_FILE: paths.ageKey, PUB_FILE: paths.agePub },
      state: shared.ageState,
      apply: shared.ageKey,
      links: '"$KEY_FILE" "$PUB_FILE"',
      doing: "making the runner's age key",
    },
    gpg: {
      values: { GPG_HOME: paths.gpgHome, GPG_PUB: paths.gpgPub, GPG_ID: paths.gpgId },
      state: GPG_STATE,
      apply: GPG_APPLY,
      links: '"$GPG_HOME" "$GPG_PUB" "$GPG_ID"',
      doing: "making the runner's GnuPG key",
    },
    given: {
      values: {
        KEYS_DIR: given === undefined ? "" : paths.given(given.tool),
        KEY_ID: given?.id ?? "",
      },
      state: GIVEN_WHOLE,
      apply: GIVEN_APPLY,
      links: '"$SOPS_DIR/keys" "$KEYS_DIR"',
      doing: "giving the runner its copy of the key",
    },
  }[kind];
  const all = { ...base, KIND: kind, ...values };
  return {
    check: buildScript(
      "runner-sops.check",
      all,
      `${state}\nif check_state; then echo state=in-place; else echo state=change; fi`,
    ),
    ...(kind === "gpg" && params.install === true
      ? {
          preApply: buildScript(
            "runner-sops.packages",
            {},
            `${APT_FUNCTIONS}
if ! command -v gpg >/dev/null 2>&1; then
  apt_get update || fail 'Reading the list of packages failed.'
  apt_get install gnupg || fail 'Installing gnupg failed.'
fi`,
          ),
        }
      : {}),
    apply: buildScript(
      "runner-sops.apply",
      all,
      `set +x
umask 077
${shared.helpers}
no_links "$RUNNERS_DIR" "$DIR" "$SOPS_DIR" ${links}
${FOLDER}
${state}
${apply}`,
    ),
    verify: buildScript(
      "runner-sops.verify",
      all,
      `${shared.helpers}\n${state}\ncheck_state || fail "The runner's key is not there as planned."`,
    ),
    ...(given === undefined ? {} : { secrets: { names: ["runnerKey"], required: true } }),
    asDeploy: true,
    doing,
    timeoutMs: (kind === "gpg" ? 5 : 2) * MINUTE,
  };
}
