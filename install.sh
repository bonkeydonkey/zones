#!/bin/bash
# Installs Zones on a 64-bit Raspberry Pi OS (or other Debian-style Linux).
# Run it again to update: saved groups, locks and Roon's approval are kept.
#   sudo bash install.sh            uses port 3001
#   sudo PORT=3005 bash install.sh  uses another port
#
# What it puts on the system, all removed again by uninstall.sh:
#   /opt/zones                          the app, with its own copy of Node.js
#   /var/lib/zones                      saved groups, locks, Roon's approval
#   /etc/systemd/system/zones.service   starts it when the Pi starts
set -euo pipefail
umask 022

NAME=zones
APP=/opt/$NAME
UNIT=/etc/systemd/system/$NAME.service
NODE=v26.15.1
# From https://nodejs.org/dist/v26.15.1/SHASUMS256.txt
SUM_arm64=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5
SUM_x64=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd

stop() { echo; echo "Not installed: $*" >&2; exit 1; }

main() {
  local from arch sum work port old ip
  from=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  [ "$(id -u)" = 0 ] || stop "please start it with sudo:  sudo bash install.sh"
  [ -d /run/systemd/system ] || stop "this needs a Linux that uses systemd, such as Raspberry Pi OS."
  [ "$from" != "$APP" ] || stop "run the copy you downloaded, not the installed one."
  # dpkg knows whether the system itself is 64-bit. The kernel can be when the rest isn't.
  case "$(dpkg --print-architecture 2>/dev/null || true)" in
    arm64) arch=arm64; sum=$SUM_arm64 ;;
    amd64) arch=x64; sum=$SUM_x64 ;;
    *) stop "this needs the 64-bit version of Raspberry Pi OS (Pi 3 or newer, or Zero 2 W)." ;;
  esac

  # Keep the port of an earlier install unless a new one is asked for.
  old=$(sed -n 's/^Environment=PORT=//p' "$UNIT" 2>/dev/null || true)
  port=${PORT:-${old:-3001}}
  [[ $port =~ ^[0-9]{4,5}$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || stop "PORT must be a number from 1024 to 65535."
  if [ "$port" != "$old" ] && (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    stop "something else already uses port $port. Choose another:  sudo PORT=3005 bash install.sh"
  fi

  # Everything is prepared next to the app, so a failed download leaves a working app alone.
  work=$APP.new
  trap 'rm -rf "$APP.new"' EXIT
  rm -rf "$work"
  mkdir -p "$work/npm"
  cp -r "$from"/{index.js,groups.js,locks.js,rooms.js,web.js,package.json,package-lock.json,public,uninstall.sh,README.md,LICENSE,THIRD-PARTY.md} "$work/"

  echo "Downloading Node.js $NODE (about 60 MB)..."
  curl -fL --retry 3 --progress-bar -o "$work/node.tar.gz" "https://nodejs.org/dist/$NODE/node-$NODE-linux-$arch.tar.gz" || stop "couldn't download Node.js. Is the Pi online?"
  echo "$sum  $work/node.tar.gz" | sha256sum -c --quiet - || stop "the Node.js download was damaged. Try again."
  tar -xzf "$work/node.tar.gz" -C "$work/npm" --strip-components=1 --no-same-owner
  rm "$work/node.tar.gz"

  echo "Downloading Roon's extension libraries..."
  (cd "$work" && PATH="$work/npm/bin:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error --cache "$work/npm/cache") || stop "couldn't download the libraries. Try again."
  # Only the node program is needed from here on.
  mkdir "$work/node"
  mv "$work/npm/bin/node" "$work/npm/LICENSE" "$work/node/"
  rm -rf "$work/npm"
  chown -R root:root "$work"
  chmod -R a+rX,go-w "$work"

  echo "Starting it..."
  systemctl stop $NAME 2>/dev/null || true
  rm -rf "$APP"
  mv "$work" "$APP"
  cat > "$UNIT" <<END
[Unit]
Description=Zones: choose which rooms Roon plays in
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=$APP/node/node $APP/index.js
Environment=PORT=$port
Environment=DATA_DIR=/var/lib/$NAME
WorkingDirectory=/var/lib/$NAME
StateDirectory=$NAME
StateDirectoryMode=0700
Restart=always
RestartSec=5
# It runs as a user of its own that can't touch the rest of the system.
DynamicUser=yes
ProtectHome=yes
PrivateDevices=yes
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
END
  systemctl daemon-reload
  systemctl enable --quiet $NAME
  systemctl restart $NAME

  for _ in {1..30}; do
    curl -fs -o /dev/null "http://127.0.0.1:$port/" && break
    sleep 1
  done
  curl -fs -o /dev/null "http://127.0.0.1:$port/" || {
    journalctl -u $NAME -n 15 --no-pager || true
    echo; echo "It was installed but didn't start. The lines above may say why." >&2
    exit 1
  }

  ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' || true)
  echo
  echo "Done. Two things left:"
  echo "  1. In Roon, open Settings, then Extensions, and enable \"Zones\"."
  echo "  2. On a phone or computer at home, open  http://${ip:-$(hostname).local}:$port"
  echo
  echo "To remove it later:  sudo bash $APP/uninstall.sh"
}

main "$@"
exit
