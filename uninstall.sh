#!/bin/bash
# Removes everything install.sh added, including saved groups and locks.
set -euo pipefail

main() {
  local name=zones
  [ "$(id -u)" = 0 ] || { echo "Please start it with sudo:  sudo bash $0" >&2; exit 1; }
  systemctl disable --now --quiet $name 2>/dev/null || true
  rm -f /etc/systemd/system/$name.service
  systemctl daemon-reload
  systemctl reset-failed $name 2>/dev/null || true
  rm -rf /opt/$name /opt/$name.new /var/lib/$name /var/lib/private/$name
  echo "Removed. In Roon, \"Zones\" can now be removed under Settings, then Extensions."
}

main "$@"
exit
