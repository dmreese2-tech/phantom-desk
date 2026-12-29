#!/usr/bin/env bash
# Installs Phantom Desk on Ubuntu 24.04 LTS (22.04 works with Node 18 or newer).
# Run it from a copy of this repository:  sudo ./scripts/install-ubuntu.sh
# Running it again updates Phantom Desk and keeps your settings, scenes and tracks.
set -euo pipefail

EMU_REPO="https://github.com/pmaillot/X32-Behringer.git"
EMU_COMMIT="73870aa103bde6d7f5fe6898e837188b1107b3ea"   # X32 emulator 0.88, the version Phantom Desk is tested with
PREFIX=/opt/phantom-desk
DATA=/var/lib/phantom-desk
CONF=/etc/phantom-desk
USER_NAME=phantomdesk
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKIP_APT="${SKIP_APT:-0}"
SKIP_SYSTEMD="${SKIP_SYSTEMD:-0}"

say() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Run this with sudo: sudo $0"; exit 1; }
[ -f "$HERE/package.json" ] || { echo "Run this from the phantom-desk folder"; exit 1; }

if [ "$SKIP_APT" != 1 ]; then
  say "Installing the packages Phantom Desk needs"
  apt-get update -y
  DEBIAN_FRONTEND=noninteractive apt-get install -y git build-essential nodejs npm alsa-utils ca-certificates
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "Phantom Desk needs Node.js 18 or newer, and this server has $(node -v 2>/dev/null || echo none)."
  echo "Ubuntu 24.04 comes with a new enough version. On older Ubuntu, install Node 20 first, then run this again."
  exit 1
fi

say "Making the phantomdesk service account"
if ! id "$USER_NAME" >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin "$USER_NAME"
fi
usermod -a -G audio "$USER_NAME" || true
mkdir -p "$PREFIX/bin" "$PREFIX/src" "$DATA/tracks" "$DATA/emulator" "$CONF"

say "Building the X32 emulator (pinned to $EMU_COMMIT)"
if [ ! -d "$PREFIX/src/X32-Behringer/.git" ]; then
  git clone --quiet "$EMU_REPO" "$PREFIX/src/X32-Behringer"
fi
git -C "$PREFIX/src/X32-Behringer" fetch --quiet origin || true
git -C "$PREFIX/src/X32-Behringer" -c advice.detachedHead=false checkout --quiet "$EMU_COMMIT"
make -s -C "$PREFIX/src/X32-Behringer/X32lib" >/dev/null
make -s -C "$PREFIX/src/X32-Behringer" dirs X32 >/dev/null
install -m 0755 "$PREFIX/src/X32-Behringer/build/X32" "$PREFIX/bin/x32emu"

say "Installing Phantom Desk into $PREFIX/app"
mkdir -p "$PREFIX/app"
# Copy the app, leaving out anything that belongs to this checkout only.
tar -C "$HERE" --exclude=.git --exclude=node_modules --exclude=test -cf - . | tar -C "$PREFIX/app" -xf -
(cd "$PREFIX/app" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)

if [ ! -f "$CONF/config.json" ]; then
  install -m 0644 "$HERE/config.example.json" "$CONF/config.json"
  echo "Wrote $CONF/config.json (edit it to change ports, the token or the sound output)"
else
  echo "Kept your settings in $CONF/config.json"
fi
chown -R "$USER_NAME:$USER_NAME" "$DATA"

if [ "$SKIP_SYSTEMD" != 1 ]; then
  say "Starting the services"
  install -m 0644 "$HERE/systemd/x32emu.service" /etc/systemd/system/x32emu.service
  # Point the service at this server's Node.js, wherever it is installed.
  sed "s#/usr/bin/node#$(command -v node)#" "$HERE/systemd/phantom-desk.service" > /etc/systemd/system/phantom-desk.service
  chmod 0644 /etc/systemd/system/phantom-desk.service
  systemctl daemon-reload
  systemctl enable --now x32emu.service
  systemctl enable phantom-desk.service
  systemctl restart phantom-desk.service
fi

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  say "Opening the firewall for X32 clients (UDP 10023) and the monitor page (TCP 8023)"
  ufw allow 10023/udp
  ufw allow 8023/tcp
fi

say "Done"
IPS="$(hostname -I 2>/dev/null || true)"
for ip in $IPS; do
  case "$ip" in *:*) continue ;; esac
  echo "  Point Mix Assist or X32-Edit at $ip (port 10023)"
  echo "  Monitor page: http://$ip:8023/"
done
echo "  Check it:  node $PREFIX/app/tools/selftest.js <server address>"
echo "  Logs:      journalctl -u phantom-desk -f"
