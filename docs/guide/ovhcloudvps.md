# OVHcloud VPS

OVHcloud VPS is OVHcloud's month-by-month VPS product line (`vps-2027-model1` through `vps-2027-model4`, starting at `vps-2027-model1` for €4.49/month before VAT), separate from [OVHcloud Public Cloud](ovhcloud.md).

## Plans and billing

| Plan | vCPU | RAM | Disk | Monthly (EUR, net of VAT) |
| --- | --- | --- | --- | --- |
| `vps-2027-model1` | 2 | 4 GB | 40 GB NVMe | €4.49 |
| `vps-2027-model2` | 4 | 8 GB | 75 GB NVMe | €8.49 |
| `vps-2027-model3` | 6 | 12 GB | 100 GB NVMe | €12.24 |
| `vps-2027-model4` | 8 | 24 GB | 200 GB NVMe | €23.49 |

- **Monthly billing (`P1M`, `pricing_mode = "default"`):** no multi-month commitment and €0 setup fee, billed monthly to your OVHcloud Europe account's default payment method.
- **Two-plan order and host-plan setup:** OVHcloud lists a VPS's available OS image IDs only after the VPS exists (`/vps/{serviceName}/images/available`), so ordering a new VPS uses two hash-approved plans:
  1. **Order plan:** orders the VPS in the chosen datacenter (`vps_datacenter`) with Ubuntu 24.04 (`vps_os`) and `do_not_send_password = true`, with no `image_id` or SSH key yet.
  2. **Rebuild plan:** OpsCrew reads `/vps/{serviceName}/images/available` once, saves Ubuntu 24.04's `image_id` in `.opscrew/server.json`, and applies a second hash-approved plan setting `image_id` and `public_ssh_key` so OVHcloud rebuilds the VPS with your admin SSH key: the `.pub` file beside the key you named in the interview, or the public half in the key file itself when it is a PuTTY key file (`.ppk`) without a passphrase. OpsCrew's host plan then sets up Docker, the deploy login, and the server's firewall over SSH.

## Credentials

OVHcloud Public Cloud service accounts (`OVH_CLIENT_ID` / `OVH_ACCESS_TOKEN`) cannot call the order routes. Create an OVHcloud v1 API application and consumer key at [eu.api.ovh.com/createToken](https://eu.api.ovh.com/createToken/) with access to:

- `GET /me`
- `GET /me/payment/method`
- `POST /order/cart`
- `GET /order/cart/*` and `POST /order/cart/*`
- `GET /me/order/*`
- `POST /me/order/*/pay`
- `POST /me/order/*/payWithRegisteredPaymentMean`
- `GET /me/notification/email/history` and `GET /me/notification/email/history/*`
- `GET /vps/*`, `POST /vps/*`, `PUT /vps/*`, `DELETE /vps/*`

Then set:

```bash
export OVH_ENDPOINT=ovh-eu
export OVH_APPLICATION_KEY=...
export OVH_APPLICATION_SECRET=...
export OVH_CONSUMER_KEY=...
```

Unset `OVH_CLIENT_ID` and `OVH_ACCESS_TOKEN` for this app's runs: Terraform's `ovh` provider prefers OAuth2 credentials over consumer-key credentials, and Public Cloud accounts cannot place VPS orders. OpsCrew checks both these access rules (via `GET /1.0/auth/currentCredential`) and any conflicting OAuth2 variables before any plan runs.

## Termination

When you run `opscrew destroy`, Terraform requests termination of the VPS from OVHcloud, reads the confirmation token from your account's email history (`/me/notification/email/history`), and confirms the termination itself. This can take up to 30 minutes. Only if destroy stops after the request (for example due to a timeout or interruption) does the VPS remain awaiting the email's confirmation; `opscrew status` then reports that until the VPS is gone.
