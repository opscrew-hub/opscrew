#!/bin/sh
set -eu
case "${1:-}" in
  --print-architecture)
    echo amd64
    exit 0
    ;;
  --add-architecture)
    exit 0
    ;;
esac
exec /usr/bin/dpkg "$@"
