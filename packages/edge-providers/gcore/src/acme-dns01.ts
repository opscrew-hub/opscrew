/**
 * ACME DNS-01 in a Gcore DNS zone (#607), with an API token of its own whose only role is in
 * Managed DNS (https://docs.gcore.com/account-settings/api-tokens). A name's TXT records are one
 * set, `/dns/v2/zones/{zone}/{name}/TXT` (`{ttl, resource_records: [{content: [...]}]}`): the
 * script reads it, then writes it with the value added or removed, because a certificate for a
 * domain and its wildcard has two values at one name.
 */
import type { EdgeProviderAcmeDns01 } from "@opscrew/contracts";
import { GCORE_API_BASE, GCORE_API_TOKEN_URL } from "./client";

export const GCORE_ACME_DNS01: EdgeProviderAcmeDns01 = {
  envVar: "OPSCREW_GCORE_ACME_TOKEN",
  tokenPattern: /^[0-9]+[$_][0-9A-Za-z_$.-]{16,400}$/,
  createUrl: GCORE_API_TOKEN_URL,
  create:
    "a second API token whose only role is the one that can change records in Managed DNS, with an expiry date you will renew it before",
  reach: "The token can change the records of every zone in your Gcore account's Managed DNS.",
  apiUrl: GCORE_API_BASE,
  authHeader: "Authorization: APIKey ",
  script: `set_path="/dns/v2/zones/$zone/$name/TXT"
call GET "$set_path"
case "$status" in
  200) write=PUT ;;
  404) write=POST answer= ;;
  *) refused ;;
esac
# Every ACME value is 43 characters long: the others there stay, this one is added or left out.
values=$(printf '%s' "$answer" | tr -c 'A-Za-z0-9_-' '\\n' | grep -x '.\\{43\\}' | grep -vxF -e "$value" | sort -u || true)
[ "$action" = clear ] || values="$values $value"
records=
for one in $values; do records="$records,{\\"content\\":[\\"$one\\"]}"; done
if [ -n "$records" ]; then
  call "$write" "$set_path" "{\\"ttl\\":120,\\"resource_records\\":[\${records#,}]}"
  case "$status" in 2??) ;; *) refused ;; esac
elif [ "$write" = PUT ]; then
  call DELETE "$set_path"
  case "$status" in 2?? | 404) ;; *) refused ;; esac
fi`,
};
