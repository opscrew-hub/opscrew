import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ProjectFacts, ProjectFactsSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectTrustedProxy,
  inspectDjangoTrustedProxy,
  inspectExpressTrustedProxy,
  inspectLaravelTrustedProxy,
  inspectUvicornTrustedProxy,
} from "./trusted-proxy";

const LITERAL_RANGES = "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

function baseFacts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return ProjectFactsSchema.parse({
    name: "demo",
    appDir: ".",
    languages: ["typescript"],
    frameworks: [],
    packageManager: "npm",
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    monorepo: false,
    services: [],
    envVars: [],
    build: {},
    docker: {},
    runtimeVersions: {},
    git: {},
    ...overrides,
  });
}

describe("trusted-proxy inspectors (already configured vs missing vs unsafe wildcard)", () => {
  it("inspects Express trust proxy states accurately", () => {
    expect(
      inspectExpressTrustedProxy('import express from "express";\nconst app = express();\n'),
    ).toMatchObject({
      state: "missing",
    });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.set("trust proxy", true);\n'),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.enable("trust proxy");\n'),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.set("trust proxy", "*");\n'),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectExpressTrustedProxy(
        'const app = express();\napp.set("trust proxy", ["loopback", "uniquelocal"]);\n',
      ),
    ).toMatchObject({ state: "safe" });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.set("trust proxy", 1);\n'),
    ).toMatchObject({ state: "safe" });
    // Later wildcard call after an earlier safe call must still be flagged unsafe-wildcard.
    expect(
      inspectExpressTrustedProxy(
        'const app = express();\napp.set("trust proxy", ["loopback"]);\napp.set("trust proxy", true);\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Commented-out wildcard calls are ignored (treated as missing, never rewritten in comment).
    expect(
      inspectExpressTrustedProxy('const app = express();\n// app.enable("trust proxy");\n'),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectExpressTrustedProxy("const app = express();\n// app.set('trust proxy', true);\n"),
    ).toMatchObject({ state: "missing" });
    // Dynamic expression is not treated as safe.
    expect(
      inspectExpressTrustedProxy(
        'const app = express();\napp.set("trust proxy", isProd ? true : false);\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
  });

  it("inspects Laravel 11+ bootstrap/app.php and legacy TrustProxies.php", () => {
    const bootMissing = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootMissing)).toMatchObject({
      state: "missing",
    });

    const bootWildcard = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: '*');\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootWildcard)).toMatchObject({
      state: "unsafe-wildcard",
    });

    const bootSafe = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: ['172.16.0.0/12']);\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootSafe)).toMatchObject({
      state: "safe",
    });

    // Later wildcard call after an earlier safe call must still be flagged unsafe-wildcard.
    const bootLaterWildcard = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: ['10.0.0.0/8']);\n    $middleware->trustProxies(at: '*');\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootLaterWildcard)).toMatchObject({
      state: "unsafe-wildcard",
    });

    // Commented-out trustProxies() is ignored (treated as missing, never rewritten in comment).
    const bootCommented = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    // $middleware->trustProxies(at: '*');\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootCommented)).toMatchObject({
      state: "missing",
    });

    // Classic Laravel 10 bootstrap/app.php has no ->withMiddleware() and returns undefined.
    const laravel10Boot =
      "<?php\n$app = new Illuminate\\Foundation\\Application($_ENV['APP_BASE_PATH'] ?? dirname(__DIR__));\nreturn $app;\n";
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", laravel10Boot)).toBeUndefined();

    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware { protected $proxies = '*'; }\n",
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware { protected $proxies; }\n",
      ),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware { protected $proxies = ['10.0.0.0/8']; }\n",
      ),
    ).toMatchObject({ state: "safe" });
  });

  it("inspects Django SECURE_PROXY_SSL_HEADER", () => {
    expect(inspectDjangoTrustedProxy("DEBUG = False\n")).toMatchObject({ state: "missing" });
    expect(inspectDjangoTrustedProxy("SECURE_PROXY_SSL_HEADER = None\n")).toMatchObject({
      state: "missing",
    });
    expect(
      inspectDjangoTrustedProxy('SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")\n'),
    ).toMatchObject({ state: "safe" });
  });

  it("inspects uvicorn in Python entrypoints and Dockerfiles (uvicorn, sh -c, and gunicorn UvicornWorker)", () => {
    expect(
      inspectUvicornTrustedProxy("main.py", 'uvicorn.run(app, host="0.0.0.0", port=8000)\n'),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.13\nENV FORWARDED_ALLOW_IPS=\nCMD ["uvicorn", "app:app"]\n',
      )?.state,
    ).toBe("missing");
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        'uvicorn.run(app, host="0.0.0.0", port=8000, proxy_headers=True, forwarded_allow_ips="*")\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        `uvicorn.run(app, host="0.0.0.0", port=8000, proxy_headers=True, forwarded_allow_ips="${LITERAL_RANGES}")\n`,
      ),
    ).toMatchObject({ state: "safe" });

    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]\n',
      ),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["gunicorn", "main:app", "-k", "uvicorn.workers.UvicornWorker", "-b", "0.0.0.0:8000"]\n',
      ),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable inside Dockerfile CMD.
        'FROM python:3.12\nCMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT}"]\n',
      ),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["uvicorn", "main:app", "--proxy-headers", "--forwarded-allow-ips", "*"]\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        `FROM python:3.12\nENV FORWARDED_ALLOW_IPS="${LITERAL_RANGES}"\nCMD ["gunicorn", "main:app", "-k", "uvicorn.workers.UvicornWorker"]\n`,
      ),
    ).toMatchObject({ state: "safe" });
    // Any `*` entry inside a comma-separated list is treated as unsafe-wildcard.
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nENV FORWARDED_ALLOW_IPS="10.0.0.1,*"\nCMD ["uvicorn", "main:app"]\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        'uvicorn.run(app, host="0.0.0.0", port=8000, forwarded_allow_ips="10.0.0.1,*")\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Unquoted comma-separated list with `*` (shell form and inside JSON `sh -c`) is flagged unsafe-wildcard.
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        "FROM python:3.12\nCMD uvicorn app:app --forwarded-allow-ips=10.0.0.1,*\n",
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["sh", "-c", "uvicorn app:app --forwarded-allow-ips=10.0.0.1,*"]\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Continued `\` CMD and split ENTRYPOINT + CMD both surface wildcards.
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        "FROM python:3.12\nCMD uvicorn app:app \\\n  --forwarded-allow-ips=10.0.0.1,*\n",
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nENTRYPOINT ["uvicorn"]\nCMD ["app:app", "--forwarded-allow-ips", "10.0.0.1,*"]\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Nested parens in uvicorn.run() still inspect the full argument list.
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        'uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), forwarded_allow_ips="*")\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Escaped quotes inside JSON `sh -c` CMD (`\"*\"`) and non-literal `uvicorn.run` args are unsafe-wildcard.
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["sh","-c","uvicorn app:app --forwarded-allow-ips=\\"*\\""]\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        'uvicorn.run(app, forwarded_allow_ips=os.getenv("F", "*"))\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Laravel `'**'` is treated as wildcard in both bootstrap/app.php and TrustProxies.php.
    expect(
      inspectLaravelTrustedProxy(
        "bootstrap/app.php",
        "<?php\nreturn Application::configure()->withMiddleware(function (Middleware $middleware) {\n  $middleware->trustProxies(at: '**');\n})->create();\n",
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware {\n  protected $proxies = '**';\n}\n",
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    // Multi-line `/* ... */` block comments are ignored in Express and Laravel.
    expect(
      inspectExpressTrustedProxy('const app = express();\n/*\napp.enable("trust proxy");\n*/\n'),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectLaravelTrustedProxy(
        "bootstrap/app.php",
        "<?php\nreturn Application::configure()->withMiddleware(function (Middleware $middleware) {\n  /*\n  $middleware->trustProxies(at: '*');\n  */\n})->create();\n",
      ),
    ).toMatchObject({ state: "missing" });
    // Multi-line Express literal array is parsed cleanly as safe (never misleading "dynamic expression ([)").
    expect(
      inspectExpressTrustedProxy(
        'const app = express();\napp.set("trust proxy", [\n  "loopback",\n]);\n',
      ),
    ).toMatchObject({ state: "safe" });
  });
});

describe("detectTrustedProxy across repository fixtures", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "opscrew-trusted-proxy-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeFixture(files: Record<string, string>) {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, ...rel.split("/"));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, body, "utf8");
    }
    return Object.keys(files);
  }

  it("detects unsafe wildcard Express and Laravel 11+ bootstrap/app.php", async () => {
    const expressFiles = await writeFixture({
      "src/server.ts":
        'import express from "express";\nconst app = express();\napp.set("trust proxy", true);\n',
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ frameworks: [{ name: "express", path: "." }] }),
        expressFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "express",
        path: "src/server.ts",
        state: "unsafe-wildcard",
      }),
    ]);

    const laravel11Files = await writeFixture({
      "bootstrap/app.php":
        "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n  })\n  ->create();\n",
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ languages: ["php"], frameworks: [{ name: "laravel", path: "." }] }),
        laravel11Files,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "laravel",
        path: "bootstrap/app.php",
        state: "missing",
      }),
    ]);
  });

  it("falls back to TrustProxies.php on Laravel 10 when both bootstrap/app.php and TrustProxies.php exist", async () => {
    const files = await writeFixture({
      "bootstrap/app.php":
        "<?php\n$app = new Illuminate\\Foundation\\Application($_ENV['APP_BASE_PATH'] ?? dirname(__DIR__));\nreturn $app;\n",
      "app/Http/Middleware/TrustProxies.php":
        "<?php\nnamespace App\\Http\\Middleware;\nclass TrustProxies extends Middleware\n{\n    protected $proxies = '*';\n}\n",
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ languages: ["php"], frameworks: [{ name: "laravel", path: "." }] }),
        files,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "laravel",
        path: "app/Http/Middleware/TrustProxies.php",
        state: "unsafe-wildcard",
      }),
    ]);
  });

  it("supports a Django settings/ package layout and honours SECURE_PROXY_SSL_HEADER in any module", async () => {
    const missingFiles = await writeFixture({
      "myproj/settings/__init__.py": "from .base import *\n",
      "myproj/settings/base.py": "DEBUG = False\nALLOWED_HOSTS = ['example.com']\n",
      "myproj/settings/production.py": "from .base import *\n",
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ languages: ["python"], frameworks: [{ name: "django", path: "." }] }),
        missingFiles,
        { djangoSettingsPath: "myproj/settings/production.py" },
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "django",
        path: "myproj/settings/production.py",
        state: "missing",
      }),
    ]);

    const safeFiles = await writeFixture({
      "myproj/settings/production.py":
        'from .base import *\nSECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")\n',
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ languages: ["python"], frameworks: [{ name: "django", path: "." }] }),
        [...missingFiles, ...safeFiles],
        { djangoSettingsPath: "myproj/settings/base.py" },
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "django",
        path: "myproj/settings/base.py",
        state: "safe",
      }),
    ]);
  });

  it("skips dead uvicorn.run() under __main__ when FastAPI runs via CLI, and detects direct python start or user Dockerfile", async () => {
    const pyFiles = await writeFixture({
      "main.py":
        'from fastapi import FastAPI\nimport uvicorn\napp = FastAPI()\nif __name__ == "__main__":\n    uvicorn.run(app, host="0.0.0.0", port=8000)\n',
    });

    // Common FastAPI path (no Dockerfile, CLI start): generated Dockerfile sets ENV FORWARDED_ALLOW_IPS;
    // do not emit a bogus edit on `if __name__ == "__main__": uvicorn.run(...)`.
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({
          languages: ["python"],
          frameworks: [{ name: "fastapi", path: "." }],
          build: { startCommand: "uvicorn main:app --host 0.0.0.0 --port 8000" },
        }),
        pyFiles,
      ),
    ).toEqual([]);

    // Direct Python start (`python main.py`): uvicorn.run() IS the server entrypoint -> detect it.
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({
          languages: ["python"],
          frameworks: [{ name: "fastapi", path: "." }],
          build: { startCommand: "python main.py" },
        }),
        pyFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "uvicorn",
        path: "main.py",
        state: "missing",
      }),
    ]);

    // User Dockerfile running gunicorn UvicornWorker: inspect Dockerfile (not main.py).
    const dfFiles = await writeFixture({
      Dockerfile:
        'FROM python:3.12\nCMD ["gunicorn", "main:app", "-k", "uvicorn.workers.UvicornWorker"]\n',
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({
          languages: ["python"],
          frameworks: [{ name: "fastapi", path: "." }],
          docker: { dockerfile: "Dockerfile" },
        }),
        [...pyFiles, ...dfFiles],
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "uvicorn",
        path: "Dockerfile",
        state: "missing",
      }),
    ]);

    // Wildcard flag in startCommand (e.g. Procfile) is flagged as unsafe-wildcard even without a Dockerfile.
    const procFiles = await writeFixture({
      Procfile: "web: uvicorn app:app --forwarded-allow-ips='*'\n",
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({
          languages: ["python"],
          build: { startCommand: "uvicorn app:app --forwarded-allow-ips='*'" },
        }),
        procFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "uvicorn",
        path: "Procfile",
        state: "unsafe-wildcard",
      }),
    ]);
  });
});
