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

# Desktop and nhctl share Core data. The Desktop LaunchDaemon plist is our
# ownership record and is retained until recovery succeeds, including on retry.
DESKTOP_PLIST="/Library/LaunchDaemons/org.networkhelper.service.plist"
TUI_PLIST="/Library/LaunchDaemons/org.networkhelper.core.plist"
OWN_SERVICE=0
if [ -f "$DESKTOP_PLIST" ] && [ ! -L "$DESKTOP_PLIST" ]; then
  OWN_SERVICE=1
  echo "Stopping the Desktop LaunchDaemon..."
  if /bin/launchctl print system/org.networkhelper.service >/dev/null 2>&1; then
    /bin/launchctl bootout system/org.networkhelper.service
    for ((attempt=0; attempt<30; attempt++)); do
      /bin/launchctl print system/org.networkhelper.service >/dev/null 2>&1 || break
      sleep 1
    done
    if /bin/launchctl print system/org.networkhelper.service >/dev/null 2>&1; then
      echo "Desktop service is still running. Retry uninstall after it stops." >&2
      exit 1
    fi
  fi
fi

tui_owns_core() {
  [ -e "$TUI_PLIST" ] || [ -L "$TUI_PLIST" ] || /bin/launchctl print system/org.networkhelper.core >/dev/null 2>&1
}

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

restore_hosts() {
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
}

restore_system_dns() {
  local backup="/Library/Application Support/NetworkHelper/core/sysdns_backup.json"
  if [ ! -e "$backup" ] && [ ! -L "$backup" ]; then
    return 0
  fi
  if [ ! -f "$backup" ] || [ -L "$backup" ] || [ ! -x /usr/bin/python3 ]; then
    echo "Cannot read DNS backup safely or Python 3 is missing. Retaining $backup. Restore DNS and retry uninstall." >&2
    return 1
  fi
  echo "Restoring macOS system DNS from $backup..."
  if ! /usr/bin/python3 - "$backup" <<'PY'
import ipaddress
import json
import subprocess
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
if data.get("version") != 1 or data.get("platform") != "darwin" or not isinstance(data.get("interfaces"), list) or not data["interfaces"]:
    sys.exit("Invalid or empty macOS DNS backup")

# Preflight the entire backup before changing any network service.
interfaces = {}
for entry in data["interfaces"]:
    name = entry["name"].strip()
    dhcp = entry["dhcp"]
    if not name or name.startswith("-") or name in interfaces or not isinstance(dhcp, bool):
        sys.exit("Invalid or duplicate network service in DNS backup")
    servers = entry.get("servers", [])
    if not isinstance(servers, list) or (not dhcp and not servers):
        sys.exit("Missing DNS server list for " + name)
    interfaces[name] = [] if dhcp else [ipaddress.ip_address(s) for s in servers]

def run(*args):
    return subprocess.run(
        ["/usr/sbin/networksetup", *args], check=True, stdout=subprocess.PIPE,
        text=True, timeout=15, env={"LC_ALL": "C", "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
    ).stdout.strip()

failed = []
for name, expected in interfaces.items():
    try:
        run("-setdnsservers", name, *([str(ip) for ip in expected] or ["Empty"]))
        current = run("-getdnsservers", name)
        if expected:
            if [ipaddress.ip_address(s.strip()) for s in current.splitlines() if s.strip()] != expected:
                raise ValueError("DNS server list did not match the backup")
        elif not current.lower().startswith("there aren't any dns servers set on "):
            raise ValueError("DHCP DNS could not be confirmed")
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        print(f"DNS restore failed for {name}: {error}", file=sys.stderr)
        failed.append(name)
if failed:
    sys.exit("Unrestored network services: " + ", ".join(failed))
PY
  then
    echo "DNS recovery incomplete. Kept $backup and skipped data cleanup. Check network services and rerun uninstall." >&2
    return 1
  fi
  safe_rm_file "$backup"
  /usr/bin/dscacheutil -flushcache >/dev/null 2>&1 || true
  /usr/bin/killall -HUP mDNSResponder >/dev/null 2>&1 || true
}

if [ "$OWN_SERVICE" -eq 1 ] && ! tui_owns_core; then
  restore_system_dns
  restore_hosts
  CA_CERT="/Library/Application Support/NetworkHelper/core/ca/root-ca.pem"
  if [ -f "$CA_CERT" ] && [ ! -L "$CA_CERT" ]; then
    /usr/bin/security remove-trusted-cert -d "$CA_CERT" >/dev/null 2>&1 || true
  fi
  if [ "$PURGE_DATA" -eq 1 ] && ! tui_owns_core; then
    safe_rm_dir "/Library/Application Support/NetworkHelper/core"
  fi
else
  echo "No exclusive Desktop service ownership. Preserving shared Core data, hosts, DNS and CA." >&2
fi

if [ "$OWN_SERVICE" -eq 1 ]; then
  # Restrict cleanup to Desktop artifacts. Never remove another launchd job or its binaries.
  safe_rm_file "$DESKTOP_PLIST"
  safe_rm_file "/Library/PrivilegedHelperTools/NetworkHelper/networkhelper-service"
  if ! tui_owns_core; then
    safe_rm_file "/Library/PrivilegedHelperTools/NetworkHelper/networkhelper-core"
  fi
  safe_rm_file "/Library/Application Support/NetworkHelper/service/service-manifest.json"
  safe_rm_dir "/var/run/networkhelper-service"
  if [ "$PURGE_DATA" -eq 1 ]; then
    safe_rm_dir "/Library/Application Support/NetworkHelper/service"
  fi
fi
safe_rm_dir "/Applications/NetworkHelper Desktop.app"
echo "NetworkHelper Desktop uninstall complete."
