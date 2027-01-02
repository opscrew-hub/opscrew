/**
 * The program on an app's server that releases what its owner signed (feature 123, ADR 0048): one fixed
 * text for every app, root's, started each minute by a systemd timer. It is written here as it stands on
 * the server, so that a person can read it whole.
 */

import { RELEASE_HOME } from "../local-image";

/** Where the program is installed. */
export const SIGNED_RELEASE_PROGRAM = "/usr/local/sbin/opscrew-signed-release";

/** The program's text. It holds no value of any app's: `signedReleaseFiles` has those. */
export const SIGNED_RELEASE_SCRIPT = String.raw`#!/bin/sh
# Installed by OpsCrew: releases an app on this server when its owner has signed the release.
#
#   opscrew-signed-release <app>
#
# A timer starts it every minute, as root. It reads the release tags of the app's repository with a key
# that can only read. What the Git host says counts for nothing: a tag is a release only when
#   1. one of the keys in allowed_signers signed it,
#   2. its name inside is its name in the repository, opscrew/<app>/<environment>/<number>,
#   3. it points to a commit,
#   4. it is for this deployment, by its random id,
#   5. its number is higher than every number tried before, and
#   6. it has not expired.
# Until then none of the commit's files are even fetched. Then the number is written down, and the user
# deploy builds and releases the commit with the script that is in it.
#
# In $approved are the files the approved plan wrote, and the last number: root's alone. In $state is
# the record, which everyone on this server may read, and a folder for the work of one run.
#
# Whoever holds one of the keys can run any code on this server. Root here can change all of this.
set -eu
umask 077
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
cd /

[ "$#" -eq 1 ] || { echo "Usage: opscrew-signed-release <app>" >&2; exit 2; }
case "$1" in "" | -* | *[!a-z0-9-]*) echo "That is not an app's name." >&2; exit 2 ;; esac
app=$1
approved=/etc/opscrew/releases/$app
state=/var/lib/opscrew/releases/$app
work=$state/work

# ---- The record. It never holds text that the Git host chose. ------------------------------------

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# keep FILE LINES: its input becomes the file, which everyone may read, with no more than its last LINES.
keep() {
  tail -n "$2" > "$state/$1.new"
  chmod 644 "$state/$1.new"
  mv -f "$state/$1.new" "$state/$1"
}

# add FILE LINES TEXT: one line more.
add() { { cat "$state/$1" 2> /dev/null || true; echo "$3"; } | keep "$1" "$2"; }

# looked TEXT: how the last look at the repository went.
looked() { echo "$(now) $1" | keep looked 1; }

# stop TEXT: nothing can be released now. The next minute tries again.
stop() {
  looked "$1"
  echo "$1" >&2
  exit 1
}

# refuse TEXT: the tag is no release, and won't become one. It is not looked at again.
refuse() {
  add refusals 500 "$(now) $number $signer It $1"
  add refused 20000 "$number $tag $rules"
  echo "Refused $tags/$number: it $1" >&2
}

# release OUTCOME TEXT: what became of a release that was tried.
release() { add releases 500 "$(now) $number $1 $action $commit $signer $2"; }

# fail TEXT: the release was tried and ended without success.
fail() {
  release failed "$1"
  stop "Release $number failed. $1"
}

# ---- Git and SSH, with no settings but these -----------------------------------------------------

export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
export GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=ssh GIT_SSH_VARIANT=ssh GIT_CONFIG_COUNT=0
git_setting() {
  export "GIT_CONFIG_KEY_$GIT_CONFIG_COUNT=$1" "GIT_CONFIG_VALUE_$GIT_CONFIG_COUNT=$2"
  export GIT_CONFIG_COUNT=$((GIT_CONFIG_COUNT + 1))
}
git_setting gpg.ssh.allowedSignersFile "$approved/allowed_signers"
git_setting gpg.minTrustLevel fully
git_setting gpg.ssh.program ssh-keygen
# A signature of another kind (GPG, X.509) is never good.
git_setting gpg.program false
git_setting gpg.openpgp.program false
git_setting gpg.x509.program false
git_setting fetch.fsckObjects true
# What is fetched is then one file, so a limit on a file's size is the fetch's.
git_setting fetch.unpackLimit 1
git_setting core.hooksPath /dev/null
git_setting gc.auto 0
# Within the memory of the limit below.
git_setting core.packedGitWindowSize 32m
git_setting core.packedGitLimit 256m
git_setting core.bigFileThreshold 64m
git_setting pack.threads 1
# Only the read key, and only the host key in the approved plan, which the host can't change.
export GIT_SSH_COMMAND="ssh -F none -i $approved/read_key -o IdentitiesOnly=yes -o IdentityAgent=none \
-o UserKnownHostsFile=$approved/known_hosts -o GlobalKnownHostsFile=/dev/null \
-o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o CheckHostIP=no -o BatchMode=yes \
-o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"

# limited KB SECONDS COMMAND...: with a limit on the size of a file, on the memory and on the time.
limited() (
  trap '' XFSZ # So Git itself says that a file grew too large.
  ulimit -f "$(($1 * 2))" && ulimit -v 2097152 || exit 1
  _seconds=$2
  shift 2
  exec timeout -k 10 "$_seconds" "$@"
)

# fetch FOLDER KB SECONDS OPTIONS...: the tag $number, without history, into a new repository.
fetch() {
  _folder=$work/$1 _kb=$2 _seconds=$3
  shift 3
  rm -rf "$_folder" &&
    git init --quiet --bare --template= --object-format="$format" "$_folder" &&
    limited "$_kb" "$_seconds" git --git-dir="$_folder" fetch --quiet --depth=1 --no-tags \
      --no-write-fetch-head --no-recurse-submodules "$@" \
      -- "$repository" "+refs/tags/$tags/$number:refs/opscrew/tag" 2> "$work/said"
}

# unreadable: why the Git host could not be read, in this program's words.
unreadable() {
  if grep -q "Host key verification failed" "$work/said"; then
    echo "The Git host showed another SSH host key than the approved one, so nothing was read. If the host really has a new key, run opscrew provision to approve it."
  elif grep -q "Permission denied" "$work/said"; then
    echo "The Git host refused this server's read-only key, so nothing was read. Run opscrew provision to add it again."
  else
    echo "The Git host could not be read: it did not answer in time, or not as a Git host does. The server tries again each minute."
  fi
}

# as_deploy SCRIPT ARGUMENTS...: runs it as the user deploy, with nothing of this program's.
as_deploy() {
  _script=$1
  shift
  runuser -u deploy -- env -i LC_ALL=C PATH="$PATH" USER=deploy LOGNAME=deploy \
    HOME="$(getent passwd deploy | cut -d : -f 6)" sh -c "$_script" sh "$@" 9>&-
}

# ---- What the approved plan says -----------------------------------------------------------------

[ -d "$approved" ] && [ -d "$state" ] || { echo "Signed releases are not set up for $app on this server." >&2; exit 2; }
exec 9> "$state/lock"
flock -n 9 || exit 0 # The run before this one is still at work.
rm -rf "$work"
mkdir "$work"
trap 'rm -rf "$work"' EXIT
export TMPDIR="$work"

setting() { sed -n "s/^$1=//p" "$approved/settings"; }
repository=$(setting repository)
environment=$(setting environment)
deployment=$(setting deployment)
script=$(setting script)
build_memory=$(setting build-memory)
build_minutes=$(setting build-minutes)
for value in "$repository" "$environment" "$deployment" "$script" "$build_memory" "$build_minutes"; do
  [ -n "$value" ] || stop "The settings of the signed releases are not complete, so nothing is released. Run opscrew provision."
done
tags=opscrew/$app/$environment
# A tag is refused under these keys and settings: under others it is looked at again.
rules=$(cat "$approved/allowed_signers" "$approved/settings" | sha256sum | cut -c 1-16)

last=$(cat "$approved/number" 2> /dev/null || true)
case "$last" in
  "" | *[!0-9]*) stop "The number of the last release is missing or broken, so an old release could be repeated. Nothing is released until opscrew provision starts a new deployment." ;;
esac
case "$(tail -n 1 "$state/releases" 2> /dev/null || true)" in
  *" $last released "* | *" $last failed "* | *" $last interrupted "*) ;;
  *) [ "$last" -eq 0 ] || add releases 500 "$(now) $last interrupted - - - The server went off, or the program was ended, before the release was through. Sign it again." ;;
esac

# ---- Which tag is a release ----------------------------------------------------------------------

limited 16384 60 git ls-remote --refs --tags -- "$repository" "refs/tags/$tags/*" \
  > "$work/list" 2> "$work/said" || stop "$(unreadable)"

# Lines of number, tag id and rules: only names of the one form, above the last number, not refused
# before. The ten highest are looked at now, so a flood of tags costs little.
grep -aE "^([0-9a-f]{40}|[0-9a-f]{64})[[:blank:]]refs/tags/$tags/[1-9][0-9]{0,8}\$" "$work/list" |
  sed -E 's|^([0-9a-f]+).*/([0-9]+)$|\2 \1|' |
  awk -v last="$last" -v rules="$rules" '$1 + 0 > last + 0 { print $1, $2, rules }' |
  sort -rn > "$work/new"
if [ -e "$state/refused" ]; then
  grep -vxFf "$state/refused" "$work/new" > "$work/new.left" || true
  mv -f "$work/new.left" "$work/new"
fi
head -n 10 "$work/new" > "$work/highest"

look=$work/look
found=
result="Nothing new to release."
while read -r number tag _; do
  signer=-
  format=sha1
  [ "$(printf %s "$tag" | wc -c)" -eq 40 ] || format=sha256

  # The tag alone, without the files of its commit. A host that sends more meets the limit.
  fetched=0
  fetch look 16384 120 --filter=tree:0 || fetched=$?
  if [ "$fetched" -ne 0 ]; then
    if grep -Eq "fsck error|File too large" "$work/said"; then
      refuse "could not be read alone: Git refuses it as broken, or the Git host sent more than 16 MB with it. On your own Forgejo or Gitea, partial clones must be allowed."
    else
      result=$(unreadable)
    fi
    continue
  fi
  # The host changed it since the list.
  [ "$(git --git-dir="$look" rev-parse --verify --quiet refs/opscrew/tag)" = "$tag" ] || continue

  kind=$(git --git-dir="$look" cat-file -t "$tag")
  [ "$kind" = tag ] || { refuse "is not signed: it is only a name for a $kind."; continue; }
  [ "$(git --git-dir="$look" cat-file -s "$tag")" -le 65536 ] || { refuse "is too long for a release."; continue; }
  git --git-dir="$look" cat-file tag "$tag" > "$work/tag"

  # 1. Signed by one of the keys.
  signed=yes
  limited 1024 60 git --git-dir="$look" verify-tag "$tag" > "$work/said" 2>&1 || signed=
  key=$(sed -nE 's/^Good "git" signature for ([a-z0-9-]+) with .*$/\1/p' "$work/said")
  if [ -z "$signed" ] || [ -z "$key" ]; then
    key=$(sed -nE 's|^Good "git" signature with [A-Za-z0-9-]+ key (SHA256:[A-Za-z0-9+/=]+)$|\1|p' "$work/said")
    if [ -n "$key" ]; then
      signer=$key
      refuse "is signed with a key that is not in the approved plan."
    elif grep -q "^-----BEGIN SSH SIGNATURE-----" "$work/tag"; then
      refuse "has a signature that does not fit its text, or that was not made for Git."
    elif grep -q "^-----BEGIN " "$work/tag"; then
      refuse "has a signature of another kind (GPG or X.509). Only the SSH keys in the approved plan count."
    else
      refuse "is not signed."
    fi
    continue
  fi
  signer=$key

  # The lines before the signature are signed. Each must be as a release has it, and there are no others.
  line() { sed -n "$1p" "$work/tag"; }
  commit=$(line 1 | sed -nE 's/^object ([0-9a-f]{40}|[0-9a-f]{64})$/\1/p')
  made=$(line 4 | sed -nE 's/^tagger .* ([0-9]{1,10}) [+-][0-9]{4}$/\1/p')
  text=$(line 6)
  word() { echo "$text" | sed -E "s/^.* $1=([^ ]*).*\$/\1/"; }
  # 2. and 3. Its own name, and a commit.
  [ "$(line 2)" = "type commit" ] || { refuse "points to a tag, a folder or a file. Only a commit can be released."; continue; }
  [ "$(line 3)" = "tag $tags/$number" ] || { refuse "was signed under another name than it has in the repository."; continue; }
  if [ -z "$commit" ] || [ -z "$made" ] || [ -n "$(line 5)" ] ||
    [ "$(line 7)" != "-----BEGIN SSH SIGNATURE-----" ] ||
    [ "$(tr -d '\n\040-\176\200-\377' < "$work/tag" | wc -c)" -ne 0 ] ||
    ! line 6 | grep -Exq "opscrew-release deployment=[a-z0-9]+ number=[0-9]+ action=(deploy|rollback) expires=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"; then
    refuse "is signed, but its text is not a release's."
    continue
  fi
  # 4. This deployment.
  [ "$(word deployment)" = "$deployment" ] || { refuse "is for another deployment: another app or environment, or this server before it was set up anew."; continue; }
  # 5. Its name has a number above the last one, and the text has the same.
  [ "$(word number)" = "$number" ] || { refuse "has another number in its text than in its name."; continue; }
  # 6. Not expired. A clock that is behind would take an expired tag for a new one.
  if [ "$made" -gt "$(($(date +%s) + 300))" ]; then
    stop "Release $number was signed in the future by this server's clock, which says $(now). Set the clock right: the release then starts by itself, until it expires."
  fi
  if [ "$(word expires | tr -d 'TZ:-')" -le "$(date -u +%Y%m%d%H%M%S)" ]; then
    refuse "expired at $(word expires), and this server's clock says $(now). If that is wrong, set the clock right. Then sign the release again."
    continue
  fi
  action=$(word action)
  found=yes
  break
done < "$work/highest"

if [ -z "$found" ]; then
  looked "$result"
  exit 0
fi

# ---- The release ---------------------------------------------------------------------------------

# What needs no new signature is asked before the number is used up.
free=$(df -Pk "$state" "/srv/apps/$app" /var/lib/docker /var/lib/containerd 2> /dev/null |
  awk 'NR > 1 && (least == "" || $4 + 0 < least) { least = $4 + 0 } END { print least + 0 }')
# 5 GB for the build. The commit takes up to four times its packed size: twice here, and in the app's folder.
room=$(((free - 5242880) / 4))
[ "$room" -ge 65536 ] || stop "Release $number waits: this server has only $((free / 1024)) MB of disk free, and a release needs 5376 MB. Free some, such as with docker builder prune."
as_deploy 'lock=/srv/apps/$1/${RELEASE_HOME}/lock; [ ! -e "$lock" ] || flock -n "$lock" true' "$app" ||
  stop "Release $number waits: another release of $app is under way."

# From here on this number is used up, also when the power goes off.
echo "$number" > "$approved/number.new"
sync "$approved/number.new"
mv -f "$approved/number.new" "$approved/number"
sync "$approved"
release started "-"
looked "Release $number is under way."

fetch commit "$room" 1800 ||
  fail "The Git host did not send the commit, Git refused it as broken, or it is larger than the $((room / 1024)) MB there is room for. The running version stays. Sign the release again."
commit_git() { git --git-dir="$work/commit" "$@"; }
[ "$(commit_git cat-file -t "$commit" 2> /dev/null)" = commit ] ||
  fail "The Git host did not send the commit that was signed. The running version stays. Sign the release again."
commit_git cat-file -e "$commit:$script" 2> /dev/null ||
  fail "The commit has no $script: it is from before signed releases. The running version stays. Go back to it with opscrew rollback."
# Only what the signed commit names is handed over, whatever else the host sent.
echo "$commit" | limited "$room" 1800 git --git-dir="$work/commit" pack-objects --quiet --revs --stdout --window=0 > "$work/pack" ||
  fail "The Git host did not send all files of the commit, or there is no room for them. The running version stays. Sign the release again."
rm -rf "$work/commit" "$look"

# As the user deploy: adds the commit to the app's own repository, and runs the script that is in it, all
# under the lock that opscrew release takes too.
code=0
as_deploy '
set -eu
umask 077
home=/srv/apps/$1/${RELEASE_HOME} tag=$2 commit=$3 format=$4 script=$5
shift 5
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_DIR=$home/repo.git
mkdir -p "$home"
exec 5>> "$home/lock"
flock -n 5 || exit 75
if ! git rev-parse --git-dir > /dev/null 2>&1; then
  rm -rf "$GIT_DIR"
  git init --quiet --bare --template= --object-format="$format"
fi
git config receive.shallowUpdate true
git index-pack --stdin > /dev/null
# Its history stayed at the Git host, unless an earlier release brought it.
git rev-list --max-count=2 "$commit" > /dev/null 2>&1 || echo "$commit" >> "$GIT_DIR/shallow"
git update-ref refs/opscrew/release "$commit"
git cat-file blob "$commit:$script" > "$home/release-signed.sh"
unset GIT_DIR
exec sh "$home/release-signed.sh" "$tag" "$commit" "$@"
' "$app" "$tag" "$commit" "$format" "$script" "$action" "$build_memory" "$build_minutes" < "$work/pack" || code=$?

case "$code" in
  0)
    release released "-"
    looked "Release $number is running."
    ;;
  75) fail "Another release began at the same moment, so this one changed nothing. Sign it again." ;;
  *) fail "The server could not build or start it. The reason is in /srv/apps/$app/${RELEASE_HOME}/run/log." ;;
esac
`;
