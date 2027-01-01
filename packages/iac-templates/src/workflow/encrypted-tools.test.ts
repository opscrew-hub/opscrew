// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in workflow tests.
// Feature 127: the deploy's script for a file of each tool (T12704, FR-12704, FR-12705, SC-12703).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerKeyPaths } from "@opscrew/connector-ssh-host";
import {
  ENCRYPTION_TOOLS,
  type EncryptionTool,
  generateAgeIdentity,
  isSharedKeyTool,
} from "@opscrew/core";
import {
  ageEncrypt,
  dotenvxKeyPair,
  fakeSecret,
  gitCryptKey,
  openPgpMessage,
  sealDotenvx,
  sealGitCrypt,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import { CICD_HOSTS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderEncryptedReader } from "../runtime/encrypted-reader";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import {
  decryptEncryptedEnvLines,
  encryptedReaderPath,
  runnerKeyPath,
  runnerSopsDir,
} from "./encrypted-env";
import { renderWorkflowFiles } from "./index";
import { workflowStepPaths } from "./long-runs";
import { DEPLOY_SECRETS } from "./shared";

const FILE = ".env.production";
const TOOLS = Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[];
const HOSTS = ["github-actions", "gitlab-ci", "forgejo-actions", "gitea-actions"] as const;

function runnerPlan(
  encryptedEnvFile?: string,
  provider: DeployPlan["cicd"]["provider"] = "github-actions",
): DeployPlan {
  const base = testPlan();
  const { registry, workflowPath } = CICD_HOSTS[provider];
  return DeployPlanSchema.parse({
    ...base,
    cicd: { ...base.cicd, provider, registry, workflowPath: workflowPath([]) },
    environment: {
      ...base.environment,
      runner: "server",
      ...(encryptedEnvFile === undefined ? {} : { encryptedEnvFile }),
    },
  });
}

describe("where the runner's keys are (T12704)", () => {
  it("is where the host plan puts them", () => {
    const paths = runnerKeyPaths("shop");
    for (const tool of TOOLS) {
      const { opensWith } = ENCRYPTION_TOOLS[tool];
      const expected = isSharedKeyTool(tool)
        ? paths.given(tool)
        : opensWith === "gpg"
          ? paths.gpgHome
          : paths.ageKey;
      expect(runnerKeyPath(tool, runnerSopsDir("shop")), tool).toBe(expected);
    }
  });
});

describe("the reader in the repository (T12704, SC-12706)", () => {
  it.each(HOSTS)(
    "is there for a plan with an encrypted file, and its steps start it (%s)",
    (host) => {
      const plan = runnerPlan(FILE, host);
      const files = renderWorkflowFiles(plan, testContext());
      const path = encryptedReaderPath(plan);
      expect(path).toBe("opscrew/deploy-steps/read-encrypted.mjs");
      const reader = files.filter((file) => file.path === path);
      expect(reader.map(({ content }) => content)).toEqual([renderEncryptedReader()]);
      const scripts = files.filter((file) => file.path !== path);
      expect(scripts.some(({ content }) => content.includes(`source=$PWD/${path},`))).toBe(true);
      // What promote, rollback and the check after a merge compare with the branch.
      expect(workflowStepPaths(plan, files[0].content)).toContain(path);
    },
  );

  it.each(HOSTS)("is not there without one (%s)", (host) => {
    const plan = runnerPlan(undefined, host);
    for (const { path, content } of renderWorkflowFiles(plan, testContext())) {
      expect(path).not.toContain("read-encrypted");
      expect(content).not.toContain("read-encrypted");
      expect(content).not.toContain("_opscrew_read");
    }
  });

  it("starts a deploy when it changes, as the encrypted file does", () => {
    const [workflow] = renderWorkflowFiles(runnerPlan(FILE), testContext());
    expect(workflow.content).toContain(`- "${FILE}"`);
    expect(workflow.content).toMatch(/- "opscrew\/deploy-steps\/(?:\*\*|read-encrypted\.mjs)"/);
  });
});

/** Runs the program of the command in this Node, as Docker does in the pinned image. */
const DOCKER = [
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
const GPG = [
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

const secret = (name: string) => fakeSecret("generic-password", name);

interface Sealed {
  file: string;
  content: Buffer;
  /** Puts the key that opens it on the runner. */
  addKey: (sops: string, work: string) => void;
}

/** `text` encrypted with `tool` and a new key; `name` tells two keys apart. */
async function seal(tool: EncryptionTool, text: string, name = "1"): Promise<Sealed> {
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

const posix = (path: string) => path.replaceAll("\\", "/");

describe.skipIf(!shWorks())("the deploy's script for each tool (T12704)", () => {
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  /** A runner with a checkout that has the reader, and what a deploy of `sealed` does there. */
  function runner(file: string) {
    const work = mkdtempSync(join(tmpdir(), "opscrew-enc-tools-"));
    folders.push(work);
    const repo = join(work, "repo");
    const sops = join(work, "sops");
    mkdirSync(sops, { recursive: true });
    const plan = runnerPlan(file);
    write(join(repo, encryptedReaderPath(plan)), renderEncryptedReader());
    fakeBin(work, { docker: DOCKER, gpg: GPG, gpgconf: "#!/bin/sh\nexit 0" });
    const script = [
      "set -euo pipefail",
      `cd '${posix(repo)}'`,
      ...decryptEncryptedEnvLines(plan, {
        baseVar: DEPLOY_SECRETS.appEnv,
        rollback: { kind: "tag" },
        sopsDir: posix(sops),
      }),
      "printf '%s\\n' \"$OPSCREW_APP_ENV\" > ../app.env",
    ];
    const deploy = (env: Record<string, string> = {}) => {
      rmSync(join(work, "app.env"), { force: true });
      const base = { WORK: work, MODE: "deploy", OPSCREW_APP_ENV: "DATABASE_URL=postgres://db" };
      const { status, output } = runSh(script, [], { ...base, ...env }, "bash");
      const app = join(work, "app.env");
      return {
        status,
        output,
        /** The job's log: the runner takes the lines that name what to hide out of it. */
        log: output
          .split(/\r?\n/)
          .filter((line) => !line.startsWith("::add-mask::"))
          .join("\n"),
        app: existsSync(app) ? readFileSync(app, "utf8") : undefined,
      };
    };
    return { work, repo, sops, deploy };
  }

  const added = TOOLS.filter((tool) => ENCRYPTION_TOOLS[tool].opensWith !== "sops");

  it.each(added)("gives the app the values of a file of %s, and prints none", async (tool) => {
    const [token, note] = [secret(`${tool}-token`), `${secret(`${tool}-note`)} # $HOME "all" \\n`];
    const sealed = await seal(tool, `API_TOKEN=${token}\nEMPTY=\n`);
    const quoted = await seal(tool, `NOTE=${tool === "dotenvx" ? token : `'${note}'`}\n`, "2");
    const made = runner(sealed.file);
    sealed.addKey(made.sops, made.work);
    write(join(made.repo, sealed.file), sealed.content);
    const first = made.deploy();
    expect(first.status, first.log).toBe(0);
    expect(first.app).toBe(`DATABASE_URL=postgres://db\nAPI_TOKEN=${token}\nEMPTY=\n`);
    expect(first.output).toContain(`::add-mask::${token}`);
    expect(first.log).not.toContain(token);

    quoted.addKey(made.sops, made.work);
    write(join(made.repo, sealed.file), quoted.content);
    const second = made.deploy();
    expect(second.status, second.log).toBe(0);
    if (tool !== "dotenvx") expect(second.app).toContain(`NOTE='${note}'\n`);
    expect(second.log).not.toContain(token);
  });

  it.each(added)(
    "stops before anything changes without the key of %s, or with another",
    async (tool) => {
      const token = secret(`${tool}-stops`);
      const sealed = await seal(tool, `API_TOKEN=${token}\n`);
      const other = await seal(tool, "OTHER=1\n", "0");
      const made = runner(sealed.file);
      write(join(made.repo, sealed.file), sealed.content);
      const shared = ENCRYPTION_TOOLS[tool].key === "shared";
      const fix = shared
        ? "OPSCREW_APP_ENV_KEY_FILE to the path of its key file, and run `opscrew provision` again: it checks that the key opens"
        : ENCRYPTION_TOOLS[tool].addKey(sealed.file);

      const missing = made.deploy();
      expect(missing.status).toBe(1);
      expect(missing.app).toBeUndefined();
      expect(missing.log).toMatch(/The runner has no .*, so nothing changed\./);
      expect(missing.log).toContain(fix);

      other.addKey(made.sops, made.work);
      const wrong = made.deploy();
      expect(wrong.status).toBe(1);
      expect(wrong.app).toBeUndefined();
      expect(wrong.log).toMatch(/The runner's .* doesn't open .*, so nothing changed\./);
      expect(wrong.log).toContain(fix);
      expect(wrong.output).not.toContain(token);
    },
  );

  it("rolls back to a file that another tool and an earlier key encrypted", async () => {
    const [old, now] = [secret("old"), secret("now")];
    const before = await seal("git-crypt", `API_TOKEN=${old}\n`);
    const rotated = await seal("git-crypt", `API_TOKEN=${old}-2\n`, "2");
    const after = await seal("dotenvx", `API_TOKEN=${now}\n`);
    const made = runner(FILE);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
        cwd: made.repo,
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    const commits: string[] = [];
    for (const sealed of [before, rotated, after]) {
      sealed.addKey(made.sops, made.work);
      write(join(made.repo, FILE), sealed.content);
      git("add", FILE);
      git("commit", "-q", "-m", "values");
      commits.push(git("rev-parse", "HEAD"));
    }
    expect(made.deploy().app).toContain(`API_TOKEN=${now}\n`);
    const back = (commit = "") =>
      made.deploy({ MODE: "rollback", TAG: `ghcr.io/acme/shop:${commit}` });
    expect(back(commits[0]).app).toContain(`API_TOKEN=${old}\n`);
    expect(back(commits[1]).app).toContain(`API_TOKEN=${old}-2\n`);

    rmSync(join(made.sops, "keys", "git-crypt", "1.key"));
    const gone = back(commits[0]);
    expect(gone.status).toBe(1);
    expect(gone.app).toBeUndefined();
    expect(gone.log).toContain("put its code back in a new commit");
  });

  it("opens a file of SOPS without a container", async () => {
    const made = runner(FILE);
    const token = secret("sops");
    write(join(made.repo, FILE), sopsDotenv({ API_TOKEN: sopsValue("a") }));
    write(join(made.sops, "age.key"), "key\n");
    fakeBin(made.sops, { sops: `#!/bin/sh\ncat > /dev/null\necho 'API_TOKEN=${token}'` });
    execFileSync("sh", [
      "-c",
      'cp "$1/bin/sops" "$1/sops" && chmod 755 "$1/sops"',
      "sh",
      posix(made.sops),
    ]);
    const done = made.deploy({ NO_DOCKER: "1" });
    expect(done.status, done.log).toBe(0);
    expect(done.app).toContain(`API_TOKEN=${token}\n`);
    expect(existsSync(join(made.work, "reader.log"))).toBe(false);
  });

  it("says why it stopped: a plain file, a file that isn't dotenv, and no Docker", async () => {
    const token = secret("plain");
    const made = runner(FILE);
    writeFileSync(join(made.repo, FILE), `API_TOKEN=${token}\n`);
    const plain = made.deploy();
    expect(plain.status).toBe(1);
    expect(plain.output).toContain(`${FILE} isn't encrypted with a tool OpsCrew can open`);
    expect(plain.output).not.toContain(token);

    const sealed = await seal("age", `${token}\n`);
    sealed.addKey(made.sops, made.work);
    write(join(made.repo, FILE), sealed.content);
    const other = made.deploy();
    expect(other.status).toBe(1);
    expect(other.output).toContain("line 1 isn't a variable or a comment");
    expect(other.output).toContain(`OpsCrew can't use ${FILE}, so nothing changed.`);
    expect(other.output).not.toContain(token);

    const down = made.deploy({ NO_DOCKER: "1" });
    expect(down.status).toBe(1);
    expect(down.output).toContain("reader of encrypted files didn't start in Docker");
    expect(down.app).toBeUndefined();
  });
});
