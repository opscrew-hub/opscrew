#!/bin/sh
set -eu
script="${1:-}"
[ -n "$script" ] || { echo "usage: linuxgsm.sh <server-script>" >&2; exit 2; }
cat > "./$script" <<'EOF'
#!/bin/sh
set -eu
if [ "${1:-}" = "auto-install" ]; then
  echo "UNEXPECTED auto-install invoked during seeded migration!" >&2
  exit 99
fi
exit 0
EOF
chmod 0750 "./$script"
exit 0
