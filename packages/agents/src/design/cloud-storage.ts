/**
 * A bucket for an app's files at its own cloud (feature 109): whether the design has one, the
 * settings the app gets of it, and what its code has to do. The app signs in as the identity its
 * compute runs with, so OpsCrew gives it no key, but for an S3 client on Google Cloud: that one
 * can't sign in so, and gets a key which knows this bucket alone.
 */
import { isAbsolute, join } from "node:path";
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import { isExampleValue, isStorageKeyName } from "@opscrew/detect";
import {
  type AwsTarget,
  type DeployPlan,
  type GcpTarget,
  isManagedCloudTarget,
  type ManagedCloudProvider,
  type ProjectFacts,
  type Requirements,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { parseDotenv, storageVariableKind } from "../shared/app-env";
import {
  bucketSignIn,
  CHECKSUM_VARIABLES,
  connectedBucket,
  DEFAULT_BUCKET_VARIABLE,
  DEFAULT_GOOGLE_VARIABLE,
  ENDPOINT_VARIABLE,
  isChecksumVariable,
  isGoogleKeyVariable,
  isRegionVariable,
  isSdkKeyVariable,
  KEY_ID_VARIABLE,
  KEY_SECRET_VARIABLE,
  MANAGED_BUCKET,
  SDK_REGIONS,
  SIGN_LINKS_TEXT,
  sharedServerText,
  switchText,
} from "../shared/cloud-bucket";
import { deployedResources } from "../shared/managed-place";
import { encryptedValues } from "../shared/values-file";
import { readAppValues } from "../values/record";
import type { CodeChange, StorageCode } from "./code-changes";
import { expectedStorageUse } from "./storage";

type AppEnv = DeployPlan["app"]["env"];
type Component = NonNullable<(AwsTarget | GcpTarget)["components"][string]>;

/** The bucket's name when OpsCrew computed it; another is the cloud's own ending of a prefix. */
const COMPUTED_NAME = /^opscrew-files-[0-9a-f]{40}$/;
/** A machine without a public name: the developer's own, or a container beside the app. */
const LOCAL_HOST =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@]*@)?(?:127\.[\d.]+|\[::1\]|[a-z0-9_-]+)(?::\d+)?(?:\/|$)/i;

const TO_GET_ONE =
  "answer keepExternalServices.s3: false in `opscrew interview`, then run opscrew design again";

export interface CloudBucketInput {
  /** The cloud's name in a sentence. */
  cloud: string;
  provider: "aws" | "gcp";
  /** The bucket's resource in the cloud's state, and its attribute with the name. */
  resource: { type: string; name: string; attribute: string };
  facts: ProjectFacts;
  requirements: Pick<Requirements, "keepExternalServices" | "expectedMonthlyUsers">;
  /** This environment's earlier plan, wherever it has the app. */
  previous: DeployPlan | undefined;
}

export interface CloudBucketChoice {
  /** The app's bucket in the design: made for it, connected, or only kept (`connected: false`). */
  readonly make?: ManagedCloudAppBucket;
  /** The earlier plan's, which stays as it is. */
  readonly keep?: Component;
  readonly warnings: readonly string[];
}

/** Whether the app keeps files in object storage, as far as its code says. */
const keepsS3Files = (facts: ProjectFacts): boolean =>
  facts.objectStorage !== undefined || facts.services.some(({ kind }) => kind === "s3");

/** What the app reads its storage's settings from. */
interface StorageVariables {
  readonly buckets: readonly string[];
  readonly endpoints: readonly string[];
}

/** The variables detection found for the bucket's name and its address, of an S3 client. */
function s3Variables(facts: ProjectFacts): StorageVariables {
  const of = (kind: "bucket" | "endpoint") =>
    (facts.objectStorage?.variables ?? []).filter((name) => storageVariableKind(name) === kind);
  return { buckets: of("bucket"), endpoints: of("endpoint") };
}

const googleVariables = (facts: ProjectFacts): StorageVariables => ({
  buckets: facts.googleStorage?.variables ?? [],
  endpoints: [],
});

/** Where `values` name a bucket or an address elsewhere, by its variable; never the value. */
function namedIn(
  variables: StorageVariables,
  value: (name: string) => string | undefined,
): { own?: string; examples: string[] } {
  const text = (name: string) => value(name)?.trim() ?? "";
  const examples = [...variables.endpoints, ...variables.buckets].filter(
    (name) => isExampleValue(text(name)) && text(name) !== MANAGED_BUCKET,
  );
  const given = (name: string) =>
    text(name) !== "" && !isExampleValue(text(name)) && !COMPUTED_NAME.test(text(name));
  const endpoints = variables.endpoints.filter(given);
  const own =
    endpoints.find((name) => !LOCAL_HOST.test(text(name))) ??
    // A bucket on the developer's own computer is for development.
    (endpoints.length > 0 ? undefined : variables.buckets.find(given));
  return { ...(own === undefined ? {} : { own }), examples };
}

/**
 * The app's own storage as its values name it, `S3_BUCKET in .env`, and until one does, each value
 * that OpsCrew took for an example's. An encrypted value counts as storage of its own: design can't
 * tell, and never takes the app away from storage it may use.
 */
async function ownStorage(
  deps: Pick<PhaseDeps, "paths" | "env">,
  facts: ProjectFacts,
  variables: StorageVariables,
): Promise<{ own?: string; examples: string[] }> {
  const hosted = facts.hostedServices?.find(({ kind }) => kind === "s3");
  if (hosted !== undefined)
    return { own: `${hosted.variable} at ${hosted.provider}`, examples: [] };
  const { root, environment } = deps.paths;
  const record = await readAppValues(deps);
  const file = async (name: string) => {
    const path = isAbsolute(name) ? name : join(root, name);
    const text = (await readTextIfExists(path)) ?? "";
    const values = parseDotenv(text);
    const encrypted = encryptedValues(name, text);
    const shown =
      encrypted === undefined ? name : `${name}, which is encrypted with ${encrypted.tool}`;
    return {
      where: `in ${shown}`,
      value: (one: string) => values.get(one),
      // Not even the names in it can be read, so it may name storage of the app's own.
      ...(encrypted !== undefined && encrypted.format === undefined ? { unread: shown } : {}),
    };
  };
  const named = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  const places: {
    where: string;
    value: (name: string) => string | undefined;
    unread?: string;
  }[] = [
    {
      where: "among the values OpsCrew has of the app",
      value: (name: string) => record?.app[name],
    },
    { where: "in this terminal", value: (name: string) => deps.env[name] },
    ...(named ? [await file(named)] : []),
    await file(environment === "prod" ? ".env" : `.env.${environment}`),
  ];
  const examples: string[] = [];
  for (const { where, value, unread } of places) {
    if (unread !== undefined) return { own: unread, examples };
    const found = namedIn(variables, value);
    examples.push(...found.examples.map((name) => `${name} ${where}`));
    if (found.own !== undefined) return { own: `${found.own} ${where}`, examples };
  }
  return { examples: [...new Set(examples)] };
}

/** That the app gets a bucket although its values name something. */
const examplesText = (examples: readonly string[], cloud: string): string[] =>
  examples.length === 0
    ? []
    : [
        `OpsCrew takes ${listText(examples)} for ${examples.length === 1 ? "an example's value" : "values of an example"} and not for storage that the app uses, so it gives the app a bucket on ${cloud}. If the app keeps its files there, answer keepExternalServices.s3: true in \`opscrew interview\`, then run opscrew design again.`,
      ];

/** MinIO's own client: it can't sign in as the app itself. */
export const usesMinioClient = (facts: ProjectFacts): boolean =>
  /\bminio\b/.test(facts.objectStorage?.client ?? "");

/**
 * Whether the app of `plan` may run: a managed cloud's plan records no apply, and the state may be on
 * another computer, so only a destroy says that it doesn't.
 */
const mayRun = ({ deployment, target }: DeployPlan): boolean =>
  deployment.destroyedAt === undefined &&
  (isManagedCloudTarget(target) || deployment.lastApplyAt !== undefined);

/**
 * Whether the app of `plan` uses the bucket OpsCrew made: also when the plan has lost the bucket and
 * still has the setting OpsCrew fills with its name.
 */
const usesBucket = (plan: DeployPlan): boolean =>
  connectedBucket(plan) !== undefined ||
  (isManagedCloudTarget(plan.target) &&
    plan.target.components.storage === undefined &&
    plan.app.env.some(
      ({ name, source }) => source === "derived" && storageVariableKind(name) === "bucket",
    ));

/** The client that gets the bucket at `provider`, its variables, and what the bucket allows it. */
function clientOf(facts: ProjectFacts, provider: ManagedCloudProvider, keyed = false) {
  const { own: google, allows } = cloudFacts(provider).bucketClient(facts, keyed);
  return {
    google,
    allows,
    variables: google === undefined ? s3Variables(facts) : googleVariables(facts),
  };
}

/**
 * Whether the app keeps its files in storage of its own as far as OpsCrew knows, so the interview
 * offers to keep it: it may run already without OpsCrew's bucket, its values name a storage, or
 * its client can't use the bucket. A plan that can't be read may be of an app that runs.
 */
export async function appKeepsOwnStorage(
  deps: Pick<PhaseDeps, "paths" | "env">,
  facts: ProjectFacts,
  provider: ManagedCloudProvider,
): Promise<boolean> {
  const previous = await readOptionalArtifact("plan", deps.paths.files.plan).catch(() => null);
  if (previous === null) return true;
  if (previous?.target.provider === provider && usesBucket(previous)) return false;
  const { google, variables } = clientOf(facts, provider);
  return (
    (previous !== undefined && mayRun(previous)) ||
    (google === undefined && usesMinioClient(facts)) ||
    (await ownStorage(deps, facts, variables)).own !== undefined
  );
}

/**
 * The bucket of the design. The user's answer decides (`keepExternalServices.s3`); without one, an
 * app connected to its bucket stays so, one that may run already keeps its storage, and any other
 * gets a bucket unless its values name storage elsewhere. A bucket never leaves the plan, whatever
 * this computer knows of it.
 */
export async function chooseCloudBucket(
  deps: Pick<PhaseDeps, "paths" | "env">,
  input: CloudBucketInput,
): Promise<CloudBucketChoice> {
  const { cloud, provider, facts, requirements, previous } = input;
  const answer = requirements.keepExternalServices.s3;
  const runs = previous !== undefined && mayRun(previous);
  const earlier = previous?.target.provider === provider ? previous : undefined;
  const planned =
    earlier === undefined
      ? undefined
      : (earlier.target as AwsTarget | GcpTarget).components.storage;
  const connected = earlier !== undefined && usesBucket(earlier);
  // `--set storage.s3Key=true` stays, for an app with both clients whose files go by the S3 one.
  const keyed = connected && planned?.config.s3Key === true && facts.objectStorage !== undefined;
  const { google, variables, allows } = clientOf(facts, provider, keyed);
  const there =
    earlier === undefined || !runs
      ? undefined
      : (await deployedResources(deps.paths, earlier)).find(
          ({ type, name }) => type === input.resource.type && name === input.resource.name,
        );
  const name = there?.attributes[input.resource.attribute];
  const completed =
    there === undefined
      ? // Another computer may have the state: another name would replace the bucket of the plan.
        planned !== undefined && planned.config.ownName !== true
      : !(typeof name === "string" && COMPUTED_NAME.test(name));
  const make = (): ManagedCloudAppBucket => ({
    browserUploads: (google ?? facts.objectStorage)?.presignedUploads === true,
    ...allows,
    ...expectedStorageUse(requirements.expectedMonthlyUsers),
    ...(completed ? { existing: true as const } : {}),
  });
  /** The bucket without the app's way in, for what it holds. */
  const unused = (): ManagedCloudAppBucket => {
    const { storageGb } = planned?.config ?? {};
    return {
      ...make(),
      ...(typeof storageGb === "number" ? { storageGb } : {}),
      egressGbPerMonth: 0,
      connected: false,
    };
  };
  const lost = planned === undefined && there !== undefined;
  const back = lost
    ? [
        `opscrew/plan.yaml had lost the app's bucket${typeof name === "string" ? ` ${name}` : ""} on ${cloud}, which is there: this design puts it back.`,
      ]
    : [];
  /** What stays in the plan of a bucket the app doesn't use. */
  const kept =
    planned !== undefined ? { keep: planned } : lost ? { make: unused() } : ({} as const);
  if (!connected && google === undefined && !keepsS3Files(facts))
    return { ...kept, warnings: back };

  if (answer === true) {
    if (!connected) return { ...kept, warnings: back };
    if (!runs) return { warnings: [] };
    return {
      make: unused(),
      warnings: [
        ...back,
        `The app goes back to storage of its own, and can't reach its bucket on ${cloud} any more from the next provision on, also before the deploy. The bucket stays there with its files, and costs what it holds: copy those the app needs first, and give the app the name and the keys of its own storage.${there === undefined ? " OpsCrew can't tell from this computer whether the bucket was ever made. If it never was, take `target.components.storage` out of opscrew/plan.yaml, so that no provision makes it." : ""}`,
      ],
    };
  }
  if (answer === false) {
    const own = connected ? undefined : (await ownStorage(deps, facts, variables)).own;
    const moves = !connected && (own !== undefined || runs);
    return {
      make: make(),
      warnings: [
        ...back,
        ...(moves
          ? [
              `The app moves to its own bucket on ${cloud}${own === undefined ? "" : `, whatever ${own} says`}. OpsCrew doesn't move the files it has elsewhere. ${switchText(there !== undefined)}${there === undefined ? "" : " A policy or browser (CORS) rule you set on that bucket by hand is replaced."}`,
            ]
          : []),
      ],
    };
  }
  const found = there === undefined && (connected || !runs);
  const { own, examples } = found ? await ownStorage(deps, facts, variables) : { examples: [] };
  if (connected) {
    // Until it is deployed, the plan says it again.
    const said = own === undefined ? examplesText(examples, cloud) : [];
    return { make: make(), warnings: [...back, ...said] };
  }
  const minio = google === undefined && usesMinioClient(facts);
  if (!runs && own === undefined && !minio) {
    return { make: make(), warnings: examplesText(examples, cloud) };
  }
  return {
    ...kept,
    warnings: [
      ...back,
      `The app keeps its files where it stores them now${own === undefined ? "" : ` (${own})`}, so OpsCrew connects it to no bucket on ${cloud}: give it that storage's name and keys as the app's variables. For a private bucket on ${cloud}${allows?.s3Key === true ? "" : " that the app signs in to without keys"}, ${TO_GET_ONE}.${minio ? " The app uses MinIO's client, which can't use that bucket, so its code changes then too." : ""}`,
    ],
  };
}

/** What the app's variables are filled with for its bucket, by how it signs in. */
function filledFor(
  signIn: "role" | "google" | "key",
  input: { facts: ProjectFacts; given: readonly string[]; lambda: boolean },
): { buckets: readonly string[]; names: ReadonlySet<string> } {
  const { facts, given, lambda } = input;
  if (signIn === "google") {
    const { buckets } = googleVariables(facts);
    return { buckets, names: new Set(buckets.length > 0 ? buckets : [DEFAULT_GOOGLE_VARIABLE]) };
  }
  const { buckets, endpoints } = s3Variables(facts);
  const names = buckets.length > 0 ? buckets : [DEFAULT_BUCKET_VARIABLE];
  // Lambda gives its functions both names itself, and takes them from nobody else.
  const regions = [...SDK_REGIONS, ...given.filter(isRegionVariable)].filter(
    (name) => !lambda || !(SDK_REGIONS as readonly string[]).includes(name),
  );
  if (signIn === "role") return { buckets, names: new Set([...names, ...regions]) };
  const own = given.filter(
    (name) =>
      (isStorageKeyName(name) && !name.endsWith("SESSION_TOKEN")) ||
      storageVariableKind(name) === "path-style",
  );
  return {
    buckets,
    names: new Set([
      ...names,
      ...regions,
      ENDPOINT_VARIABLE,
      ...endpoints,
      ...CHECKSUM_VARIABLES,
      KEY_ID_VARIABLE,
      KEY_SECRET_VARIABLE,
      ...own,
    ]),
  };
}

/** The app's variables with those of its bucket, and what to tell the user of them. */
export function withBucketVariables(
  env: AppEnv,
  input: {
    plan: Pick<DeployPlan, "target">;
    earlier: Pick<DeployPlan, "target"> | undefined;
    facts: ProjectFacts;
    /** The variables as detection has them, for an app that goes back to storage of its own. */
    detected: AppEnv;
  },
): { env: AppEnv; warnings: string[] } {
  const { plan, earlier, facts, detected } = input;
  const s3 = s3Variables(facts);
  const ofBucket = new Set<string>([
    ...s3.buckets,
    ...googleVariables(facts).buckets,
    DEFAULT_BUCKET_VARIABLE,
    DEFAULT_GOOGLE_VARIABLE,
    ENDPOINT_VARIABLE,
  ]);
  const wants = (name: string) => s3.endpoints.includes(name) || isStorageKeyName(name);
  /** What any way into a bucket fills, now or in an earlier design. */
  const ours = (name: string) =>
    ofBucket.has(name) ||
    wants(name) ||
    isRegionVariable(name) ||
    isChecksumVariable(name) ||
    storageVariableKind(name) === "path-style";
  const others = env.filter(({ name, source }) => !(source === "derived" && ours(name)));
  /** `list` with what detection has of the app's own storage, where the bucket no longer fills it. */
  const withOwn = (list: AppEnv) => {
    const known = new Set(list.map(({ name }) => name));
    const own = detected.filter(
      ({ name }) => !known.has(name) && (ours(name) || isGoogleKeyVariable(name)),
    );
    return [...list, ...own];
  };
  const signIn = bucketSignIn(plan);
  if (signIn === undefined) {
    return earlier === undefined || connectedBucket(earlier) === undefined
      ? { env, warnings: [] }
      : { env: withOwn(others), warnings: [] };
  }

  const { compute } = plan.target as AwsTarget | GcpTarget;
  const lambda = compute.startsWith("lambda");
  const given = [...new Set([...env, ...detected].map(({ name }) => name))];
  const { buckets, names: filled } = filledFor(signIn, { facts, given, lambda });
  /** What would lead the client away from the app's own sign-in. */
  const drops = (name: string) =>
    signIn === "google"
      ? isGoogleKeyVariable(name)
      : signIn === "role"
        ? wants(name)
        : name.endsWith("SESSION_TOKEN") && isStorageKeyName(name);
  const before = earlier === undefined ? undefined : bucketSignIn(earlier);
  const kept = (before === undefined || before === signIn ? others : withOwn(others)).filter(
    ({ name }) =>
      !filled.has(name) &&
      !drops(name) &&
      !(lambda && (SDK_REGIONS as readonly string[]).includes(name)),
  );
  const derived = [...filled].map((name) => ({
    name,
    secret: isStorageKeyName(name),
    source: "derived" as const,
  }));
  const dropped = given.filter(drops).sort();
  const warnings: string[] = [];
  if (dropped.length > 0 && signIn !== "key") {
    warnings.push(
      signIn === "google"
        ? `OpsCrew gives the app no ${listText(dropped)}: it signs in to its bucket as itself, so Google's client must find the sign-in on its own, with no key in its settings.${readersText(dropped, facts)} If the app needs that key for another service of Google's, such as Sheets, there are two ways: give the app's own service account the right to that service, or make the code read the key from a variable of another name, such as SHEETS_CREDENTIALS.`
        : `OpsCrew gives the app no ${listText(dropped)}: it signs in to its bucket as itself, so its S3 client must find the sign-in on its own, with no key and no address in its settings.${readersText(dropped, facts)}`,
    );
  }
  if (signIn !== "google" && detected.some(({ name }) => isSdkKeyVariable(name))) {
    warnings.push(
      `If the app uses its AWS keys for another service too, such as SES, SQS or Bedrock, that stops working with the next deploy${signIn === "key" ? ": those variables then have the key of the bucket on Google Cloud" : ""}. Before it, give that service's client keys under names of its own, such as SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY.`,
    );
  }
  warnings.push(
    `No file in the bucket can be public: an upload that asks for it, such as with ${signIn === "google" ? "`makePublic()` or `predefinedAcl`" : '`ACL: "public-read"`'}, fails. Take that out of the code, and show files through the app or with links it signs.`,
  );
  if (signIn === "key") {
    warnings.push(
      `The app's S3 client (${facts.objectStorage?.client ?? "found in its code"}) can't sign in to Google Cloud as the app itself, so OpsCrew makes it a key for this bucket alone: \`opscrew provision\` writes it to Secret Manager, and \`opscrew rotate storage\` replaces it. Google's address for S3 clients doesn't have every feature of S3, so try to upload, read and delete a file after the first deploy.`,
    );
  }
  if (
    signIn === "google" &&
    connectedBucket(plan)?.signsLinks !== true &&
    earlier !== undefined &&
    connectedBucket(earlier)?.signsLinks === true
  ) {
    warnings.push(
      `The next provision takes away the app's right to sign links to its files: neither the code nor a setting of yours asks for it now. ${SIGN_LINKS_TEXT}.`,
    );
  }
  if (signIn === "google" && facts.objectStorage !== undefined) {
    warnings.push(
      `The app has Google's own storage client (${facts.googleStorage?.client}) and one for S3 (${facts.objectStorage.client}). The bucket is for Google's, which needs no key. If the app keeps its files with the other, run \`opscrew design --set storage.s3Key=true\`.`,
    );
  }
  if (buckets.length === 0) {
    const name = signIn === "google" ? DEFAULT_GOOGLE_VARIABLE : DEFAULT_BUCKET_VARIABLE;
    warnings.push(
      `OpsCrew didn't find which variable the app reads its bucket's name from. It sets ${name}: make the app read it.`,
    );
  } else if (buckets.length > 1) {
    warnings.push(
      `The app reads a bucket's name from ${listText(buckets)}, and OpsCrew makes one bucket: each gets its name. If the app needs them apart, keep the storage it uses now (keepExternalServices.s3: true in \`opscrew interview\`).`,
    );
  }
  if (lambda) {
    warnings.push(
      `On Lambda the app reads ${listText(buckets.length > 0 ? buckets : [DEFAULT_BUCKET_VARIABLE])} from its secret store itself when it starts, as its other settings.`,
    );
  }
  if (compute === "ec2-compose" || compute === "compute-engine") {
    warnings.push(sharedServerText(signIn));
  }
  return { env: [...kept, ...derived], warnings };
}

/** Where the app's code reads `names`, which it then has to do without. */
function readersText(names: readonly string[], facts: ProjectFacts): string {
  const files = facts.envVars.flatMap((one) => (names.includes(one.name) ? one.files : []));
  const [...readers] = new Set(files);
  if (readers.length === 0) return "";
  const shown = readers.slice(0, 5);
  const more = readers.length - shown.length;
  return ` The code reads them in ${listText([...shown, ...(more > 0 ? [`${more} more`] : [])])}: it must start without them.`;
}

/** What the app's code has to do to use its bucket, and the changes for it. */
export function storageCodeNotes(
  code: StorageCode | undefined,
  facts: ProjectFacts,
  plan: Pick<DeployPlan, "target">,
): { changes: CodeChange[]; warnings: string[] } {
  const signIn = bucketSignIn(plan);
  if (signIn === undefined) return { changes: [], warnings: [] };
  const google = signIn === "google";
  // A key in its client's settings is what an S3 client on Google Cloud needs.
  const keys = signIn === "key" ? [] : ((google ? code?.googleKeys : code?.passesKeys) ?? []);
  const minio = google ? [] : (code?.minio ?? []);
  const signs = google
    ? connectedBucket(plan)?.signsLinks === true
    : code?.signsLinks === true ||
      facts.objectStorage?.presignedUploads === true ||
      // It signs every link to a private file unless it is told not to.
      facts.objectStorage?.client === "django-storages";
  const link = {
    role: "A link that the app signs to a file works for a few hours at most, even if the app asks for days: it ends with the app's own sign-in, which the cloud renews. Sign a link when the page is opened, and don't keep it or send it in an email.",
    google:
      "Google signs the app's links to files with a key of its own, which it promises to keep for 12 hours only: a link may stop working after that, even if the app asks for days. Sign a link when the page is opened, and don't keep it or send it in an email. Google's clients for Node.js and Go do this by themselves. The one for Python has to be told: give `generate_signed_url` the app's `service_account_email` and `access_token`.",
    key: "A link that the app signs to a file works for 7 days at most, and no longer once `opscrew rotate storage` has replaced the key it was signed with. Sign a link when the page is opened, and don't keep it or send it in an email.",
  }[signIn];
  return {
    changes: [
      ...keys.map((path, index) => ({
        id: `storage-sign-in-${index + 1}`,
        kind: "other" as const,
        path,
        reason: google
          ? "The app signs in to its bucket with the identity it runs as, so no key exists there. Leave out a key file that comes from GOOGLE_APPLICATION_CREDENTIALS: Google's storage client reads that by itself. Pass another key (`keyFilename`, `credentials` or `from_service_account_json`) only when the environment has it; without it the client finds the sign-in by itself. So the app still runs on a developer's computer. Keep reading the bucket's name from the variable the code uses now."
          : "The app signs in to its bucket with the identity it runs as, so no key exists there. Leave out `credentials` (or `aws_access_key_id` and `aws_secret_access_key`) that come from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY: the S3 client reads those two by itself. Pass keys from variables of other names, and an endpoint, only when the environment has them; without them the client finds the sign-in and the region by itself. So the app still runs against a storage with keys, such as MinIO on a developer's computer. Keep reading the bucket's name from the variable the code uses now.",
        status: "pending" as const,
      })),
      ...minio.map((path, index) => ({
        id: `storage-client-${index + 1}`,
        kind: "other" as const,
        path,
        reason: `${signIn === "key" ? "MinIO's client doesn't take the address the app gets for its bucket on Google Cloud" : "MinIO's client can't sign in with the identity the app runs as, and the app's bucket has no key"}. Use AWS's own S3 client instead (\`@aws-sdk/client-s3\`, or boto3 in Python), and pass it keys and an endpoint only when the environment has them, so the app still runs against MinIO on a developer's computer. Keep reading the bucket's name from the variable the code uses now.`,
        status: "pending" as const,
      })),
    ],
    warnings: [
      ...(keys.length === 0
        ? []
        : [
            `The app's code in ${listText(keys)} passes keys to its ${google ? "storage" : "S3"} client itself, which can't work with its bucket: there are none. \`opscrew adapt\` changes it.`,
          ]),
      ...(google || !usesMinioClient(facts)
        ? []
        : [
            `The app uses MinIO's client, which can't use its bucket: ${minio.length === 0 ? "change its code to AWS's own S3 client before the deploy" : "`opscrew adapt` changes it to AWS's own S3 client"}.`,
          ]),
      ...(signs ? [link] : []),
      ...(signs && google && facts.frameworks.some(({ name }) => name === "rails")
        ? [
            "Rails signs links with a key file unless it is told not to: put `iam: true` in the bucket's service in config/storage.yml, and take `credentials` out of it.",
          ]
        : []),
    ],
  };
}
