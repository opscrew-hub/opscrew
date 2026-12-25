/** What an example has in the place of a value, wherever a storage is recognised (109). */
import { describe, expect, it } from "vitest";
import { isExampleValue } from "./examples";

describe("109 values of an example", () => {
  it.each([
    "my-bucket",
    "mybucket",
    "my-app-bucket",
    "bucket",
    "bucket_name",
    "example-bucket",
    "example",
    "your-bucket-name",
    "<your bucket>",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: an example's own form
    "${BUCKET}",
    "change-me",
    "replace_me",
    "xxxx",
    "...",
    "TODO",
    "https://s3.example.com",
    "https://key:secret@s3.example.org:9000/path",
    "minio.example.com",
    "https://<account_id>.r2.cloudflarestorage.com",
    "https://your-account-id.r2.cloudflarestorage.com",
    "https://ACCOUNT_ID.r2.cloudflarestorage.com",
    "https://xxxxxxxx.supabase.co/storage/v1/s3",
    '"my-bucket"',
  ])("is one: %s", (value) => {
    expect(isExampleValue(value)).toBe(true);
  });

  it.each([
    "acme-uploads",
    "my-shop-uploads",
    "shop-example-bucket-2",
    "https://fsn1.your-objectstorage.com",
    "fsn1.your-objectstorage.com",
    "https://s3.eu-central-1.amazonaws.com",
    "https://0f3a.r2.cloudflarestorage.com",
    "https://my-minio.acme.io",
    "https://examples.acme.io",
  ])("isn't one: %s", (value) => {
    expect(isExampleValue(value)).toBe(false);
  });
});
