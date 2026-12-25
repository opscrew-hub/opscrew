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
