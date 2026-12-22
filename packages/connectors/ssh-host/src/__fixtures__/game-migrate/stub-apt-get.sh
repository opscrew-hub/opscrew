#!/bin/sh
set -eu
mkdir -p /var/lib/opscrew-stub
printf '%s\n' "$*" >> /var/lib/opscrew-stub/apt.log
exit 0
