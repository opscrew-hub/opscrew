/**
 * The app's persistent storage: SQLite database files and their folder, and the S3 client with
 * the variables it reads.
 */
import type { ProjectFacts } from "@opscrew/plan-schema";
import { ENV_LINE, envFileValue } from "./connections";
import { isClientExposed } from "./env";
import type { Dependency } from "./manifests";
import { basenameRel, dirnameRel, isWithin, joinRel, relativeTo, uniqueSorted } from "./paths";
import { cleanPath } from "./release/context";
import type { DetectedService } from "./services";
import { prismaProvider } from "./services";
import {
  type AppSources,
  isAppCodeFile,
  isRuntimeCodeFile,
  type SourceMarker,
  type SourceSignals,
  SQLITE_URL,
  sourceMarkers,
} from "./sources";
import { extractBalancedParenArgs } from "./trusted-proxy";

/** What storage detection reads about the app. */
export interface StorageContext extends AppSources {
  /** The texts of the committed env files. */
  envTexts: readonly string[];
  /** Laravel's `DB_CONNECTION`, from the committed env files. */
  dbConnection: string | undefined;
  /** A dependency or config shows a server database: Postgres, MySQL or MariaDB. */
  serverDatabase: boolean;
}

/** `path` (relative to `base`, both relative to the app) cleaned, or undefined outside the app. */
function appPath(base: string, path: string): string | undefined {
  const file = path.replace(/^file:/, "");
  if (/^(?:\/|[A-Za-z]:)/.test(file)) return undefined;
  const clean = cleanPath(joinRel(base, file));
  return clean === "." || clean.split("/").includes("..") ? undefined : clean;
}

/** The deepest folder holding all of `paths`. */
function commonDir(paths: readonly string[]): string {
  const dirs = paths.map((path) => dirnameRel(path).split("/"));
  const first = dirs[0] ?? ["."];
  let length = 0;
  while (length < first.length && dirs.every((dir) => dir[length] === first[length])) length++;
  return length === 0 ? "." : first.slice(0, length).join("/");
}

/** `BASE_DIR / "data" / "db.sqlite3"` and `os.path.join(BASE_DIR, "data", "db.sqlite3")`. */
const DJANGO_JOINED_PATHS = [
  /\bBASE_DIR((?:\s*\/\s*["'][\w.-]+["'])+)/g,
  /\bos\.path\.join\(\s*BASE_DIR((?:\s*,\s*["'][\w.-]+["'])+)\s*\)/g,
];

/** The `.sqlite3` databases of the `production` section of Rails' `config/database.yml`. */
function railsProductionDatabases(text: string): string[] {
  const section = /^production:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$)|[ \t]*\r?\n)*)/m.exec(text)?.[1];
  return [...(section ?? "").matchAll(/^[ \t]+database:\s*["']?([^"'\s#]+\.sqlite3)\b/gm)].map(
    (match) => match[1] as string,
  );
}

/**
 * The SQLite database files the app writes, relative to the app, and their common folder: Rails'
 * production databases (four with Rails 8), the `.sqlite3` file Django's settings name, Laravel's
 * `database/database.sqlite` for `DB_CONNECTION=sqlite`, a Prisma `file:` URL (in the schema or
 * the committed env files, relative to the schema), better-sqlite3 or Drizzle file names in the
 * code, Python's `sqlite3.connect` in the code the running app uses, and SQLAlchemy `sqlite:///`
 * URLs in the committed env files and in that code (there only without a server database, see
 * {@link StorageContext.serverDatabase}). Flask-SQLAlchemy 3 opens a relative SQLAlchemy path in
 * the app's `instance/` folder (`app.instance_path`), plain SQLAlchemy in the working folder, the
 * app's. Undefined when none is found.
 */
export async function detectSqlite(ctx: StorageContext): Promise<ProjectFacts["sqlite"]> {
  const paths = new Set<string>();
  const add = (base: string, path: string) => {
    const clean = appPath(base, path);
    if (clean) paths.add(clean);
  };
  const inApp = (file: string) => isWithin(ctx.appDir, file);

  const databaseYml = await ctx.read(joinRel(ctx.appDir, "config/database.yml"));
  for (const path of railsProductionDatabases(databaseYml ?? "")) add(".", path);

  for (const [file, text] of ctx.settingsTexts) {
    if (!inApp(file) || !text.includes("django.db.backends.sqlite3")) continue;
    // Paths joined to BASE_DIR (the app folder) first, then plain literals in what is left.
    let rest = text;
    for (const pattern of DJANGO_JOINED_PATHS) {
      rest = rest.replace(pattern, (_whole, parts: string) => {
        const path = [...parts.matchAll(/["']([\w.-]+)["']/g)].map((m) => m[1]).join("/");
        if (path.endsWith(".sqlite3")) add(".", path);
        return "";
      });
    }
    for (const match of rest.matchAll(/["']([\w./-]+\.sqlite3)["']/g)) {
      if (!match[1]?.startsWith("django.db.")) add(".", match[1] as string);
    }
  }

  if (ctx.frameworks.has("laravel") && ctx.dbConnection === "sqlite") {
    add(".", "database/database.sqlite");
  }

  for (const file of ctx.files.filter((f) => f.endsWith(".prisma") && inApp(f))) {
    const schema = (await ctx.read(file)) ?? "";
    if (prismaProvider(schema) !== "sqlite") continue;
    const base = dirnameRel(relativeTo(ctx.appDir, file));
    const literal = /\burl\s*=\s*"(file:[^"]+)"/.exec(schema)?.[1];
    const variable = /\burl\s*=\s*env\(\s*"(\w+)"\s*\)/.exec(schema)?.[1];
    const fromEnv = variable
      ? ctx.envTexts.map((text) => envFileValue(text, variable)).find((v) => v?.startsWith("file:"))
      : undefined;
    const url = literal ?? fromEnv;
    if (url) add(base, url);
  }

  const flaskSqlalchemy = ctx.dependencies.some(
    (dep) => dep.ecosystem === "pypi" && dep.name === "flask-sqlalchemy",
  );
  const urlBase = flaskSqlalchemy ? "instance" : ".";
  for (const [file, found] of ctx.signals) {
    if (!inApp(file)) continue;
    const rel = relativeTo(ctx.appDir, file);
    if (isAppCodeFile(rel) || /^drizzle\.config\.[cm]?[jt]s$/.test(basenameRel(rel))) {
      for (const path of found.sqliteFiles) add(".", path);
    }
    // Python's: only from the code the running app uses, and a SQLAlchemy URL only without a
    // server database (it is then a fallback, such as a local default).
    if (!rel.endsWith(".py") || !isRuntimeCodeFile(rel)) continue;
    for (const path of found.sqliteConnects) add(".", path);
    if (!ctx.serverDatabase) for (const path of found.sqliteUrls) add(urlBase, path);
  }
  for (const line of ctx.envTexts.flatMap((text) => text.split(/\r?\n/))) {
    const value = ENV_LINE.exec(line)?.[2] ?? "";
    for (const match of value.matchAll(SQLITE_URL)) add(urlBase, match[1] as string);
  }

  if (paths.size === 0) return undefined;
  const sorted = uniqueSorted(paths);
  return { paths: sorted, dir: commonDir(sorted) };
}

/** S3 clients, the most specific first: the one named in the facts. */
const S3_CLIENTS = [
  "django-storages",
  "league/flysystem-aws-s3-v3",
  "async-aws/s3",
  "@aws-sdk/client-s3",
  "boto3",
  "aws-sdk-s3",
  "github.com/aws/aws-sdk-go-v2/service/s3",
  "software.amazon.awssdk:s3",
  "com.amazonaws:aws-java-sdk-s3",
  "AWSSDK.S3",
];

/** Packages that sign upload URLs for browsers. */
const PRESIGNERS = new Set(["@aws-sdk/s3-request-presigner", "@aws-sdk/s3-presigned-post"]);

/** A bucket's name (`S3_BUCKET`, `AWS_STORAGE_BUCKET_NAME`). */
const BUCKET_VARIABLE = /(?:^|_)BUCKET(?:_NAME)?$/;
/** What the variables of an app's own object storage begin with, beside AWS's own. */
const STORAGE_PREFIX = "S3|MINIO|R2|SPACES|DO_SPACES|STORAGE|OBJECT_STORAGE|BUCKET";
/** An S3 endpoint (`AWS_ENDPOINT_URL_S3`, `AWS_S3_ENDPOINT_URL`, `MINIO_ENDPOINT`). */
const ENDPOINT_VARIABLE = new RegExp(
  `^(?:AWS|${STORAGE_PREFIX})_(?:\\w+_)?ENDPOINT(?:_URL)?(?:_S3)?$`,
);
/** The app's own names for its storage's region: `S3_REGION`, `AWS_S3_REGION_NAME`. */
const REGION_VARIABLE = new RegExp(`^(?:AWS_)?(?:${STORAGE_PREFIX})_(?:\\w+_)?REGION(?:_NAME)?$`);
/**
 * Its keys: those an AWS client reads, and the app's own names for them. Not those of another
 * service (`AWS_SES_ACCESS_KEY_ID`), nor a key for something else (`S3_ENCRYPTION_KEY`).
 */
const KEY_VARIABLES = [
  /^AWS_(?:ACCESS_KEY(?:_ID)?|SECRET(?:_ACCESS)?_KEY|SESSION_TOKEN)$/,
  new RegExp(
    `^(?:AWS_)?(?:${STORAGE_PREFIX})_(?:\\w+_)?(?:ACCESS_KEY(?:_ID|_SECRET)?|SECRET(?:_ACCESS)?_KEY|SESSION_TOKEN)$`,
  ),
  new RegExp(`^(?:AWS_)?(?:${STORAGE_PREFIX})_(?:KEY(?:_ID)?|SECRET)$`),
  /^MINIO_ROOT_(?:USER|PASSWORD)$/,
];

/** Whether the variable `name` holds a key of the app's own object storage. */
export const isStorageKeyName = (name: string): boolean =>
  KEY_VARIABLES.some((pattern) => pattern.test(name));

/** Whether the variable `name` is the app's own name for its object storage's region. */
export const isStorageRegionName = (name: string): boolean => REGION_VARIABLE.test(name);
/** Switches (`AWS_USE_PATH_STYLE_ENDPOINT`) and other vendors' storage. */
const NOT_S3_VARIABLE = /(?:^|_)(?:USE|ENABLE|DISABLE|FORCE|FIREBASE|GCS|GCP|GOOGLE|AZURE)(?:_|$)/;

/**
 * The app's S3 client (the `s3` service's, most specific first), whether it hands out presigned
 * upload URLs (a presigner package, or `generate_presigned_url`-like calls in the code), and the
 * variables it reads its bucket and endpoint from. Undefined without the `s3` service.
 */
export function detectObjectStorage(
  services: readonly DetectedService[],
  dependencies: readonly Dependency[],
  signals: ReadonlyMap<string, SourceSignals>,
  envNames: readonly string[],
): ProjectFacts["objectStorage"] {
  const s3 = services.find((service) => service.kind === "s3");
  if (!s3) return undefined;
  const clients = s3.evidence.flatMap((e) => (e.startsWith("dependency:") ? [e.slice(11)] : []));
  const client = S3_CLIENTS.find((name) => clients.includes(name)) ?? clients[0];
  if (client === undefined) return undefined;
  const presignedUploads =
    dependencies.some((dep) => dep.ecosystem === "npm" && PRESIGNERS.has(dep.name)) ||
    [...signals].some(
      ([file, found]) => found.markers.includes("presigned-upload") && isRuntimeCodeFile(file),
    );
  const variables = envNames.filter(
    (name) =>
      (BUCKET_VARIABLE.test(name) || ENDPOINT_VARIABLE.test(name)) &&
      !NOT_S3_VARIABLE.test(name) &&
      !isClientExposed(name),
  );
  return { client, presignedUploads, variables };
}

/** Google's own clients for Cloud Storage, the most specific first. */
const GOOGLE_CLIENTS = [
  "@google-cloud/storage",
  "google-cloud-storage",
  "google/cloud-storage",
  "spatie/laravel-google-cloud-storage",
  "league/flysystem-google-cloud-storage",
  "cloud.google.com/go/storage",
  "com.google.cloud:google-cloud-storage",
  "google.cloud.storage.v1",
];
/** Another vendor's bucket, or S3's own name for one. */
const NOT_GOOGLE_VARIABLE = /(?:^|_)(?:FIREBASE|AZURE|AWS|S3|R2|MINIO|SPACES)(?:_|$)/;

/** Rails' Active Storage at Google's: it signs a link for every file it shows. */
const RAILS_GOOGLE = /^[ \t]*service:[ \t]*["']?GCS\b/im;
/** The code of the languages that aren't scanned otherwise, and Rails' pages. */
const RUBY_OR_PHP = /\.(?:rb|php|erb|haml|slim)$/;

/** What Ruby and PHP code of an app with Google's client does with its files, by file. */
export async function googleStorageMarkers(
  appDir: string,
  files: readonly string[],
  read: (file: string) => Promise<string | undefined>,
): Promise<Map<string, readonly SourceMarker[]>> {
  const found = new Map<string, readonly SourceMarker[]>();
  for (const file of files.filter((one) => RUBY_OR_PHP.test(one))) {
    found.set(file, sourceMarkers((await read(file)) ?? ""));
  }
  const rails = joinRel(appDir, "config/storage.yml");
  if (RAILS_GOOGLE.test((await read(rails)) ?? "")) found.set(rails, ["google-signed-link"]);
  return found;
}

/** Whether the app has Google's own client, in a language {@link googleStorageMarkers} reads. */
export const usesGoogleClient = (dependencies: readonly Dependency[]): boolean =>
  dependencies.some(
    ({ name, dev, ecosystem }) =>
      !dev &&
      (ecosystem === "gem" || ecosystem === "composer") &&
      GOOGLE_CLIENTS.includes(name.toLowerCase()),
  );

/**
 * The app's own client for Google Cloud Storage, whether it signs links to its files or hands out
 * addresses to upload to, and the variables it reads its bucket's name from.
 */
export function detectGoogleStorage(
  dependencies: readonly Dependency[],
  signals: ReadonlyMap<string, SourceSignals>,
  envNames: readonly string[],
  others: ReadonlyMap<string, readonly SourceMarker[]> = new Map(),
): ProjectFacts["googleStorage"] {
  const runtime = dependencies.filter((dep) => !dep.dev);
  const client =
    runtime.find((dep) => dep.name === "django-storages" && dep.extras.includes("google"))?.name ??
    GOOGLE_CLIENTS.flatMap((name) =>
      runtime.flatMap((dep) => (dep.name.toLowerCase() === name ? [dep.name] : [])),
    )[0];
  if (client === undefined) return undefined;
  const marks = (marker: SourceMarker) =>
    [...others, ...[...signals].map(([file, { markers }]) => [file, markers] as const)].some(
      ([file, markers]) => markers.includes(marker) && isRuntimeCodeFile(file),
    );
  const signsLinks = marks("google-signed-link");
  return {
    client,
    // A `PUT` alone may be any request.
    presignedUploads: signsLinks && marks("google-signed-upload"),
    // It signs every link to a private file unless it is told not to.
    signsLinks: signsLinks || client === "django-storages",
    variables: envNames.filter(
      (name) =>
        BUCKET_VARIABLE.test(name) && !NOT_GOOGLE_VARIABLE.test(name) && !isClientExposed(name),
    ),
  };
}

/** JavaScript that makes an S3 client: the AWS SDK's third version, or its second. */
const JS_S3_CLIENT = /\bnew\s+(?:\w+\.)?S3(?:Client)?\s*\(/g;
/** The second version's settings for all of its clients. */
const JS_SHARED_SETTINGS = /\bAWS\.config\.update\s*\(/g;
/** What hands the SDK keys: the variables' own (`fromEnv()`), or an object made of them. */
const JS_KEYS_CALL = /^(?:fromEnv\s*\(|new\s+(?:\w+\.)*Credentials\s*\()/;
/** boto3's client or resource for a service, and a session, whose keys all of its clients get. */
const PY_CLIENT = /\.(?:client|resource)\s*\(/g;
const PY_SESSION = /\bSession\s*\(/g;
const PY_S3 = /^(?:service_name\s*=\s*)?["']s3["']$/;
const PY_KEY = /^aws_access_key_id\s*=\s*([\s\S]*)$/;
/** django-storages' own settings, and its options in `STORAGES`. */
const DJANGO_KEYS = [
  /^[ \t]*AWS_(?:S3_)?ACCESS_KEY_ID\s*=\s*(.*)$/gm,
  /["']access_key["']\s*:\s*(.*)$/gm,
];
/** A Python value that is None without its variable: boto3 then finds the role by itself. */
const MAY_BE_MISSING =
  /^(?:None\b|(?:os\.)?(?:getenv|environ\.get)\(\s*["']\w+["']\s*(?:,\s*None\s*)?\)|[\w.]+\([^()]*,\s*(?:default\s*=\s*)?None\s*\)|.*\belse\s+None\b)/;
const SIGNS_LINKS =
  /\bgetSignedUrl(?:Promise)?\s*\(|\bgenerate_presigned_url\b|\bpresigned_?[Gg]et_?[Oo]bject\b/;
/** MinIO's own client, which can't sign in as the app itself. */
const MINIO_CLIENT =
  /(?:\bfrom\s*|\brequire\(\s*|\bimport\s*)["']minio["']|^\s*(?:from\s+minio\s+import|import\s+minio)\b/m;

/** `text` cut at the top-level commas of its brackets, or only its first part (`first`). */
function topLevelParts(text: string, first = false): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote: string | undefined;
  let index = 0;
  for (; index < text.length; index++) {
    const char = text[index] as string;
    if (quote !== undefined) {
      if (char === "\\") index++;
      else if (char === quote) quote = undefined;
    } else if (/["'`]/.test(char)) quote = char;
    else if (/[([{]/.test(char)) depth++;
    else if (/[)\]}]/.test(char)) {
      if (--depth < 0) break;
    } else if (depth === 0 && first && /[;\n]/.test(char)) {
      // A value goes on in the next line only with an operator.
      if (char === ";" || !/^\s*[?:.&|]/.test(text.slice(index))) break;
    } else if (depth === 0 && char === ",") {
      if (first) break;
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return [...parts, text.slice(start, index)].map((part) => part.trim()).filter(Boolean);
}

/** The arguments of each call in `text` that `call` finds. */
const callsOf = (text: string, call: RegExp): string[][] =>
  [...text.matchAll(call)].flatMap((found) => {
    const args = extractBalancedParenArgs(text, found.index + found[0].length - 1)?.args;
    return args === undefined ? [] : [topLevelParts(args)];
  });

/**
 * Whether JavaScript's `value` for the client's settings, or for their `credentials`, always has keys
 * in it. What the code gives only when it has some (`key ? { … } : undefined`) doesn't count, nor
 * a sign-in the SDK finds. A variable is followed to where `text` sets it.
 */
function jsGivesKeys(
  text: string,
  value: string,
  isKey: (name: string, its: string) => boolean = (name) => name === "accessKeyId",
  follows = 3,
): boolean {
  if (JS_KEYS_CALL.test(value)) return true;
  if (/^\w+$/.test(value)) {
    const set = new RegExp(`\\b(?:const|let|var)\\s+${value}\\b[^=;\\n]*=(?![=>])\\s*`).exec(text);
    const [to] = set === null ? [] : topLevelParts(text.slice(set.index + set[0].length), true);
    return to !== undefined && follows > 0 && jsGivesKeys(text, to, isKey, follows - 1);
  }
  const inner = /^\{([\s\S]*)\}[^{}]*$/.exec(value)?.[1];
  if (inner === undefined) return false;
  return topLevelParts(inner).some((part) => {
    const spread = /^\.\.\.(\w+)$/.exec(part)?.[1];
    if (spread !== undefined) return jsGivesKeys(text, spread, isKey, follows - 1);
    const [, name, its] = /^["']?(\w+)["']?\s*(?::\s*([\s\S]*))?$/.exec(part) ?? [];
    if (name === undefined) return false;
    if (isKey(name, its ?? name)) return true;
    return name === "credentials" && jsGivesKeys(text, its ?? name, isKey, follows);
  });
}

/** Whether Python's `value` for a key is there without its variable, as far as `text` tells. */
function pyGivesKey(text: string, value: string): boolean {
  if (MAY_BE_MISSING.test(value)) return false;
  const set = /^\w+$/.test(value) ? new RegExp(`^[ \\t]*${value}\\s*=\\s*(.*)$`, "m") : undefined;
  return !MAY_BE_MISSING.test(set?.exec(text)?.[1] ?? "");
}

/** JavaScript that makes Google's own client, and what gives it a key: a file, or the key itself. */
const JS_GOOGLE_CLIENT = /\bnew\s+(?:\w+\.)?Storage\s*\(/g;
const JS_GOOGLE_KEY = /^(?:keyFilename|keyFile|credentials)$/;
/** The same in Python. */
const PY_GOOGLE_CLIENT = /\bstorage\.Client\s*\(/g;
const PY_GOOGLE_FILE = /\bstorage\.Client\.from_service_account_(?:json|info)\s*\(/;
const PY_GOOGLE_KEY = /^credentials\s*=\s*([\s\S]*)$/;
const DJANGO_GOOGLE_KEYS = [
  /^[ \t]*GS_CREDENTIALS\s*=\s*(.*)$/gm,
  /["']credentials["']\s*:\s*(.*)$/gm,
];

/** What `text` of the app's own `file` does with its storage, for an app that signs in without keys. */
export function storageCode(
  file: string,
  text: string,
): {
  readonly passesKeys: boolean;
  readonly signsLinks: boolean;
  readonly minio: boolean;
  /** It gives Google's own client a key. */
  readonly googleKeys: boolean;
} {
  const found = { signsLinks: SIGNS_LINKS.test(text), minio: MINIO_CLIENT.test(text) };
  if (!file.endsWith(".py")) {
    const code = text.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "");
    return {
      ...found,
      passesKeys: [JS_S3_CLIENT, JS_SHARED_SETTINGS].some((call) =>
        callsOf(code, call).some(([settings = ""]) => jsGivesKeys(code, settings)),
      ),
      googleKeys: callsOf(code, JS_GOOGLE_CLIENT).some(([settings = ""]) =>
        jsGivesKeys(
          code,
          settings,
          (name, its) => JS_GOOGLE_KEY.test(name) && !/^undefined$|\?[^?.]/.test(its),
        ),
      ),
    };
  }
  const code = text.replace(/^[ \t]*#.*$/gm, "");
  const keyIn = (args: readonly string[], pattern = PY_KEY) =>
    args.some((arg) => {
      const key = pattern.exec(arg)?.[1];
      return key !== undefined && pyGivesKey(code, key);
    });
  const django = (patterns: readonly RegExp[]) =>
    /(?:^|\/)settings(?:\.py$|\/)/.test(file) &&
    patterns.some((pattern) =>
      [...code.matchAll(pattern)].some(([, value = ""]) => !MAY_BE_MISSING.test(value)),
    );
  return {
    ...found,
    passesKeys:
      callsOf(code, PY_CLIENT).some((args) => args.some((arg) => PY_S3.test(arg)) && keyIn(args)) ||
      (/["']s3["']/.test(code) && callsOf(code, PY_SESSION).some((args) => keyIn(args))) ||
      django(DJANGO_KEYS),
    googleKeys:
      PY_GOOGLE_FILE.test(code) ||
      callsOf(code, PY_GOOGLE_CLIENT).some((args) => keyIn(args, PY_GOOGLE_KEY)) ||
      django(DJANGO_GOOGLE_KEYS),
  };
}
