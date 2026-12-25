/**
 * A bucket for an app's files at its own cloud (feature 109): whether the design has one, the
 * settings the app gets of it, and what its code has to do. The app signs in as the identity its
 * compute runs with, so OpsCrew gives it no key.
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
  connectedBucket,
  DEFAULT_BUCKET_VARIABLE,
  isRegionVariable,
  isStorageKeyVariable,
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
  /** The bucket's resource in the cloud's state. */
  resource: { type: string; name: string };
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

/**
 * The bucket of the design. The user's answer decides (`keepExternalServices.s3`); without one, an
 * app connected to its bucket stays so, a deployed app stays as it is, and any other gets a bucket
 * unless its values name storage elsewhere. One that holds the app's files never leaves the plan.
 */
export async function chooseCloudBucket(
  deps: Pick<PhaseDeps, "paths" | "env">,
  input: CloudBucketInput,
): Promise<CloudBucketChoice> {
  const { cloud, facts, requirements, earlier } = input;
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
  const kept = planned === undefined ? {} : { keep: planned };
  if (!connected && !keepsFiles(facts)) return { ...kept, warnings: [] };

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
    const own = connected ? undefined : await ownStorage(deps, facts);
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
  const own = deployed ? undefined : await ownStorage(deps, facts);
  if (!deployed && own === undefined) return { make: make(), warnings: [] };
  return {
    ...kept,
    warnings: [
      `The app keeps its files where it stores them now${own === undefined ? "" : ` (${own})`}, so OpsCrew connects it to no bucket on ${cloud}: give it that storage's name and keys as the app's variables. For a private bucket on ${cloud} that the app signs in to without keys, ${TO_GET_ONE}.`,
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
  const wants = (name: string) => endpoints.has(name) || isStorageKeyVariable(name);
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
      `OpsCrew gives the app no ${listText(dropped)}: it signs in to its bucket as itself, so its S3 client must find the sign-in on its own, with no key and no address in its settings.`,
    );
  }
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

/** What the app's code has to do to use a bucket without keys, and the changes for it. */
export function storageCodeNotes(
  code: StorageCode | undefined,
  facts: ProjectFacts,
): { changes: CodeChange[]; warnings: string[] } {
  const { passesKeys = [], signsLinks = false } = code ?? {};
  const signs =
    signsLinks ||
    facts.objectStorage?.presignedUploads === true ||
    // It signs every link to a private file unless it is told not to.
    facts.objectStorage?.client === "django-storages";
  return {
    changes: passesKeys.map((path, index) => ({
      id: `storage-sign-in-${index + 1}`,
      kind: "other" as const,
      path,
      reason:
        "The app signs in to its bucket with the identity it runs as, so no key exists. Make the S3 client without credentials (leave out `credentials`, `accessKeyId` and `secretAccessKey`, or `aws_access_key_id` and `aws_secret_access_key`) and without an endpoint of its own when the environment gives none, so it finds the sign-in and the region by itself. Keep reading the bucket's name from the variable the code uses now.",
      status: "pending" as const,
    })),
    warnings: [
      ...(passesKeys.length === 0
        ? []
        : [
            `The app's code in ${listText(passesKeys)} passes keys to its S3 client itself, which can't work with its bucket: there are none. \`opscrew adapt\` changes it.`,
          ]),
      ...(signs
        ? [
            "A link that the app signs to a file works for a few hours at most, even if the app asks for days: it ends with the app's own sign-in, which the cloud renews. Sign a link when the page is opened, and don't keep it or send it in an email.",
          ]
        : []),
    ],
  };
}
