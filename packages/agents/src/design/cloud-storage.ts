/**
 * A bucket for an app's files at its own cloud (feature 109): whether the design has one, the
 * settings the app gets of it, and what its code has to do. The app signs in as the identity its
 * compute runs with, so OpsCrew gives it no key, but for an S3 client on Google Cloud: that one
 * can't sign in so, and gets a key which knows this bucket alone.
 */
import { isAbsolute, join } from "node:path";
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import type {
  AwsTarget,
  DeployPlan,
  GcpTarget,
  ProjectFacts,
  Requirements,
} from "@opscrew/plan-schema";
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
  isStorageKeyVariable,
  KEY_ID_VARIABLE,
  KEY_SECRET_VARIABLE,
  SDK_REGIONS,
} from "../shared/cloud-bucket";
import { managedDeployed } from "../shared/managed-cloud";
import { deployedResources } from "../shared/managed-place";
import { readAppValues } from "../values/record";
import type { CodeChange, StorageCode } from "./code-changes";
import { expectedStorageUse } from "./storage";

type AppEnv = DeployPlan["app"]["env"];
type Component = NonNullable<(AwsTarget | GcpTarget)["components"][string]>;

/** The bucket's name when OpsCrew computed it; another is the cloud's own ending of a prefix. */
const COMPUTED_NAME = /^opscrew-files-[0-9a-f]{40}$/;
/** What an example has in the place of a value. */
const PLACEHOLDER = /^(?:<.*>|your[-_ ].*|change[-_]?me|x{3,}|\.{3})$/i;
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
  /** This environment's earlier plan on the same cloud. */
  earlier: DeployPlan | undefined;
}

export interface CloudBucketChoice {
  /** The bucket the design makes for the app, or connects it to. */
  readonly make?: ManagedCloudAppBucket;
  /** The earlier plan's, which stays without the app's way in. */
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
): string | undefined {
  const given = (name: string) => {
    const text = value(name)?.trim() ?? "";
    return text !== "" && !PLACEHOLDER.test(text) && !COMPUTED_NAME.test(text) ? text : undefined;
  };
  const endpoints = variables.endpoints.filter((name) => given(name) !== undefined);
  const elsewhere = endpoints.find((name) => !LOCAL_HOST.test(given(name) ?? ""));
  if (elsewhere !== undefined) return elsewhere;
  // A bucket on the developer's own computer is for development.
  return endpoints.length > 0
    ? undefined
    : variables.buckets.find((name) => given(name) !== undefined);
}

/** The app's own storage as its values name it: `S3_BUCKET in .env`. */
async function ownStorage(
  deps: Pick<PhaseDeps, "paths" | "env">,
  facts: ProjectFacts,
  variables: StorageVariables,
): Promise<string | undefined> {
  const hosted = facts.hostedServices?.find(({ kind }) => kind === "s3");
  if (hosted !== undefined) return `${hosted.variable} at ${hosted.provider}`;
  const { root, environment } = deps.paths;
  const inFile = async (file: string) => {
    const path = isAbsolute(file) ? file : join(root, file);
    const values = parseDotenv((await readTextIfExists(path)) ?? "");
    const name = namedIn(variables, (one) => values.get(one));
    return name === undefined ? undefined : `${name} in ${file}`;
  };
  const record = await readAppValues(deps);
  const recorded = namedIn(variables, (name) => record?.app[name]);
  if (recorded !== undefined) return `${recorded} among the values OpsCrew has of the app`;
  const typed = namedIn(variables, (name) => deps.env[name]);
  if (typed !== undefined) return `${typed} in this terminal`;
  const named = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  return (
    (named ? await inFile(named) : undefined) ??
    (await inFile(environment === "prod" ? ".env" : `.env.${environment}`))
  );
}

/**
 * The bucket of the design. The user's answer decides (`keepExternalServices.s3`); without one, an
 * app connected to its bucket stays so, a deployed app stays as it is, and any other gets a bucket
 * unless its values name storage elsewhere. One that holds the app's files never leaves the plan.
 */
export async function chooseCloudBucket(
  deps: Pick<PhaseDeps, "paths" | "env">,
  input: CloudBucketInput,
): Promise<CloudBucketChoice> {
  const { cloud, provider, facts, requirements, earlier } = input;
  // Google's own client needs no key, so it goes first in an app with both.
  const google = provider === "gcp" ? facts.googleStorage : undefined;
  const s3Key = provider === "gcp" && google === undefined;
  const variables = google === undefined ? s3Variables(facts) : googleVariables(facts);
  const answer = requirements.keepExternalServices.s3;
  const planned =
    earlier === undefined
      ? undefined
      : (earlier.target as AwsTarget | GcpTarget).components.storage;
  const connected = earlier !== undefined && connectedBucket(earlier) !== undefined;
  const deployed = earlier !== undefined && (await managedDeployed(deps.paths, earlier));
  const there =
    earlier === undefined || !deployed
      ? undefined
      : (await deployedResources(deps.paths, earlier)).find(
          ({ type, name }) => type === input.resource.type && name === input.resource.name,
        );
  const name = there?.attributes?.[input.resource.attribute];
  const completed =
    there === undefined
      ? // Another computer may have the state: another name would replace the bucket of the plan.
        planned !== undefined && planned.config.ownName !== true
      : !(typeof name === "string" && COMPUTED_NAME.test(name));
  const make = (): ManagedCloudAppBucket => ({
    browserUploads: (google ?? facts.objectStorage)?.presignedUploads === true,
    ...(provider === "gcp" ? { signsLinks: google?.signsLinks === true, s3Key } : {}),
    ...expectedStorageUse(requirements.expectedMonthlyUsers),
    ...(completed ? { existing: true as const } : {}),
  });
  const kept = planned === undefined ? {} : { keep: planned };
  if (!connected && google === undefined && !keepsS3Files(facts)) return { ...kept, warnings: [] };

  if (answer === true) {
    if (!connected) return { ...kept, warnings: [] };
    if (!deployed || planned === undefined) return { warnings: [] };
    const config = { ...planned.config, appAccess: false, browserUploads: false };
    return {
      keep: { ...planned, config },
      warnings: [
        `The app goes back to storage of its own, and can't reach its bucket on ${cloud} after the next provision. The bucket stays there with its files, and costs what it holds: copy those the app needs first, and give the app the name and the keys of its own storage.`,
      ],
    };
  }
  if (answer === false) {
    const own = connected ? undefined : await ownStorage(deps, facts, variables);
    const moves = own !== undefined || (deployed && !connected);
    return {
      make: make(),
      warnings: moves
        ? [
            `The app moves to its own bucket on ${cloud}${own === undefined ? "" : `, whatever ${own} says`}. OpsCrew doesn't move the files it has elsewhere: copy them to the bucket before the deploy that switches.${there === undefined ? "" : " A policy or browser (CORS) rule you set on that bucket by hand is replaced."}`,
          ]
        : [],
    };
  }
  if (connected) return { make: make(), warnings: [] };
  const own = deployed ? undefined : await ownStorage(deps, facts, variables);
  if (!deployed && own === undefined) return { make: make(), warnings: [] };
  return {
    ...kept,
    warnings: [
      `The app keeps its files where it stores them now${own === undefined ? "" : ` (${own})`}, so OpsCrew connects it to no bucket on ${cloud}: give it that storage's name and keys as the app's variables. For a private bucket on ${cloud}${s3Key ? "" : " that the app signs in to without keys"}, ${TO_GET_ONE}.`,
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
      (isStorageKeyVariable(name) && !name.endsWith("SESSION_TOKEN")) ||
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
  const wants = (name: string) => s3.endpoints.includes(name) || isStorageKeyVariable(name);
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
        : name.endsWith("SESSION_TOKEN") && isStorageKeyVariable(name);
  const before = earlier === undefined ? undefined : bucketSignIn(earlier);
  const kept = (before === undefined || before === signIn ? others : withOwn(others)).filter(
    ({ name }) =>
      !filled.has(name) &&
      !drops(name) &&
      !(lambda && (SDK_REGIONS as readonly string[]).includes(name)),
  );
  const derived = [...filled].map((name) => ({
    name,
    secret: isStorageKeyVariable(name),
    source: "derived" as const,
  }));
  const dropped = given.filter(drops).sort();
  const warnings: string[] = [];
  if (dropped.length > 0 && signIn !== "key") {
    warnings.push(
      signIn === "google"
        ? `OpsCrew gives the app no ${listText(dropped)}: it signs in to its bucket as itself, so Google's client must find the sign-in on its own, with no key in its settings. If the app needs that key for another service of Google's, give the app's own service account the right to it instead.`
        : `OpsCrew gives the app no ${listText(dropped)}: it signs in to its bucket as itself, so its S3 client must find the sign-in on its own, with no key and no address in its settings.`,
    );
  }
  if (signIn === "key") {
    warnings.push(
      `The app's S3 client (${facts.objectStorage?.client ?? "found in its code"}) can't sign in to Google Cloud as the app itself, so OpsCrew makes it a key for this bucket alone: \`opscrew provision\` writes it to Secret Manager, and \`opscrew rotate storage\` replaces it. Google's address for S3 clients doesn't have every feature of S3, so try to upload, read and delete a file after the first deploy.`,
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
  if (compute === "ec2-compose" || (compute === "compute-engine" && signIn === "google")) {
    warnings.push(
      "The app's server signs in to the bucket as one, so every container on it can read and write the app's files, not only the app's own.",
    );
  }
  return { env: [...kept, ...derived], warnings };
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
  const signs = google
    ? facts.googleStorage?.signsLinks === true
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
    changes: keys.map((path, index) => ({
      id: `storage-sign-in-${index + 1}`,
      kind: "other" as const,
      path,
      reason: google
        ? "The app signs in to its bucket with the identity it runs as, so no key exists. Make Google's storage client without a key (leave out `keyFilename` and `credentials`, or use `storage.Client()` instead of `from_service_account_json`), so it finds the sign-in by itself. Keep reading the bucket's name from the variable the code uses now."
        : "The app signs in to its bucket with the identity it runs as, so no key exists. Make the S3 client without credentials (leave out `credentials`, `accessKeyId` and `secretAccessKey`, or `aws_access_key_id` and `aws_secret_access_key`) and without an endpoint of its own when the environment gives none, so it finds the sign-in and the region by itself. Keep reading the bucket's name from the variable the code uses now.",
      status: "pending" as const,
    })),
    warnings: [
      ...(keys.length === 0
        ? []
        : [
            `The app's code in ${listText(keys)} passes keys to its ${google ? "storage" : "S3"} client itself, which can't work with its bucket: there are none. \`opscrew adapt\` changes it.`,
          ]),
      ...(signs ? [link] : []),
    ],
  };
}
