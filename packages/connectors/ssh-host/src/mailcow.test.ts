// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell stubs.
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan, type HostApplyError } from "./apply";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import {
  askMailcowPassword,
  type DesiredMailcow,
  type MailcowFacts,
  mailcowBlockers,
  mailcowRemovalStep,
  mailcowStepScripts,
  parseMailcowFacts,
  planMailcow,
} from "./mailcow";
import { MAIL_SERVER_HOST_PORTS, MAILCOW_SERVICES } from "./mailcow-constants";
import { planHost, planTeardown } from "./plan";
import { appRecord } from "./steps";
import type { DesiredHost, HostStep } from "./types";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const DESIRED: DesiredMailcow = {
  app: "post",
  hostname: "mail.example.com",
  domain: "example.com",
  timezone: "Europe/Berlin",
  url: "https://github.com/mailcow/mailcow-dockerized",
  tag: "2026-12a",
  commit: COMMIT,
  created: true,
};
const NEW: MailcowFacts = {
  problems: [],
  folder: "absent",
  installed: false,
  running: false,
  secured: false,
  published: "unasked",
  ports: "none",
  domainReady: false,
  containers: [],
};
const DONE: MailcowFacts = {
  ...NEW,
  folder: "ours",
  hostname: "mail.example.com",
  commit: COMMIT,
  installed: true,
  running: true,
  secured: true,
  published: "refused",
  ports: "open",
  domainReady: true,
};
const plan = (current: MailcowFacts, desired = DESIRED) =>
  planMailcow(desired, current, "opscrew provision");
const states = (current: MailcowFacts) => plan(current).steps.map((step) => step.state);

describe("planMailcow", () => {
  it("installs, replaces the password and opens the ports, in that order", () => {
    const { steps, findings } = plan(NEW);
    expect(findings).toEqual([]);
    expect(steps.map((step) => [step.id, step.state])).toEqual([
      ["mailcow-install", "change"],
      ["mailcow-admin", "change"],
      ["mailcow-open", "change"],
    ]);
    expect(steps[0]?.title).toContain(`2026-12a (commit ${COMMIT})`);
    expect(steps[0]?.title).toContain("runs as root, and three of its containers can control");
  });

  it("changes nothing once everything is in place", () => {
    expect(states(DONE)).toEqual(["in-place", "in-place", "in-place"]);
  });

  it("goes through every later step again when an earlier one is not done", () => {
    expect(states({ ...DONE, running: false })).toEqual(["change", "change", "change"]);
    expect(states({ ...DONE, secured: false, ports: "closed" })).toEqual([
      "in-place",
      "change",
      "change",
    ]);
    expect(states({ ...DONE, published: "accepted" })).toEqual(["in-place", "change", "change"]);
    expect(states({ ...DONE, ports: "mixed" })).toEqual(["in-place", "in-place", "change"]);
  });

  it("changes nothing while mailcow doesn't answer clearly", () => {
    const unclear = plan({ ...DONE, published: "unknown" });
    expect(unclear.findings.map((item) => item.code)).toEqual(["mailcow-unclear"]);
    expect(unclear.steps.map((step) => step.state)).toEqual(["in-place", "blocked", "blocked"]);
  });

  it("names every missing requirement with what to do, and changes nothing", () => {
    const problems: MailcowFacts["problems"] = [
      { what: "memory", detail: "3900" },
      { what: "swap", detail: "0" },
      { what: "disk", detail: "9" },
      { what: "arch", detail: "riscv64" },
      { what: "system", detail: "Ubuntu 20.04.6 LTS" },
      { what: "container-host", detail: "lxc" },
      { what: "firewall", detail: "ufw" },
      { what: "other-container", detail: "web" },
      { what: "volumes", detail: "mailcowdockerized" },
      { what: "other-app", detail: "shop" },
      { what: "foreign", detail: "/opt/mailcow-dockerized" },
      { what: "port", detail: "25 exim4" },
      { what: "docker", detail: "26.1.0" },
    ];
    const blocked = plan({ ...NEW, problems });
    expect(blocked.steps.every((step) => step.state === "blocked")).toBe(true);
    expect(blocked.findings.map((item) => item.code)).toEqual(
      problems.map(({ what }) => `mailcow-${what}`),
    );
    const said = blocked.findings.map((item) => item.message).join("\n");
    for (const words of ["needs 6 GiB", "ufw is on", 'container "web"', "Port 25", "by exim4"]) {
      expect(said).toContain(words);
    }
    for (const { hint } of blocked.findings) expect(hint).not.toBe("");
    // Once it runs, what it uses itself is no problem.
    expect(mailcowBlockers({ ...DONE, problems }, "opscrew provision")).toEqual([]);
  });

  it("leaves a missing Docker to the server's setup, before that only", () => {
    const facts: MailcowFacts = { ...NEW, problems: [{ what: "docker", detail: "none" }] };
    expect(mailcowBlockers(facts, "x", { beforeSetup: true })).toEqual([]);
    expect(mailcowBlockers(facts, "x")).toHaveLength(1);
  });

  it("does not rename a mail server", () => {
    expect(plan({ ...DONE, hostname: "old.example.com" }).findings[0]?.code).toBe(
      "mailcow-hostname",
    );
  });

  it.each([
    ["timezone", { timezone: "Europe/Berlin; id" }],
    ["url", { url: "https://github.com/someone/mailcow-dockerized" }],
    ["commit", { commit: "main" }],
    ["hostname", { hostname: "mail.example.com$(id)" }],
  ])("refuses an unexpected %s", (_name, change) => {
    expect(() => plan(NEW, { ...DESIRED, ...change } as DesiredMailcow)).toThrow(/Invalid mailcow/);
  });
});

/** The scripts of `plan`'s step `id`, with a short wait for mailcow's answers. */
function scriptsOf(id: string, step?: HostStep) {
  const chosen = step ?? plan(NEW).steps.find((item) => item.id === id);
  if (chosen === undefined) throw new Error(`no step ${id}`);
  const scripts = mailcowStepScripts(chosen);
  const short = (script: string) => script.replace("WAIT_TRIES='120'", "WAIT_TRIES='2'");
  return {
    check: short(scripts.check),
    preApply: short(scripts.preApply ?? ""),
    apply: short(scripts.apply),
    verify: short(scripts.verify),
  };
}

const value = (letter: string) => letter.repeat(28);
const INSTALL_SECRETS = `${value("d")}\n${value("r")}\n${value("s")}\n${value("k")}\n`;
const ADMIN = value("N");

/** A mailcow made of stubs: Docker, git, the installer and the web server with its admin login. */
const DOCKER = `project='label=com.docker.compose.project=mailcowdockerized'
conf() { sed -n "s/^$1=//p" mailcow.conf; }
host_of() { case "$1" in *:*) echo "\${1%:*}" ;; *) echo '' ;; esac; }
watch() {
  if [ "$(cat "$S/password" 2>/dev/null)" = moohoo ] && grep -qv ' 127.0.0.1 ' "$S/bindings"; then echo exposed >> "$S/exposed"; fi
}
case "$1 $2" in
  'version --format') cat "$S/docker-version" 2>/dev/null || echo 28.3.1 ;;
  'compose version') exit 0 ;;
  'compose pull') [ ! -e "$S/fail-pull" ] ;;
  'compose up')
    [ -e "$S/password" ] || echo moohoo > "$S/password"
    {
      for p in SMTP:25 SMTPS:465 SUBMISSION:587 IMAP:143 IMAPS:993 POP:110 POPS:995 SIEVE:4190; do
        echo "\${p#*:}/tcp $(host_of "$(conf "\${p%%:*}_PORT")") \${p#*:}"
      done
      echo "80/tcp $(conf HTTP_BIND) 80"
      echo "443/tcp $(conf HTTPS_BIND) 443"
      echo '3306/tcp 127.0.0.1 13306'
    } > "$S/bindings"
    if [ -e "$S/leak" ]; then echo '8080/tcp 0.0.0.0 8080' >> "$S/bindings"; else watch; fi
    [ ! -e "$S/fail-up" ] ;;
  'compose down')
    rm -f "$S/bindings"
    case "$*" in *' -v'*) rm -f "$S/password" ;; esac ;;
  'compose restart') exit 0 ;;
  'ps '*)
    case "$*" in
      *'{{.Names}}'*) cat "$S/others" 2>/dev/null || true ;;
      *container=*) [ ! -e "$S/bindings" ] || echo 'container=nginx-mailcow running Up 5 minutes (healthy)' ;;
      *) [ ! -e "$S/bindings" ] || echo c1 ;;
    esac ;;
  'inspect '*) cat "$S/bindings" ;;
  'volume ls') exit 0 ;;
  *) echo "unexpected docker $*" >&2; exit 9 ;;
esac`;

const GENERATE = `#!/bin/bash
[ "$1" = --dev ] || exit 1
echo "$DBPASS_CHECK" >/dev/null
cat > mailcow.conf <<EOF
MAILCOW_HOSTNAME=$MAILCOW_HOSTNAME
DBPASS=$MAILCOW_DBPASS
DBROOT=$MAILCOW_DBROOT
REDISPASS=$MAILCOW_REDISPASS
HTTP_PORT=80
HTTP_BIND=
HTTPS_PORT=443
HTTPS_BIND=
SMTP_PORT=25
SMTPS_PORT=465
SUBMISSION_PORT=587
IMAP_PORT=143
IMAPS_PORT=993
POP_PORT=110
POPS_PORT=995
SIEVE_PORT=4190
SQL_PORT=127.0.0.1:13306
TZ=$MAILCOW_TZ
COMPOSE_PROJECT_NAME=mailcowdockerized
#API_KEY=
#API_KEY_READ_ONLY=
#API_ALLOW_FROM=172.22.1.1,127.0.0.1
ENABLE_IPV6=true
EOF
mkdir -p data/web/inc
echo '  $MAILCOW_GIT_VERSION="0123456";' > data/web/inc/app_info.inc.php
`;

const GIT = `case "$*" in
  clone*)
    [ ! -e "$S/fail-clone" ] || exit 1
    for last; do :; done
    mkdir -p "$last"
    cp "$S/generate_config.sh" "$last/generate_config.sh" ;;
  *refs/tags/*) cat "$S/tag-commit" ;;
  *'rev-parse HEAD') cat "$S/head-commit" ;;
  *) exit 0 ;;
esac`;

const CURL = `config=$(cat)
for url; do :; done
path=\${url#https://mail.example.com}
end() { printf '\\nopscrew %s %s' "$1" "$2"; exit 0; }
special() {
  [ -e "$S/answer-$1" ] || return 0
  case "$(cat "$S/answer-$1")" in down) exit 7 ;; esac
  cat "$S/answer-$1"
  exit 0
}
[ -e "$S/bindings" ] || exit 7
form='<input name="login_user">'
case "$path" in
  /admin)
    case "$config" in
      *pass_user=*)
        pass=\${config##*pass_user=}; pass=\${pass%%'"'*}
        if [ "$pass" = moohoo ]; then special published; else special new; fi
        if [ "$pass" = "$(cat "$S/password")" ]; then end 302 https://mail.example.com/admin/dashboard; fi
        printf '%s\\n%s' "$form" "mailcow_alert_box('Login\\\\u0020failed', 'danger');"
        end 200 ;;
      *) special page; printf '%s' "$form"; end 200 ;;
    esac ;;
esac
case "$config" in *"X-API-Key: kkkkkkkkkkkkkkkkkkkkkkkkkkkk"*) ;; *) printf '{"type":"error"}'; end 401 ;; esac
case "$path" in
  /api/v1/get/status/version) special version; printf '{"version":"2026-12a"}'; end 200 ;;
  /api/v1/edit/admin)
    special edit
    pass=\${config##*'password2\\":\\"'}; pass=\${pass%%'\\'*}
    printf '%s\\n' "$pass" > "$S/password"
    printf '[{"type":"success","log":["admin","edit"],"msg":["admin_modified","admin"]}]'
    end 200 ;;
  /api/v1/add/domain)
    special domain
    touch "$S/domain"
    printf '[{"type":"success","msg":["domain_added","example.com"]}]'
    end 200 ;;
  /api/v1/get/domain/example.com)
    if [ -e "$S/domain" ]; then printf '{\\n    "domain_name": "example.com"\\n}'; else printf '{}'; fi
    end 200 ;;
  /api/v1/get/dkim/example.com)
    if [ -e "$S/domain" ]; then printf '{\\n    "dkim_txt": "v=DKIM1;k=rsa;t=s;s=email;p=AB\\\\/cd+E=",\\n    "dkim_selector": "dkim",\\n    "privkey": ""\\n}'; else printf '{}'; fi
    end 200 ;;
esac
end 404`;

describe.skipIf(!BASH_AVAILABLE)("mailcow's host scripts", () => {
  let h: ShellHarness;
  const put = (name: string, text = "x") => h.write(`/state/${name}`, `${text}\n`);

  beforeEach(() => {
    h = new ShellHarness();
    h.stub("docker", DOCKER);
    h.stub("git", GIT);
    h.stub("curl", CURL);
    h.stub("ss", 'cat "$S/listening" 2>/dev/null || true');
    h.stub("ip", "exit 0");
    h.stub(
      "df",
      'printf \'x\\n/dev/sda 1 1 %s 1%% /\\n\' "$(cat "$S/free" 2>/dev/null || echo 52428800)"',
    );
    h.stub("uname", "echo x86_64");
    h.stub("systemctl", 'case "$*" in *firewalld*) [ -e "$S/firewalld" ] ;; esac');
    h.stub("systemd-detect-virt", "echo none; exit 1");
    h.stub("ufw", 'case "$1" in status) echo "Status: active" ;; esac');
    h.stub("dpkg-query", "printf 'install ok installed'");
    h.stub("apt-get", "exit 0");
    h.stub("dd", 'for a; do case "$a" in of=*) : > "${a#of=}" ;; esac; done');
    h.stub("mkswap", "exit 0");
    h.stub("swapon", "exit 0");
    h.stub("dockerd", '[ ! -e "$S/bad-daemon" ]');
    h.stub("jq", 'sed \'s/^{/{"ipv6": true,/\' "$2"');
    h.write("/proc/meminfo", "MemTotal: 8000000 kB\nSwapTotal: 0 kB\n");
    h.write("/proc/net/if_inet6", "x\n");
    h.write("/proc/sys/net/ipv6/conf/all/disable_ipv6", "0\n");
    h.write("/etc/os-release", 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS"\n');
    h.write("/etc/fstab", "");
    h.write("/run/opscrew-mailcow.lock", "");
    h.write("/etc/docker/daemon.json", '{"live-restore": true}\n');
    h.write("/state/generate_config.sh", GENERATE);
    put("tag-commit", COMMIT);
    put("head-commit", COMMIT);
  });
  afterEach(() => h.dispose());

  const install = () => h.run(scriptsOf("mailcow-install").apply, INSTALL_SECRETS);
  const admin = (secret = `${ADMIN}\n`) => h.run(scriptsOf("mailcow-admin").apply, secret);
  const open = () => h.run(scriptsOf("mailcow-open").apply);
  const published = () => (h.read("/state/bindings") ?? "").trim().split("\n").filter(Boolean);
  /** Every port is on the server itself, or mailcow is stopped; and it never was otherwise. */
  const expectClosed = () => {
    expect(published().filter((line) => !line.includes(" 127.0.0.1 "))).toEqual([]);
    expect(h.exists("/state/exposed")).toBe(false);
  };
  const conf = () => h.read("/opt/mailcow-dockerized/mailcow.conf") ?? "";
  const ok = (result: { status: number | null; stderr: string }) =>
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });

  it("installs closed, replaces the password, then opens every port", () => {
    ok(install());
    expect(published()).toHaveLength(11);
    expectClosed();
    ok(h.run(scriptsOf("mailcow-install").verify));
    expect(h.read("/state/password")?.trim()).toBe("moohoo");
    ok(admin());
    expectClosed();
    expect(h.read("/state/password")?.trim()).toBe(ADMIN);
    ok(h.run(scriptsOf("mailcow-admin").verify));
    ok(open());
    ok(h.run(scriptsOf("mailcow-open").verify));
    for (const port of MAIL_SERVER_HOST_PORTS) {
      expect(published().find((line) => line.startsWith(`${port}/tcp`))).not.toContain("127.0.0.1");
    }
    expect(h.exists("/state/exposed")).toBe(false);
    for (const id of ["mailcow-install", "mailcow-admin", "mailcow-open"]) {
      expect(h.run(scriptsOf(id).check).stdout).toContain("state=in-place");
    }
    // Its page names the release, not a commit.
    expect(h.read("/opt/mailcow-dockerized/data/web/inc/app_info.inc.php")).toContain(
      '$MAILCOW_GIT_VERSION="2026-12a";',
    );
    expect(h.exists("/opt/.opscrew-mailcow")).toBe(false);
  }, 60_000);

  it("keeps every secret out of the commands and the output", () => {
    const results = [install(), admin(), open()];
    const seen = [...h.calls(), ...results.flatMap((r) => [r.stdout, r.stderr])].join("\n");
    const log = h.read("/var/log/opscrew/mailcow.log") ?? "";
    for (const secret of ["d", "r", "s", "k", "N"].map(value)) {
      expect(seen).not.toContain(secret);
      expect(log).not.toContain(secret);
    }
    expect(conf()).toContain(`DBPASS=${value("d")}`);
    expect(conf()).toContain(`API_KEY=${value("k")}`);
  }, 60_000);

  it("runs nothing of a release whose tag is not the pinned commit", () => {
    put("tag-commit", "f".repeat(40));
    const result = install();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("nothing of it was run");
    expect(h.exists("/opt/mailcow-dockerized")).toBe(false);
    expect(h.exists("/opt/.opscrew-mailcow/mailcow-dockerized/mailcow.conf")).toBe(false);
    expect(h.calls().some((call) => call.includes("compose up"))).toBe(false);
  }, 60_000);

  it.each(["fail-clone", "fail-pull", "fail-up"])(
    "%s: stops with the ports closed",
    (name) => {
      put(name);
      expect(install().status).toBe(3);
      expectClosed();
      expect(admin().stderr).toContain("not installed yet");
      expect(open().stderr).toContain("not replaced yet");
      expectClosed();
      // The next run goes on.
      h.run(`rm -f '${h.posix(`/state/${name}`)}'`);
      ok(install());
      ok(admin());
      ok(open());
      expect(h.exists("/state/exposed")).toBe(false);
    },
    120_000,
  );

  it("stops mailcow when Docker publishes a port anywhere else", () => {
    put("leak");
    const result = install();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("stopped mailcow");
    expect(published()).toEqual([]);
  }, 60_000);

  it("does not start mailcow when its settings lack a port", () => {
    h.write("/state/generate_config.sh", GENERATE.replace("SIEVE_PORT=4190\n", ""));
    expect(install().stderr).toContain("port settings");
    expect(h.calls().some((call) => call.includes("compose up"))).toBe(false);
  }, 60_000);

  it.each([
    ["no answer to the change", "edit", "down"],
    ["a refused change", "edit", '[{"type":"danger","msg":"access_denied"}]\nopscrew 200 '],
    ["another success", "edit", '[{"type":"success","msg":"Task completed"}]\nopscrew 200 '],
    [
      "a mixed answer",
      "edit",
      '[{"type":"danger"},{"type":"success","msg":"admin_modified"}]\nopscrew 200 ',
    ],
    [
      "a change that does nothing",
      "edit",
      '[{"type":"success","msg":["admin_modified"]}]\nopscrew 200 ',
    ],
    ["no answer to the new password", "new", "down"],
    ["an error page to the new password", "new", "<h1>oops</h1>\nopscrew 502 "],
    [
      "the published password still works",
      "published",
      "\nopscrew 302 https://mail.example.com/admin/dashboard",
    ],
    ["no answer to the published password", "published", "down"],
    [
      "an unclear answer to the published password",
      "published",
      '<input name="login_user">\nopscrew 200 ',
    ],
    [
      "an error page to the published password",
      "published",
      "mailcow_alert_box('Login failed', 'danger')\nopscrew 500 ",
    ],
  ])(
    "%s: the ports stay closed, also in the steps after",
    (_name, file, answer) => {
      ok(install());
      h.write(`/state/answer-${file}`, answer);
      const result = admin();
      expect(result.status).toBe(3);
      expect(result.stderr).toContain("only on the server itself");
      expect(h.exists("/etc/opscrew/mailcow/secured")).toBe(false);
      expect(open().stderr).toContain("not replaced yet");
      expectClosed();
      // The next run goes on from there.
      h.run(`rm -f '${h.posix(`/state/answer-${file}`)}'`);
      ok(admin());
      ok(open());
      expect(h.exists("/state/exposed")).toBe(false);
    },
    120_000,
  );

  it("keeps the ports closed when mailcow never answers", () => {
    h.write("/state/answer-version", "<html>starting</html>\nopscrew 200 ");
    expect(install().stderr).toContain("did not answer in time");
    expectClosed();
    expect(h.exists("/etc/opscrew/mailcow/installed")).toBe(false);
  }, 60_000);

  it("needs a new password before it asks for one to be replaced", () => {
    ok(install());
    expect(admin("").stderr).toContain("has no new admin password");
    expectClosed();
  }, 60_000);

  it("closes the ports again when the published password works again", () => {
    ok(install());
    ok(admin());
    ok(open());
    // As after deleting its database: mailcow makes the published admin again.
    put("password", "moohoo");
    expect(h.run(scriptsOf("mailcow-admin").check).stdout).toContain("state=change");
    expect(open().stderr).toContain("back on the server itself");
    expect(published().filter((line) => !line.includes(" 127.0.0.1 "))).toEqual([]);
    ok(admin());
    ok(open());
  }, 120_000);

  it("closes the ports again when the answer after opening is unclear", () => {
    ok(install());
    ok(admin());
    // Clear before the opening, unclear once the ports are open.
    h.stub(
      "curl",
      CURL.replace(
        'if [ "$pass" = moohoo ]; then special published;',
        'if [ "$pass" = moohoo ] && grep -qv \' 127.0.0.1 \' "$S/bindings"; then exit 7; elif [ "$pass" = moohoo ]; then special published;',
      ),
    );
    expect(open().stderr).toContain("put them back on the server itself");
    expect(published().filter((line) => !line.includes(" 127.0.0.1 "))).toEqual([]);
  }, 60_000);

  it("leaves a password the user changed later alone", () => {
    ok(install());
    ok(admin());
    put("password", value("U"));
    ok(admin(""));
    expect(h.read("/state/password")?.trim()).toBe(value("U"));
  }, 60_000);

  it("counts a password the user set as set, even without its own mark, and never sets it back", () => {
    ok(install());
    ok(admin());
    put("password", value("U"));
    h.run(`rm -f '${h.posix("/etc/opscrew/mailcow/secured")}'`);
    const edits = () => h.calls().filter((call) => call.includes("edit/admin")).length;
    const before = edits();
    ok(admin());
    expect(h.read("/state/password")?.trim()).toBe(value("U"));
    expect(edits()).toBe(before);
    ok(h.run(scriptsOf("mailcow-admin").verify));
    ok(open());
  }, 60_000);

  it("asks mailcow about the saved password with it on standard input only", async () => {
    ok(install());
    ok(admin());
    const asked: string[] = [];
    const remote: RemoteExec = {
      host: "server",
      run: async (command, options) => {
        asked.push(command);
        const script = /^sh -c '([\s\S]*)'$/.exec(command)?.[1]?.replaceAll("'\\''", "'") ?? "";
        const result = h.run(script, String(options?.input ?? ""));
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    };
    const ask = (password: string) =>
      askMailcowPassword(remote, {
        app: "post",
        hostname: "mail.example.com",
        password,
        privilege: "root",
      });
    expect(await ask(ADMIN)).toBe("accepted");
    expect(await ask(value("Z"))).toBe("refused");
    put("answer-new", "\nopscrew 502 ");
    expect(await ask(ADMIN)).toBe("unknown");
    expect(asked.join("\n")).not.toContain(ADMIN);
  }, 60_000);

  it("an install run again closes the ports first, and keeps the server's own secrets", () => {
    ok(install());
    ok(admin());
    ok(open());
    ok(h.run(scriptsOf("mailcow-install").apply, INSTALL_SECRETS.replaceAll("d", "x")));
    expectClosed();
    expect(conf()).toContain(`DBPASS=${value("d")}`);
  }, 120_000);

  it("never touches a mailcow OpsCrew did not install", () => {
    h.write("/opt/mailcow-dockerized/mailcow.conf", "MAILCOW_HOSTNAME=other.example.com\n");
    expect(install().stderr).toContain("did not install");
    const remove = scriptsOf("", mailcowRemovalStep("post", true));
    expect(h.run(remove.check).stdout).toContain("state=change");
    expect(h.run(remove.apply).stderr).toContain("did not install");
    expect(conf()).toBe("MAILCOW_HOSTNAME=other.example.com\n");
  }, 60_000);

  it("prepares a created server: swap, no ufw, Docker's IPv6, without restarting Docker", () => {
    ok(h.run(scriptsOf("mailcow-install").preApply));
    expect(h.read("/etc/fstab")).toContain("/swapfile none swap sw 0 0");
    expect(h.calls()).toContain("ufw --force disable");
    expect(h.read("/etc/docker/daemon.json")).toBe('{"ipv6": true,"live-restore": true}\n');
    expect(h.calls().some((call) => /restart|reload/.test(call))).toBe(false);
    expect(h.calls().some((call) => call.startsWith("apt-get"))).toBe(false);
  }, 60_000);

  it.each([
    ["little memory", () => h.write("/proc/meminfo", "MemTotal: 4000000 kB\nSwapTotal: 0 kB\n")],
    ["a full disk", () => put("free", "1048576")],
    ["an old system", () => h.write("/etc/os-release", "ID=ubuntu\nVERSION_ID=20.04\n")],
    ["firewalld", () => put("firewalld")],
    ["another container", () => put("others", "web||nginx")],
    ["another app", () => h.write("/etc/opscrew/apps/shop.json", '{"state":"active"}')],
    [
      "a used port",
      () => put("listening", 'LISTEN 0 100 0.0.0.0:25 0.0.0.0:* users:(("exim4",pid=1,fd=3))'),
    ],
    ["an old Docker", () => put("docker-version", "27.5.1")],
  ])(
    "changes nothing on a server with %s",
    (_name, arrange) => {
      arrange();
      const result = h.run(scriptsOf("mailcow-install").preApply);
      expect(result.status).toBe(3);
      expect(result.stderr).toContain("Nothing was changed");
      expect(h.read("/etc/fstab")).toBe("");
      expect(h.calls()).not.toContain("ufw --force disable");
    },
    60_000,
  );

  it("keeps Docker's settings when Docker refuses the new ones", () => {
    put("bad-daemon");
    expect(h.run(scriptsOf("mailcow-install").preApply).stderr).toContain("does not accept");
    expect(h.read("/etc/docker/daemon.json")).toBe('{"live-restore": true}\n');
  }, 60_000);

  it("stops mailcow and keeps its mail, or deletes it all", () => {
    ok(install());
    const keep = scriptsOf("", mailcowRemovalStep("post", false));
    ok(h.run(keep.apply));
    ok(h.run(keep.verify));
    expect(published()).toEqual([]);
    expect(conf()).toContain("HTTP_BIND=127.0.0.1");
    expect(h.run(keep.check).stdout).toContain("state=in-place");
    const purge = scriptsOf("", mailcowRemovalStep("post", true));
    expect(h.run(purge.check).stdout).toContain("state=change");
    ok(h.run(purge.apply));
    expect(h.exists("/opt/mailcow-dockerized")).toBe(false);
    expect(h.exists("/etc/opscrew/mailcow")).toBe(false);
    expect(h.run(purge.check).stdout).toContain("state=in-place");
  }, 60_000);
});

describe("parseMailcowFacts", () => {
  it("reads what the inspection prints", () => {
    const facts = parseMailcowFacts(
      [
        "problem=port|25 exim4",
        "folder=ours",
        "hostname=mail.example.com",
        `commit=${COMMIT}`,
        "installed=true",
        "secured=true",
        "container=nginx-mailcow running Up 5 minutes (healthy)",
        "container=acme-mailcow exited Exited (1) 3 minutes ago",
        "ports=open",
        "running=true",
        "published=refused",
        "version=2026-12a",
        "domain=ready",
        "dkim=dkim v=DKIM1;k=rsa;t=s;s=email;p=AB/cd+E=",
      ].join("\n"),
    );
    expect(facts).toEqual({
      ...DONE,
      problems: [{ what: "port", detail: "25 exim4" }],
      version: "2026-12a",
      dkim: { selector: "dkim", value: "v=DKIM1;k=rsa;t=s;s=email;p=AB/cd+E=" },
      containers: [
        { service: "nginx-mailcow", state: "running", health: "healthy" },
        { service: "acme-mailcow", state: "exited", health: "none" },
      ],
    });
    expect(MAILCOW_SERVICES).toContain("nginx-mailcow");
  });
});

const DEPLOY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDeployKeyForMailServerTests000000000000 deploy@opscrew";

function host(overrides: Partial<DesiredHost> = {}): DesiredHost {
  return {
    app: "post",
    projectId: "proj-post",
    repositoryUrl: "https://github.com/acme/post",
    hostnames: ["mail.example.com"],
    services: [],
    memoryMb: 5376,
    admin: { user: "root", isRoot: true },
    deploy: { user: "deploy", publicKey: DEPLOY_KEY },
    sshPort: 22,
    hostKeyType: "ssh-ed25519",
    access: "public",
    web: false,
    ...overrides,
  };
}

const record = (app: string, mailServer?: true) => ({
  name: app,
  record: appRecord({
    app,
    projectId: `proj-${app}`,
    access: "public",
    hostnames: [`${app}.example.org`],
    services: [],
    memoryMb: 512,
    deployKey: DEPLOY_KEY,
    mailServer,
  }),
});

describe("the server's own plan for a mail server", () => {
  it("leaves ufw off and records that the server is the mail server's", async () => {
    const facts = await inspectHost(new FakeHost());
    const mail = planHost(facts, host({ mailServer: true }), "opscrew provision");
    expect(mail.findings).toEqual([]);
    expect(mail.steps.map((step) => step.id)).not.toContain("ufw");
    expect(mail.steps.find((step) => step.id === "app-record")?.params.mailServer).toBe(true);
    // Every other app's plan has no word of it.
    const other = planHost(facts, host(), "opscrew provision");
    expect(other.steps.map((step) => step.id)).toContain("ufw");
    expect(JSON.stringify(other)).not.toContain("mailServer");
  });

  it("refuses a mail server beside another app, and another app beside a mail server", async () => {
    const facts = await inspectHost(new FakeHost());
    const codes = (apps: typeof facts.apps, desired: DesiredHost) =>
      planHost({ ...facts, apps }, desired, "opscrew provision").findings.map((f) => f.code);
    expect(codes([record("shop")], host({ mailServer: true }))).toContain("mail-server-not-alone");
    expect(codes([record("mailbox", true)], host())).toContain("mail-server-here");
    expect(codes([record("shop")], host())).toEqual([]);
  });

  it("removes mailcow with the app, and its mail only with the app's data", async () => {
    const facts = await inspectHost(new FakeHost());
    const removal = (deleteData: boolean, mailServer?: true) =>
      planTeardown(
        { ...facts, apps: [{ name: "post", record: record("post", true).record }] },
        { app: "post", projectId: "proj-post", deleteData, ...(mailServer ? { mailServer } : {}) },
        "opscrew destroy",
      ).steps.find((step) => step.id === "mailcow-install");
    expect(removal(false, true)?.params).toEqual({ app: "post", remove: true });
    expect(removal(true, true)?.params).toEqual({ app: "post", remove: true, purgeData: true });
    expect(removal(true)).toBeUndefined();
  });
});

describe("applying mailcow's plan", () => {
  const secrets = {
    mailcowDbPassword: value("d"),
    mailcowDbRootPassword: value("r"),
    mailcowRedisPassword: value("s"),
    mailcowApiKey: value("k"),
    mailcowAdminPassword: ADMIN,
  };
  /** A server whose script `fails` fails; the names of the scripts it ran, and their stdin. */
  function remoteOf(fails?: string) {
    const ran: { name: string; command: string; input?: string }[] = [];
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options): Promise<CommandResult> {
        const name = /# opscrew-host: (\S+)/.exec(command)?.[1] ?? "";
        ran.push({ name, command, ...(options?.input ? { input: options.input } : {}) });
        if (name === "privilege") return { exitCode: 0, stdout: "root\n", stderr: "" };
        if (name === fails) {
          return { exitCode: 3, stdout: "", stderr: `opscrew: broke with ${ADMIN}` };
        }
        const stdout = name.endsWith(".check") ? "state=change\n" : "";
        return { exitCode: 0, stdout, stderr: "" };
      },
    };
    return {
      remote,
      ran,
      names: () => ran.map((r) => r.name).filter((n) => n.includes("mailcow")),
    };
  }
  const apply = (remote: RemoteExec, given: object = secrets) => {
    const mail = plan(NEW);
    return applyHostPlan(remote, mail, {
      approvedHash: hostPlanHash(mail),
      command: "opscrew provision",
      verifyLogin: async () => true,
      secrets: given,
    });
  };
  const order = [
    "mailcow.install.check",
    "mailcow.install.prepare",
    "mailcow.install.apply",
    "mailcow.install.verify",
    "mailcow.admin.check",
    "mailcow.admin.apply",
    "mailcow.admin.verify",
    "mailcow.open.check",
    "mailcow.open.apply",
    "mailcow.open.verify",
  ];

  it("runs the steps in order, with the secrets on standard input only", async () => {
    const { remote, ran, names } = remoteOf();
    expect((await apply(remote)).applied).toEqual([
      "mailcow-install",
      "mailcow-admin",
      "mailcow-open",
    ]);
    expect(names()).toEqual(order);
    const input = (name: string) => ran.find((r) => r.name === name)?.input;
    expect(input("mailcow.install.apply")).toBe(INSTALL_SECRETS);
    expect(input("mailcow.admin.apply")).toBe(`${ADMIN}\n`);
    expect(input("mailcow.open.apply")).toBeUndefined();
    for (const secret of Object.values(secrets)) {
      expect(ran.map((r) => r.command).join("\n")).not.toContain(secret);
    }
  });

  it.each(order.slice(0, -2))("a failure in %s never reaches the opening", async (name) => {
    const { remote, names } = remoteOf(name);
    const error = (await apply(remote).catch((e: unknown) => e)) as HostApplyError;
    expect(error.message).not.toContain(ADMIN);
    expect(names().at(-1)).toBe(name);
    expect(names()).not.toContain("mailcow.open.apply");
  });

  it("refuses a missing or malformed password before anything runs", async () => {
    const { remote, names } = remoteOf();
    await expect(apply(remote, {})).rejects.toThrow(/database password/);
    await expect(apply(remote, { ...secrets, mailcowApiKey: 'x"; id' })).rejects.toThrow(
      /API key must be 20 to 128 letters and digits/,
    );
    expect(names()).toEqual([]);
  });
});
