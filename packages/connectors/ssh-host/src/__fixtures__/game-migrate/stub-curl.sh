#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output)
      out="${2:-}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
[ -n "$out" ] || { echo "stub curl: missing -o <file>" >&2; exit 2; }
cp /opt/opscrew-gm/synthetic-linuxgsm.sh "$out"
exit 0
