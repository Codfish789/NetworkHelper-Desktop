"""Run the macOS lifecycle scripts against fixtures and stub every system operation."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[1]
BASH = r"C:\Program Files\Git\bin\bash.exe" if os.name == "nt" else "bash"
SUPPORT = Path("fixture/Library/Application Support/NetworkHelper")
PLISTS = Path("fixture/Library/LaunchDaemons")
DESKTOP = PLISTS / "org.networkhelper.service.plist"
TUI = PLISTS / "org.networkhelper.core.plist"
BACKUP = SUPPORT / "core/sysdns_backup.json"


class InstallerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / PLISTS).mkdir(parents=True)
        (self.root / BACKUP.parent).mkdir(parents=True)
        (self.root / BACKUP).write_text(json.dumps({
            "version": 1, "platform": "darwin",
            "interfaces": [
                {"name": "Wi-Fi", "dhcp": True},
                {"name": "Ethernet", "dhcp": False, "servers": ["192.0.2.1", "2001:db8::1"]},
            ],
        }), encoding="utf-8")

    def run_stub(self, script, *args):
        env = {**os.environ, "SUDO_USER": "", "STUB_PYTHON": sys.executable}
        return subprocess.run(
            [BASH, "-s", "--", *args], cwd=self.root, input=script,
            capture_output=True, text=True, env=env, timeout=15,
        )

    def uninstall(self, mode="ok"):
        script = (SCRIPTS / "uninstall-macos.sh").read_text(encoding="utf-8")
        # Discard deletion helpers and privilege check. Record cleanup requests only.
        script = script[:script.index('if [ "$(id -u)"')] + """
safe_rm_file() { echo "remove file $1"; }
safe_rm_dir() { echo "remove dir $1"; }
launch_stub() { return 1; }
""" + script[script.index("DESKTOP_PLIST="):]
        for path in ("/Library/", "/Applications/", "/var/run/", "/etc/"):
            script = script.replace(path, "fixture" + path)
        script = script.replace("/bin/launchctl", "launch_stub")
        script = script.replace("[ ! -x /usr/bin/python3 ]", "[ 1 = 1 ]" if mode == "no-python" else "[ 1 = 0 ]")
        script = script.replace("/usr/bin/python3 -", '"$STUB_PYTHON" -')
        for cmd in ("dscacheutil", "killall", "security", "dscl"):
            script = script.replace("/usr/bin/" + cmd, ":")
        stub = """
def fake_run(args, **options):
    assert args[0] == "mock-networksetup" and options["check"]
    cmd, name = args[1:3]
    if cmd == "-setdnsservers":
        expected = ["Empty"] if name == "Wi-Fi" else ["192.0.2.1", "2001:db8::1"]
        assert args[3:] == expected
    if name == "Ethernet" and MODE == "failed":
        raise subprocess.CalledProcessError(1, args)
    if MODE == "mismatch":
        value = "127.0.0.1"
    elif name == "Wi-Fi":
        value = "There aren't any DNS Servers set on Wi-Fi."
    else:
        value = "192.0.2.1\\n2001:db8::1"
    return subprocess.CompletedProcess(args, 0, stdout=value)
subprocess.run = fake_run
""".replace("MODE", repr(mode))
        script = script.replace("import sys\n", "import sys\n" + stub)
        script = script.replace("/usr/sbin/networksetup", "mock-networksetup")
        self.assertNotIn("/usr/sbin/networksetup", script)
        return self.run_stub(script, "--purge-data")

    def test_conflict_is_checked_before_install_and_preserved_on_uninstall(self):
        (self.root / TUI).touch()
        pre = (SCRIPTS / "macos-pkg/preinstall").read_text(encoding="utf-8")
        pre = pre.replace("/Library/", "fixture/Library/").replace("/bin/launchctl", "false")
        self.assertNotEqual(self.run_stub(pre).returncode, 0)
        for desktop in (False, True):
            if desktop:
                (self.root / DESKTOP).touch()
            result = self.uninstall()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn(str(TUI.as_posix()), result.stdout)
            self.assertNotIn(str((SUPPORT / "core").as_posix()), result.stdout)
            self.assertNotIn("networkhelper-core", result.stdout)
            self.assertEqual(DESKTOP.as_posix() in result.stdout, desktop)

    def test_registration_failure_is_not_reported_as_success(self):
        post = (SCRIPTS / "macos-pkg/postinstall").read_text(encoding="utf-8")
        script = 'SVC_BIN=false\nINSTALL_ARGS=(stub)\n' + post[post.index('if ! "$SVC_BIN" install '):]
        self.assertNotEqual(self.run_stub(script).returncode, 0)

    def test_incomplete_dns_restore_blocks_purge_and_preserves_retry(self):
        (self.root / DESKTOP).touch()
        for mode in ("failed", "mismatch", "no-python", "malformed"):
            with self.subTest(mode=mode):
                if mode == "malformed":
                    (self.root / BACKUP).write_text("{", encoding="utf-8")
                result = self.uninstall(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("remove ", result.stdout)
                if mode == "failed":
                    self.assertIn("Unrestored network services: Ethernet", result.stderr)

    def test_success_requires_confirmed_dhcp_and_manual_servers(self):
        (self.root / DESKTOP).touch()
        result = self.uninstall()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("remove file " + BACKUP.as_posix(), result.stdout)
        self.assertIn("remove dir " + (SUPPORT / "core").as_posix(), result.stdout)
        self.assertIn("remove file " + DESKTOP.as_posix(), result.stdout)
        self.assertIn("/PrivilegedHelperTools/NetworkHelper/networkhelper-service", result.stdout)
