import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { applyHostPlan } from "./apply";
import {
  appTlsLookCommand,
  DNSSRV_ACME_ENV_FILE,
  DNSSRV_ACME_HOOK_SCRIPT,
  DNSSRV_TLS_SCRIPT,
  dnssrvAcmeTlsStepScripts,
  dnssrvTlsTimer,
  planDnssrvAcmeTls,
  readAppTls,
  renderAppTlsScript,
  renderDnssrvTlsScript,
} from "./dnssrv-acme-tls";
import { hostPlanHash } from "./hash";
import { planAddon } from "./plan";
import { stepScripts } from "./steps";

const TEST_TOKEN = ["dnssrv", "acme", "testtoken0123456789abcdef"].join("_");
const TEST_HOOK = "#!/bin/sh\n# test acme dns01 hook\nexit 0\n";
const TEST_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestsOnlyDoNotUseInProd123456 opscrew-preview";

const HAVE_SH = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("dnssrv-acme-tls host step (#203)", () => {
  it("builds a hash-bound install plan sensitive to domain, URL, token hash, and hook script, with no secret in the plan", () => {
    const base = {
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    };
    const plan = planDnssrvAcmeTls(base);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.id).toBe("dnssrv-acme-tls");
    expect(JSON.stringify(plan)).not.toContain(TEST_TOKEN);

    const hBase = hostPlanHash(plan);
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, domain: "pr.example.com" }))).not.toBe(hBase);
    expect(
      hostPlanHash(planDnssrvAcmeTls({ ...base, dnssrvUrl: "https://dns.staging.example" })),
    ).not.toBe(hBase);
    expect(
      hostPlanHash(planDnssrvAcmeTls({ ...base, tokenSha256: sha256Hex(`${TEST_TOKEN}2`) })),
    ).not.toBe(hBase);
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, hookScript: `${TEST_HOOK}# v2\n` }))).not.toBe(
      hBase,
    );
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, acmeEmail: "ops@example.com" }))).not.toBe(
      hBase,
    );

    const firstStep = plan.steps[0];
    if (firstStep === undefined) throw new Error("expected step");
    const scripts = stepScripts(plan, firstStep);
    expect(scripts.secrets?.names).toEqual(["dnssrvAcmeToken"]);
    expect(scripts.secrets?.required).toBe(true);
    expect(scripts.apply).not.toContain(TEST_TOKEN);
    expect(scripts.check).toContain(DNSSRV_ACME_ENV_FILE);
    expect(scripts.verify).toContain("APP='shop-preview'");
    expect(scripts.verify).toContain("opscrew-dnssrv-tls@$APP.timer");
    expect(dnssrvTlsTimer("shop-preview")).toBe("opscrew-dnssrv-tls@shop-preview.timer");
  });

  it("builds a removal plan with no required secrets", () => {
    const plan = planDnssrvAcmeTls({ app: "shop-preview", remove: true });
    expect(plan.steps).toHaveLength(1);
    const firstStep = plan.steps[0];
    if (firstStep === undefined) throw new Error("expected step");
    const scripts = dnssrvAcmeTlsStepScripts(firstStep);
    expect(scripts.secrets).toBeUndefined();
    expect(scripts.apply).toContain(DNSSRV_ACME_ENV_FILE);
    expect(scripts.apply).toContain(DNSSRV_ACME_HOOK_SCRIPT);
    expect(scripts.apply).toContain(DNSSRV_TLS_SCRIPT);
  });

  it("applies via applyHostPlan delivering dnssrvAcmeToken only on stdin and refusing invalid or missing tokens", async () => {
    const plan = planDnssrvAcmeTls({
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    });
    const hash = hostPlanHash(plan);

    const calls: Array<{ command: string; stdin?: string }> = [];
    const fakeRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options): Promise<CommandResult> {
        calls.push({ command, ...(options?.input !== undefined ? { stdin: options.input } : {}) });
        if (command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes("dnssrv-acme-tls.check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    // Missing token is refused before any apply call.
    await expect(
      applyHostPlan(fakeRemote, plan, {
        approvedHash: hash,
        command: "opscrew provision --env preview",
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow(/ACME DNS-01 token|missing/i);

    // Malformed token is refused before any apply call.
    await expect(
      applyHostPlan(fakeRemote, plan, {
        approvedHash: hash,
        command: "opscrew provision --env preview",
        secrets: { dnssrvAcmeToken: "bad-token-without-prefix" },
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow(/dnssrv_acme_/);

    calls.length = 0;
    const result = await applyHostPlan(fakeRemote, plan, {
      approvedHash: hash,
      command: "opscrew provision --env preview",
      secrets: { dnssrvAcmeToken: TEST_TOKEN },
      verifyLogin: async () => true,
    });
    expect(result.applied).toEqual(["dnssrv-acme-tls"]);

    const applyCall = calls.find((c) => c.command.includes("dnssrv-acme-tls.apply"));
    expect(applyCall).toBeDefined();
    expect(applyCall?.command).not.toContain(TEST_TOKEN);
    expect(applyCall?.stdin?.split("\n")[0]).toBe(TEST_TOKEN);
    // Token line + 5 base64 payload lines (hook, tlsScript, service, timer, drop-in).
    expect((applyCall?.stdin ?? "").trimEnd().split("\n")).toHaveLength(6);
  });

  it("redacts dnssrvAcmeToken if the remote command echoes it on stderr", async () => {
    const plan = planDnssrvAcmeTls({
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    });
    const fakeRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command): Promise<CommandResult> {
        if (command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes("dnssrv-acme-tls.check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "", timedOut: false };
        }
        if (command.includes("dnssrv-acme-tls.apply")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `certbot failed while reading ${TEST_TOKEN}`,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    let caught: Error | undefined;
    try {
      await applyHostPlan(fakeRemote, plan, {
        approvedHash: hostPlanHash(plan),
        command: "opscrew provision --env preview",
        secrets: { dnssrvAcmeToken: TEST_TOKEN },
        verifyLogin: async () => true,
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).not.toContain(TEST_TOKEN);
  });

  it("planAddon('previews') with tlsMode: 'dnssrv-acme' omits previewTls secret and does not read cert from stdin", () => {
    const files = {
      "bin/opscrew-preview": "#!/bin/sh\nexit 0\n",
      "template/compose.yaml": "services:\n  web:\n    image: nginx:alpine\n",
    };
    const dnssrvPlan = planAddon("previews", {
      app: "shop-preview",
      runAs: "login",
      repository: "acme/shop",
      enable: {
        files,
        publicKey: TEST_PUBLIC_KEY,
        valueNames: ["API_KEY"],
        tlsMode: "dnssrv-acme",
      },
    });
    const dnssrvStep = dnssrvPlan.steps[0];
    if (dnssrvStep === undefined) throw new Error("expected dnssrv step");
    const dnssrvScripts = stepScripts(dnssrvPlan, dnssrvStep);
    expect(dnssrvScripts.secrets?.names).toEqual(["previewValues"]);
    expect(dnssrvScripts.apply).not.toContain("The previews' certificate did not arrive");
    expect(dnssrvScripts.apply).toContain("dnssrv-acme-tls");
    expect(dnssrvScripts.verify).toContain("origin.pem");
    expect(dnssrvScripts.verify).toContain("origin.key");

    const cfPlan = planAddon("previews", {
      app: "shop-preview",
      runAs: "login",
      repository: "acme/shop",
      enable: {
        files,
        publicKey: TEST_PUBLIC_KEY,
        valueNames: ["API_KEY"],
      },
    });
    const cfStep = cfPlan.steps[0];
    if (cfStep === undefined) throw new Error("expected cf step");
    const cfScripts = stepScripts(cfPlan, cfStep);
    expect(cfScripts.secrets?.names).toEqual(["previewValues", "previewTls"]);
  });

  it.skipIf(!HAVE_SH)("every generated shell script passes POSIX sh -n syntax check", () => {
    const installPlan = planDnssrvAcmeTls({
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      acmeEmail: "ops@example.com",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    });
    const removePlan = planDnssrvAcmeTls({ app: "shop-preview", remove: true });
    const installStep = installPlan.steps[0];
    const removeStep = removePlan.steps[0];
    if (installStep === undefined || removeStep === undefined) throw new Error("expected steps");
    const installScripts = dnssrvAcmeTlsStepScripts(installStep);
    const removeScripts = dnssrvAcmeTlsStepScripts(removeStep);

    for (const [label, script] of [
      ["renderDnssrvTlsScript", renderDnssrvTlsScript()],
      ["install.check", installScripts.check],
      ["install.preApply", installScripts.preApply ?? ""],
      ["install.apply", installScripts.apply],
      ["install.verify", installScripts.verify],
      ["remove.check", removeScripts.check],
      ["remove.apply", removeScripts.apply],
      ["remove.verify", removeScripts.verify],
    ]) {
      const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", timeout: 60_000 });
      expect(res.status, `${label}: ${res.stderr}`).toBe(0);
    }
  });

  it.skipIf(!HAVE_SH)(
    "renderDnssrvTlsScript obtains a wildcard cert via certbot + hook and installs origin.pem/origin.key",
    () => {
      const root = makeTempDir("opscrew-dnssrv-tls-");
      const binDir = join(root, "bin");
      const edgeDir = join(root, "edge");
      const leLive = join(root, "le-live");
      const envFile = join(root, "dnssrv-acme.env");
      const hookPath = join(root, "opscrew-acme-dns01");
      const scriptPath = join(root, "opscrew-dnssrv-tls.sh");
      const certbotArgsLog = join(root, "certbot.args");
      const dockerArgsLog = join(root, "docker.args");

      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        envFile,
        `OPSCREW_DNSSRV_ACME_TOKEN=${TEST_TOKEN}\nOPSCREW_DNSSRV_URL=https://dns.opscrew.dev\n`,
        { mode: 0o600 },
      );
      writeFileSync(hookPath, TEST_HOOK, { mode: 0o755 });
      writeFileSync(scriptPath, renderDnssrvTlsScript(), { mode: 0o755 });

      const certbotStub = `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "${certbotArgsLog.replace(/\\/g, "/")}"
mkdir -p "${leLive.replace(/\\/g, "/")}/shop-preview-wildcard"
printf '%s\\n' "-----BEGIN CERTIFICATE-----" "MOCKCERT" "-----END CERTIFICATE-----" > "${leLive.replace(/\\/g, "/")}/shop-preview-wildcard/fullchain.pem"
printf '%s\\n' "-----BEGIN PRIVATE KEY-----" "MOCKKEY" "-----END PRIVATE KEY-----" > "${leLive.replace(/\\/g, "/")}/shop-preview-wildcard/privkey.pem"
`;
      const dockerStub = `#!/bin/sh
set -eu
if [ "$1" = "ps" ]; then
  echo "caddy-container-123"
  exit 0
fi
printf '%s\\n' "$@" > "${dockerArgsLog.replace(/\\/g, "/")}"
`;
      writeFileSync(join(binDir, "certbot"), certbotStub, { mode: 0o755 });
      writeFileSync(join(binDir, "docker"), dockerStub, { mode: 0o755 });
      chmodSync(join(binDir, "certbot"), 0o755);
      chmodSync(join(binDir, "docker"), 0o755);

      const toSh = (p: string) => p.replace(/\\/g, "/");
      const res = spawnSync("sh", [toSh(scriptPath)], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          OPSCREW_APP: "shop-preview",
          OPSCREW_WILDCARD_DOMAIN: "preview.example.com",
          OPSCREW_ACME_EMAIL: "ops@example.com",
          OPSCREW_DNSSRV_ACME_ENV: toSh(envFile),
          OPSCREW_ACME_HOOK: toSh(hookPath),
          OPSCREW_EDGE_DIR: toSh(edgeDir),
          OPSCREW_LE_LIVE_DIR: toSh(leLive),
        },
      });
      expect(res.status, res.stderr).toBe(0);

      const certbotArgs = readFileSync(certbotArgsLog, "utf8");
      expect(certbotArgs).toContain("--manual-auth-hook");
      expect(certbotArgs).toContain("--manual-cleanup-hook");
      expect(certbotArgs).toContain("*.preview.example.com");
      expect(certbotArgs).toContain("--email");
      expect(certbotArgs).toContain("ops@example.com");

      const certPath = join(edgeDir, "tls", "shop-preview", "origin.pem");
      const keyPath = join(edgeDir, "tls", "shop-preview", "origin.key");
      expect(existsSync(certPath)).toBe(true);
      expect(existsSync(keyPath)).toBe(true);
      expect(readFileSync(certPath, "utf8")).toContain("MOCKCERT");
      expect(readFileSync(keyPath, "utf8")).toContain("MOCKKEY");
      if (process.platform !== "win32") {
        expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      }

      // Caddy loads the configuration through its admin API, with no second Caddy in its container.
      const dockerArgs = readFileSync(dockerArgsLog, "utf8").trim().split("\n");
      expect(dockerArgs.slice(0, 3)).toEqual(["exec", "caddy-container-123", "curl"]);
      expect(dockerArgs).toContain("http://127.0.0.1:2019/load");
      // The configuration is the same as before the renewal: Caddy loads it only when told to.
      expect(dockerArgs).toContain("Cache-Control:must-revalidate");

      // Negative: invalid app name is refused before calling certbot.
      const badApp = spawnSync("sh", [toSh(scriptPath)], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          OPSCREW_APP: "../evil",
          OPSCREW_WILDCARD_DOMAIN: "preview.example.com",
          OPSCREW_DNSSRV_ACME_ENV: toSh(envFile),
          OPSCREW_ACME_HOOK: toSh(hookPath),
          OPSCREW_EDGE_DIR: toSh(edgeDir),
          OPSCREW_LE_LIVE_DIR: toSh(leLive),
        },
      });
      expect(badApp.status).not.toBe(0);
      expect(badApp.stderr).toContain("invalid OPSCREW_APP");
    },
  );
});

describe("the app's own names (dnssrv-acme-tls for an app behind an edge, #599)", () => {
  const base = {
    names: "app" as const,
    app: "shop",
    domain: "shop.example.com",
    www: true,
    dnssrvUrl: "https://dns.opscrew.dev",
    tokenSha256: sha256Hex(TEST_TOKEN),
    hookScript: TEST_HOOK,
  };
  const stepOf = (options: Parameters<typeof planDnssrvAcmeTls>[0]) => {
    const step = planDnssrvAcmeTls(options).steps[0];
    if (step === undefined) throw new Error("expected step");
    return step;
  };

  it("keeps the previews' plan, hash and scripts, and says why their renewal changed (#607)", () => {
    const wildcard = {
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: "a".repeat(64),
      hookScript: TEST_HOOK,
    };
    const step = stepOf(wildcard);
    expect(Object.keys(step.params)).not.toContain("names");
    expect(step.reason).toContain("the proxy loads each renewed certificate");
    expect(sha256Hex(JSON.stringify([step, dnssrvAcmeTlsStepScripts(step)]))).toBe(
      "54b34145eb8efc4f6e6343a5d3c52b849d6cb231347e2c312f0d70fef1811ffe",
    );
    const removal = stepOf({ app: "shop-preview", remove: true });
    expect(sha256Hex(JSON.stringify([removal, dnssrvAcmeTlsStepScripts(removal)]))).toBe(
      "f0a86733a8723c3c2687b406c1ebf1d31db90e0e3cb78aea6f6b76390619e8ae",
    );
  });

  it("has a token file, hook, script, timer and folder of its own, never the previews'", () => {
    const step = stepOf(base);
    const scripts = dnssrvAcmeTlsStepScripts(step);
    const removal = dnssrvAcmeTlsStepScripts(stepOf({ names: "app", app: "shop", remove: true }));
    for (const text of [scripts.check, scripts.apply, scripts.verify, removal.apply]) {
      expect(text).toContain("/etc/opscrew/dnssrv-acme-shop.env");
      expect(text).toContain("opscrew-app-tls@$APP.timer");
      expect(text).toContain("/srv/edge/tls/.dns01-shop");
      expect(text).not.toContain(DNSSRV_ACME_ENV_FILE);
      expect(text).not.toContain(`'${DNSSRV_ACME_HOOK_SCRIPT}'`);
      expect(text).not.toContain("opscrew-dnssrv-tls");
    }
    expect(JSON.stringify(step)).not.toContain(TEST_TOKEN);
    expect(step.title).toContain("shop.example.com");
    expect(step.title).not.toContain("wildcard");
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, www: false }))).not.toBe(
      hostPlanHash(planDnssrvAcmeTls(base)),
    );
  });

  /** The zone at a DNS provider instead of OpsCrew Managed DNS (#607). */
  const { dnssrvUrl: _url, ...names } = base;
  const elsewhere = {
    ...names,
    dns: { id: "bunny", displayName: "Bunny.net", zone: "example.com", zoneId: 4321 },
  };

  it("takes a zone at another DNS provider, with a hook and a token of that provider (#607)", () => {
    const step = stepOf(elsewhere);
    const scripts = dnssrvAcmeTlsStepScripts(step);
    expect(scripts.secrets?.names).toEqual(["acmeDns01Token"]);
    expect(step.title).toContain("Bunny.net");
    for (const text of [scripts.check, scripts.apply]) {
      expect(text).toContain("/usr/local/lib/opscrew/opscrew-acme-dns01-bunny");
      expect(text).toContain("4321/example.com");
      expect(text).toContain("OPSCREW_ACME_DNS01_TOKEN=");
      expect(text).toContain("OPSCREW_ACME_DNS01_ZONE=");
      expect(text).not.toMatch(/OPSCREW_DNSSRV_ACME_TOKEN|DNSSRV_URL|dnssrv_acme_\*/);
    }
    // The timer's runs find the same hook through the unit's drop-in.
    const dropIn = Buffer.from(scripts.payload?.trimEnd().split("\n").at(-1) ?? "", "base64");
    expect(dropIn.toString("utf8")).toContain(
      "Environment=OPSCREW_ACME_HOOK=/usr/local/lib/opscrew/opscrew-acme-dns01-bunny",
    );
    expect(JSON.stringify(step)).not.toContain(TEST_TOKEN);
    // Another zone or provider is another plan.
    expect(hostPlanHash(planDnssrvAcmeTls(elsewhere))).not.toBe(
      hostPlanHash(planDnssrvAcmeTls({ ...elsewhere, dns: { ...elsewhere.dns, zoneId: 1 } })),
    );
  });

  it("removes every provider's hook with the last app", () => {
    const { apply } = dnssrvAcmeTlsStepScripts(stepOf({ names: "app", app: "shop", remove: true }));
    expect(apply).toContain("/usr/local/lib/opscrew/opscrew-acme-dns01-*");
  });

  it("refuses a zone that could change the token's file", () => {
    expect(() =>
      stepOf({ ...elsewhere, dns: { ...elsewhere.dns, zone: "example.com\nX=1" } }),
    ).toThrow();
    expect(() => stepOf({ ...elsewhere, dns: { ...elsewhere.dns, id: "../x" } })).toThrow();
  });

  it.skipIf(!HAVE_SH)("every script of it passes POSIX sh -n", () => {
    const install = dnssrvAcmeTlsStepScripts(stepOf(base));
    const provider = dnssrvAcmeTlsStepScripts(stepOf(elsewhere));
    const removal = dnssrvAcmeTlsStepScripts(stepOf({ names: "app", app: "shop", remove: true }));
    for (const script of [
      renderAppTlsScript(),
      provider.check,
      provider.apply,
      provider.verify,
      install.check,
      install.apply,
      install.verify,
      removal.check,
      removal.apply,
      removal.verify,
    ]) {
      const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", timeout: 60_000 });
      expect(res.status, res.stderr).toBe(0);
    }
  });

  it.skipIf(!HAVE_SH || process.platform === "win32").each([
    ["yes", ["shop.example.com", "*.shop.example.com"], "caddy"],
    ["no", ["shop.example.com"], "nginx"],
    ["no", ["shop.example.com"], "openlitespeed"],
  ])("gets the domain (www: %s) as %j and reloads %s", (www, names, proxy) => {
    const root = makeTempDir("opscrew-app-tls-");
    const bin = join(root, "bin");
    const live = join(root, "live");
    mkdirSync(bin, { recursive: true });
    const envFile = join(root, "acme.env");
    writeFileSync(envFile, "", { mode: 0o600 });
    const hook = join(root, "hook");
    writeFileSync(hook, TEST_HOOK, { mode: 0o755 });
    const script = join(root, "tls.sh");
    writeFileSync(script, renderAppTlsScript(), { mode: 0o755 });
    writeFileSync(
      join(bin, "certbot"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/args"\nmkdir -p "${live}/shop-dns01"\necho cert > "${live}/shop-dns01/fullchain.pem"\necho key > "${live}/shop-dns01/privkey.pem"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh\nif [ "$1" = ps ]; then case "$*" in *service=${proxy}*) echo cid ;; esac; exit 0; fi\necho "$*" >> "${root}/docker"\n`,
      { mode: 0o755 },
    );
    const res = spawnSync("sh", [script], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        OPSCREW_APP: "shop",
        OPSCREW_DOMAIN: "shop.example.com",
        OPSCREW_DOMAIN_WWW: www,
        OPSCREW_DNSSRV_ACME_ENV: envFile,
        OPSCREW_ACME_HOOK: hook,
        OPSCREW_EDGE_DIR: join(root, "edge"),
        OPSCREW_LE_LIVE_DIR: live,
      },
    });
    expect(res.status, res.stderr).toBe(0);
    const args = readFileSync(join(root, "args"), "utf8").trimEnd().split("\n");
    expect(args.flatMap((arg, i) => (args[i - 1] === "-d" ? [arg] : []))).toEqual(names);
    expect(readFileSync(join(root, "edge/tls/.dns01-shop/origin.pem"), "utf8")).toBe("cert\n");
    expect(statSync(join(root, "edge/tls/.dns01-shop/origin.key")).mode & 0o777).toBe(0o600);
    const reloads = readFileSync(join(root, "docker"), "utf8").trimEnd().split("\n");
    expect(reloads).toHaveLength(1);
    // Caddy skips a configuration it has already, and with it the new certificate's files.
    if (proxy === "caddy") expect(reloads[0]).toContain("-H Cache-Control:must-revalidate");
  });

  it.skipIf(!HAVE_SH || process.platform === "win32")(
    "reloads for a new certificate only, and tries a reload that failed again (#607)",
    () => {
      for (const [render, variables, cert, dir] of [
        [renderAppTlsScript, { OPSCREW_DOMAIN: "shop.example.com" }, "shop-dns01", ".dns01-shop"],
        [
          renderDnssrvTlsScript,
          { OPSCREW_WILDCARD_DOMAIN: "preview.example.com" },
          "shop-wildcard",
          "shop",
        ],
      ] as const) {
        const root = makeTempDir("opscrew-tls-reload-");
        const [bin, live, tls] = [
          join(root, "bin"),
          join(root, "live"),
          join(root, "edge/tls", dir),
        ];
        mkdirSync(bin, { recursive: true });
        const [envFile, hook, script] = [
          join(root, "env"),
          join(root, "hook"),
          join(root, "tls.sh"),
        ];
        writeFileSync(envFile, "", { mode: 0o600 });
        writeFileSync(hook, TEST_HOOK, { mode: 0o755 });
        writeFileSync(script, render(), { mode: 0o755 });
        writeFileSync(
          join(bin, "certbot"),
          `#!/bin/sh\nmkdir -p "${live}/${cert}"\ncat "${root}/issued" > "${live}/${cert}/fullchain.pem"\necho key > "${live}/${cert}/privkey.pem"\n`,
          { mode: 0o755 },
        );
        writeFileSync(
          join(bin, "docker"),
          `#!/bin/sh\nif [ "$1" = ps ]; then [ ! -e "${root}/daemon-down" ] || exit 1; case "$*" in *service=caddy*) [ -e "${root}/stopped" ] || echo cid ;; esac; exit 0; fi\necho reload >> "${root}/docker"\n[ ! -e "${root}/broken" ]\n`,
          { mode: 0o755 },
        );
        const run = (issued: string, env = {}) => {
          writeFileSync(join(root, "issued"), issued);
          rmSync(join(root, "docker"), { force: true });
          const res = spawnSync("sh", [script], {
            encoding: "utf8",
            timeout: 60_000,
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH ?? ""}`,
              OPSCREW_APP: "shop",
              OPSCREW_DNSSRV_ACME_ENV: envFile,
              OPSCREW_ACME_HOOK: hook,
              OPSCREW_EDGE_DIR: join(root, "edge"),
              OPSCREW_LE_LIVE_DIR: live,
              ...variables,
              ...env,
            },
          });
          expect(res.status, res.stderr).toBe(0);
          return {
            reloads: existsSync(join(root, "docker")) ? 1 : 0,
            waiting: existsSync(join(tls, ".reload")),
          };
        };
        const flag = (name: string, on: boolean) =>
          on ? writeFileSync(join(root, name), "") : rmSync(join(root, name));
        expect(run("one")).toEqual({ reloads: 1, waiting: false });
        // Nothing new: the connections of the server's other apps stay open.
        expect(run("one")).toEqual({ reloads: 0, waiting: false });
        flag("broken", true);
        expect(run("two")).toEqual({ reloads: 1, waiting: true });
        flag("broken", false);
        expect(run("two")).toEqual({ reloads: 1, waiting: false });
        flag("daemon-down", true);
        expect(run("three")).toEqual({ reloads: 0, waiting: true });
        flag("daemon-down", false);
        expect(run("three")).toEqual({ reloads: 1, waiting: false });
        // A run cut off after the files and before the reload left the marker.
        mkdirSync(join(tls, ".reload"));
        expect(run("three")).toEqual({ reloads: 1, waiting: false });
        // A proxy that doesn't run reads the files when it starts.
        flag("stopped", true);
        expect(run("four")).toEqual({ reloads: 0, waiting: false });
        flag("stopped", false);
        // Installed by a host plan: an earlier script may have left the old certificate loaded.
        expect(run("four", { OPSCREW_TLS_RELOAD: "yes" })).toEqual({ reloads: 1, waiting: false });
      }
    },
  );

  it("makes Caddy read the certificate again although its configuration is the same", () => {
    expect(renderAppTlsScript()).toContain("-H Cache-Control:must-revalidate");
  });

  it("reads through which DNS provider the server renews its certificate (#607)", async () => {
    const run = async () => ({
      exitCode: 0,
      stdout:
        "look=app-tls\nEnvironment=OPSCREW_DOMAIN=shop.example.com\nEnvironment=OPSCREW_DOMAIN_WWW=no\nEnvironment=OPSCREW_ACME_HOOK=/usr/local/lib/opscrew/opscrew-acme-dns01-bunny\ntimer=yes\nfiles=yes\ncertificate=yes\n",
      stderr: "",
    });
    expect((await readAppTls({ host: "server", run }, "shop"))?.renews).toEqual({
      domain: "shop.example.com",
      www: false,
      dns: "bunny",
    });
  });

  it("refuses a step that names only part of a zone (#607)", () => {
    const step = stepOf(elsewhere);
    const { dnsZoneId: _id, ...params } = step.params;
    expect(() => dnssrvAcmeTlsStepScripts({ ...step, params })).toThrow(/neither the zone nor/);
  });

  it("reads which certificate the server renews, and what is left of one", async () => {
    const look = (stdout: string, exitCode = 0) =>
      readAppTls({ host: "server", run: async () => ({ exitCode, stdout, stderr: "" }) }, "shop");
    const dropIn =
      "[Service]\nEnvironment=OPSCREW_DOMAIN=shop.example.com\nEnvironment=OPSCREW_DOMAIN_WWW=yes\n";
    expect(await look(`look=app-tls\n${dropIn}timer=yes\nfiles=yes\ncertificate=yes\n`)).toEqual({
      renews: { domain: "shop.example.com", www: true },
      left: true,
      files: true,
    });
    // Without the certificate or the timer nothing is renewed, but something is left.
    expect(await look(`look=app-tls\n${dropIn}files=yes\n`)).toEqual({ left: true, files: true });
    expect(await look("look=app-tls\nfiles=yes\ncertificate=yes\n")).toEqual({
      left: true,
      files: true,
    });
    expect(await look("look=app-tls\n")).toEqual({ left: false, files: false });
    expect(await look("ready\n")).toBeUndefined();
    expect(await look("look=app-tls\n", 255)).toBeUndefined();
  });

  it.skipIf(!HAVE_SH)("the look at the server passes POSIX sh -n", () => {
    const res = spawnSync("sh", ["-n"], {
      input: appTlsLookCommand("shop"),
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(res.status, res.stderr).toBe(0);
  });
});
