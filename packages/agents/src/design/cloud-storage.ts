/**
 * A bucket for an app's files at its own cloud (feature 109): whether the design has one, the
 * settings the app gets of it, and what its code has to do. The app signs in as the identity its
 * compute runs with, so OpsCrew gives it no key.
 */
import { isAbsolute, join } from "node:path";
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import { isStorageKeyName } from "@opscrew/detect";
import {
  type AwsTarget,
  type DeployPlan,
  type GcpTarget,
  isManagedCloudTarget,
  type ProjectFacts,
  type Requirements,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { parseDotenv, storageVariableKind } from "../shared/app-env";
import {
  connectedBucket,
  DEFAULT_BUCKET_VARIABLE,
  isRegionVariable,
  isSdkKeyVariable,
  SDK_REGIONS,
} from "../shared/cloud-bucket";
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
  provider: "aws";
  /** The cloud's name in a sentence. */
  cloud: string;
  /** The bucket's resource in the cloud's state. */
  resource: { type: string; name: string };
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
const keepsFiles = (facts: ProjectFacts): boolean =>
  facts.objectStorage !== undefined || facts.services.some(({ kind }) => kind === "s3");

/** The variables detection found for the bucket's name, or its address. */
const variablesOf = (facts: ProjectFacts, kind: "bucket" | "endpoint"): string[] =>
  (facts.objectStorage?.variables ?? []).filter((name) => storageVariableKind(name) === kind);

/** Where `values` name a bucket or an address elsewhere, by its variable; never the value. */
function namedIn(
  facts: ProjectFacts,
  value: (name: string) => string | undefined,
): string | undefined {
  const given = (name: string) => {
    const text = value(name)?.trim() ?? "";
    return text !== "" && !PLACEHOLDER.test(text) && !COMPUTED_NAME.test(text) ? text : undefined;
  };
  const endpoints = variablesOf(facts, "endpoint").filter((name) => given(name) !== undefined);
  const elsewhere = endpoints.find((name) => !LOCAL_HOST.test(given(name) ?? ""));
  if (elsewhere !== undefined) return elsewhere;
  // A bucket on the developer's own computer is for development.
  return endpoints.length > 0
    ? undefined
    : variablesOf(facts, "bucket").find((name) => given(name) !== undefined);
}

/** The app's own storage as its values name it: `S3_BUCKET in .env`. */
async function ownStorage(
  deps: Pick<PhaseDeps, "paths" | "env">,
  facts: ProjectFacts,
): Promise<string | undefined> {
  const hosted = facts.hostedServices?.find(({ kind }) => kind === "s3");
  if (hosted !== undefined) return `${hosted.variable} at ${hosted.provider}`;
  const { root, environment } = deps.paths;
  const inFile = async (file: string) => {
    const path = isAbsolute(file) ? file : join(root, file);
    const values = parseDotenv((await readTextIfExists(path)) ?? "");
    const name = namedIn(facts, (one) => values.get(one));
    return name === undefined ? undefined : `${name} in ${file}`;
  };
  const record = await readAppValues(deps);
  const recorded = namedIn(facts, (name) => record?.app[name]);
  if (recorded !== undefined) return `${recorded} among the values OpsCrew has of the app`;
  const typed = namedIn(facts, (name) => deps.env[name]);
  if (typed !== undefined) return `${typed} in this terminal`;
  const named = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  return (
    (named ? await inFile(named) : undefined) ??
    (await inFile(environment === "prod" ? ".env" : `.env.${environment}`))
  );
}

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

/**
 * Whether the app keeps its files in storage of its own as far as OpsCrew knows, so the interview
 * offers to keep it: it may run already without OpsCrew's bucket, its values name a storage, or
 * its client can't use the bucket. A plan that can't be read may be of an app that runs.
 */
export async function appKeepsOwnStorage(
  deps: Pick<PhaseDeps, "paths" | "env">,
  facts: ProjectFacts,
  provider: string,
): Promise<boolean> {
  const previous = await readOptionalArtifact("plan", deps.paths.files.plan).catch(() => null);
  if (previous === null) return true;
  if (previous?.target.provider === provider && usesBucket(previous)) return false;
  return (
    (previous !== undefined && mayRun(previous)) ||
    usesMinioClient(facts) ||
    (await ownStorage(deps, facts)) !== undefined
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
  const { cloud, facts, requirements, previous } = input;
  const answer = requirements.keepExternalServices.s3;
  const runs = previous !== undefined && mayRun(previous);
  const earlier = previous?.target.provider === input.provider ? previous : undefined;
  const planned =
    earlier === undefined
      ? undefined
      : (earlier.target as AwsTarget | GcpTarget).components.storage;
  const connected = earlier !== undefined && usesBucket(earlier);
  const there =
    earlier === undefined || !runs
      ? undefined
      : (await deployedResources(deps.paths, earlier)).find(
          ({ type, name }) => type === input.resource.type && name === input.resource.name,
        );
  const { bucket: name } = there?.attributes ?? {};
  const completed =
    there === undefined
      ? // Another computer may have the state: another name would replace the bucket of the plan.
        planned !== undefined && planned.config.ownName !== true
      : !(typeof name === "string" && COMPUTED_NAME.test(name));
  const make = (): ManagedCloudAppBucket => ({
    browserUploads: facts.objectStorage?.presignedUploads === true,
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
  if (!connected && !keepsFiles(facts)) return { ...kept, warnings: back };

  if (answer === true) {
    if (!connected) return { ...kept, warnings: back };
    if (!runs) return { warnings: [] };
    return {
      make: unused(),
      warnings: [
        ...back,
        `The app goes back to storage of its own, and can't reach its bucket on ${cloud} after the next provision and deploy. The bucket stays there with its files, and costs what it holds: copy those the app needs first, and give the app the name and the keys of its own storage.${there === undefined ? " OpsCrew can't tell from this computer whether the bucket was ever made. If it never was, take `target.components.storage` out of opscrew/plan.yaml, so that no provision makes it." : ""}`,
      ],
    };
  }
  if (answer === false) {
    const own = connected ? undefined : await ownStorage(deps, facts);
    const moves = !connected && (own !== undefined || runs);
    return {
      make: make(),
      warnings: [
        ...back,
        ...(moves
          ? [
              `The app moves to its own bucket on ${cloud}${own === undefined ? "" : `, whatever ${own} says`}. OpsCrew doesn't move the files it has elsewhere: copy them to the bucket before the deploy that switches.${there === undefined ? "" : " A policy or browser (CORS) rule you set on that bucket by hand is replaced."}`,
            ]
          : []),
      ],
    };
  }
  if (connected) return { make: make(), warnings: back };
  const own = runs ? undefined : await ownStorage(deps, facts);
  const minio = usesMinioClient(facts);
  if (!runs && own === undefined && !minio) return { make: make(), warnings: [] };
  return {
    ...kept,
    warnings: [
      ...back,
      `The app keeps its files where it stores them now${own === undefined ? "" : ` (${own})`}, so OpsCrew connects it to no bucket on ${cloud}: give it that storage's name and keys as the app's variables. For a private bucket on ${cloud} that the app signs in to without keys, ${TO_GET_ONE}.${minio ? " The app uses MinIO's client, which can't sign in that way, so its code changes then too." : ""}`,
    ],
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
  const buckets = variablesOf(facts, "bucket");
  const endpoints = new Set(variablesOf(facts, "endpoint"));
  const fills = (name: string) =>
    buckets.includes(name) || name === DEFAULT_BUCKET_VARIABLE || isRegionVariable(name);
  const wants = (name: string) => endpoints.has(name) || isStorageKeyName(name);
  if (connectedBucket(plan) === undefined) {
    if (earlier === undefined || connectedBucket(earlier) === undefined) {
      return { env, warnings: [] };
    }
    const others = env.filter(({ name, source }) => !(source === "derived" && fills(name)));
    const known = new Set(others.map(({ name }) => name));
    const own = detected.filter(({ name }) => !known.has(name) && (fills(name) || wants(name)));
    return { env: [...others, ...own], warnings: [] };
  }

  const { compute } = plan.target as AwsTarget | GcpTarget;
  const lambda = compute.startsWith("lambda");
  const names = buckets.length > 0 ? buckets : [DEFAULT_BUCKET_VARIABLE];
  // Lambda gives its functions both names itself, and takes them from nobody else.
  const own = [...env, ...detected].map(({ name }) => name).filter(isRegionVariable);
  const regions = [...new Set([...SDK_REGIONS, ...own])].filter(
    (name) => !lambda || !(SDK_REGIONS as readonly string[]).includes(name),
  );
  const filled = new Set([...names, ...regions]);
  const kept = env.filter(
    ({ name }) =>
      !filled.has(name) &&
      !wants(name) &&
      !(lambda && (SDK_REGIONS as readonly string[]).includes(name)),
  );
  const derived = [...filled].map((name) => ({ name, secret: false, source: "derived" as const }));
  const dropped = [...new Set([...env, ...detected].map(({ name }) => name))].filter(wants).sort();
  const warnings: string[] = [];
  if (dropped.length > 0) {
    warnings.push(
      `OpsCrew gives the app no ${listText(dropped)}: it signs in to its bucket as itself, so its S3 client must find the sign-in on its own, with no key and no address in its settings.${readersText(dropped, facts)}`,
    );
  }
  if (dropped.some(isSdkKeyVariable)) {
    warnings.push(
      "If the app uses its AWS keys for another service too, such as SES, SQS or Bedrock, that stops working with the next deploy. Before it, give that service's client keys under names of its own, such as SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY.",
    );
  }
  warnings.push(
    'No file in the bucket can be public: an upload that asks for it, such as with `ACL: "public-read"`, fails. Take that out of the code, and show files through the app or with links it signs.',
  );
  if (buckets.length === 0) {
    warnings.push(
      `OpsCrew didn't find which variable the app reads its bucket's name from. It sets ${DEFAULT_BUCKET_VARIABLE}: make the app read it.`,
    );
  } else if (buckets.length > 1) {
    warnings.push(
      `The app reads a bucket's name from ${listText(buckets)}, and OpsCrew makes one bucket: each gets its name. If the app needs them apart, keep the storage it uses now (keepExternalServices.s3: true in \`opscrew interview\`).`,
    );
  }
  if (lambda) {
    warnings.push(
      `On Lambda the app reads ${listText(names)} from its secret store itself when it starts, as its other settings.`,
    );
  }
  if (compute === "ec2-compose") {
    warnings.push(
      "The app's server signs in to the bucket as one, so every container on it can read and write the app's files, not only the app's own.",
    );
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

/** What the app's code has to do to use a bucket without keys, and the changes for it. */
export function storageCodeNotes(
  code: StorageCode | undefined,
  facts: ProjectFacts,
): { changes: CodeChange[]; warnings: string[] } {
  const { passesKeys = [], minio = [], signsLinks = false } = code ?? {};
  const signs =
    signsLinks ||
    facts.objectStorage?.presignedUploads === true ||
    // It signs every link to a private file unless it is told not to.
    facts.objectStorage?.client === "django-storages";
  return {
    changes: [
      ...passesKeys.map((path, index) => ({
        id: `storage-sign-in-${index + 1}`,
        kind: "other" as const,
        path,
        reason:
          "The app signs in to its bucket with the identity it runs as, so no key exists there. Leave out `credentials` (or `aws_access_key_id` and `aws_secret_access_key`) that come from AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY: the S3 client reads those two by itself. Pass keys from variables of other names, and an endpoint, only when the environment has them; without them the client finds the sign-in and the region by itself. So the app still runs against a storage with keys, such as MinIO on a developer's computer. Keep reading the bucket's name from the variable the code uses now.",
        status: "pending" as const,
      })),
      ...minio.map((path, index) => ({
        id: `storage-client-${index + 1}`,
        kind: "other" as const,
        path,
        reason:
          "MinIO's client can't sign in with the identity the app runs as, and the app's bucket has no key. Use AWS's own S3 client instead (`@aws-sdk/client-s3`, or boto3 in Python), and pass it keys and an endpoint only when the environment has them, so the app still runs against MinIO on a developer's computer. Keep reading the bucket's name from the variable the code uses now.",
        status: "pending" as const,
      })),
    ],
    warnings: [
      ...(passesKeys.length === 0
        ? []
        : [
            `The app's code in ${listText(passesKeys)} passes keys to its S3 client itself, which can't work with its bucket: there are none. \`opscrew adapt\` changes it.`,
          ]),
      ...(!usesMinioClient(facts)
        ? []
        : [
            `The app uses MinIO's client, which can't sign in to its bucket without a key: ${minio.length === 0 ? "change its code to AWS's own S3 client before the deploy" : "`opscrew adapt` changes it to AWS's own S3 client"}.`,
          ]),
      ...(signs
        ? [
            "A link that the app signs to a file works for a few hours at most, even if the app asks for days: it ends with the app's own sign-in, which the cloud renews. Sign a link when the page is opened, and don't keep it or send it in an email.",
          ]
        : []),
    ],
  };
}
