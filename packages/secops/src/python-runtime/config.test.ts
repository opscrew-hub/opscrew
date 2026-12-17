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
    ["fastapi run", 'CMD ["fastapi", "run", "main.py", "--reload"]'],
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

  it("says what Uvicorn does with --workers only for Uvicorn (N4)", () => {
    const text = (line: string) => check({ files: [dockerfile([line])] })[0]?.description ?? "";
    expect(text('CMD ["uvicorn", "main:app", "--reload"]')).toContain("--workers");
    expect(text('CMD ["gunicorn", "--reload", "app:app"]')).not.toMatch(/Uvicorn|--workers/);
    expect(text('CMD ["granian", "--reload", "main:app"]')).not.toMatch(/Uvicorn|--workers/);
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

describe("checkPythonRuntimeConfig: shell lines", () => {
  const script = (...lines: string[]) => ({
    path: "start.sh",
    content: ["#!/bin/sh", ...lines, ""].join("\n"),
  });

  it.each([
    "uvicorn main:app --reload; echo done",
    'if [ "$X" = 1 ]; then exec uvicorn main:app --reload; fi',
    "pip install gunicorn && gunicorn --reload app:app",
    "python manage.py migrate&& gunicorn --reload app:app",
    "gunicorn --reload app:app || exit 1",
    "gunicorn --reload app:app | tee /tmp/log",
    "gunicorn --reload app:app &",
  ])("finds --reload in: %s (L2)", (line) => {
    const findings = check({ files: [script(line)] });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({ file: "start.sh", line: 2 });
  });

  it("leaves a comment after a command, and another command's flags, alone (L2)", () => {
    expect(
      check({
        files: [
          script(
            "exec gunicorn app:app  # never --reload here",
            "gunicorn app:app; rsync --reload x y",
            "pip install gunicorn; other --reload",
          ),
        ],
      }),
    ).toEqual([]);
  });

  it("reads a quoted word starting with # as a comment too, an accepted miss (R2-N3)", () => {
    expect(check({ files: [script('echo "# boot"; exec uvicorn main:app --reload')] })).toEqual([]);
  });

  it("gives one finding when a line hits a rule twice (R2-N1)", () => {
    const findings = check({
      files: [
        script(
          "if x; then exec uvicorn a:app --reload; else exec uvicorn a:app --reload --port 1; fi",
        ),
      ],
    });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
  });

  it("doesn't take a flag's value for the server (N1)", () => {
    const findings = check({
      files: [script("exec env --chdir=/app/flask daphne --proxy-headers config.asgi:application")],
    });
    expect(rules(findings)).toEqual(["medium python-runtime/daphne-proxy-headers"]);
    expect(check({ files: [script("exec env --chdir=/srv/uvicorn tool --reload")] })).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: development servers", () => {
  it.each([
    ["Django's", 'CMD ["python", "manage.py", "runserver", "0.0.0.0:8000"]'],
    ["Django's", "CMD cd src && python ./manage.py runserver 0.0.0.0:8000"],
    ["Django's", 'CMD ["django-admin", "runserver"]'],
    ["Flask's", 'CMD ["flask", "run", "--host=0.0.0.0"]'],
    ["Flask's", 'CMD ["flask", "--app", "shop", "run", "--reload"]'],
    ["Flask's", 'CMD ["python", "-m", "flask", "run"]'],
    ["FastAPI's", 'CMD ["fastapi", "dev", "main.py"]'],
  ])("refuses %s development server: %s", (whose, line) => {
    const findings = check({ files: [dockerfile([line])] });
    expect(rules(findings)).toEqual(["high python-runtime/dev-server"]);
    expect(findings[0]).toMatchObject({
      file: "Dockerfile",
      line: 9,
      title: "The app is served by a development server",
    });
    expect(findings[0]?.description).toContain(`${whose} development server`);
    expect(findings[0]?.remediation).toContain("pythonRuntime");
  });

  it("leaves the frameworks' other commands alone", () => {
    expect(
      check({
        files: [
          {
            path: "release.sh",
            content: [
              "python manage.py migrate --noinput",
              "python manage.py collectstatic",
              "flask db upgrade",
              "flask --app run db upgrade && exec gunicorn run:app",
              "flask -A run db upgrade",
              "flask --env-file=.env jobs run",
              "fastapi run main.py",
              "pip install flask fastapi",
              "",
            ].join("\n"),
          },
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

  it("refuses flask --debug, besides the development server it runs", () => {
    for (const line of [
      'CMD ["flask", "--debug", "run"]',
      "CMD flask run --debug --host 0.0.0.0",
    ]) {
      const findings = check({ framework: "flask", files: [dockerfile([line])] });
      expect(rules(findings), line).toEqual([
        "high python-runtime/debug",
        "high python-runtime/dev-server",
      ]);
      expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 9 });
    }
  });

  it("reads FLASK_DEBUG as Flask does: only empty, 0, false and no are off (L1)", () => {
    for (const value of ["off", "f", "n", "none", "null", "1", "true"]) {
      expect(rules(check({ files: [], env: { FLASK_DEBUG: value } })), value).toEqual([
        "high python-runtime/debug",
      ]);
    }
    for (const value of ["", "0", "false", "False", "NO"]) {
      expect(check({ files: [], env: { FLASK_DEBUG: value } }), value).toEqual([]);
    }
    // DEBUG and DJANGO_DEBUG keep the wide list.
    expect(check({ files: [], env: { DEBUG: "off", DJANGO_DEBUG: "none" } })).toEqual([]);
  });

  it("describes the framework the variable belongs to (N4)", () => {
    const text = (framework: PythonRuntimeConfigInput["framework"], name: string) =>
      check({ framework, files: [], env: { [name]: "1" } })[0]?.description ?? "";
    expect(text("python", "DJANGO_DEBUG")).toMatch(/Django/);
    expect(text("python", "DJANGO_DEBUG")).not.toMatch(/Flask/);
    expect(text("python", "FLASK_DEBUG")).toMatch(/Flask/);
    expect(text("python", "FLASK_DEBUG")).not.toMatch(/Django/);
    expect(text("django", "DEBUG")).toMatch(/Django/);
    expect(text("django", "DEBUG")).not.toMatch(/Flask/);
    expect(text("flask", "DEBUG")).toMatch(/Flask/);
    expect(text("fastapi", "DEBUG")).not.toMatch(/Django|Flask/);
  });

  it("reads variables a start command sets (L6)", () => {
    const script = (line: string) => ({ path: "start.sh", content: `#!/bin/sh\n${line}\n` });
    for (const file of [
      dockerfile(['CMD ["sh", "-c", "DEBUG=True gunicorn app:app"]']),
      script("export DEBUG=True"),
      script("export PORT=8000 DEBUG=True"),
      script("exec env DEBUG=True gunicorn app:app"),
      script("env -u FOO DEBUG=True gunicorn app:app"),
      script("migrate && DEBUG=True gunicorn app:app"),
    ]) {
      const findings = check({ files: [file] });
      expect(rules(findings), file.content).toEqual(["high python-runtime/debug"]);
      expect(findings[0]?.file).toBe(file.path);
      expect(findings[0]?.description).toContain(`${file.path} turns DEBUG on`);
    }
    expect(
      rules(
        check({ files: [script("FORWARDED_ALLOW_IPS='*' UVICORN_RELOAD=1 uvicorn main:app")] }),
      ),
    ).toEqual(["high python-runtime/reload", "medium python-runtime/forwarded-allow-ips"]);
    expect(
      check({ files: [script("export DEBUG=false"), script("gunicorn app:app DEBUG=True")] }),
    ).toEqual([]);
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

  it("warns on UVICORN_FORWARDED_ALLOW_IPS=* (L8)", () => {
    const findings = check({ files: [], env: { UVICORN_FORWARDED_ALLOW_IPS: "*" } });
    expect(rules(findings)).toEqual(["medium python-runtime/forwarded-allow-ips"]);
    expect(findings[0]?.description).toContain("UVICORN_FORWARDED_ALLOW_IPS");
    expect(check({ files: [], env: { UVICORN_FORWARDED_ALLOW_IPS: PRIVATE } })).toEqual([]);
  });

  it("gives the remedy in the form of its source (N4)", () => {
    const remedy = (input: Parameters<typeof check>[0]) => check(input)[0]?.remediation ?? "";
    expect(
      remedy({ files: [dockerfile(['CMD ["gunicorn", "--forwarded-allow-ips=*", "app:app"]'])] }),
    ).toContain(`--forwarded-allow-ips=${PRIVATE}`);
    const inEnv = remedy({ files: [], env: { FORWARDED_ALLOW_IPS: "*" } });
    expect(inEnv).toContain(`FORWARDED_ALLOW_IPS=${PRIVATE}`);
    expect(inEnv).not.toContain("--forwarded-allow-ips");
    const inConf = remedy({
      files: [{ path: "gunicorn.conf.py", content: 'forwarded_allow_ips = "*"\n' }],
    });
    expect(inConf).toContain(`forwarded_allow_ips = "${PRIVATE}"`);
    expect(inConf).not.toContain("--forwarded-allow-ips");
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

  it.each([
    ['(\n    "%s"\n)'],
    ['"abc" + "%s"'],
    ['"abc" "%s"'],
    ['"""%s"""'],
    ["'''%s'''"],
    ['"abc" \\\n    "%s"'],
    ['("abc" +\n    r"%s")'],
  ])("refuses a key written as %s (L5)", (template) => {
    const findings = check({
      framework: "django",
      files: [settings([`SECRET_KEY = ${template.replace("%s", key)}`, "DEBUG = False"])],
    });
    expect(rules(findings)).toEqual(["high python-runtime/django-secret-key"]);
    expect(findings[0]).toMatchObject({
      line: 3,
      title: "Django's SECRET_KEY is written in the settings",
    });
    expect(JSON.stringify(findings)).not.toContain(key);
  });

  it("passes a get() that reads no environment, and an f-string that does (L4, N2)", () => {
    for (const line of [
      'SECRET_KEY = config.get("django", "secret_key")',
      'SECRET_KEY = parser.get("django", "secret_key")',
      'SECRET_KEY = str("a", "b")',
      "SECRET_KEY = f\"{os.environ['DJANGO_SECRET_KEY']}\"",
      'SECRET_KEY = ""',
    ]) {
      expect(check({ framework: "django", files: [settings([line])] }), line).toEqual([]);
    }
    // An f-string with nothing read into it is a written key.
    expect(
      rules(check({ framework: "django", files: [settings([`SECRET_KEY = f"${key}"`])] })),
    ).toEqual(["high python-runtime/django-secret-key"]);
  });

  it.each([
    'os.environ.get("DJANGO_SECRET_KEY", get_random_secret_key())',
    'os.environ.get("DJANGO_SECRET_KEY") or get_random_secret_key()',
    'env("SECRET_KEY", default=utils.get_random_secret_key())',
    "get_random_secret_key()",
    "secrets.token_urlsafe(50)",
    'os.environ.get("DJANGO_SECRET_KEY", secrets.token_hex(32))',
  ])("warns on a random key: %s (L7)", (value) => {
    const findings = check({ framework: "django", files: [settings([`SECRET_KEY = ${value}`])] });
    expect(rules(findings)).toEqual(["medium python-runtime/django-random-secret-key"]);
    expect(findings[0]).toMatchObject({ file: "config/settings.py", line: 3, category: "config" });
    expect(findings[0]?.description).toMatch(/sessions and signed links/);
    expect(findings[0]?.remediation).toMatch(/Remove the random fallback/);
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

describe("checkPythonRuntimeConfig: a script the Dockerfile writes", () => {
  /** A Dockerfile that writes its entrypoint with a heredoc, as OpsCrew's Python images do. */
  const withEntrypoint = (exec: string, instruction = "COPY --chmod=755") =>
    dockerfile([
      `${instruction} <<'OPSCREW_EOF' /usr/local/bin/entrypoint`,
      "#!/bin/sh",
      "set -eu",
      "env --chdir=/app true",
      exec,
      "OPSCREW_EOF",
      'ENTRYPOINT ["/usr/local/bin/tini", "--", "/usr/local/bin/entrypoint"]',
    ]);

  it("reads the server's command from the script, on its line in the Dockerfile", () => {
    expect(
      check({ files: [withEntrypoint(`exec gunicorn --forwarded-allow-ips=${PRIVATE} app:app`)] }),
    ).toEqual([]);
    const findings = check({
      files: [
        withEntrypoint("exec env --chdir=/app/src daphne --proxy-headers config.asgi:application"),
      ],
    });
    expect(rules(findings)).toEqual(["medium python-runtime/daphne-proxy-headers"]);
    expect(findings[0]).toMatchObject({ file: "Dockerfile", line: 13 });
  });

  it("leaves a build step's heredoc alone", () => {
    expect(check({ files: [withEntrypoint("uvicorn main:app --reload", "RUN")] })).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: a Procfile", () => {
  const procfile = (lines: string[], path = "Procfile"): PythonRuntimeFile => ({
    path,
    content: [...lines, ""].join("\n"),
  });

  it("reads the web line as a start command, and names the Procfile and its line", () => {
    const findings = check({
      files: [procfile(["release: python manage.py migrate", "web: uvicorn main:app --reload"])],
    });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({
      file: "Procfile",
      line: 2,
      description:
        "Procfile's web command runs Uvicorn with --reload. Reloading is a development setting: the server watches the app's files and restarts on a change, which costs CPU and drops the requests in flight, and Uvicorn runs one process with it whatever --workers says.",
      remediation: "Remove --reload from Procfile's web command.",
    });
  });

  it("reads the web line's development server, variables and shell script", () => {
    const findings = check({
      framework: "django",
      files: [
        procfile(
          ["# The web process", "", "web:   DEBUG=1 python manage.py runserver 0.0.0.0:$PORT"],
          "api/Procfile",
        ),
      ],
    });
    expect(rules(findings)).toEqual([
      "high python-runtime/debug",
      "high python-runtime/dev-server",
    ]);
    expect(findings.map((f) => [f.file, f.line])).toEqual([
      ["api/Procfile", 3],
      ["api/Procfile", 3],
    ]);
    expect(findings[0]?.description).toContain("api/Procfile's web command turns DEBUG on.");
    expect(findings[1]?.description).toContain(
      "api/Procfile's web command starts Django's development server (runserver).",
    );
    expect(
      rules(
        check({
          files: [procfile([`web: sh -c 'gunicorn --forwarded-allow-ips="*" app:app'`])],
        }),
      ),
    ).toEqual(["medium python-runtime/forwarded-allow-ips"]);
  });

  it("leaves the other process types, a comment and a hardened web line alone", () => {
    expect(
      check({
        files: [
          procfile([
            "#web: uvicorn main:app --reload",
            "dev: uvicorn main:app --reload",
            "webhooks: flask --debug run",
            "worker: DEBUG=1 celery -A app worker",
            `web: gunicorn --forwarded-allow-ips=${PRIVATE} app:app`,
          ]),
        ],
      }),
    ).toEqual([]);
  });

  it("reads only a file named Procfile", () => {
    const web = ["web: uvicorn main:app --reload"];
    expect(check({ files: [procfile(web, "Procfile.dev")] })).toEqual([]);
    expect(check({ files: [procfile(web, "docs/Procfile.md")] })).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: a Dockerfile by another name", () => {
  const named = (path: string, final: string[], extra: string[] = []): PythonRuntimeFile => ({
    ...dockerfile(final, extra),
    path,
    kind: "dockerfile",
  });

  it("reads the file the caller says is a Dockerfile, and names its own path", () => {
    for (const path of ["docker/prod", "Dockerfile-prod", "build/image.txt"]) {
      const findings = check({
        files: [named(path, ['CMD ["uvicorn", "main:app", "--reload"]'], ["ENV DEBUG=1"])],
      });
      expect(rules(findings), path).toEqual([
        "high python-runtime/debug",
        "high python-runtime/reload",
      ]);
      expect(findings.map((f) => f.file)).toEqual([path, path]);
      expect(findings[0]).toMatchObject({ line: 6 });
      expect(findings[1]?.description).toContain(`${path} runs Uvicorn with --reload.`);
      expect(JSON.stringify(findings)).not.toContain(".dockerfile");
    }
  });

  it("reads only its final stage and the script it writes, as for any Dockerfile", () => {
    expect(check({ files: [named("docker/prod", [GUNICORN])] })).toEqual([]);
    const findings = check({
      files: [
        named("docker/prod", [
          "COPY --chmod=755 <<'EOF' /usr/local/bin/entrypoint",
          "#!/bin/sh",
          "exec daphne --proxy-headers config.asgi:application",
          "EOF",
          'ENTRYPOINT ["/usr/local/bin/entrypoint"]',
        ]),
      ],
    });
    expect(rules(findings)).toEqual(["medium python-runtime/daphne-proxy-headers"]);
    expect(findings[0]).toMatchObject({ file: "docker/prod", line: 11 });
  });

  it("does not read a file by that name as a Dockerfile unless the caller says so", () => {
    const { kind: _kind, ...plain } = named("docker/prod", [
      'CMD ["uvicorn", "main:app", "--reload"]',
    ]);
    expect(check({ files: [plain] })).toEqual([]);
  });
});

describe("checkPythonRuntimeConfig: what Railpack starts", () => {
  const procfile = (lines: string[], path = "Procfile"): PythonRuntimeFile => ({
    path,
    content: [...lines, ""].join("\n"),
  });
  const railpack = (config: unknown, path = "railpack.json"): PythonRuntimeFile => ({
    path,
    content: `${JSON.stringify(config, null, 2)}\n`,
  });
  const RELOAD = "uvicorn main:app --reload";

  it("reads the worker line when the Procfile has no web command, as Railpack starts it", () => {
    const findings = check({
      files: [procfile(["release: python manage.py migrate", "web:", `worker: ${RELOAD}`])],
    });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({ file: "Procfile", line: 3 });
    expect(findings[0]?.description).toContain("Procfile's worker command runs Uvicorn");
    // With a web command, Railpack starts that one.
    expect(check({ files: [procfile([`worker: ${RELOAD}`, "web: uvicorn main:app"])] })).toEqual(
      [],
    );
  });

  it("reads every other line when the Procfile has neither, since Railpack starts one of them", () => {
    const findings = check({
      files: [procfile(["api: flask --app app run", `asgi: ${RELOAD}`])],
    });
    expect(rules(findings)).toEqual([
      "high python-runtime/dev-server",
      "high python-runtime/reload",
    ]);
    expect(findings.map((f) => f.line)).toEqual([1, 2]);
    expect(findings[0]?.description).toContain("Procfile's api command starts Flask's");
  });

  it("reads a command the Procfile gives in quotes, as YAML does", () => {
    expect(rules(check({ files: [procfile([`web: "${RELOAD}"`])] }))).toEqual([
      "high python-runtime/reload",
    ]);
    expect(rules(check({ files: [procfile([`web: '${RELOAD}'`])] }))).toEqual([
      "high python-runtime/reload",
    ]);
  });

  it("reads railpack.json's deploy.startCommand, which wins over the Procfile", () => {
    const findings = check({
      files: [
        procfile(["web: flask --app app run"]),
        railpack({ $schema: "https://schema.railpack.com", deploy: { startCommand: RELOAD } }),
      ],
    });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({
      file: "railpack.json",
      line: 4,
      remediation: "Remove --reload from railpack.json's deploy.startCommand.",
    });
    expect(findings[0]?.description).toContain(
      "railpack.json's deploy.startCommand runs Uvicorn with --reload.",
    );
  });

  it("reads the Procfile when railpack.json sets no start command", () => {
    const web = procfile([`web: ${RELOAD}`]);
    for (const config of [{}, { deploy: {} }, { deploy: { startCommand: "" } }, null]) {
      expect(rules(check({ files: [web, railpack(config)] }))).toEqual([
        "high python-runtime/reload",
      ]);
    }
    expect(check({ files: [railpack({ deploy: { startCommand: "uvicorn main:app" } })] })).toEqual(
      [],
    );
  });

  it("reads a railpack.json with comments and trailing commas, as Railpack does", () => {
    // Railpack v0.42.0 reads the file as hujson (internal/utils StandardizeJSON).
    const content = [
      "{",
      '  // What Railpack builds, with a "quote".',
      '  "$schema": "https://schema.railpack.com", /* a block',
      "     over two lines */",
      '  "deploy": {',
      `    "startCommand": "${RELOAD}", // not for production`,
      "  },",
      "}",
      "",
    ].join("\n");
    const findings = check({
      files: [procfile(["web: uvicorn main:app"]), { path: "railpack.json", content }],
    });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({ file: "railpack.json", line: 6 });
    // Comment marks and a comma before a bracket inside a string are the command's own text.
    const inString: PythonRuntimeFile = {
      path: "railpack.json",
      content:
        '{ "deploy": { "startCommand": "echo /* ,] */ && uvicorn main:app --root-path //api --reload" } }',
    };
    expect(rules(check({ files: [inString] }))).toEqual(["high python-runtime/reload"]);
  });

  it("names the line of the start command, not of one a comment holds", () => {
    const content = [
      "{",
      '  "deploy": {',
      '    // "startCommand": "uvicorn main:app",',
      '    /* "startCommand": "gunicorn main:app", */',
      `    "startCommand": "${RELOAD}",`,
      "  },",
      "}",
      "",
    ].join("\n");
    const findings = check({ files: [{ path: "railpack.json", content }] });
    expect(rules(findings)).toEqual(["high python-runtime/reload"]);
    expect(findings[0]).toMatchObject({ file: "railpack.json", line: 5 });
  });

  it("reads deploy and startCommand in any letter case, as Go's encoding/json does", () => {
    // Railpack v0.42.0 unmarshals with encoding/json (core/app/app.go), which matches a key to
    // a field whatever its letter case; of several keys for one field, the last one wins.
    for (const config of [
      { Deploy: { StartCommand: RELOAD } },
      { DEPLOY: { startcommand: RELOAD } },
      // Go folds the long s to "s", as it folds the Kelvin sign to "k".
      { deploy: { "\u017ftartCommand": RELOAD } },
      { deploy: { startCommand: "uvicorn main:app", STARTCOMMAND: RELOAD } },
      { deploy: { startCommand: "uvicorn main:app" }, Deploy: { startCommand: RELOAD } },
    ]) {
      const findings = check({ files: [railpack(config)] });
      expect(rules(findings), JSON.stringify(config)).toEqual(["high python-runtime/reload"]);
    }
    const last = railpack({ deploy: { STARTCOMMAND: RELOAD, startCommand: "uvicorn main:app" } });
    expect(check({ files: [last] })).toEqual([]);
    // The line is the winning key's.
    const lines = railpack({ deploy: { startCommand: "uvicorn main:app", StartCommand: RELOAD } });
    expect(check({ files: [lines] })[0]).toMatchObject({ line: 4 });
    // A key of another kind is as unreadable in another case.
    const wrong = check({ files: [railpack({ Deploy: "uvicorn main:app" })] });
    expect(rules(wrong)).toEqual(["high python-runtime/railpack-config"]);
  });

  it("refuses a railpack.json it can't read, since it can't check the start command", () => {
    const unreadable = (content: string): PythonRuntimeFile => ({ path: "railpack.json", content });
    const cases: [string, string][] = [
      ["{ not json", "it is not valid JSON (comments and trailing commas are allowed)"],
      ['{ "deploy": { "startCommand": "uvicorn main:app" }', "it is not valid JSON"],
      ['{ "deploy": {} } /* never closed', "it is not valid JSON"],
      ["[]", "it is not a JSON object"],
      ['{ "deploy": "uvicorn main:app" }', "its deploy is not an object"],
      ['{ "deploy": { "startCommand": ["uvicorn"] } }', "its deploy.startCommand is not text"],
    ];
    for (const [content, why] of cases) {
      const findings = check({ files: [unreadable(content)] });
      expect(rules(findings), content).toEqual(["high python-runtime/railpack-config"]);
      expect(findings[0]).toMatchObject({
        file: "railpack.json",
        line: 1,
        title: "railpack.json can't be read",
        remediation: "Fix railpack.json so that it is valid JSON, or remove it.",
      });
      expect(findings[0]?.description).toContain(`OpsCrew can't read railpack.json: ${why}`);
      expect(findings[0]?.description).toContain(
        "Railpack takes the app's start command from this file (deploy.startCommand), so OpsCrew can't check that command.",
      );
    }
    // The Procfile's command is still checked.
    const both = check({ files: [procfile([`web: ${RELOAD}`]), unreadable("{ not json")] });
    expect(rules(both).sort()).toEqual([
      "high python-runtime/railpack-config",
      "high python-runtime/reload",
    ]);
  });

  it("reads only a file named railpack.json", () => {
    const config = { deploy: { startCommand: RELOAD } };
    expect(check({ files: [railpack(config, "config/railpack.dev.json")] })).toEqual([]);
    expect(rules(check({ files: [railpack(config, "api/railpack.json")] }))).toEqual([
      "high python-runtime/reload",
    ]);
  });
});
