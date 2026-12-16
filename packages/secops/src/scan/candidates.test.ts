import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandRunner, FetchLike, ScanContext } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { renderScanMarkdown, renderScanSummary } from "../report";
import { createFirebaseScanner } from "../rules/firebase";
import { createSupabaseScanner } from "../rules/supabase";
import { defaultScanners } from "../scanners";
import { createScanContext } from "./context";
import { runScan } from "./run";

const tempDirs: string[] = [];

async function makeTempProject(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-secops-372-"));
  tempDirs.push(dir);
  await mkdir(path.join(dir, ".git"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

const dummyFetch: FetchLike = async () => new Response("", { status: 200 });
const dummyRunner: CommandRunner = {
  async run() {
    return { exitCode: 127, stdout: "", stderr: "" };
  },
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function fakeServiceRoleJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ iss: "supabase", role: "service_role" })).toString(
    "base64url",
  );
  return `${header}.${payload}.fakesignature1234567890`;
}

describe("skip inapplicable SecOps rules while preserving standalone secret detection (#372)", () => {
  it("marks Firebase and Supabase as not applicable on a minimal README + YAML repo and separates them in reports", async () => {
    const root = await makeTempProject({
      "README.md": "# Minimal app\n",
      "opscrew/plan.yaml": "version: 1\n",
    });
    const report = await runScan(root, {
      offline: true,
      fetch: dummyFetch,
      runner: dummyRunner,
      scanners: defaultScanners({ includeExternal: false }),
      version: "0.2.17",
    });

    const firebase = report.scanners.find((s) => s.id === "opscrew-firebase");
    const supabase = report.scanners.find((s) => s.id === "opscrew-supabase");
    expect(firebase).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/^Not applicable:/),
    });
    expect(supabase).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/^Not applicable:/),
    });

    const summary = renderScanSummary(report);
    expect(summary).toContain("Not applicable: opscrew-supabase");
    expect(summary).toContain("opscrew-firebase");
    expect(summary).toContain("Not run: osv (skipped: Offline mode");
    expect(summary).not.toMatch(/Not run:.*opscrew-firebase/);

    const md = renderScanMarkdown(report);
    expect(md).toContain("| opscrew-firebase | not applicable |");
    expect(md).toContain("| opscrew-supabase | not applicable |");
  });

  it("still detects standalone Supabase sb_secret_ and service_role JWT leaks without any Supabase manifest", async () => {
    const sbSecret = `sb_secret_${fakeSecret("cloudflare-token", "cand")}`;
    const jwt = fakeServiceRoleJwt();
    const root = await makeTempProject({
      "README.md": "# No manifest\n",
      "server/admin.ts": `export const k1 = "${sbSecret}";\nexport const k2 = "${jwt}";\n`,
    });
    const report = await runScan(root, {
      offline: true,
      fetch: dummyFetch,
      runner: dummyRunner,
      scanners: defaultScanners({ includeExternal: false }),
      version: "0.2.17",
    });

    // Supabase rule scanner is still skipped as not applicable...
    expect(report.scanners.find((s) => s.id === "opscrew-supabase")?.status).toBe("skipped");
    // ...while opscrew-secrets catches both standalone leaks with masked evidence!
    const secretFindings = report.findings.filter(
      (f) => f.ruleId === "supabase/secret-key-in-source",
    );
    expect(secretFindings).toHaveLength(2);
    for (const f of secretFindings) {
      expect(f.evidence).not.toContain(sbSecret);
      expect(f.evidence).not.toContain(jwt);
    }
  });

  it("preserves critical supabase/service-role-in-client in a Supabase React app and leaves committed .env to envFinding", async () => {
    const jwt = fakeServiceRoleJwt();
    const sbSecret = `sb_secret_${fakeSecret("cloudflare-token", "env")}`;
    const root = await makeTempProject({
      "package.json": JSON.stringify({
        name: "web",
        dependencies: { react: "^19.0.0", "@supabase/supabase-js": "^2.49.0" },
      }),
      "src/App.tsx": `export const key = "${jwt}";\n`,
      ".env": `SUPABASE_SERVICE_ROLE_KEY=${sbSecret}\n`,
    });
    const gitTrackedRunner: CommandRunner = {
      async run(cmd, args) {
        if (cmd === "git" && args[0] === "ls-files") {
          return { exitCode: 0, stdout: "package.json\0src/App.tsx\0.env\0", stderr: "" };
        }
        return { exitCode: 127, stdout: "", stderr: "" };
      },
    };
    const report = await runScan(root, {
      offline: true,
      fetch: dummyFetch,
      runner: gitTrackedRunner,
      scanners: defaultScanners({ includeExternal: false }),
      version: "0.2.17",
    });

    expect(report.scanners.find((s) => s.id === "opscrew-supabase")?.status).toBe("ran");
    const appFindings = report.findings.filter((f) => f.file === "src/App.tsx");
    expect(appFindings).toEqual([
      expect.objectContaining({
        ruleId: "supabase/service-role-in-client",
        severity: "critical",
      }),
    ]);
    const envFindings = report.findings.filter((f) => f.file === ".env");
    expect(envFindings.map((f) => f.ruleId)).toEqual(["secrets/committed-env"]);
  });

  it("reports critical supabase/service-role-in-client on a manifest-less static site", async () => {
    const jwt = fakeServiceRoleJwt();
    const root = await makeTempProject({
      "index.html": `<script>const KEY = "${jwt}";</script>\n`,
    });
    const report = await runScan(root, {
      offline: true,
      fetch: dummyFetch,
      runner: dummyRunner,
      scanners: defaultScanners({ includeExternal: false }),
      version: "0.2.17",
    });

    expect(report.scanners.find((s) => s.id === "opscrew-supabase")?.status).toBe("skipped");
    expect(report.findings).toEqual([
      expect.objectContaining({
        ruleId: "supabase/service-role-in-client",
        severity: "critical",
        file: "index.html",
        source: "opscrew-secrets",
      }),
    ]);
  });

  it("marks Supabase and Firebase available across manifest, Python, nested folder, and *.rules.json paths", async () => {
    const cases: Array<{
      name: string;
      files: Record<string, string>;
      scanner: "supabase" | "firebase";
    }> = [
      {
        name: "nested package.json @supabase/* dep",
        files: {
          "apps/web/package.json": JSON.stringify({
            dependencies: { "@supabase/supabase-js": "^2.49.0" },
          }),
        },
        scanner: "supabase",
      },
      {
        name: "requirements.txt supabase dep",
        files: { "requirements.txt": "fastapi==0.115.0\nsupabase>=2.0.0\n" },
        scanner: "supabase",
      },
      {
        name: "pyproject.toml supabase dep",
        files: { "pyproject.toml": '[project]\ndependencies = ["supabase>=2.0"]\n' },
        scanner: "supabase",
      },
      {
        name: "nested apps/x/supabase/ folder",
        files: { "apps/x/supabase/config.toml": 'project_id = "demo"\n' },
        scanner: "supabase",
      },
      {
        name: "Firebase repo with only *.rules.json",
        files: { "database.rules.json": '{ "rules": { ".read": true, ".write": false } }\n' },
        scanner: "firebase",
      },
    ];

    for (const c of cases) {
      const root = await makeTempProject(c.files);
      const context = await createScanContext(root, {
        offline: true,
        fetch: dummyFetch,
        runner: dummyRunner,
      });
      const scanner = c.scanner === "supabase" ? createSupabaseScanner() : createFirebaseScanner();
      expect(await scanner.isAvailable(context), c.name).toBe(true);
    }
  });

  it("runs Firebase on nested/custom rules referenced by firebase.json and Supabase on SQL signals without a manifest", async () => {
    const root = await makeTempProject({
      "apps/web/firebase.json": JSON.stringify({
        firestore: { rules: "security/custom.rules" },
      }),
      "apps/web/security/custom.rules": [
        "rules_version = '2';",
        "service cloud.firestore {",
        "  match /databases/{database}/documents {",
        "    match /{document=**} { allow read, write: if true; }",
        "  }",
        "}",
      ].join("\n"),
      "db/migrations/001_init.sql": [
        "create table public.profiles (id uuid primary key);",
        "grant select on public.profiles to anon;",
      ].join("\n"),
    });

    const report = await runScan(root, {
      offline: true,
      fetch: dummyFetch,
      runner: dummyRunner,
      scanners: defaultScanners({ includeExternal: false }),
      version: "0.2.17",
    });

    expect(report.scanners.find((s) => s.id === "opscrew-firebase")?.status).toBe("ran");
    expect(report.scanners.find((s) => s.id === "opscrew-supabase")?.status).toBe("ran");
    expect(report.findings.some((f) => f.ruleId === "firebase/open-rules")).toBe(true);
    expect(report.findings.some((f) => f.ruleId === "supabase/rls-disabled")).toBe(true);
  });

  it("reads only manifests (0 source file reads) when Firebase and Supabase are inapplicable on a larger tree", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "plain-app", dependencies: { express: "^4.0.0" } }),
    };
    for (let i = 0; i < 120; i++) {
      files[`src/mod-${i}.ts`] = `export const v${i} = ${i};\n`;
    }
    const root = await makeTempProject(files);
    const base = await createScanContext(root, {
      offline: true,
      fetch: dummyFetch,
      runner: dummyRunner,
    });
    const readPaths: string[] = [];
    const countingContext: ScanContext = {
      ...base,
      async readFile(rel) {
        readPaths.push(rel);
        return base.readFile(rel);
      },
    };

    const firebase = createFirebaseScanner();
    const supabase = createSupabaseScanner();
    expect(await firebase.isAvailable(countingContext)).toBe(false);
    expect(await supabase.isAvailable(countingContext)).toBe(false);
    // Only package.json was read; none of the 120 source files were touched.
    expect(readPaths).toEqual(["package.json"]);
  });
});
