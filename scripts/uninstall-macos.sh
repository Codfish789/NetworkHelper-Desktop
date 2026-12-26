#!/usr/bin/env bash
set -euo pipefail

# NetworkHelper Desktop — Clean, Idempotent macOS Uninstaller
# Usage:
#   sudo bash scripts/uninstall-macos.sh [--purge-data]

PURGE_DATA=0
for arg in "$@"; do
  case "$arg" in
    --purge-data)
      PURGE_DATA=1
      ;;
    -h|--help)
      echo "Usage: sudo bash scripts/uninstall-macos.sh [--purge-data]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Error: macOS uninstall requires root privileges. Run with:" >&2
  echo "  sudo bash $0" >&2
  exit 1
fi

safe_rm_file() {
  local target="$1"
  if [ -L "$target" ]; then
    echo "Skipping symlink: $target" >&2
    return 0
  fi
  if [ -f "$target" ]; then
    rm -f "$target"
  fi
}

safe_rm_dir() {
  local target="$1"
  if [ -L "$target" ]; then
    echo "Skipping symlink directory: $target" >&2
    return 0
  fi
  if [ -d "$target" ]; then
    rm -rf "$target"
  fi
}

echo "Stopping NetworkHelper LaunchDaemons..."
SVC_BIN=""
for candidate in \
  "/Library/Application Support/NetworkHelper/bin/networkhelper-service" \
  "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service"
do
  if [ -f "$candidate" ] && [ ! -L "$candidate" ] && [ -x "$candidate" ]; then
    SVC_BIN="$candidate"
    break
  fi
done

if [ -n "$SVC_BIN" ]; then
  "$SVC_BIN" uninstall || true
fi

shopt -s nullglob
for plist in /Library/LaunchDaemons/org.networkhelper.*.plist; do
  if [ -L "$plist" ] || [ ! -f "$plist" ]; then
    continue
  fi
  label="$(basename "$plist" .plist)"
  /bin/launchctl bootout "system/${label}" >/dev/null 2>&1 || true
  /bin/launchctl unload -w "$plist" >/dev/null 2>&1 || true
  safe_rm_file "$plist"
done
shopt -u nullglob

# Remove per-user LaunchAgent autostart entries (refusing symlinks)
if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
  user_home="$(/usr/bin/dscl . -read "/Users/${SUDO_USER}" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
  if [ -n "$user_home" ] && [ -d "$user_home" ] && [ ! -L "$user_home" ]; then
    agent_plist="${user_home}/Library/LaunchAgents/org.networkhelper.desktop.plist"
    if [ -f "$agent_plist" ] && [ ! -L "$agent_plist" ]; then
      safe_rm_file "$agent_plist"
    fi
  fi
fi

# Restore managed #<tag>-start..#<tag>-end block in /etc/hosts (refusing symlinks)
if [ -f /etc/hosts ] && [ ! -L /etc/hosts ]; then
  HOSTS_TAG="networkhelper"
  CFG_FILE="/Library/Application Support/NetworkHelper/core/config.yaml"
  if [ -f "$CFG_FILE" ] && [ ! -L "$CFG_FILE" ]; then
    PARSED_TAG="$(awk '/^[[:space:]]*tag:[[:space:]]*/ { sub(/^[[:space:]]*tag:[[:space:]]*/, ""); gsub(/["'\''[:space:]]/, ""); if ($0 ~ /^[A-Za-z0-9._-]+$/) { print $0; exit } }' "$CFG_FILE" 2>/dev/null || true)"
    if [ -n "$PARSED_TAG" ]; then
      HOSTS_TAG="$PARSED_TAG"
    fi
  fi
  START_MARK="#${HOSTS_TAG}-start"
  END_MARK="#${HOSTS_TAG}-end"
  if grep -Fqx "$START_MARK" /etc/hosts 2>/dev/null && grep -Fqx "$END_MARK" /etc/hosts 2>/dev/null; then
    echo "Restoring managed entries in /etc/hosts..."
    TMP_HOSTS="$(mktemp /etc/.hosts.networkhelper-uninstall.XXXXXX)"
    if [ -n "$TMP_HOSTS" ] && [ -f "$TMP_HOSTS" ] && [ ! -L "$TMP_HOSTS" ]; then
      if awk -v s="$START_MARK" -v e="$END_MARK" '
        {
          t = $0
          sub(/^[[:space:]]+/, "", t)
          sub(/[[:space:]]+$/, "", t)
          if (t == s) { skip = 1; next }
          if (t == e && skip) { skip = 0; next }
          if (!skip) print $0
        }
      ' /etc/hosts > "$TMP_HOSTS"; then
        chmod 0644 "$TMP_HOSTS"
        mv -f "$TMP_HOSTS" /etc/hosts
      else
        rm -f "$TMP_HOSTS"
      fi
    fi
  fi
  /usr/bin/dscacheutil -flushcache >/dev/null 2>&1 || true
  /usr/bin/killall -HUP mDNSResponder >/dev/null 2>&1 || true
fi

# Fail-safe system DNS rollback from sysdns_backup.json (refusing symlinks) so uninstall
# never leaves 127.0.0.1 / ::1 orphaned on macOS network services.
SYSDNS_BACKUP="/Library/Application Support/NetworkHelper/core/sysdns_backup.json"
if [ -f "$SYSDNS_BACKUP" ] && [ ! -L "$SYSDNS_BACKUP" ]; then
  echo "Restoring original macOS System DNS configuration (fail-safe)..."
  if [ -x /usr/bin/python3 ]; then
    /usr/bin/python3 - "$SYSDNS_BACKUP" <<'PY' || true
import json, subprocess, sys
path = sys.argv[1]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    for ifc in data.get("interfaces") or []:
        name = str(ifc.get("name") or "").strip()
        if not name:
            continue
        servers = [str(s).strip() for s in (ifc.get("servers") or []) if str(s).strip()]
        if ifc.get("dhcp") or not servers:
            args = ["/usr/sbin/networksetup", "-setdnsservers", name, "Empty"]
        else:
            args = ["/usr/sbin/networksetup", "-setdnsservers", name, *servers]
        subprocess.run(args, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
except Exception:
    pass
PY
  fi
  safe_rm_file "$SYSDNS_BACKUP"
  /usr/bin/dscacheutil -flushcache >/dev/null 2>&1 || true
  /usr/bin/killall -HUP mDNSResponder >/dev/null 2>&1 || true
fi

# Fail-safe removal of NetworkHelper Local Root CA from System.keychain
echo "Removing NetworkHelper Local Root CA trust (fail-safe)..."
CA_CERT="/Library/Application Support/NetworkHelper/core/ca/root-ca.pem"
if [ -f "$CA_CERT" ] && [ ! -L "$CA_CERT" ]; then
  /usr/bin/security remove-trusted-cert -d "$CA_CERT" >/dev/null 2>&1 || true
fi
/usr/bin/security delete-certificate -c "NetworkHelper Local Root CA" /Library/Keychains/System.keychain >/dev/null 2>&1 || true

# Remove installed application bundle and pinned service binaries
echo "Removing NetworkHelper Desktop application..."
safe_rm_dir "/Applications/NetworkHelper Desktop.app"
safe_rm_dir "/Library/Application Support/NetworkHelper/bin"
safe_rm_dir "/var/run/networkhelper-service"

if [ "$PURGE_DATA" -eq 1 ]; then
  echo "Purging /Library/Application Support/NetworkHelper..."
  safe_rm_dir "/Library/Application Support/NetworkHelper"
fi

echo "NetworkHelper Desktop uninstall complete."
