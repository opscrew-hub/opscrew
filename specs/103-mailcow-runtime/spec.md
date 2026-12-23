# Specification: mailcow on a server of its own (103)

**Feature:** `103` · **Issue:** [#362](https://github.com/opscrew-hub/opscrew/issues/362) · **Target release:** 0.2.18

## Goal

A user can deploy mailcow, a complete mail server, from its template: on a server of its own, with
mailcow's own pinned release, DNS records, a safe first login and backups.

## Why not companions (070)

mailcow is 18 containers with its own configuration folders. One is privileged on the host's network
and two hold the Docker socket, which 070 forbids for good reason. mailcow supports only its own
installer. So OpsCrew runs that installer, as it does LinuxGSM's (082), on a dedicated server.

## Functional requirements

- **FR-10301 (a runtime):** a declared app can name `runtime: mailcow` with its mail host name,
  first mail domain and time zone. It has no image, build, services or deploy workflow.
- **FR-10302 (a server of its own):** the target is a server OpsCrew creates or one the user owns.
  A shared server, another app there, a server's CI runner, Portainer, managed clouds and this
  computer are refused, each with its reason.
- **FR-10303 (requirements checked first):** 6 GiB of memory with 1 GiB of swap, 20 GiB of disk, a
  supported system, no other mail or web service on its ports, and no `ufw` or `firewalld`. Nothing
  changes when one is missing. A server OpsCrew creates is sized for it.
- **FR-10304 (pinned install):** the release is pinned by tag and commit and checked before it runs.
  The host plan names both, and says that the installer runs as root and that three of its
  containers can control the server.
- **FR-10305 (secrets):** OpsCrew makes the database, Redis and API secrets and keeps them with the
  app's other secrets. They reach the server on standard input, into mailcow's owner-only file.
- **FR-10306 (the known password):** mailcow starts with a published admin password. Its web ports
  stay on the server's loopback until OpsCrew has replaced that password and confirmed that the old
  one no longer works. If either step fails, the web ports stay closed and the run says so.
- **FR-10307 (ports):** the provider's or the server's firewall opens only mailcow's documented
  ports. SSH stays as hardened as on any server.
- **FR-10308 (DNS):** A and AAAA come with the server's plan. After the install, one approved mail
  DNS plan sets MX, autodiscover, autoconfig, SPF, DMARC and DKIM together, because mailcow makes the
  DKIM key. Records are never proxied. An existing MX or SPF record is shown with what would replace
  it, and is changed only when the user approves that by name; each has its own plan. The old value
  is kept on the user's computer and shown again when the app is destroyed, except for SPF: there
  destroy names only the parts to take out, because the user may have added senders since. A new
  DMARC record says
  `p=none` when the domain already had an SPF record or an MX (something else may send mail for it),
  otherwise `p=quarantine`.
- **FR-10309 (sending mail):** before the approval it says what the provider requires for outgoing
  port 25 and for reverse DNS, as far as that is documented. After the install `verify` tests both
  and says what is missing. A blocked port 25 is a warning: receiving works without it.
- **FR-10310 (verify and status):** the containers' health, the certificate on the web and mail
  ports, the DNS records, reverse DNS and that the published password is refused.
- **FR-10311 (backups):** snapshots run mailcow's own backup of everything, plus what it leaves out:
  its configuration overrides. They follow the app's schedule, encryption and off-server copy.
- **FR-10312 (restore):** onto a fresh install of the same or a newer release. It is a deliberate,
  typed step that replaces the mail there.
- **FR-10313 (updates):** the first version leaves updates to mailcow's own updater, which follows
  its stable branch and can't be held to a release. The guide gives the steps, with a snapshot
  first. `status` says when a newer release is out, and `drift` accepts a newer one.
- **FR-10314 (removal):** `destroy` follows the usual rules for data and lists the DNS records it
  removes.

## Out of scope

- Several mail domains or mailboxes through OpsCrew: that is mailcow's own web page.
- Setting reverse DNS or asking a provider to open port 25.
- Updating mailcow from OpsCrew.
- Moving an existing mail server's mail to it.

## Success criteria

- **SC-10301:** with fakes, a plan for the template's sample answers goes through design,
  provision, verify, snapshot and destroy.
- **SC-10302:** no plan, log, report, audit entry or process argument holds a secret.
- **SC-10303:** in every failure between install and the password change, the web ports stay on
  loopback.
- **SC-10304:** every other app's plan, host plan and files stay byte-identical.
- **SC-10305 (live, the founder):** a real server receives and sends mail that passes SPF, DKIM and
  DMARC, and a snapshot restores onto a second server.
