/** What an app's code does with its S3 client, for a bucket it signs in to without keys (109). */
import { describe, expect, it } from "vitest";
import { storageCode } from "./storage";

const aws = 'import { S3Client } from "@aws-sdk/client-s3";\n';

describe("109 an S3 client that gets its keys from the app", () => {
  it.each([
    [
      "the AWS SDK for JavaScript",
      "a.ts",
      `${aws}const s3 = new S3Client({ region, credentials: { accessKeyId: process.env.KEY!, secretAccessKey: process.env.SECRET! } });`,
    ],
    [
      "its second version",
      "a.js",
      'const AWS = require("aws-sdk");\nconst s3 = new AWS.S3({ accessKeyId: config.key, secretAccessKey: config.secret });',
    ],
    [
      "boto3",
      "a.py",
      's3 = boto3.client("s3", aws_access_key_id=settings.KEY, aws_secret_access_key=settings.SECRET)',
    ],
    ["django-storages", "shop/settings.py", 'AWS_ACCESS_KEY_ID = os.environ["AWS_ACCESS_KEY_ID"]'],
    ["django-environ", "shop/settings.py", 'AWS_S3_ACCESS_KEY_ID = env("AWS_ACCESS_KEY_ID")'],
    [
      "keys in a variable",
      "a.ts",
      `${aws}const credentials = { accessKeyId: env.KEY, secretAccessKey: env.SECRET };\nconst s3 = new S3Client({ region, credentials });`,
    ],
    [
      "keys in a variable of another name",
      "a.ts",
      `${aws}const keys = { accessKeyId: env.KEY, secretAccessKey: env.SECRET };\nconst s3 = new S3Client({ region: "eu-west-1", credentials: keys });`,
    ],
    [
      "settings in a variable",
      "a.ts",
      `${aws}const config = { region, credentials: { accessKeyId: a, secretAccessKey: b } };\nconst s3 = new S3Client(config);`,
    ],
    [
      "the SDK's fromEnv",
      "a.ts",
      `${aws}const s3 = new S3Client({ region, credentials: fromEnv() });`,
    ],
    [
      "the second version's shared settings",
      "a.js",
      "AWS.config.update({ accessKeyId: a, secretAccessKey: b });",
    ],
    [
      "a session of boto3",
      "a.py",
      "session = boto3.Session(aws_access_key_id=KEY, aws_secret_access_key=SECRET)\ns3 = session.client('s3')",
    ],
    [
      "a service named by its keyword",
      "a.py",
      'boto3.client(service_name="s3", aws_access_key_id=os.environ["KEY"], aws_secret_access_key=SECRET)',
    ],
    [
      "keys named before the service",
      "a.py",
      'boto3.resource(aws_access_key_id=KEY, service_name="s3")',
    ],
    [
      "Django's STORAGES",
      "shop/settings/base.py",
      'STORAGES = {"default": {"BACKEND": "storages.backends.s3.S3Storage", "OPTIONS": {"access_key": env("KEY"), "secret_key": env("SECRET")}}}',
    ],
    [
      "a setting under a condition",
      "shop/settings.py",
      'if USE_S3:\n    AWS_ACCESS_KEY_ID = os.environ["AWS_ACCESS_KEY_ID"]',
    ],
  ])("sees %s", (_what, file, text) => {
    expect(storageCode(file, text).passesKeys).toBe(true);
  });

  it.each([
    ["none given", "a.ts", `${aws}const s3 = new S3Client({ region });`],
    [
      "only when there are some",
      "a.ts",
      `${aws}const s3 = new S3Client({ region, ...(key ? { credentials: { accessKeyId: key, secretAccessKey: secret } } : {}) });`,
    ],
    [
      "only when there are some, in place",
      "a.ts",
      `${aws}const s3 = new S3Client({ credentials: key ? { accessKeyId: key, secretAccessKey: secret } : undefined });`,
    ],
    ["another service's", "a.ts", "new Stripe({ accessKeyId: a, secretAccessKey: b })"],
    [
      "those of SES beside it",
      "a.ts",
      `${aws}const s3 = new S3Client({ region });\nconst ses = new SESClient({ region, credentials: { accessKeyId: a, secretAccessKey: b } });`,
    ],
    [
      "those of SES beside it in Python",
      "a.py",
      's3 = boto3.client("s3")\nses = boto3.client("ses", aws_access_key_id=KEY, aws_secret_access_key=SECRET)',
    ],
    [
      "a sign-in the SDK finds itself",
      "a.ts",
      `${aws}const s3 = new S3Client({ region, credentials: fromNodeProviderChain() });`,
    ],
    [
      "a variable that has some only at times",
      "a.ts",
      `${aws}const credentials = key ? { accessKeyId: key, secretAccessKey: secret } : undefined;\nconst s3 = new S3Client({ credentials });`,
    ],
    [
      "a setting whose default is none",
      "shop/settings.py",
      'AWS_ACCESS_KEY_ID = env("AWS_ACCESS_KEY_ID", default=None)',
    ],
    ["none in Python", "a.py", 's3 = boto3.client("s3")'],
    [
      "a value that may be missing",
      "a.py",
      'boto3.client("s3", aws_access_key_id=os.getenv("KEY"), aws_secret_access_key=os.environ.get("SECRET"))',
    ],
    [
      "a setting that may be missing",
      "shop/settings.py",
      'AWS_ACCESS_KEY_ID = os.environ.get("AWS_ACCESS_KEY_ID")',
    ],
    [
      "another module's constant",
      "shop/mail.py",
      'AWS_ACCESS_KEY_ID = os.environ["AWS_ACCESS_KEY_ID"]',
    ],
  ])("leaves %s alone", (_what, file, text) => {
    expect(storageCode(file, text).passesKeys).toBe(false);
  });
});

describe("109 MinIO's own client", () => {
  it.each([
    [
      "a.ts",
      'import * as Minio from "minio";\nconst files = new Minio.Client({ endPoint, accessKey });',
    ],
    ["a.py", "from minio import Minio\nfiles = Minio(host, access_key=KEY)"],
  ])("is seen in %s", (file, text) => {
    expect(storageCode(file, text).minio).toBe(true);
  });

  it("isn't AWS's", () => {
    expect(storageCode("a.ts", `${aws}new S3Client({})`).minio).toBe(false);
  });
});

describe("109 an app that signs links to its files", () => {
  it.each([
    ["a.ts", "await getSignedUrl(s3, new GetObjectCommand(input), { expiresIn: 604800 })"],
    ["a.py", 's3.generate_presigned_url("get_object", Params=params)'],
    ["a.py", "client.presigned_get_object(bucket, name)"],
  ])("sees it in %s", (file, text) => {
    expect(storageCode(file, text).signsLinks).toBe(true);
  });

  it("says nothing of an app that signs none", () => {
    expect(storageCode("a.ts", `${aws}s3.send(new GetObjectCommand(input))`).signsLinks).toBe(
      false,
    );
  });
});

describe("109 keys the code gives Google's client", () => {
  const js = 'import { Storage } from "@google-cloud/storage";\n';
  const py = "from google.cloud import storage\n";
  it.each([
    ["a key file", "a.ts", `${js}new Storage({ projectId, keyFilename: "key.json" });`],
    [
      "settings in a variable",
      "a.ts",
      `${js}const options = { credentials: JSON.parse(env.KEY) };\nnew Storage(options);`,
    ],
    ["a key file in Python", "a.py", `${py}storage.Client.from_service_account_json("key.json")`],
    ["credentials in Python", "a.py", `${py}storage.Client(credentials=load(key))`],
    [
      "django-storages' under a condition",
      "shop/settings.py",
      "if PROD:\n    GS_CREDENTIALS = load(KEY)",
    ],
  ])("sees %s", (_what, file, text) => {
    expect(storageCode(file, text).googleKeys).toBe(true);
  });

  it.each([
    ["none", "a.ts", `${js}new Storage();`],
    ["one only when there is one", "a.ts", `${js}new Storage(key ? { keyFilename: key } : {});`],
    [
      "one spread in only when there is one",
      "a.ts",
      `${js}new Storage({ projectId, ...(key ? { keyFilename: key } : {}) });`,
    ],
    [
      "another client's",
      "a.ts",
      `${js}new Storage({ projectId });\nnew PubSub({ keyFilename: "key.json" });`,
    ],
    ["none in Python", "a.py", `${py}storage.Client()`],
  ])("sees no key in %s", (_what, file, text) => {
    expect(storageCode(file, text).googleKeys).toBe(false);
  });
});
