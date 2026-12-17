import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Finding } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  checkPythonRuntimeConfig,
  type PythonRuntimeConfigInput,
  type PythonRuntimeFile,
} from "./config";

const PIN = `sha256:${"a".repeat(64)}`;
/** The ranges OpsCrew's images trust forwarded headers from. */
const PRIVATE = "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

/** A Dockerfile whose final stage ends with `final`. */
function dockerfile(final: string[], extra: string[] = []): PythonRuntimeFile {
  return {
    path: "Dockerfile",
    content: [
      `FROM python:3.13-slim@${PIN} AS build`,
      "ENV DEBUG=1",
      'CMD ["uvicorn", "main:app", "--reload"]',
      `FROM python:3.13-slim@${PIN}`,
      "ENV PYTHONUNBUFFERED=1 PORT=8000",
      ...extra,
      "WORKDIR /app",
      "COPY . .",
      "USER 10001:10001",
      ...final,
      "",
    ].join("\n"),
  };
}

const settings = (lines: string[], path = "config/settings.py"): PythonRuntimeFile => ({
  path,
  content: ["import os", "", ...lines, ""].join("\n"),
});

function check(
  input: Partial<PythonRuntimeConfigInput> & Pick<PythonRuntimeConfigInput, "files">,
): Finding[] {
  return checkPythonRuntimeConfig({ framework: "python", ...input });
}

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);

const GUNICORN = `CMD ["gunicorn", "--bind=0.0.0.0:8000", "--forwarded-allow-ips=${PRIVATE}", "config.wsgi:application"]`;

describe("checkPythonRuntimeConfig: hardened output passes", () => {
  it("passes a server that trusts forwarded headers from private ranges only", () => {
    expect(check({ files: [dockerfile([GUNICORN])] })).toEqual([]);
    expect(
      check({
        files: [
          dockerfile([
            `CMD ["uvicorn", "main:app", "--host=0.0.0.0", "--proxy-headers", "--forwarded-allow-ips", "${PRIVATE}"]`,
          ]),
        ],
        env: { FORWARDED_ALLOW_IPS: PRIVATE, DEBUG: "false", DJANGO_DEBUG: "0" },
      }),
    ).toEqual([]);
  });

  it("reads only the final stage's environment and commands", () => {
    // The build stage of `dockerfile()` sets DEBUG=1 and runs uvicorn --reload.
    expect(check({ files: [dockerfile(['CMD ["daphne", "config.asgi:application"]'])] })).toEqual(
      [],
    );
  });

  it("passes Django settings that read the key from the environment and stop without it", () => {
    for (const line of [
      'SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]',
      'SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY")',
      'SECRET_KEY = os.getenv("SECRET_KEY", "")',
      'SECRET_KEY = env("SECRET_KEY")',
      'SECRET_KEY: str = env.str("SECRET_KEY")',
      'SECRET_KEY = config("SECRET_KEY", cast=str)',
      'SECRET_KEY = Path("/run/secrets/django_key").read_text().strip()',
      'SECRET_KEY = open(os.path.join(BASE_DIR, "key.txt")).read()',
      "SECRET_KEY = os.environ.get(\n    'DJANGO_SECRET_KEY',\n)",
    ]) {
      expect(check({ framework: "django", files: [settings([line])] }), line).toEqual([]);
    }
  });

  it("passes Django settings that take the scheme from X-Forwarded-Proto", () => {
    const files = [
      settings([
        'SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]',
        'SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")',
        "DEBUG = False",
      ]),
    ];
    expect(check({ framework: "django", files })).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: --reload", () => {
  it.each([
    ["uvicorn", 'CMD ["uvicorn", "main:app", "--reload"]'],
    ["python -m uvicorn", 'CMD ["python", "-m", "uvicorn", "main:app", "--reload"]'],
    ["gunicorn in a shell", "CMD gunicorn --reload config.wsgi:application"],
    ["granian", 'CMD ["sh", "-c", "exec granian --interface asgi --reload main:app"]'],
    ["hypercorn", 'ENTRYPOINT ["/venv/bin/hypercorn", "--reload", "main:app"]'],
    ["flask", 'CMD ["flask", "run", "--reload"]'],
  ])("refuses %s --reload", (_name, line) => {
    const findings = check({ files: [dockerfile([line])] });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 9, category: "config" });
    expect(findings[0]?.description).toContain("--reload");
    expect(findings[0]?.remediation).toMatch(/Remove --reload/);
  });

  it("refuses --reload in a start script and in GUNICORN_CMD_ARGS", () => {
    const script = {
      path: "docker/start.sh",
      content: "#!/bin/sh\nset -e\nexec uvicorn main:app \\\n  --host 0.0.0.0 --reload\n",
    };
    const inScript = check({ files: [script] });
    expect(rules(inScript)).toEqual(["high python-runtime/reload"]);
    expect(inScript[0]).toMatchObject({ file: "docker/start.sh", line: 3 });

    const inEnv = check({
      files: [dockerfile([GUNICORN], ['ENV GUNICORN_CMD_ARGS="--reload --workers=2"'])],
    });
    expect(rules(inEnv)).toEqual(["high python-runtime/reload"]);
    expect(inEnv[0]).toMatchObject({ file: "Dockerfile", line: 6 });
    expect(inEnv[0]?.description).toContain("GUNICORN_CMD_ARGS");
  });

  it("refuses the servers' reload variables and gunicorn.conf.py's reload", () => {
    expect(rules(check({ files: [], env: { UVICORN_RELOAD: "true" } }))).toEqual([
      "high python-runtime/reload",
    ]);
    expect(rules(check({ files: [], env: { GRANIAN_RELOAD: "1" } }))).toEqual([
      "high python-runtime/reload",
    ]);
    expect(check({ files: [], env: { UVICORN_RELOAD: "false", GRANIAN_RELOAD: "0" } })).toEqual([]);
    const conf = { path: "gunicorn.conf.py", content: "workers = 2\nreload = True\n" };
    const findings = check({ files: [conf] });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({ file: "gunicorn.conf.py", line: 2 });
  });

  it("leaves other commands and other reload flags alone", () => {
    expect(
      check({
        files: [
          dockerfile([
            'HEALTHCHECK CMD ["python", "healthcheck.py", "--reload"]',
            'CMD ["gunicorn", "--reload-engine=poll", "config.wsgi:application"]',
          ]),
          { path: "gunicorn.conf.py", content: "# reload = True\nreload = False\n" },
        ],
      }),
    ).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: debug", () => {
  it.each([
    ["DEBUG", "True"],
    ["DJANGO_DEBUG", "1"],
    ["FLASK_DEBUG", "1"],
    ["DEBUG", "yes"],
  ])("refuses %s=%s in the image's environment", (name, value) => {
    const findings = check({ files: [dockerfile([GUNICORN], [`ENV ${name}=${value}`])] });
    expect(rules(findings)).toEqual(["high python-runtime/debug"]);
    expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 6 });
    expect(findings[0]?.title).toBe(`${name} is on in production`);
    expect(findings[0]?.remediation).toContain(`${name}`);
  });

  it("refuses it in the container's environment, which overrides the image's", () => {
    const files = [dockerfile([GUNICORN], ["ENV DJANGO_DEBUG=0"])];
    const findings = check({ files, env: { DJANGO_DEBUG: "1" } });
    expect(rules(findings)).toEqual(["high python-runtime/debug"]);
    expect(findings[0]?.file).toBeUndefined();
    expect(
      check({ files: [dockerfile([GUNICORN], ["ENV DEBUG=1"])], env: { DEBUG: "0" } }),
    ).toEqual([]);
  });

  it.each(["false", "False", "0", "", "no", "off", "$DEBUG"])("passes DEBUG=%j", (value) => {
    expect(check({ files: [], env: { DEBUG: value, DJANGO_DEBUG: value } })).toEqual([]);
  });

  it("refuses flask --debug", () => {
    for (const line of [
      'CMD ["flask", "--debug", "run"]',
      "CMD flask run --debug --host 0.0.0.0",
    ]) {
      const findings = check({ framework: "flask", files: [dockerfile([line])] });
      expect(rules(findings), line).toEqual(["high python-runtime/debug"]);
      expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 9 });
    }
  });
});

describe("checkPythonRuntimeConfig: proxy trust", () => {
  it.each([
    ["--forwarded-allow-ips=*", 'CMD ["gunicorn", "--forwarded-allow-ips=*", "app:app"]'],
    ["--forwarded-allow-ips '*'", "CMD uvicorn main:app --proxy-headers --forwarded-allow-ips '*'"],
    ["a list with *", 'CMD ["uvicorn", "main:app", "--forwarded-allow-ips", "127.0.0.1, *"]'],
    ["0.0.0.0/0", 'CMD ["gunicorn", "--forwarded-allow-ips=0.0.0.0/0", "app:app"]'],
    ["::/0", 'CMD ["gunicorn", "--forwarded-allow-ips=10.0.0.0/8,::/0", "app:app"]'],
  ])("warns on %s", (_name, line) => {
    const findings = check({ files: [dockerfile([line])] });
    expect(rules(findings)).toEqual(["medium python-runtime/forwarded-allow-ips"]);
    expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 9 });
    expect(findings[0]?.remediation).toContain(PRIVATE);
  });

  it("warns on FORWARDED_ALLOW_IPS=*, GUNICORN_CMD_ARGS and gunicorn.conf.py", () => {
    const inImage = check({ files: [dockerfile([GUNICORN], ['ENV FORWARDED_ALLOW_IPS="*"'])] });
    expect(rules(inImage)).toEqual(["medium python-runtime/forwarded-allow-ips"]);
    expect(inImage[0]).toMatchObject({ file: "Dockerfile", line: 6 });

    expect(rules(check({ files: [], env: { FORWARDED_ALLOW_IPS: "*" } }))).toEqual([
      "medium python-runtime/forwarded-allow-ips",
    ]);
    expect(
      rules(check({ files: [], env: { GUNICORN_CMD_ARGS: "--forwarded-allow-ips='*'" } })),
    ).toEqual(["medium python-runtime/forwarded-allow-ips"]);

    const conf = {
      path: "deploy/gunicorn.conf.py",
      content: 'bind = "0.0.0.0:8000"\nforwarded_allow_ips = "*"\n',
    };
    const inConf = check({ files: [conf] });
    expect(rules(inConf)).toEqual(["medium python-runtime/forwarded-allow-ips"]);
    expect(inConf[0]).toMatchObject({ file: "deploy/gunicorn.conf.py", line: 2 });
  });

  it("passes an address of the user's own proxy and a value read from a variable", () => {
    expect(
      check({
        files: [
          dockerfile([
            'CMD ["sh", "-c", "gunicorn --forwarded-allow-ips=$FORWARDED_ALLOW_IPS app:app"]',
          ]),
          { path: "gunicorn.conf.py", content: 'forwarded_allow_ips = "203.0.113.7"\n' },
        ],
        env: { FORWARDED_ALLOW_IPS: "203.0.113.7,10.0.0.0/8" },
      }),
    ).toEqual([]);
  });

  it("warns on Daphne's --proxy-headers, and only on Daphne's", () => {
    const findings = check({
      files: [
        dockerfile([
          'CMD ["daphne", "--proxy-headers", "-b", "0.0.0.0", "config.asgi:application"]',
        ]),
      ],
    });
    expect(rules(findings)).toEqual(["medium python-runtime/daphne-proxy-headers"]);
    expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 9 });
    expect(findings[0]?.description).toContain("any address");
    expect(
      check({ files: [dockerfile(['CMD ["uvicorn", "main:app", "--proxy-headers"]'])] }),
    ).toEqual([]);
  });

  it("warns on a SECURE_PROXY_SSL_HEADER that OpsCrew's proxies don't set", () => {
    const files = [
      settings([
        'SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]',
        "# SECURE_PROXY_SSL_HEADER = ('HTTP_X_SCHEME', 'https')",
        "SECURE_PROXY_SSL_HEADER = (",
        "    'HTTP_X_FORWARDED_PROTOCOL',",
        "    'https',",
        ")",
      ]),
    ];
    const findings = check({ framework: "django", files });
    expect(rules(findings)).toEqual(["medium python-runtime/secure-proxy-ssl-header"]);
    expect(findings[0]).toMatchObject({ file: "config/settings.py", line: 5 });
    expect(findings[0]?.description).toContain("X-Forwarded-Protocol");
    expect(findings[0]?.remediation).toContain('("HTTP_X_FORWARDED_PROTO", "https")');
    // Not a Django app: the file is not read as Django settings.
    expect(check({ framework: "flask", files })).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: Django's SECRET_KEY", () => {
  const key = fakeSecret("github-token");

  it("refuses a key written in the settings, without showing it", () => {
    const findings = check({
      framework: "django",
      files: [settings(["DEBUG = False", `SECRET_KEY = "${key}"`])],
    });
    expect(rules(findings)).toEqual(["high python-runtime/django-secret-key"]);
    expect(findings[0]).toMatchObject({
      file: "config/settings.py",
      line: 4,
      category: "secret",
      title: "Django's SECRET_KEY is written in the settings",
    });
    expect(JSON.stringify(findings)).not.toContain(key);
    expect(findings[0]?.remediation).toContain('os.environ["DJANGO_SECRET_KEY"]');
  });

  it.each([
    ['os.environ.get("DJANGO_SECRET_KEY", "%s")'],
    ["os.getenv('SECRET_KEY', '%s')"],
    ['env("SECRET_KEY", default="%s")'],
    ['env.str(\n    "SECRET_KEY",\n    default="%s",\n)'],
    ["config(\"SECRET_KEY\", default='%s')"],
    ['os.environ.get("DJANGO_SECRET_KEY") or "%s"'],
  ])("refuses a fallback key: %s", (template) => {
    const findings = check({
      framework: "django",
      files: [settings([`SECRET_KEY = ${template.replace("%s", key)}  # the key`])],
    });
    expect(rules(findings)).toEqual(["high python-runtime/django-secret-key"]);
    expect(findings[0]).toMatchObject({
      file: "config/settings.py",
      line: 3,
      title: "Django's SECRET_KEY has a fallback value",
    });
    expect(JSON.stringify(findings)).not.toContain(key);
  });

  it("reads a settings package, but not its development or test settings", () => {
    const line = `SECRET_KEY = "${key}"`;
    const paths = (files: PythonRuntimeFile[]) =>
      check({ framework: "django", files }).map((f) => f.file);
    expect(
      paths([
        settings([line], "app/settings/base.py"),
        settings([line], "app/settings/production.py"),
        settings([line], "app/settings/local.py"),
        settings([line], "app/settings/test.py"),
        settings([line], "app/views.py"),
      ]),
    ).toEqual(["app/settings/base.py", "app/settings/production.py"]);
    // Only a Django app's settings are read.
    expect(check({ framework: "fastapi", files: [settings([line])] })).toEqual([]);
  });

  it("leaves a commented-out or indented key alone", () => {
    expect(
      check({
        framework: "django",
        files: [
          settings([
            `# SECRET_KEY = "${key}"`,
            'SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]  # not "a default"',
            "if TESTING:",
            `    SECRET_KEY = "${key}"`,
          ]),
        ],
      }),
    ).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: findings", () => {
  it("sorts by severity, then file and line, with stable ids", () => {
    const input = {
      framework: "django" as const,
      files: [
        dockerfile(
          ['CMD ["uvicorn", "config.asgi:application", "--reload", "--forwarded-allow-ips=*"]'],
          ["ENV DJANGO_DEBUG=1"],
        ),
      ],
    };
    const findings = check(input);
    expect(rules(findings)).toEqual([
      "high python-runtime/debug",
      "high python-runtime/reload",
      "medium python-runtime/forwarded-allow-ips",
    ]);
    expect(findings.every((f) => f.source === "opscrew-python-runtime")).toBe(true);
    expect(check(input).map((f) => f.id)).toEqual(findings.map((f) => f.id));
    expect(new Set(findings.map((f) => f.id)).size).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------
// OpsCrew's own images. iac-templates depends on this package, so its renderers can't be imported
// here; these read what they render (their tests' snapshots) and their fixture apps from disk.

const PYTHON_TEMPLATES = fileURLToPath(
  new URL("../../../iac-templates/src/python/", import.meta.url),
);

/** The rendered Dockerfiles in a Vitest snapshot file, by snapshot name. */
function snapshots(file: string): [string, string][] {
  const text = readFileSync(join(PYTHON_TEMPLATES, "__snapshots__", file), "utf8");
  return [...text.matchAll(/^exports\[`(.+?) 1`\] = `\n?([\s\S]*?)\n?`;$/gm)].map((match) => [
    match[1] as string,
    (match[2] as string).replace(/\\([\\`$])/g, "$1").replace(/^"|"$/g, ""),
  ]);
}

/** A fixture app's Python files, with paths relative to the app. */
function fixtureFiles(name: string): PythonRuntimeFile[] {
  const root = join(PYTHON_TEMPLATES, "__fixtures__", name);
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".py"))
    .map((path) => ({
      path: relative(root, join(root, path)).replaceAll("\\", "/"),
      content: readFileSync(join(root, path), "utf8"),
    }));
}

describe("checkPythonRuntimeConfig: OpsCrew's own Python images and fixtures", () => {
  const images = snapshots("dockerfile.test.ts.snap");

  it("finds the six runtimes' images", () => {
    expect(images.map(([name]) => name.replace(/^.*> /, "").split(",")[0]).sort()).toEqual([
      "daphne",
      "granian",
      "gunicorn",
      "gunicorn-uvicorn",
      "hypercorn",
      "uvicorn",
    ]);
    for (const [, content] of images) expect(content).toMatch(/^ENTRYPOINT \[/m);
  });

  it.each(images)("passes %s", (_name, content) => {
    for (const framework of ["django", "fastapi", "flask", "python"] as const) {
      expect(check({ framework, files: [{ path: "Dockerfile", content }] })).toEqual([]);
    }
  });

  it("reads the server's command from the image's entrypoint script", () => {
    const uvicorn = images.find(([name]) => name.includes("> uvicorn"))?.[1] ?? "";
    expect(uvicorn).toContain(`--forwarded-allow-ips=${PRIVATE}`);
    const open = uvicorn.replace(`--forwarded-allow-ips=${PRIVATE}`, "--forwarded-allow-ips=*");
    const findings = check({ files: [{ path: "Dockerfile", content: open }] });
    expect(rules(findings)).toEqual(["medium python-runtime/forwarded-allow-ips"]);
    expect(findings[0]?.line).toBe(open.split("\n").findIndex((l) => l.startsWith("exec ")) + 1);

    const daphne = images.find(([name]) => name.includes("> daphne"))?.[1] ?? "";
    const trusting = daphne.replace(" daphne --bind", " daphne --proxy-headers --bind");
    expect(trusting).not.toBe(daphne);
    expect(rules(check({ files: [{ path: "Dockerfile", content: trusting }] }))).toEqual([
      "medium python-runtime/daphne-proxy-headers",
    ]);
  });

  it.each([
    ["django-src", "django"],
    ["django-channels", "django"],
    ["fastapi", "fastapi"],
    ["flask", "flask"],
  ] as const)("passes the %s fixture app", (name, framework) => {
    const files = fixtureFiles(name);
    expect(files.length).toBeGreaterThan(0);
    expect(check({ framework, files })).toEqual([]);
  });
});
