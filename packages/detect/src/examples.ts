/**
 * What an example has in the place of a value (feature 109): the one list wherever a storage is
 * recognised, in the committed env files and in the app's own values.
 */

/** A whole value: a mark to fill in, or a name that only says what goes there. */
const EXAMPLE_NAME = new RegExp(
  [
    "<.*>",
    "\\[.*\\]",
    "\\$?\\{.*\\}",
    "\\.{3}",
    "x{3,}",
    "your[-_ ].*",
    "(?:change|replace)[-_ ]?(?:me|this|it)",
    "todo|tbd|placeholder|dummy|none|null",
    "(?:example|sample)(?:[-_ ].*)?",
    "(?:(?:my|the|some|a|name[-_ ]of)[-_ ]?)*(?:(?:app|s3|gcs|aws|r2|minio|storage)[-_ ]?)?bucket(?:[-_ ]?name)?",
  ]
    .map((one) => `(?:${one})`)
    .join("|")
    .replace(/^(.*)$/s, "^(?:$1)$"),
  "i",
);
/** The names that belong to nobody (RFC 2606), and a part of a host that is left to fill in. */
const EXAMPLE_HOST = /(?:^|\.)example(?:\.(?:com|net|org|edu))?$|\.(?:invalid|test)$/i;
const EXAMPLE_LABEL =
  /^(?:.*[<>{}[\]].*|x{3,}|(?:your|my)[-_](?:account|project|app|endpoint|region|storage)(?:[-_]?(?:id|name|ref))?|your[-_].*|(?:account|project)[-_]?(?:id|ref)?|region|endpoint)$/i;
/** Hetzner's own domain for its object storage, which only looks like one. */
const HETZNER = /\.?your-objectstorage\.com$/i;

/** Whether `host` names no machine, as in an example. */
export const isExampleHost = (host: string): boolean =>
  EXAMPLE_HOST.test(host) ||
  host
    .replace(HETZNER, "")
    .split(".")
    .some((label) => EXAMPLE_LABEL.test(label));

/** Whether `value`, a storage's name or address, is an example's and not the app's own. */
export function isExampleValue(value: string): boolean {
  const text = value.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (EXAMPLE_NAME.test(text)) return true;
  const url = /^(?:[a-z][a-z0-9+.-]*:\/\/)(?:[^/@]*@)?([^/:?#]*)/i.exec(text);
  const host = url?.[1] ?? (/^[^\s/:]+\.[^\s/:]+(?::\d+)?$/.test(text) ? text.split(":")[0] : "");
  return host !== undefined && host !== "" && isExampleHost(host);
}
