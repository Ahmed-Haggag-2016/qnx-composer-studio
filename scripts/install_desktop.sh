#!/bin/bash
# Add QNX Composer Studio to your desktop's applications menu (per user, no root needed).
#   scripts/install_desktop.sh            install
#   scripts/install_desktop.sh --remove   remove it again
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPS="$HOME/.local/share/applications"
ICONS="$HOME/.local/share/icons/hicolor/scalable/apps"
if [ "${1:-}" = "--remove" ]; then
    rm -f "$APPS/qnx-composer-studio.desktop" "$ICONS/qnx-composer-studio.svg"
    echo "removed"
    exit 0
fi
mkdir -p "$APPS" "$ICONS"
cp "$ROOT/host/static/icon.svg" "$ICONS/qnx-composer-studio.svg"
cat > "$APPS/qnx-composer-studio.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=QNX Composer Studio
GenericName=QNX system designer
Comment=Design, prove, run and secure QNX 8.0 systems
Exec="$ROOT/scripts/start.sh" --app
Path=$ROOT
Icon=qnx-composer-studio
Terminal=false
Categories=Development;IDE;
StartupWMClass=QNXComposerStudio
EOF
chmod +x "$APPS/qnx-composer-studio.desktop"
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" 2>/dev/null || true
echo "installed: look for \"QNX Composer Studio\" in your applications menu"
echo "(or run: $ROOT/scripts/start.sh --app)"
