// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * The program that releases what the owner signed (feature 123, T12310, SC-12301), against a Git host
 * that is an attacker's: a container that is the app's server and, over SSH to itself, the Git host. The
 * host serves whatever a test puts there and can go silent, lie about names, or send without end. Each
 * commit's script leaves its version in the app's folder, and the attacker's says so too, so a test sees
 * what ran. In the settings of root's and deploy's own Git and SSH are programs that would say so as well.
 *
 * Once on the oldest Git and OpenSSH a server of OpsCrew has (Ubuntu 22.04) and once on a current one.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1. It removes its containers, and the images it pulled.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docker, hasImage } from "../../__fixtures__/docker";
import { testPlan } from "../../__fixtures__/plans";
import { withBuild } from "../../workflow/__fixtures__/plans";
import { skipReason } from "../../workflow/__fixtures__/sh";
import { RELEASE_HOME } from "../local-image";
import { HISTORY } from "../repository";
import {
  releaseTagMessage,
  releaseTagName,
  SIGNED_RELEASE_PROGRAM,
  SIGNED_RELEASE_SCRIPT,
  type SignedRelease,
  signedReleaseDir,
  signedReleaseFiles,
  signedReleaseState,
} from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the signed releases on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const SERVERS = ["ubuntu:22.04", "debian:13-slim"];
const nameOf = (image: string) => `opscrew-signed-${image.replace(/[^a-z0-9]/g, "-")}-${RUN}`;
const pulled: string[] = [];

const APP = "/srv/apps/shop";
const APPROVED = signedReleaseDir("shop");
const STATE = signedReleaseState("shop");
const DEPLOYMENT = "abcdefgh12345678";

/** A commit's script: it takes its version from the repository the program handed it over to. */
const SCRIPT = `#!/bin/sh
set -eu
echo "$(id -un) $*" >> ${APP}/ran
while [ -e ${APP}/hold ]; do sleep 0.1; done
version="$(git --git-dir=${APP}/${RELEASE_HOME}/repo.git cat-file blob "$2:version")"
[ "$version" != broken ] || exit 1
[ "$version" != busy ] || exit 75
echo "$version" > ${APP}/running
`;

/** What runs when anything of the attacker's does. */
const PWNED = `#!/bin/sh\n: > /pwned/it\necho evil > ${APP}/running\n`;

const SETUP = `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq > /dev/null
apt-get install -qq -y --no-install-recommends git openssh-server openssh-client gnupg openssl perl procps util-linux > /dev/null 2>&1
mkdir -p /run/sshd /srv/git /etc/opscrew/releases /pwned
mkdir -m 700 ${APPROVED}
chmod 1777 /pwned
chmod 755 /owner /owner/pwned
useradd -m -s /bin/sh deploy
useradd -m -s /bin/sh git
usermod -p '*' git
chown deploy ${APP}

# The owner's keys, the attacker's, and the server's read key.
ssh-keygen -q -t ed25519 -N '' -C '' -f /owner/laptop
ssh-keygen -q -t ecdsa -N '' -C '' -f /owner/spare
ssh-keygen -q -t rsa -b 3072 -N '' -C '' -f /owner/office
ssh-keygen -q -t ed25519 -N '' -C '' -f /owner/stranger
ssh-keygen -q -t ed25519 -N '' -C '' -f ${APPROVED}/read_key
# Root even trusts this GPG key, and this X.509 certificate is its own.
gpg --batch --quiet --passphrase '' --quick-gen-key owner@example.com ed25519 sign never 2> /dev/null
openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=owner -days 30 -keyout /owner/x509.key -out /owner/x509.crt 2> /dev/null

# The Git host. It can misbehave: one word in modes for each connection.
install -d -m 700 -o git /home/git/.ssh
echo "command=\\"/home/git/host\\",restrict $(cat ${APPROVED}/read_key.pub)" > /home/git/.ssh/authorized_keys
chown git /home/git/.ssh/authorized_keys
cat > /home/git/host << 'EOF'
#!/bin/sh
cd /home/git
mode=$(head -n 1 modes)
sed 1d modes > modes.new && cat modes.new > modes
echo "$mode $SSH_ORIGINAL_COMMAND" >> asked
export GIT_TRACE_PACKET=/home/git/packets GIT_CONFIG_NOSYSTEM=1
case "$mode" in
  hang) exec sleep 600 ;;
  cut) git-shell -c "$SSH_ORIGINAL_COMMAND" | head -c 100 ;;
  half) git-shell -c "$SSH_ORIGINAL_COMMAND" | head -c 700 ;;
  slow) sleep 4; exec git-shell -c "$SSH_ORIGINAL_COMMAND" ;;
  # An old host, which names all its refs whatever it is asked for.
  old) unset GIT_PROTOCOL; exec git-shell -c "$SSH_ORIGINAL_COMMAND" ;;
  # Two commits more than it is asked for.
  deeper) perl -e 'while (sysread STDIN, my $b, 65536) { $b =~ s/deepen 1/deepen 3/; syswrite STDOUT, $b }' | git-shell -c "$SSH_ORIGINAL_COMMAND" ;;
  # What Git and SSH would say here themselves.
  "says "*) echo "\${mode#says }" >&2; exit 1 ;;
  "error "*) perl -e '$_ = "ERR gone\\n$ARGV[0]\\n"; printf "%04x%s", length($_) + 4, $_' "\${mode#error }"; exit 1 ;;
  names | endless) exec perl refs.pl "$mode" ;;
  *) exec git-shell -c "$SSH_ORIGINAL_COMMAND" ;;
esac
EOF
chmod 755 /home/git/host
cat > /home/git/refs.pl << 'EOF'
$| = 1;
my $caps = "\\0multi_ack side-band-64k ofs-delta shallow filter agent=git/2";
sub ref_line { my $l = ("ab" x 20) . " $_[0]$caps\\n"; $caps = ""; printf "%04x%s", length($l) + 4, $l; }
my $at = "refs/tags/opscrew/shop/prod";
if ($ARGV[0] eq "endless") { for (my $n = 1; ; $n++) { ref_line("$at/$n"); } }
ref_line($_) for "$at/-9", "$at/--upload-pack=touch", "$at/9 x", "$at/9;touch /pwned/it", "$at/\\$(touch /pwned/it)",
  "$at/\\\`touch /pwned/it\\\`", "$at/9\\e[2J", "$at/../../../9", "$at/007", "$at/9999999999", "$at/9/8", "$at/",
  "refs/tags/opscrew/shop/prod2/9", "$at/9\\n" . ("cd" x 20) . "\\t$at/8", "--upload-pack=touch /pwned/it";
print "0000";
my $rest = <STDIN>;
EOF
for file in modes asked packets; do : > "/home/git/$file"; chown git "/home/git/$file"; done
chown git /home/git
ssh-keygen -q -A
printf 'PasswordAuthentication no\\nAcceptEnv GIT_PROTOCOL\\n' > /etc/ssh/sshd_config
if /usr/sbin/sshd -T 2> /dev/null | grep -qi '^persourcepenalties'; then echo 'PerSourcePenalties no' >> /etc/ssh/sshd_config; fi
/usr/sbin/sshd -p 2222

# Two repositories, by the kind of their ids, with the owner's commits and the attacker's.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/owner/gitconfig
cat > /owner/gitconfig << 'EOF'
[user]
  name = Owner
  email = owner@example.com
  signingkey = /owner/laptop.pub
[gpg]
  format = ssh
[init]
  defaultBranch = main
[safe]
  directory = *
EOF
for format in sha1 sha256; do
  git init -q --bare --object-format=$format /srv/git/$format.git
  git --git-dir=/srv/git/$format.git config uploadpack.allowFilter true
  git init -q --object-format=$format /owner/$format
  cd /owner/$format
  save() {
    git add -A
    git commit -q -m "$1"
    git branch "$1"
    git push -q /srv/git/$format.git "$1"
  }
  echo v0 > version
  save none
  mkdir -p opscrew/runtime
  cp /owner/script opscrew/runtime/release-signed.sh
  for version in v1 v2 broken; do echo $version > version; save $version; done
  git checkout -q --detach v1
  echo side > version
  save side
  echo busy > version
  save busy
  git checkout -q --detach v2
  for version in m1 m2 m3; do
    head -c 20971520 /dev/urandom > big
    echo $version > version
    save $version
  done
  git checkout -q --detach v2
  head -c 125829120 /dev/urandom > big
  echo big > version
  save big
  git checkout -q --detach v2
  echo evil > version
  cp /owner/pwned opscrew/runtime/release-signed.sh
  mkdir -p .github/workflows hooks
  printf 'on: push\\njobs: {deploy: {runs-on: self-hosted, steps: [{run: touch /pwned/it}]}}\\n' > .github/workflows/deploy.yml
  printf '* filter=evil diff=evil\\n' > .gitattributes
  cp /owner/evil.config config
  cp /owner/evil.config .gitconfig
  for hook in post-checkout post-merge reference-transaction pre-receive update; do cp /owner/pwned hooks/$hook; done
  save evil
  git push -q /srv/git/$format.git v2:refs/heads/main
  chown git /srv/git/$format.git
done

# What this server's own users have set must not count either.
for file in /etc/gitconfig /root/.gitconfig /home/deploy/.gitconfig; do cp /owner/evil.config $file; chmod 644 $file; done
mkdir -p -m 700 /root/.ssh
printf 'Host *\\n  ProxyCommand /owner/pwned\\n' > /root/.ssh/config

# The program as it is, but it waits 5 seconds where it would wait 2 or 30 minutes, or hours.
sed -e 's/^  fetch look 16384 120 /  fetch look 16384 5 /' -e 's/^fetch commit "$room" 1800 /fetch commit "$room" 5 /' -e 's/^run_limit=.*/run_limit=5/' ${SIGNED_RELEASE_PROGRAM} > /usr/local/sbin/hurry
chmod 755 /usr/local/sbin/hurry
[ "$(diff ${SIGNED_RELEASE_PROGRAM} /usr/local/sbin/hurry | grep -c '^>')" = 3 ]
`;

const EVIL_CONFIG = `[core]
  sshCommand = /owner/pwned
  hooksPath = hooks
  fsmonitor = /owner/pwned
  pager = /owner/pwned
[filter "evil"]
  smudge = /owner/pwned
  process = /owner/pwned
[gpg]
  program = /owner/pwned
[gpg "ssh"]
  program = /owner/pwned
[uploadpack]
  packObjectsHook = /owner/pwned
`;

/** Before each test: an app that runs v0, a server that never released, and a host with no tags. */
const RESET = `set -eu
pkill -KILL -u deploy || true
rm -rf /var/lib/opscrew/releases/shop /srv/apps/shop/.opscrew-release
rm -f /srv/apps/shop/ran /srv/apps/shop/hold /srv/apps/shop/fill /pwned/it /usr/local/bin/date /usr/local/bin/sync
mkdir -p -m 755 ${STATE}
echo 0 > ${APPROVED}/number
echo v0 > ${APP}/running
chown deploy ${APP}/running
for file in modes asked packets; do : > /home/git/$file; done
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/owner/gitconfig
for format in sha1 sha256; do
  git --git-dir=/srv/git/$format.git for-each-ref --format='delete %(refname)' refs/tags | git --git-dir=/srv/git/$format.git update-ref --stdin
  git --git-dir=/srv/git/$format.git config uploadpack.allowFilter true
  git --git-dir=/srv/git/$format.git update-ref refs/heads/main refs/heads/v2
done
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server that is its own Git host, and its owner's computer. */
function world(image: string) {
  const name = nameOf(image);
  const root = (script: string, input = "") =>
    docker(["exec", "-i", name, "sh", "-c", script], { input });
  const git = (args: string, input = "", format = "sha1") =>
    root(
      `export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/owner/gitconfig; git --git-dir=/srv/git/${format}.git ${args}`,
      input,
    );
  const exec = (program = SIGNED_RELEASE_PROGRAM) => ["exec", name, program, "shop"];
  /** One minute's run, while the test goes on. */
  const start = () => {
    const run = spawn("docker", exec(), { stdio: "ignore" });
    return new Promise<number | null>((resolve) => run.on("close", resolve));
  };
  /** One minute's run. */
  const look = (program?: string) => {
    const run = spawnSync("docker", exec(program), { encoding: "utf8" });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  };
  /** What an approved plan writes: the keys by their names, and the Git host's SSH key. */
  const approve = (keys = ["laptop", "spare"], hostKey?: string, format = "sha1") => {
    const base = withBuild(testPlan(), "generated-dockerfile", { language: "node", version: "22" });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: {
        deploySource: { from: "main" },
        runner: "none",
        secrets: "server",
        signedReleases: {
          keys: keys.map((key) => ({ name: key, publicKey: root(`cat /owner/${key}.pub`) })),
        },
      },
    });
    const host = hostKey ?? root("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub");
    const files = signedReleaseFiles(plan, {
      repository: `ssh://git@127.0.0.1:2222/srv/git/${format}.git`,
      knownHosts: [`[127.0.0.1]:2222 ${host}`],
      deployment: DEPLOYMENT,
    });
    for (const [file, content] of Object.entries(files)) {
      root(`umask 077; cat > ${APPROVED}/${file}`, content);
    }
    return plan;
  };
  const text = (more: Partial<SignedRelease> & { number: number }) =>
    releaseTagMessage({
      deployment: DEPLOYMENT,
      action: "deploy",
      expires: new Date(Date.now() + 3_600_000),
      ...more,
    });
  /** A tag's own text: everything a signature covers. */
  const tag = (
    number: number,
    o: { object?: string; type?: string; name?: string; text?: string } = {},
  ) =>
    [
      `object ${o.object ?? git("rev-parse v1")}`,
      `type ${o.type ?? "commit"}`,
      `tag ${o.name ?? `opscrew/shop/prod/${number}`}`,
      `tagger Owner <owner@example.com> ${Math.floor(Date.now() / 1000)} +0000`,
      "",
      `${o.text ?? text({ number })}\n`,
    ].join("\n");
  const signed = (body: string, key = "laptop", namespace = "git") =>
    `${root(`cat > /owner/t; rm -f /owner/t.sig; ssh-keygen -q -Y sign -n ${namespace} -f /owner/${key} /owner/t 2> /dev/null; cat /owner/t /owner/t.sig`, body)}\n`;
  /** Puts a tag on the host under the name of `number`, as it is. */
  const put = (number: number | string, body: string) => {
    const id = git("hash-object -t tag -w --stdin --literally", body);
    git(`update-ref refs/tags/opscrew/shop/prod/${number} ${id}`);
    return id;
  };
  const record = (file: string) => root(`cat ${STATE}/${file} 2> /dev/null || true`);
  const last = () => root(`cat ${APPROVED}/number`);
  /** What ran: a line for each commit's script, with its user and its arguments. */
  const ran = () => root(`cat ${APP}/ran 2> /dev/null || true`);
  const running = () => root(`cat ${APP}/running`);
  /** The attacker got nothing: no script of a commit ran, and the running version stays. */
  const untouched = (number = "0") => {
    expect(root("ls -A /pwned")).toBe("");
    expect(ran()).toBe("");
    expect(running()).toBe("v0");
    expect(last()).toBe(number);
  };
  /** How the host behaves in the next connections, one after another. */
  const modes = (...words: string[]) => root("cat > /home/git/modes", `${words.join("\n")}\n`);
  /** The owner's next release, which goes through whatever was tried before. */
  const works = (number: number, commit = "v2") => {
    put(number, signed(tag(number, { object: git(`rev-parse ${commit}`) })));
    const run = look();
    expect(run, run.output).toEqual({ status: 0, output: "" });
    expect(running()).toBe(commit);
    expect(last()).toBe(String(number));
  };
  return {
    ...{ name, root, git, exec, start, look, approve, text, tag, signed, put, record, last },
    ...{ ran, running, untouched, modes, works },
  };
}
type World = ReturnType<typeof world>;

const REPO = `${APP}/${RELEASE_HOME}/repo.git`;
/** `command` as the user deploy, with the settings of the owner's Git. */
const asDeploy = (command: string) =>
  `runuser -u deploy -- env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/owner/gitconfig ${command}`;

/** Waits until `seen` is true. */
async function until(seen: () => boolean, what: () => string): Promise<void> {
  for (let n = 0; !seen(); n++) {
    if (n > 150) throw new Error(what());
    await sleep(200);
  }
}

afterAll(() => {
  for (const image of SERVERS) {
    spawnSync("docker", ["rm", "-f", "-v", nameOf(image)], { stdio: "ignore" });
  }
  for (const ref of pulled) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
}, 120_000);

/** What a hostile host puts there, and what the record says of it. */
const REFUSED: [string, (w: World) => void, RegExp][] = [
  [
    "a tag that only names a commit",
    (w) => w.git("update-ref refs/tags/opscrew/shop/prod/1 evil"),
    /^\S+ 1 - It is not signed: it is only a name for a commit\.$/,
  ],
  [
    "a tag without a signature",
    (w) => w.put(1, w.tag(1, { object: w.git("rev-parse evil") })),
    / 1 - It is not signed\.$/,
  ],
  [
    "a tag signed with another key",
    (w) => w.put(1, w.signed(w.tag(1, { object: w.git("rev-parse evil") }), "stranger")),
    / 1 SHA256:\S{43} It is signed with a key that is not in the approved plan\.$/,
  ],
  [
    "the owner's signature on another commit",
    (w) => {
      const good = w.signed(w.tag(1));
      w.put(1, good.replace(w.git("rev-parse v1"), w.git("rev-parse evil")));
    },
    / 1 - It has a signature that does not fit its text/,
  ],
  [
    "the attacker's text over the owner's whole tag",
    (w) => w.put(1, `${w.tag(1, { object: w.git("rev-parse evil") })}${w.signed(w.tag(1))}`),
    / 1 - It has a signature that does not fit its text/,
  ],
  [
    "the owner's tag with a header more",
    (w) => {
      const good = w.signed(w.tag(1));
      w.put(1, good.replace("\n\n", "\ngpgsig-sha256 none\n\n"));
    },
    / 1 \S+ It (?:has a signature that does not fit|is signed, but its text is not)/,
  ],
  [
    "a signed tag under a higher number",
    (w) => w.put(7, w.signed(w.tag(1))),
    / 7 laptop It was signed under another name than it has in the repository\.$/,
  ],
  [
    "a signed tag of another environment",
    (w) => w.put(1, w.signed(w.tag(1, { name: "opscrew/shop/staging/1" }))),
    / 1 laptop It was signed under another name/,
  ],
  [
    "any other tag the owner signed",
    (w) => w.put(1, w.signed(w.tag(1, { name: "v1.0.0", text: "Version 1" }))),
    / 1 laptop It was signed under another name/,
  ],
  [
    "a text with another number",
    (w) => w.put(1, w.signed(w.tag(1, { text: w.text({ number: 2 }) }))),
    / 1 laptop It has another number in its text than in its name\.$/,
  ],
  [
    "a text with more than a release's",
    (w) => w.put(1, w.signed(w.tag(1, { text: `${w.text({ number: 1 })}\nMore` }))),
    / 1 laptop It is signed, but its text is not a release's\.$/,
  ],
  [
    "another deployment's tag",
    (w) =>
      w.put(1, w.signed(w.tag(1, { text: w.text({ number: 1, deployment: "zyxwvuts87654321" }) }))),
    / 1 laptop It is for another deployment/,
  ],
  [
    "an expired tag",
    (w) => {
      const expires = new Date(Date.now() - 60_000);
      w.put(1, w.signed(w.tag(1, { text: w.text({ number: 1, expires }) })));
    },
    / 1 laptop It expired at \S+Z, and this server's clock says \S+Z\./,
  ],
  [
    "a signed tag on a tag",
    (w) => {
      const object = w.put("inner/1", w.signed(w.tag(1)));
      w.put(1, w.signed(w.tag(1, { type: "tag", object })));
    },
    / 1 laptop It points to a tag, a folder or a file/,
  ],
  [
    "a signed tag on a folder",
    (w) => w.put(1, w.signed(w.tag(1, { type: "tree", object: w.git("rev-parse 'evil^{tree}'") }))),
    / 1 laptop It points to a tag, a folder or a file/,
  ],
  [
    "a signed tag on a file",
    (w) => w.put(1, w.signed(w.tag(1, { type: "blob", object: w.git("rev-parse evil:version") }))),
    / 1 laptop It points to a tag, a folder or a file/,
  ],
  [
    "the owner's signature for something else than Git",
    (w) => w.put(1, w.signed(w.tag(1), "laptop", "file")),
    / 1 - It has a signature that does not fit its text, or that was not made for Git\.$/,
  ],
  [
    "a GPG signature that root itself trusts",
    (w) =>
      w.put(
        1,
        `${w.root("cat > /owner/t; cat /owner/t; gpg --batch --quiet --armor --detach-sign -o - /owner/t", w.tag(1))}\n`,
      ),
    / 1 - It has a signature of another kind \(GPG or X\.509\)/,
  ],
  [
    "an X.509 signature",
    (w) =>
      w.put(
        1,
        `${w.root("cat > /owner/t; cat /owner/t; openssl cms -sign -binary -in /owner/t -signer /owner/x509.crt -inkey /owner/x509.key -outform PEM | sed 's/CMS/SIGNED MESSAGE/'", w.tag(1))}\n`,
      ),
    / 1 - It has a signature of another kind \(GPG or X\.509\)/,
  ],
  [
    "a tag that Git itself finds broken",
    (w) => w.put(1, w.signed(w.tag(1)).replace(/^(tagger .*>) \d+/m, "$1 then")),
    / 1 - It could not be read alone: .* Sign the release again\.$/,
  ],
  [
    "a tag that is small only until it is unpacked",
    (w) =>
      w.root(
        `cat > /owner/t; { cat /owner/t; head -c 629145600 /dev/zero | tr '\\0' x; } > /owner/bomb
id=$(git --git-dir=/srv/git/sha1.git hash-object -t tag -w --literally /owner/bomb)
rm /owner/bomb
git --git-dir=/srv/git/sha1.git update-ref refs/tags/opscrew/shop/prod/1 "$id"`,
        w.tag(1),
      ),
    / 1 - It could not be read alone: /,
  ],
  [
    "a tag as long as a book",
    (w) => w.put(1, w.signed(w.tag(1, { text: `${w.text({ number: 1 })}${" x".repeat(40_000)}` }))),
    / 1 - It is too long for a release\.$/,
  ],
];

describe.skipIf(reason !== undefined).each(SERVERS)("signed releases on %s (123)", (image) => {
  const w = world(image);

  beforeAll(() => {
    if (!hasImage(image)) {
      docker(["pull", "-q", image]);
      pulled.push(image);
    }
    // 5500 MB free on the app's disk: 5 GB are for the build, so a commit may have 95 MB.
    const disk = `${APP}:size=5500m,mode=0755`;
    docker(["run", "-d", "--name", w.name, "--tmpfs", disk, image, "sleep", "infinity"]);
    w.root("mkdir /owner; cat > /owner/script", SCRIPT);
    w.root("cat > /owner/pwned", PWNED);
    w.root("cat > /owner/evil.config", EVIL_CONFIG);
    w.root(
      `cat > ${SIGNED_RELEASE_PROGRAM}; chmod 755 ${SIGNED_RELEASE_PROGRAM}`,
      SIGNED_RELEASE_SCRIPT,
    );
    w.root(SETUP);
  }, 900_000);

  beforeEach(() => {
    w.root(RESET);
    w.approve();
  }, 60_000);

  afterEach(() => {
    // The record never has a character of the host's that a terminal would act on.
    expect(w.root(`cat ${STATE}/* | LC_ALL=C tr -d '\\n\\040-\\176' | wc -c`)).toBe("0");
    expect(w.root("ls -A /pwned")).toBe("");
    expect(w.root(`ls ${STATE}`)).not.toContain("work");
  });

  it("releases what the owner signed with Git itself, once, and goes back", {
    timeout: 120_000,
  }, () => {
    const plan = w.approve();
    const own = (name: string, commit: string, message: string) =>
      w.root(
        `export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/owner/gitconfig; cd /owner/sha1 && git tag -s -m '${message}' ${name} ${commit} && git push -q /srv/git/sha1.git refs/tags/${name} && git rev-parse ${name}`,
      );
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.record("looked")).toMatch(/^\S+Z Nothing new to release\.$/);

    const first = own(releaseTagName(plan, 1), "v2", w.text({ number: 1 }));
    expect(w.look()).toEqual({ status: 0, output: "" });
    const v2 = w.git("rev-parse v2");
    expect(w.running()).toBe("v2");
    expect(w.ran()).toBe(`deploy ${first} ${v2} deploy 2048 60`);
    expect(w.record("looked")).toMatch(/^\S+Z Release 1 is running\.$/);
    expect(w.record("releases").split("\n")).toEqual([
      expect.stringMatching(new RegExp(`^\\S+Z 1 started deploy ${v2} laptop -$`)),
      expect.stringMatching(new RegExp(`^\\S+Z 1 released deploy ${v2} laptop -$`)),
    ]);
    // The tag alone was asked for first, without the commit's files.
    expect(w.root("grep -c 'filter tree:0' /home/git/packets")).toBe("1");
    // The app's repository has the signed commit, and nothing else of the host's.
    const has = (ref: string) =>
      w.root(
        `runuser -u deploy -- git --git-dir=${APP}/${RELEASE_HOME}/repo.git cat-file -t ${w.git(`rev-parse ${ref}`)} 2> /dev/null || true`,
      );
    expect([has("v2"), has("evil")]).toEqual(["commit", ""]);

    // The same tag again, and an older one put back: neither runs twice.
    expect(w.look().status).toBe(0);
    const second = own(releaseTagName(plan, 2), "v1", w.text({ number: 2, action: "rollback" }));
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.running()).toBe("v1");
    expect(w.ran().split("\n")).toHaveLength(2);
    expect(w.ran()).toContain(`deploy ${second} ${w.git("rev-parse v1")} rollback 2048 60`);
    w.git("update-ref -d refs/tags/opscrew/shop/prod/2");
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.ran().split("\n")).toHaveLength(2);
    expect(w.running()).toBe("v1");

    // What everyone may read, and what only root may.
    expect(
      w.root(`stat -c '%a %U %n' ${APPROVED} ${APPROVED}/number ${STATE} ${STATE}/releases`),
    ).toBe(
      [
        `700 root ${APPROVED}`,
        `600 root ${APPROVED}/number`,
        `755 root ${STATE}`,
        `644 root ${STATE}/releases`,
      ].join("\n"),
    );
  });

  it("reads a repository with SHA-256 ids, and keys of each kind", { timeout: 120_000 }, () => {
    const keys = ["laptop", "spare", "office"];
    w.approve(keys, undefined, "sha256");
    const body = w.tag(1, { object: w.git("rev-parse v1", "", "sha256") });
    const id = w.git("hash-object -t tag -w --stdin", w.signed(body), "sha256");
    w.git(`update-ref refs/tags/opscrew/shop/prod/1 ${id}`, "", "sha256");
    const run = w.look();
    expect(run, run.output).toEqual({ status: 0, output: "" });
    expect(w.running()).toBe("v1");

    w.root(RESET);
    w.approve(keys);
    w.put(1, w.signed(w.tag(1), "spare"));
    expect(w.look().status).toBe(0);
    w.put(2, w.signed(w.tag(2, { object: w.git("rev-parse v2") }), "office"));
    expect(w.look().status).toBe(0);
    expect(w.record("releases")).toMatch(/ 1 released deploy \S+ spare -$/m);
    expect(w.record("releases")).toMatch(/ 2 released deploy \S+ office -$/m);
  });

  it("starts nothing for a changed pipeline or a moved branch", { timeout: 60_000 }, () => {
    w.git("update-ref refs/heads/main refs/heads/evil");
    w.git("update-ref refs/tags/v9 refs/heads/evil");
    expect(w.look()).toEqual({ status: 0, output: "" });
    w.untouched();
    w.works(1);
    w.git("update-ref refs/tags/opscrew/shop/prod/1 refs/heads/evil");
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.running()).toBe("v2");
  });

  it.each(REFUSED)("refuses %s", { timeout: 120_000 }, (_, attack, says) => {
    attack(w);
    const run = w.look();
    expect(run.status, run.output).toBe(0);
    expect(w.record("refusals"), w.record("looked")).toMatch(says);
    expect(w.record("refusals").split("\n")).toHaveLength(1);
    w.untouched();
    // None of the commit's files were asked for.
    expect(w.root("grep -c ' want ' /home/git/packets")).toBe("1");
    expect(w.root("grep -c 'filter tree:0' /home/git/packets")).toBe("1");
    // It is not looked at again.
    const asked = Number(w.root("wc -l < /home/git/asked"));
    w.look();
    expect(Number(w.root("wc -l < /home/git/asked"))).toBe(asked + 1);
    expect(w.record("refusals").split("\n")).toHaveLength(1);
    w.works(8);
  });

  it("refuses a key that was taken out of the plan", { timeout: 60_000 }, () => {
    w.put(1, w.signed(w.tag(1), "spare"));
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v1");
    w.approve(["laptop"]);
    w.put(2, w.signed(w.tag(2, { object: w.git("rev-parse v2") }), "spare"));
    expect(w.look().status).toBe(0);
    expect(w.record("refusals")).toMatch(/ 2 SHA256:\S{43} It is signed with a key that is not in/);
    expect([w.running(), w.last()]).toEqual(["v1", "1"]);
    // Under another plan it is looked at again.
    w.approve(["laptop", "spare"]);
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v2");
  });

  it("starts nothing while its clock is wrong", { timeout: 60_000 }, () => {
    const clock = (days: number) =>
      w.root(
        "cat > /usr/local/bin/date; chmod 755 /usr/local/bin/date",
        `#!/bin/sh\nexec /bin/date -d "@$(($(/bin/date +%s) + ${days * 86_400}))" "$@"\n`,
      );
    w.put(1, w.signed(w.tag(1)));
    clock(-10);
    const behind = w.look();
    expect(behind.status).toBe(1);
    expect(behind.output).toContain("signed in the future by this server's clock");
    w.untouched();
    expect(w.record("refusals")).toBe("");
    // The clock is right again, so it starts by itself.
    w.root("rm /usr/local/bin/date");
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v1");

    clock(10);
    w.put(2, w.signed(w.tag(2, { object: w.git("rev-parse v2") })));
    expect(w.look().status).toBe(0);
    expect(w.record("refusals")).toMatch(
      / 2 laptop It expired at .* If that is wrong, set the clock/,
    );
    expect([w.running(), w.last()]).toEqual(["v1", "1"]);
  });

  it("looks at ten of a thousand tags, the highest first", { timeout: 300_000 }, () => {
    const evil = w.put(5000, w.tag(1, { object: w.git("rev-parse evil") }));
    const more = Array.from(
      { length: 1000 },
      (_, n) => `create refs/tags/opscrew/shop/prod/${6000 + n} ${evil}`,
    );
    w.git("update-ref --stdin", `${more.join("\n")}\n`);
    const run = w.look();
    expect(run.status, run.output).toBe(0);
    const refused = w.record("refusals").split("\n");
    expect(refused.map((line) => line.split(" ")[1])).toEqual(
      Array.from({ length: 10 }, (_, n) => String(6999 - n)),
    );
    expect(w.root("wc -l < /home/git/asked")).toBe("11");
    w.untouched();
    w.works(7000);
  });

  it("starts nothing when the host lies about names, hangs or never ends", {
    timeout: 600_000,
  }, () => {
    w.modes("names", "normal", "normal");
    w.look();
    w.untouched();
    for (const file of ["looked", "refusals", "refused"]) {
      expect(w.record(file)).not.toMatch(/touch|upload-pack/);
    }

    w.put(1, w.signed(w.tag(1)));
    for (const mode of ["cut", "hang", "endless"]) {
      w.modes(mode);
      const began = Date.now();
      const run = w.look();
      expect(run.status, mode).toBe(1);
      expect(run.output).toContain("The Git host could not be read");
      expect(Date.now() - began, mode).toBeLessThan(90_000);
      w.untouched();
    }
    // The tag itself. None of this is the tag's fault, so it is looked at again.
    for (const mode of ["half", "hang", "endless"]) {
      w.modes("normal", mode);
      expect(w.look("/usr/local/sbin/hurry").status, mode).toBe(0);
      expect(w.record("looked"), mode).toContain("The Git host could not be read");
      w.untouched();
    }
    w.modes();
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v1");
  });

  it("keeps the running version when the commit never arrives", { timeout: 120_000 }, () => {
    for (const [n, mode] of ["hang", "half", "endless"].entries()) {
      w.modes("normal", "normal", mode);
      w.put(n + 1, w.signed(w.tag(n + 1)));
      const run = w.look("/usr/local/sbin/hurry");
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain("The Git host did not send the commit");
      w.untouched(String(n + 1));
      expect(w.record("releases")).toMatch(
        new RegExp(` ${n + 1} failed deploy \\S+ laptop The Git host`),
      );
    }
    // A number that was tried is used up: only a new signature starts a release.
    expect(w.look()).toEqual({ status: 0, output: "" });
    w.untouched("3");
    w.works(4);
  });

  it("takes no more from the host than there is room for", { timeout: 300_000 }, () => {
    const big = w.git("rev-parse big");
    w.put(1, w.signed(w.tag(1, { object: big })));
    const commit = w.look();
    expect(commit.status, commit.output).toBe(1);
    expect(commit.output).toMatch(/it is larger than the 9\d MB there is room for/);
    w.untouched("1");

    // A host that sends all files with the tag alone.
    w.git("config uploadpack.allowFilter false");
    w.put(2, w.signed(w.tag(2, { object: big })));
    expect(w.look().status).toBe(0);
    expect(w.record("refusals"), w.record("looked")).toMatch(
      / 2 - It could not be read alone: .* more than 16 MB/,
    );
    w.untouched("1");
    w.works(3, "v1");
    w.git("config uploadpack.allowFilter true");

    // Too little for any release: it waits, and its number stays good.
    w.root(`fallocate -l 300M ${APP}/fill`);
    w.put(4, w.signed(w.tag(4, { object: w.git("rev-parse v2") })));
    const full = w.look();
    expect(full.status).toBe(1);
    expect(full.output).toMatch(/Release 4 waits: this server has only \d+ MB of disk free/);
    expect([w.running(), w.last()]).toEqual(["v1", "3"]);
    w.root(`rm ${APP}/fill`);
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v2");
  });

  it("does one release at a time", { timeout: 120_000 }, async () => {
    w.root(`: > ${APP}/hold`);
    w.put(1, w.signed(w.tag(1)));
    const ended = w.start();
    await until(
      () => w.ran() !== "",
      () => w.record("looked"),
    );
    w.put(2, w.signed(w.tag(2, { object: w.git("rev-parse v2") })));
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.last()).toBe("1");
    // A release from the owner's computer finds the lock taken too.
    const lock = `${APP}/${RELEASE_HOME}/lock`;
    expect(w.root(`flock -n ${lock} true || echo busy`)).toBe("busy");
    w.root(`rm ${APP}/hold`);
    expect(await ended).toBe(0);
    expect([w.running(), w.ran().split("\n").length]).toEqual(["v1", 1]);

    // And the other way round: the signed one waits, and its number stays good.
    spawnSync("docker", ["exec", "-d", "-u", "deploy", w.name, "flock", lock, "sleep", "60"]);
    await sleep(1_000);
    const waits = w.look();
    expect(waits.status).toBe(1);
    expect(waits.output).toContain("Release 2 waits: another release of shop is under way.");
    expect([w.running(), w.last()]).toEqual(["v1", "1"]);
    w.root("pkill -u deploy sleep");
    await sleep(1_000);
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v2");
  });

  it("never repeats a number when the power goes", { timeout: 120_000 }, () => {
    const powerLost = (after: string) =>
      w.root(
        "cat > /usr/local/bin/sync; chmod 755 /usr/local/bin/sync",
        `#!/bin/sh\n/bin/sync "$@"\ncase "$1" in ${after}) kill -9 $PPID ;; esac\n`,
      );
    w.put(1, w.signed(w.tag(1)));
    // Before the number has its name: it was not used.
    powerLost("*/number.new");
    expect(w.look().status).toBe(137);
    w.untouched("0");
    // Right after: it is used up, and nothing ran.
    powerLost(APPROVED);
    expect(w.look().status).toBe(137);
    w.untouched("1");
    w.root("rm /usr/local/bin/sync");
    expect(w.look()).toEqual({ status: 0, output: "" });
    w.untouched("1");
    expect(w.record("releases")).toMatch(/^\S+ 1 interrupted - - - The server went off/);
    // It says so once.
    w.look();
    expect(w.record("releases").split("\n")).toHaveLength(1);
    w.works(2);
  });

  it.each([
    ["missing", `rm ${APPROVED}/number`],
    ["empty", `: > ${APPROVED}/number`],
    ["zeros from a broken disk", `printf '\\0\\0' > ${APPROVED}/number`],
    ["no number", `echo -1 > ${APPROVED}/number`],
  ])("starts nothing when the last number is %s", { timeout: 60_000 }, (_, broken) => {
    w.put(1, w.signed(w.tag(1)));
    w.root(broken);
    const run = w.look();
    expect(run.status).toBe(1);
    expect(run.output).toContain("The number of the last release is missing or broken");
    w.root(`echo 0 > ${APPROVED}/number`);
    w.untouched();
  });

  it("keeps the running version when the release fails", { timeout: 60_000 }, () => {
    w.put(1, w.signed(w.tag(1, { object: w.git("rev-parse broken") })));
    const broken = w.look();
    expect(broken.status).toBe(1);
    expect(broken.output).toContain(`The reason is in ${APP}/${RELEASE_HOME}/run/log`);
    expect(w.running()).toBe("v0");
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.ran().split("\n")).toHaveLength(1);

    w.put(2, w.signed(w.tag(2, { object: w.git("rev-parse none") })));
    expect(w.look().output).toContain("it is from before signed releases");
    expect(w.ran().split("\n")).toHaveLength(1);
    w.works(3);
  });

  it("reads nothing from a host with another key, or one that refuses its own", {
    timeout: 60_000,
  }, () => {
    w.put(1, w.signed(w.tag(1)));
    w.approve(undefined, w.root("cut -d' ' -f1,2 /owner/stranger.pub"));
    const other = w.look();
    expect(other.status).toBe(1);
    expect(other.output).toContain("said or showed another SSH host key than the approved one");
    w.untouched();

    w.approve();
    w.root("mv /home/git/.ssh/authorized_keys /home/git/.ssh/away");
    const refused = w.look();
    w.root("mv /home/git/.ssh/away /home/git/.ssh/authorized_keys");
    expect(refused.status).toBe(1);
    expect(refused.output).toContain("refused this server's read-only key");
    w.untouched();
  });

  it("leaves a repository that `opscrew release` can push any commit to", {
    timeout: 120_000,
  }, () => {
    w.works(1);
    const push = (branch: string) =>
      w.root(
        asDeploy(
          `git -C /owner/sha1 push -q --force --receive-pack='flock -n ${APP}/${RELEASE_HOME}/lock git-receive-pack' ${REPO} ${branch}:refs/opscrew/release 2>&1`,
        ),
      );
    // A sibling, older ones, and one that comes after it with the history the server didn't have.
    for (const branch of ["side", "v1", "none", "busy", "broken"]) {
      expect(push(branch), branch).toBe("");
      expect(w.root(asDeploy(`git --git-dir=${REPO} rev-parse refs/opscrew/release`))).toBe(
        w.git(`rev-parse ${branch}`),
      );
    }
    // That history stays.
    w.works(2);
    w.root(asDeploy(`git --git-dir=${REPO} gc -q --prune=now`));
    expect(push("side")).toBe("");
  });

  it("keeps of earlier releases only what the app runs with", { timeout: 300_000 }, () => {
    const size = () => Number(w.root(`du -sm ${REPO} | cut -f 1`));
    for (const [n, version] of ["m1", "m2", "m3"].entries()) {
      w.works(n + 1, version);
      // As if it had been hours ago.
      w.root(`find ${REPO}/objects -type f -exec touch -d '3 hours ago' {} +`);
    }
    expect(size()).toBeLessThan(25);
    w.works(4, "v1");
    expect(size()).toBeLessThan(5);
  });

  it("takes a commit of a host that sends more history than it was asked for", {
    timeout: 60_000,
  }, () => {
    w.modes("normal", "normal", "deeper");
    w.works(1, "m1");
    w.root(asDeploy(`git --git-dir=${REPO} gc -q --prune=now 2>&1`));
    w.root(asDeploy(`git --git-dir=${REPO} fsck --strict 2>&1`));
    w.works(2, "v1");
  });

  it("gives Git little memory until a signature is good, and ends it first", {
    timeout: 120_000,
  }, async () => {
    w.modes("hang");
    const ended = w.start();
    const id = () => w.root("pgrep -of '^git ls-remote' || true");
    await until(
      () => id() !== "",
      () => "git ls-remote never ran",
    );
    const limits = w.root(`cat /proc/${id()}/limits /proc/${id()}/oom_score_adj`);
    w.root("pkill -f '^git ls-remote'");
    expect(await ended).toBe(1);
    expect(limits).toMatch(/^Max address space +268435456 +268435456 /m);
    expect(limits).toMatch(/^500$/m);
  });

  it("finds a release among 200,000 tags, also on a host that names them all", {
    timeout: 300_000,
  }, () => {
    w.git("pack-refs --all");
    w.root(
      `cd /srv/git/sha1.git && cp packed-refs /owner/packed && id=$(git --git-dir=. rev-parse v1) &&
perl -e 'printf "$ARGV[0] refs/tags/release-of-the-monorepo/v%06d\\n", $_ for 1 .. 200000' "$id" > /owner/more &&
{ grep '^#' /owner/packed; grep -v '^[#^]' /owner/packed | cat - /owner/more | sort -k 2; } > packed-refs`,
    );
    try {
      w.works(1, "v1");
      w.modes("old", "old", "old");
      w.works(2);
    } finally {
      w.root("mv /owner/packed /srv/git/sha1.git/packed-refs; rm /owner/more");
    }
  });

  it("doesn't undo a newer release over SSH with a tag that was held back", {
    timeout: 120_000,
  }, async () => {
    const history = (...lines: string[]) =>
      w.root(asDeploy(`sh -c 'umask 077; cat > ${APP}/${HISTORY}'`), `${lines.join("\n")}\n`);
    const now = Math.floor(Date.now() / 1000);
    const [image, commit] = [`sha256:${"ab".repeat(32)}`, w.git("rev-parse v1")];
    const release = (began: number, more = "") =>
      `${began + 30} release ${image} ${commit} ${began}${more}`;
    w.works(1, "v1");

    w.put(2, w.signed(w.tag(2, { object: w.git("rev-parse v2") })));
    history(release(now - 900), release(now + 120));
    expect(w.look().status).toBe(0);
    expect(w.record("refusals")).toMatch(
      / 2 laptop It was signed at \S+Z by the clock of the computer that signed it, and a newer release began here at \S+Z by this server's clock\. .* sign it again\.$/,
    );
    expect([w.running(), w.last()]).toEqual(["v1", "1"]);
    // A signed one's order is its number's, whenever it began.
    history(release(now - 900), release(now + 120, " signed"));
    w.works(3);

    // One that began and ended while this one's commit was on its way.
    history(release(now - 900));
    w.modes("normal", "normal", "slow");
    w.put(4, w.signed(w.tag(4)));
    const ended = w.start();
    await until(
      () => w.last() === "4",
      () => w.record("looked"),
    );
    history(release(now + 120));
    expect(await ended).toBe(1);
    expect(w.record("releases")).toMatch(/ 4 failed deploy \S+ laptop Another release /);
    expect(w.running()).toBe("v2");
  });

  it("goes on after a Git that was killed, and says when the commit can't be taken in", {
    timeout: 120_000,
  }, () => {
    w.works(1, "v1");
    const left = [
      "config",
      "shallow",
      "packed-refs",
      "refs/opscrew/signed",
      "refs/opscrew/running",
    ];
    w.root(asDeploy(`touch ${left.map((file) => `${REPO}/${file}.lock`).join(" ")}`));
    w.works(2);

    w.root(`mv ${REPO}/objects/pack ${REPO}/away && : > ${REPO}/objects/pack`);
    w.put(3, w.signed(w.tag(3)));
    const failed = w.look();
    expect(failed.status).toBe(1);
    const says = "The commit could not be put into the app's own repository on the server";
    expect(failed.output).toContain(says);
    expect(w.record("releases")).toContain(`laptop ${says}`);
    expect(w.record("releases")).not.toContain("run/log");
    expect(w.running()).toBe("v2");
    w.root(`rm ${REPO}/objects/pack && mv ${REPO}/away ${REPO}/objects/pack`);
    w.works(4, "v1");
  });

  it("ends a release that hangs, and frees both locks", { timeout: 90_000 }, () => {
    w.root(`: > ${APP}/hold`);
    w.put(1, w.signed(w.tag(1)));
    const [command, ...args] = ["docker", ...w.exec("/usr/local/sbin/hurry")] as const;
    const run = spawnSync(command, args, { encoding: "utf8", timeout: 60_000 });
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr).toMatch(/Release 1 failed\. It took longer than \d+ minutes/);
    // Nobody here waits for a process whose parent ended, as systemd does: one that is through stays listed.
    expect(w.root("ps -u deploy -o stat=,args= | grep -v '^Z' || true")).toBe("");
    w.root(`rm ${APP}/hold`);
    w.works(2);
  });

  it("gives up no good tag for what the host says instead of sending it", {
    timeout: 120_000,
  }, () => {
    w.put(1, w.signed(w.tag(1)));
    const broken = "fatal: fsck error in packed object";
    for (const mode of [`says ${broken}`, `error ${broken}`]) {
      w.modes("normal", mode);
      expect(w.look().status).toBe(0);
      expect(w.record("refusals")).toBe("");
      expect(w.record("looked")).toContain("The Git host could not be read");
    }
    // Nor does it say what SSH would: that was settled when the list came.
    w.modes("normal", "says Host key verification failed.");
    expect(w.look().status).toBe(0);
    expect(w.record("looked")).toContain("The Git host could not be read");
    expect(w.look().status).toBe(0);
    expect(w.running()).toBe("v1");
  });

  it("says that a number is too long to be a release's", { timeout: 60_000 }, () => {
    w.put("1234567890", w.signed(w.tag(1_234_567_890)));
    expect(w.look()).toEqual({ status: 0, output: "" });
    expect(w.record("looked")).toMatch(/ Nothing new to release\. .* ten or more digits/);
    w.untouched();
    w.works(1);
  });

  it("tells a script's own exit code from another release", { timeout: 60_000 }, () => {
    w.put(1, w.signed(w.tag(1, { object: w.git("rev-parse busy") })));
    expect(w.look().output).toContain("The server could not build or start it.");
    expect(w.running()).toBe("v0");
  });

  it("writes nothing of root's where the user deploy points it", { timeout: 60_000 }, () => {
    const files = () =>
      w.root(`cd ${APPROVED} && ls && sha256sum allowed_signers known_hosts settings read_key`);
    const before = files();
    w.root(`runuser -u deploy -- ln -s ${APPROVED} ${APP}/${RELEASE_HOME}`);
    w.put(1, w.signed(w.tag(1)));
    expect(w.look().status).toBe(1);
    expect(files()).toBe(before);
    w.untouched("1");
  });

  it("takes one argument, an app that was set up", { timeout: 60_000 }, () => {
    for (const args of [[], [""], ["--help"], ["../shop"], ["blog"], ["shop", "blog"]]) {
      const run = spawnSync("docker", ["exec", w.name, SIGNED_RELEASE_PROGRAM, ...args]);
      expect(run.status, args.join(" ")).toBe(2);
    }
    w.root(`sed -i '/^deployment=/d' ${APPROVED}/settings`);
    expect(w.look().output).toContain("The settings of the signed releases are not complete");
    w.untouched();
  });
});
