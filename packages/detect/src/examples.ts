/**
 * What an example has in the place of a value (feature 109): the one list wherever a storage is
 * recognised, in the committed env files and in the app's own values.
 */

/** Words before the thing they stand for: `my-bucket`, `name-of-your-bucket`. */
const WHOSE = "(?:my|the|some|a|your|example|sample|name[-_ ]of)[-_ ]?";
const BUCKET = "bucket(?:[-_ ]?name)?(?:[-_ ]here)?";

/**
 * A whole value: a mark to fill in, or a name that only says what goes there. A name that an app's
 * own bucket may have too (`app-bucket`, `sample-tracker-files`) isn't one: taking a storage in use
 * for an example is the worse mistake.
 */
const EXAMPLE_NAME = new RegExp(
  [
    "<.*>",
    "\\[.*\\]",
    "\\$?\\{.*\\}",
    "\\.{3}",
    "x{3,}",
    "(?:change|replace)[-_ ]?(?:me|this|it)",
    "todo|tbd|placeholder|dummy|none|null",
    "example|sample",
    `(?:${WHOSE})*${BUCKET}`,
    `(?:${WHOSE})+(?:s3|gcs|aws|r2|minio)[-_ ]?${BUCKET}`,
  ]
    .map((one) => `(?:${one})`)
    .join("|")
    .replace(/^(.*)$/s, "^(?:$1)$"),
  "i",
);
/** The names that belong to nobody (RFC 2606). */
const EXAMPLE_HOST = /(?:^|\.)example(?:\.(?:com|net|org|edu))?$|\.(?:invalid|test)$/i;
/** A mark to fill in, in any host. */
const MARK = /[<>{}[\]]/;
/** The domains under which a storage's provider names it after the user's account or region. */
const STORAGE_DOMAIN =
  /\.(?:amazonaws\.com|r2\.cloudflarestorage\.com|backblazeb2\.com|wasabisys\.com|digitaloceanspaces\.com|your-objectstorage\.com|supabase\.co|storage\.supabase\.com)$/i;
/** What stands there for the account or region: the words are names of their own in another host. */
const EXAMPLE_LABEL =
  /^(?:x{3,}|(?:your|my)[-_](?:account|project|app|endpoint|region|storage)(?:[-_]?(?:id|name|ref))?|your[-_].*|(?:account|project)[-_]?(?:id|ref)?|region|endpoint)$/i;

/** Whether `host` names no machine, as in an example. */
export const isExampleHost = (host: string): boolean =>
  EXAMPLE_HOST.test(host) ||
  MARK.test(host) ||
  (STORAGE_DOMAIN.test(host) &&
    host
      .replace(STORAGE_DOMAIN, "")
      .split(".")
      .some((label) => EXAMPLE_LABEL.test(label)));

/** Whether `value`, a storage's name or address, is an example's and not the app's own. */
export function isExampleValue(value: string): boolean {
  const text = value.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (EXAMPLE_NAME.test(text)) return true;
  const url = /^(?:[a-z][a-z0-9+.-]*:\/\/)(?:[^/@]*@)?([^/:?#]*)/i.exec(text);
  const host = url?.[1] ?? (/^[^\s/:]+\.[^\s/:]+(?::\d+)?$/.test(text) ? text.split(":")[0] : "");
  return host !== undefined && host !== "" && isExampleHost(host);
}
