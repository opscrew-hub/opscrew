---
title: OVHcloud VPS
description: Deploy to an OVHcloud VPS (2027 line) ordered through the OVHcloud v1 API.
---

OVHcloud VPS is OVHcloud's month-by-month VPS product line (`vps-2027-model1` through `vps-2027-model4`), separate from [OVHcloud Public Cloud](/ovhcloud/). This provider is new and live termination confirmation behavior is tracked before release.

## Plans and billing

| Plan | vCPU | RAM | Disk | Monthly (EUR, net of VAT) |
| --- | --- | --- | --- | --- |
| `vps-2027-model1` | 2 | 4 GB | 40 GB NVMe | €4.49 |
| `vps-2027-model2` | 4 | 8 GB | 75 GB NVMe | €8.49 |
| `vps-2027-model3` | 6 | 12 GB | 100 GB NVMe | €12.24 |
| `vps-2027-model4` | 8 | 24 GB | 200 GB NVMe | €23.49 |

- **Monthly billing (`P1M`, `pricing_mode = "default"`):** no multi-month commitment and €0 setup fee, billed monthly to your OVHcloud Europe account's default payment method.
- **Host-plan setup:** OpsCrew orders the VPS through `ovh_vps` with your admin SSH key (`do_not_send_password = true`) and configures Docker, the deploy login, and the server's firewall over SSH.

## Credentials

OVHcloud Public Cloud service accounts cannot call the order routes. Create an OVHcloud v1 API application and consumer key at [eu.api.ovh.com/createToken](https://eu.api.ovh.com/createToken/) with access to:

- `GET /me`
- `GET /me/payment/method`
- `GET /order/cart*` and `POST /order/cart*`
- `GET /vps*`, `POST /vps*`, `PUT /vps*`, `DELETE /vps*`

Then set:

```bash
export OVH_ENDPOINT=ovh-eu
export OVH_APPLICATION_KEY=...
export OVH_APPLICATION_SECRET=...
export OVH_CONSUMER_KEY=...
```

OpsCrew checks these access rules against `GET /1.0/auth/currentCredential` before any plan runs and refuses a consumer key that is missing required routes.

## Termination (email confirmation required)

When you run `opscrew destroy`, OpsCrew requests termination of the VPS from OVHcloud. OVHcloud sends a confirmation email to your account's admin contact, and **billing stops only once you confirm that email**. Until the VPS is gone, `opscrew status` reports `termination awaiting the email confirmation`.
