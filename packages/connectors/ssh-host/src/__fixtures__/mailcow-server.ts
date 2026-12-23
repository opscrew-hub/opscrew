// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell stubs.
/**
 * A server with mailcow made of stubs, for the tests of mailcow's host scripts: Docker, git, the
 * installer, the backup tool and the web server with its admin login. Files in `/state` (`$S`)
 * steer it: a `fail-*` file breaks that command, an `answer-*` file is mailcow's answer.
 */
import type { ShellHarness } from "./shell-harness";

/** The commit the pinned release names. */
export const COMMIT = "0123456789abcdef0123456789abcdef01234567";

export const value = (letter: string) => letter.repeat(28);
export const INSTALL_SECRETS = `${value("d")}\n${value("r")}\n${value("s")}\n${value("k")}\n`;
export const ADMIN = value("N");

/** A mailcow made of stubs: Docker, git, the installer and the web server with its admin login. */
const DOCKER = `project='label=com.docker.compose.project=mailcowdockerized'
conf() { sed -n "s/^$1=//p" mailcow.conf; }
host_of() { case "$1" in *:*) echo "\${1%:*}" ;; *) echo '' ;; esac; }
watch() {
  if [ "$(cat "$S/password" 2>/dev/null)" = moohoo ] && grep -qv ' 127.0.0.1 ' "$S/bindings"; then echo exposed >> "$S/exposed"; fi
}
case "$1 $2" in
  'version --format') cat "$S/docker-version" 2>/dev/null || echo 28.3.1 ;;
  'compose version') exit 0 ;;
  'compose pull') [ ! -e "$S/fail-pull" ] ;;
  'compose create'|'compose up')
    [ ! -e "$S/fail-create" ] || exit 1
    [ -e "$S/password" ] || echo moohoo > "$S/password"
    {
      for p in SMTP:25 SMTPS:465 SUBMISSION:587 IMAP:143 IMAPS:993 POP:110 POPS:995 SIEVE:4190; do
        echo "\${p#*:}/tcp $(host_of "$(conf "\${p%%:*}_PORT")") \${p#*:}"
      done
      echo "80/tcp $(conf HTTP_BIND) 80"
      echo "443/tcp $(conf HTTPS_BIND) 443"
      echo '3306/tcp 127.0.0.1 13306'
    } > "$S/bindings"
    if [ -e docker-compose.override.yml ] && grep -q 0.0.0.0 docker-compose.override.yml; then echo '8025/tcp 0.0.0.0 8025' >> "$S/bindings"; [ "$2" = create ] || echo leaked >> "$S/leaked"; fi
    if [ -e "$S/leak" ]; then echo '8080/tcp 0.0.0.0 8080' >> "$S/bindings"; else watch; fi
    [ "$2" = create ] || [ ! -e "$S/fail-up" ] ;;
  'compose down')
    rm -f "$S/bindings"
    # As a container may leave it: a folder that leads out of mailcow's.
    if [ -e "$S/link-on-down" ]; then
      rm "$S/link-on-down"
      mkdir -p "$S/outside"
      mv data/conf/postfix "$S/was"
      ln -s "$S/outside" data/conf/postfix
    fi
    case "$*" in *' -v'*) rm -f "$S/password" ;; esac ;;
  'compose restart') exit 0 ;;
  'ps '*)
    case "$*" in
      *'{{.Names}}'*) cat "$S/others" 2>/dev/null || true ;;
      *container=*) [ ! -e "$S/bindings" ] || echo 'container=nginx-mailcow running Up 5 minutes (healthy)' ;;
      *) [ ! -e "$S/bindings" ] || echo c1 ;;
    esac ;;
  'exec '*)
    if [ -e "$S/fail-redis" ]; then echo 'MISCONF Errors writing to the disk'
    elif [ -e "$S/busy-redis" ]; then rm "$S/busy-redis"; echo 'ERR Background save already in progress'
    else echo OK; fi ;;
  'inspect '*) cat "$S/bindings" ;;
  'volume ls') exit 0 ;;
  'volume inspect')
    for name; do :; done
    name=\${name#mailcowdockerized_}
    mkdir -p "$S/volumes/\${name%-vol-1}/_data"
    echo "$S/volumes/\${name%-vol-1}/_data" ;;
  'run '*)
    case "$*" in *'zstd -dcq'*)
      [ ! -e "$S/damaged" ] || echo damaged
      cat "$S/unpacked" 2>/dev/null || echo 10240
      exit ;;
    esac
    for part; do case "$part" in *:/backup:z) folder=\${part%:/backup:z} ;; esac; done
    for set in vmail crypt redis rspamd postfix mariadb; do
      case "$*" in *"/backup/backup_$set.tar"*) ;; *) continue ;; esac
      [ "$(cat "$S/fail-set" 2>/dev/null)" != "$set" ] || exit 2
      place="$S/volumes/$set/_data"
      [ "$set" != mariadb ] || place="$S/volumes/mysql/_data"
      file="$folder/backup_$set.tar.zst"
      mkdir -p "$place"
      case "$*" in
        *-Pcvpf*)
          if [ "$set" = mariadb ]; then cp "$S/password" "$place/password"; printf 'completed OK!\\ncompleted OK!\\n'; fi
          tar -C "$place" -cf "$file" .
          echo "/$set/someone@example.com" ;;
        *)
          tar -C "$place" -xf "$file"
          if [ "$set" = mariadb ]; then cp "$place/password" "$S/password"; fi ;;
      esac
    done
    exit 0 ;;
  *) echo "unexpected docker $*" >&2; exit 9 ;;
esac`;

export const GENERATE = `#!/bin/bash
[ "$1" = --dev ] || exit 1
echo "$DBPASS_CHECK" >/dev/null
cat > mailcow.conf <<EOF
MAILCOW_HOSTNAME=$MAILCOW_HOSTNAME
DBPASS=$MAILCOW_DBPASS
DBROOT=$MAILCOW_DBROOT
REDISPASS=$MAILCOW_REDISPASS
HTTP_PORT=80
HTTP_BIND=
HTTPS_PORT=443
HTTPS_BIND=
SMTP_PORT=25
SMTPS_PORT=465
SUBMISSION_PORT=587
IMAP_PORT=143
IMAPS_PORT=993
POP_PORT=110
POPS_PORT=995
SIEVE_PORT=4190
SQL_PORT=127.0.0.1:13306
TZ=$MAILCOW_TZ
COMPOSE_PROJECT_NAME=mailcowdockerized
#API_KEY=
#API_KEY_READ_ONLY=
#API_ALLOW_FROM=172.22.1.1,127.0.0.1
ENABLE_IPV6=true
EOF
mkdir -p data/web/inc
echo '  $MAILCOW_GIT_VERSION="0123456";' > data/web/inc/app_info.inc.php
`;

const GIT = `case "$*" in
  clone*)
    [ ! -e "$S/fail-clone" ] || exit 1
    for last; do :; done
    mkdir -p "$last"
    cp "$S/generate_config.sh" "$last/generate_config.sh"
    mkdir -p "$last/helper-scripts"
    cp "$S/backup_and_restore.sh" "$last/helper-scripts/backup_and_restore.sh" ;;
  *refs/tags/*) cat "$S/tag-commit" ;;
  *'rev-parse HEAD'|*'merge-base HEAD origin/master') cat "$S/head-commit" ;;
  *'merge-base --is-ancestor'*) [ ! -e "$S/older" ] ;;
  *describe*) echo 2026-12a ;;
  ls-files*)
    for file in docker-compose.override.yml data/conf/postfix/extra.cf data/hooks/postfix/own.sh; do
      if [ -f "$file" ]; then printf '%s\\0' "$file"; fi
    done ;;
  *) exit 0 ;;
esac`;

export const CURL = `config=$(cat)
for url; do :; done
path=\${url#https://mail.example.com}
end() { printf '\\nopscrew %s %s' "$1" "$2"; exit 0; }
special() {
  [ -e "$S/answer-$1" ] || return 0
  case "$(cat "$S/answer-$1")" in down) exit 7 ;; esac
  cat "$S/answer-$1"
  exit 0
}
[ -e "$S/bindings" ] || exit 7
form='<input name="login_user">'
failed='Login\\u0020failed'
# mailcow's own default language, unless the request names another.
case "$path" in *'?lang=en-gb') path=\${path%'?lang=en-gb'} ;; *) [ ! -e "$S/german" ] || failed='Anmeldung\\u0020fehlgeschlagen' ;; esac
case "$path" in
  /admin)
    case "$config" in
      *pass_user=*)
        pass=\${config##*pass_user=}; pass=\${pass%%'"'*}
        if [ "$pass" = moohoo ]; then special published; else special new; fi
        if [ "$pass" = "$(cat "$S/password")" ]; then end 302 https://mail.example.com/admin/dashboard; fi
        printf '%s\\n%s' "$form" "mailcow_alert_box('$failed', 'danger');"
        end 200 ;;
      *) special page; printf '%s' "$form"; end 200 ;;
    esac ;;
esac
case "$config" in *"X-API-Key: kkkkkkkkkkkkkkkkkkkkkkkkkkkk"*) ;; *) printf '{"type":"error"}'; end 401 ;; esac
case "$path" in
  /api/v1/get/status/version) special version; printf '{"version":"2026-12a"}'; end 200 ;;
  /api/v1/edit/admin)
    special edit
    pass=\${config##*'password2\\":\\"'}; pass=\${pass%%'\\'*}
    printf '%s\\n' "$pass" > "$S/password"
    printf '[{"type":"success","log":["admin","edit"],"msg":["admin_modified","admin"]}]'
    end 200 ;;
  /api/v1/add/domain)
    special domain
    touch "$S/domain"
    printf '[{"type":"success","msg":["domain_added","example.com"]}]'
    end 200 ;;
  /api/v1/get/domain/example.com)
    if [ -e "$S/domain" ]; then printf '{\\n    "domain_name": "example.com"\\n}'; else printf '{}'; fi
    end 200 ;;
  /api/v1/get/dkim/example.com)
    special dkim
    if [ -e "$S/domain" ]; then printf '{\\n    "dkim_txt": "v=DKIM1;k=rsa;t=s;s=email;p=AB\\\\/cd+E=",\\n    "dkim_selector": "dkim",\\n    "privkey": ""\\n}'; else printf '{}'; fi
    end 200 ;;
esac
end 404`;

/**
 * A stand-in for mailcow's `helper-scripts/backup_and_restore.sh`: the same questions, containers
 * and carelessness (it goes on after a failure and exits 0), none of its code.
 */
export const TOOL = `#!/usr/bin/env bash
DEBIAN_DOCKER_IMAGE="ghcr.io/mailcow/backup:latest"
here="$(cd "$(dirname "$0")/.." && pwd)"
S="$here/../../state"
at=$MAILCOW_BACKUP_LOCATION
[ -n "$at" ] || read -ep "Backup location (absolute path, starting with /): " at
[ -d "$at" ] || read -p "Create it now? [y|N] " create
run() { docker run --name mailcow-backup --rm -v "$folder:/backup:z" "$DEBIAN_DOCKER_IMAGE" /bin/tar "$1" "/backup/backup_$2.tar.zst" "/$2"; }
if [ "$1" = backup ]; then
  folder="$at/mailcow-2026-12-23-10-00-00"
  mkdir -p "$folder"
  cp "$here/mailcow.conf" "$folder"
  touch "$folder/.$(uname -m)"
  for set in vmail crypt redis rspamd postfix mariadb; do
    [ "$set" != redis ] || docker exec -e REDISCLI_AUTH c1 redis-cli save
    run -Pcvpf "$set"
  done
  exit 0
fi
for folder in "$at"/mailcow-*/; do folder=\${folder%/}; echo "[ 1 ] - $folder"; done
point=0
while [[ $point -lt 1 ]]; do read -p "Select a restore point: " point; done
set=-1
while [[ $set -lt 0 ]]; do read -p "Select a dataset to restore: " set; done
[ "$point$set" = 10 ] || exit 0
run -Pxvf crypt
if [ -e "$S/extra-question" ]; then . "$S/extra-question"; fi
RESTORE_LOCATION=$folder
read -p "mailcow will be stopped and the currently active mailcow.conf will be modified to use the DB parameters found in \${RESTORE_LOCATION}/mailcow.conf - do you want to proceed? [Y|n] " answer
if [[ $answer =~ ^[nN] ]]; then echo skipped; else
  docker compose down
  run -Pxvf mariadb
  pass=$(sed -n 's/^DBPASS=//p' "$folder/mailcow.conf")
  sed -i "s/^DBPASS=.*/DBPASS=$pass/" "$here/mailcow.conf"
  docker compose up -d
fi
for set in postfix redis rspamd vmail; do
  if [ "$set" = rspamd ] && [ ! -e "$folder/.$(uname -m)" ]; then echo "other processor"; continue; fi
  run -Pxvf "$set"
done
[ -e "$S/skip-question" ] || read -p "Force a resync now? [y|N] " resync
exit 0
`;

/** Puts the stubs of a new server into `h`. */
export function mailcowServer(h: ShellHarness): void {
  const put = (name: string, text: string) => h.write(`/state/${name}`, `${text}\n`);
  h.stub("docker", DOCKER);
  h.stub("git", GIT);
  h.stub("curl", CURL);
  h.stub("ss", 'cat "$S/listening" 2>/dev/null || true');
  h.stub("ip", "exit 0");
  h.stub(
    "df",
    'printf \'x\\n/dev/sda 1 1 %s 1%% /\\n\' "$(cat "$S/free" 2>/dev/null || echo 52428800)"',
  );
  h.stub("du", 'for a; do :; done; printf \'%s\\t%s\\n\' "$(cat "$S/used" 2>/dev/null || echo 4)" "$a"');
  h.stub("uname", "echo x86_64");
  h.stub("systemctl", 'case "$*" in *firewalld*) [ -e "$S/firewalld" ] ;; esac');
  h.stub("systemd-detect-virt", "echo none; exit 1");
  h.stub("ufw", 'case "$1" in status) echo "Status: active" ;; esac');
  h.stub("dpkg-query", "printf 'install ok installed'");
  h.stub("apt-get", "exit 0");
  h.stub("dd", 'for a; do case "$a" in of=*) : > "${a#of=}" ;; esac; done');
  h.stub("mkswap", "exit 0");
  h.stub("swapon", "exit 0");
  h.stub("dockerd", '[ ! -e "$S/bad-daemon" ]');
  h.stub("jq", 'sed \'s/^{/{"ipv6": true,/\' "$2"');
  h.write("/proc/meminfo", "MemTotal: 8000000 kB\nSwapTotal: 0 kB\n");
  h.write("/proc/net/if_inet6", "x\n");
  h.write("/proc/sys/net/ipv6/conf/all/disable_ipv6", "0\n");
  h.write("/etc/os-release", 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS"\n');
  h.write("/etc/fstab", "");
  h.write("/run/opscrew-mailcow.lock", "");
  h.write("/etc/docker/daemon.json", '{"live-restore": true}\n');
  h.write("/state/generate_config.sh", GENERATE);
  h.write("/state/backup_and_restore.sh", TOOL);
  put("tag-commit", COMMIT);
  put("head-commit", COMMIT);
}
