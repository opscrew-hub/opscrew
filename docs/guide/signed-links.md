# Signed storage links

A storage server of kind `sftp-links` serves files over HTTPS only when the request carries a short-lived signed link. Your app signs each link locally using a shared secret; Caddy forwards every request's path and query to OpsCrew's local verifier before serving the file.

## Link format

```text
https://<storage-hostname><path>?exp=<exp>&kid=<kid>&sig=<sig>
```

Every request must carry **exactly** these three query parameters, each once, in any order. Any extra or repeated parameter is refused with `403`.

| Parameter | Form | Meaning |
| --- | --- | --- |
| `exp` | `^[0-9]{1,12}$` | Expiry time in Unix seconds (UTC) |
| `kid` | `^[a-z0-9]{1,8}$` | Key ID naming which signing key in the server's keys file to verify against |
| `sig` | `^[0-9a-f]{64}$` | Lower-case hex HMAC-SHA256 of the signed string |

Only `GET` and `HEAD` requests are accepted; every other HTTP method is refused. Both `GET` and `HEAD` are signed as `GET`, so one signed URL works for both.

## Path encoding rules

The `<path>` in the URL and in the signed string must be identical and already canonical:

- Starts with `/` and is at most **2048 characters** long.
- Split on `/`, every segment must be non-empty and must not be `.` or `..`.
- Every byte outside `A-Z`, `a-z`, `0-9`, `.`, `_`, `~`, `-` must be percent-encoded as **upper-case** `%XX` (UTF-8 bytes for non-ASCII characters). `/` is used only as the path separator.
- Percent-encoded `/`, `\`, `.`, NUL, control bytes (`%00`–`%1F`), and DEL (`%7F`) are forbidden (`%2F`, `%5C`, `%2E`, `%00`–`%1F`, `%7F`).

## Signed string and MAC

The signed string is **four UTF-8 lines joined by LF (`\n`), with no trailing newline**:

```text
OPSCREW-STORAGE-1
GET
<path>
<exp>
```

Compute `sig` as **HMAC-SHA256** of that UTF-8 string using the **32 raw bytes** decoded from your 64-character hex secret, formatted as **64 lower-case hex characters**.

## Lifetimes, clock skew, and key rotation

- **Advised lifetime:** **2–5 minutes** for download links generated on demand.
- **Server cap:** **15 minutes (`900` seconds)** maximum (`exp <= now + 900`). Links with a further-out `exp` are refused even if the signature is valid.
- **Clock skew grace:** **30 seconds** past `exp` (`now <= exp + 30`), so small clock differences between the app server and storage server don't cause false failures.
- **Key IDs and rotation:** Your app receives `STORAGE_LINK_KEY_ID` and `STORAGE_LINK_SECRET` (and `STORAGE_LINK_BASE_URL`). When you run `npx opscrew rotate storage-links`, OpsCrew writes the new key alongside the old one, redeploys your app, waits until it is healthy, and sets the old key's expiry (`until`) to **930 seconds** (the 15-minute cap plus 30 seconds of skew) after that health check. Links signed with the old key keep working until they expire naturally, and are refused afterwards.

## Step-by-step example

Suppose your storage host is `https://files.example.com`, your key ID is `k1`, your secret is 64 hex zeros, the file is `/invoices/2026/a.pdf`, and the link expires at Unix timestamp `1767225600`:

1. Confirm the path `/invoices/2026/a.pdf` starts with `/`, has no `.` or `..` segments, and uses only unreserved characters (encode any spaces or non-ASCII bytes as upper-case `%XX`).
2. Build the four-line signed string with LF separators and no trailing LF:
   `OPSCREW-STORAGE-1\nGET\n/invoices/2026/a.pdf\n1767225600`
3. Decode the 64-hex secret to 32 raw bytes and compute `HMAC-SHA256` over the UTF-8 signed string, encoding the 32-byte digest as lower-case hex.
4. Append `?exp=1767225600&kid=k1&sig=<hex>` to `https://files.example.com/invoices/2026/a.pdf`.

## Test vector

Use this vector (an all-zero key, not a real secret) to verify your own signer:

| Field | Value |
| --- | --- |
| `secret` | `0000000000000000000000000000000000000000000000000000000000000000` |
| `kid` | `k1` |
| `path` | `/invoices/2026/a.pdf` |
| `exp` | `1767225600` |
| `sig` | `2f4687965d7df233133c5af3faf5c7a1bb6bb54eae395c945b265afcbd11ebc6` |

Signed string (exact UTF-8 bytes, LF between lines, no trailing LF):

```text
OPSCREW-STORAGE-1
GET
/invoices/2026/a.pdf
1767225600
```

Resulting request URI:

```text
/invoices/2026/a.pdf?exp=1767225600&kid=k1&sig=2f4687965d7df233133c5af3faf5c7a1bb6bb54eae395c945b265afcbd11ebc6
```

## Example signers

Both examples read configuration from environment variables or function arguments — never hardcode a signing secret in source code.

### Shell (`openssl`)

```sh
#!/bin/sh
set -eu
signed=$(printf 'OPSCREW-STORAGE-1\nGET\n%s\n%s' "$FILE_PATH" "$EXPIRES_AT")
sig=$(printf '%s' "$signed" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$STORAGE_LINK_SECRET" | awk '{print $NF}')
printf '%s%s?exp=%s&kid=%s&sig=%s\n' "$STORAGE_LINK_BASE_URL" "$FILE_PATH" "$EXPIRES_AT" "$STORAGE_LINK_KEY_ID" "$sig"
```

### Node.js

```js
import { createHmac } from "node:crypto";

export function signStorageLink({ baseUrl, keyId, secretHex, path, expiresAt }) {
  const signed = `OPSCREW-STORAGE-1\nGET\n${path}\n${expiresAt}`;
  const sig = createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(signed, "utf8")
    .digest("hex");
  return `${baseUrl}${path}?exp=${expiresAt}&kid=${keyId}&sig=${sig}`;
}
```

## Why this scheme

- **No secret in the URL:** Only the HMAC digest (`sig`) and non-secret key ID (`kid`) appear in the query string, so logs and browser histories never expose the signing key.
- **Nothing to configure in Caddy:** OpsCrew manages Caddy's `forward_auth` and the local verifier container; your app only needs a few lines of standard HMAC-SHA256 code.
- **Server-enforced lifetime cap:** Even if an app bug signs a link with an expiry years in the future, the storage server refuses anything beyond 15 minutes (`900` seconds).
