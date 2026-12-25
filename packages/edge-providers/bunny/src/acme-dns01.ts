/**
 * ACME DNS-01 in a Bunny DNS zone (#607), with a scoped API key that can change only that zone
 * (https://bunny.net/docs/account/scoped-api-keys): `PUT /dnszone/{zoneId}/records` adds a TXT
 * record (type 3) and answers with its `Id`, `DELETE /dnszone/{zoneId}/records/{id}` removes it;
 * both take a key with `DnsZone.Update`. Such a key can't list zones, so the zone's id is given. It
 * can't be changed once made, its addresses included.
 */
import type { EdgeProviderAcmeDns01 } from "@opscrew/contracts";
import { BUNNY_API_BASE } from "./client";

export const BUNNY_ACME_DNS01: EdgeProviderAcmeDns01 = {
  envVar: "OPSCREW_BUNNY_ACME_KEY",
  tokenPattern: /^bnyscpd_[0-9A-Za-z_.-]{8,400}$/,
  createUrl: "https://dash.bunny.net/account/scoped-api-keys",
  create:
    "a scoped API key with only the DNS Zone permission Update, for the selected zone {zone} only, with the server's address under Allowed IPs, and an expiry date you will renew it before",
  reach:
    "The key can change every record of that zone, but nothing else in your Bunny.net account.",
  addressLimit: "Allowed IPs",
  apiUrl: BUNNY_API_BASE,
  authHeader: "AccessKey: ",
  script: `case "$action" in
  set)
    call PUT "/dnszone/$zone_id/records" "{\\"Type\\":3,\\"Ttl\\":60,\\"Name\\":\\"\${name%".$zone"}\\",\\"Value\\":\\"$value\\"}"
    case "$status" in 200 | 201) ;; *) refused ;; esac
    # The record's id, which the cleanup needs: the key can't look it up.
    printf '%s' "$answer" | tr ',{' '\\n\\n' | sed -n 's/^[[:space:]]*"Id"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' | head -n 1
    ;;
  clear)
    id=\${CERTBOT_AUTH_OUTPUT:-}
    case "$id" in
      "" | *[!0-9]*) fail "Bunny.net did not say which record it made for $name: delete the TXT record there by hand; it does no harm." ;;
    esac
    call DELETE "/dnszone/$zone_id/records/$id"
    case "$status" in 200 | 204 | 404) ;; *) refused ;; esac
    ;;
esac`,
};
