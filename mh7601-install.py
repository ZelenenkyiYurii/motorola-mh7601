#!/usr/bin/env python3
"""mh7601-install.py: installs the motorola-mesh firmware add-on on a Motorola MH7601 from Windows, macOS or Linux.

    python mh7601-install.py [NAME] [--ip IP] [--key PATH.pub]

Needs only Python 3.7+ and the OpenSSH client (built into Windows 10/11, macOS and Linux): no bash, tar or curl.
The same steps as ./deploy.sh new: find the router on the cable, log in once with the sticker password (HTTPS, turns
on SSH and adds this PC's key), copy the files over SSH, check the model and firmware version, install, check afterwards.
NAME (default: the first free routerN in ~/.ssh/config) becomes an SSH alias: later `ssh NAME`.
Nothing is written to the router's flash partitions; a factory reset (reset button) removes everything.
"""
import argparse
import getpass
import http.cookiejar  # noqa: F401  used by scripts/mh7601-bootstrap.py, which is loaded from a file:
import json  # noqa: F401  PyInstaller only bundles modules it sees imported here
import importlib.util
import io
import os
import re
import shutil
import ssl
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.parse  # noqa: F401  (bootstrap)
import urllib.request
from pathlib import Path

FROZEN = getattr(sys, "frozen", False)	# mh7601-install.exe (PyInstaller): the payload files are packed inside
ROOT = Path(getattr(sys, "_MEIPASS", "")) if FROZEN else Path(__file__).resolve().parent	# payload source
WORK = Path(sys.executable).resolve().parent if FROZEN else ROOT	# logs/ and deploy.local
RDIR = "/tmp/mh7601-deploy"
TESTED_FW = "2.0.1.390"
HOME = Path.home()
for s in (sys.stdout, sys.stderr):	# Windows consoles: never fail on characters like "–"
    try:
        s.reconfigure(errors="replace")
    except Exception:
        pass


class Fail(Exception):
    pass


def ask(q):
    try:
        a = input(q + " [yes/no] ").strip().lower()
    except EOFError:
        return False
    return a in ("yes", "y", "так", "t")


# ---------- payload: the same as build_payload in deploy.sh ----------
def mode_for(p):
    return 0o755 if re.match(r"(usr/libexec/rpcd/|usr/sbin/|etc/init\.d/|www/cgi-bin/)", p) else 0o644


def text_fix(data):
    """A Windows git checkout may have turned LF into CRLF: shell scripts with CRLF do not run on the router."""
    if b"\0" not in data and b"\r\n" in data:
        return data.replace(b"\r\n", b"\n")
    return data


def version():
    if FROZEN and (ROOT / "VERSION").exists():	# written by the build (tag or commit)
        return (ROOT / "VERSION").read_text(encoding="utf-8").strip()
    try:
        if FROZEN:
            raise OSError("no git inside the exe")
        v = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, capture_output=True, text=True, timeout=10)
        if v.returncode == 0:
            d = subprocess.run(["git", "diff", "--quiet"], cwd=ROOT, timeout=10).returncode
            return v.stdout.strip() + ("-dirty" if d else "")
    except (OSError, subprocess.SubprocessError):
        pass
    m = re.search(r"^## (v[\w.]+)", (ROOT / "CHANGELOG.md").read_text(encoding="utf-8", errors="replace"), re.M)
    return m.group(1) if m else "nogit"


def build_payload(pubkey):
    """tar (bytes) with files/, manifest, files.extra/, header.orig.md5, firewall.user.block, install.sh, pubkey, version."""
    src = ROOT / "luci-app" / "root"
    if not src.is_dir():
        raise Fail(f"{src} not found: run this script from the repository folder")
    items, manifest = [], []
    for f in sorted(p for p in src.rglob("*") if p.is_file()):
        rel = f.relative_to(src).as_posix()
        items.append(("files/" + rel, text_fix(f.read_bytes()), mode_for(rel)))
        manifest.append(f"{mode_for(rel):o} {rel}")
    for name, path in (("files.extra/rc.local", "luci-app/extra/rc.local"), ("files.extra/header.htm", "luci-app/extra/header.htm"),
                       ("header.orig.md5", "luci-app/extra/header.htm.orig.md5"),
                       ("firewall.user.block", "luci-app/extra/firewall.user.block"), ("install.sh", "scripts/deploy-remote.sh")):
        items.append((name, text_fix((ROOT / path).read_bytes()), 0o644))
    ver = version()
    items += [("manifest", ("\n".join(manifest) + "\n").encode(), 0o644), ("pubkey", (pubkey + "\n").encode(), 0o644),
              ("version", (ver + "\n").encode(), 0o644)]
    buf = io.BytesIO()
    now = int(time.time())
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as tar:
        dirs = set()
        for name, data, mode in items:
            parts = name.split("/")[:-1]
            for i in range(1, len(parts) + 1):	# BusyBox tar wants the directories too
                d = "/".join(parts[:i])
                if d not in dirs:
                    dirs.add(d)
                    ti = tarfile.TarInfo(d)
                    ti.type, ti.mode, ti.mtime = tarfile.DIRTYPE, 0o755, now
                    tar.addfile(ti)
            ti = tarfile.TarInfo(name)
            ti.size, ti.mode, ti.mtime = len(data), mode, now
            tar.addfile(ti, io.BytesIO(data))
    return buf.getvalue(), len(manifest), ver


# ---------- this PC ----------
def find_tools():
    miss = [t for t in ("ssh", "ssh-keygen") if not shutil.which(t)]
    if miss:
        hint = ("Windows: Settings → Apps → Optional features → add \"OpenSSH Client\", then open a new window."
                if os.name == "nt" else "Linux: sudo apt install openssh-client")
        raise Fail(f"missing programs: {' '.join(miss)}. {hint}")


def ensure_key(pub):
    if pub.exists():
        return
    print(f"SSH key {pub} does not exist yet (this PC will use it to log in to the routers without a password).")
    if not ask("Create the key now?"):
        raise Fail("cannot continue without a key: create one or pass --key PATH.pub")
    pub.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # the firmware's Dropbear accepts only ssh-rsa
    r = subprocess.run(["ssh-keygen", "-q", "-t", "rsa", "-b", "3072", "-N", "", "-C", "motorola-mesh",
                        "-f", str(pub.with_suffix(""))])
    if r.returncode != 0 or not pub.exists():
        raise Fail("ssh-keygen failed")
    print(f"Key created: {pub} (keep the .ssh folder: without it the routers can only be accessed after a reset)")


def ssh_hosts():
    cfg = HOME / ".ssh" / "config"
    if not cfg.exists():
        return {}
    hosts, cur = {}, None
    for line in cfg.read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"\s*(\S+)\s+(.+?)\s*$", line)
        if not m:
            continue
        k, v = m.group(1).lower(), m.group(2)
        if k == "host":
            cur = v
            hosts.setdefault(cur, None)
        elif k == "hostname" and cur:
            hosts[cur] = v
    return hosts


def ssh_config_add(name, ip, pub):
    """Adds "Host NAME" for later `ssh NAME`; leaves an existing block alone."""
    hosts = ssh_hosts()
    if name in hosts:
        if hosts[name] != ip:
            print(f"  note: ~/.ssh/config already has {name} with address {hosts[name]}; not changed "
                  f"(this install uses {ip} directly)")
        return
    cfg = HOME / ".ssh" / "config"
    cfg.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(cfg, "a", encoding="utf-8", newline="\n") as f:
        f.write(f"\nHost {name}\n    HostName {ip}\n    HostKeyAlias {name}\n    User root\n"
                f"    IdentityFile {pub.with_suffix('').as_posix()}\n    IdentitiesOnly yes\n"
                f"    HostKeyAlgorithms +ssh-rsa\n    PubkeyAcceptedKeyTypes +ssh-rsa\n"
                f"    StrictHostKeyChecking accept-new\n    ServerAliveInterval 15\n")
    try:
        os.chmod(cfg, 0o600)
    except OSError:
        pass
    print(f"~/.ssh/config: added Host {name} ({ip})")


def free_name():
    hosts = ssh_hosts()
    n = 1
    while f"router{n}" in hosts:
        n += 1
    return f"router{n}"


def protected(name):
    f = WORK / "deploy.local"
    if not f.exists():
        return False
    m = re.search(r'^\s*PROTECT="([^"]*)"', f.read_text(encoding="utf-8", errors="replace"), re.M)
    return bool(m) and name in m.group(1).split()


def read_password(prompt, visible):
    if visible:
        return input(prompt + " (shown as you type): ")
    try:	# Python 3.14+: a '*' per character, so spaces and the length are visible
        return getpass.getpass(prompt + ": ", echo_char="*")
    except TypeError:
        return getpass.getpass(prompt + " (characters are not shown): ")


# ---------- router ----------
def https_ok(ip):
    ctx = ssl.create_default_context()
    ctx.check_hostname, ctx.verify_mode = False, ssl.CERT_NONE
    try:
        with urllib.request.urlopen(f"https://{ip}/cgi-bin/luci/", timeout=4, context=ctx) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except (OSError, ValueError):
        return 0


def wait_router(ip):
    for i in range(60):
        if https_ok(ip):
            if i:
                print()
            return True
        if i == 0:
            print(f"Waiting for the router on the cable (https://{ip}/), up to 5 min", end="", flush=True)
        print(".", end="", flush=True)
        time.sleep(5)
    print()
    return False


class Router:
    def __init__(self, name, ip, pub):
        self.name, self.ip = name, ip
        # explicit options: works without ~/.ssh/config; HostKeyAlias keeps known_hosts per name
        self.base = ["ssh", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "BatchMode=yes",
                     "-o", f"HostKeyAlias={name}", "-o", "StrictHostKeyChecking=accept-new",
                     "-o", "HostKeyAlgorithms=+ssh-rsa", "-o", "PubkeyAcceptedKeyTypes=+ssh-rsa",
                     "-o", "IdentitiesOnly=yes", "-i", str(pub.with_suffix("")), f"root@{ip}"]

    def run(self, cmd, data=None, timeout=300):
        # stdin: the payload or nothing; never this console (ssh would eat the answers typed for the questions)
        r = subprocess.run(self.base + [cmd], input=data, stdin=None if data is not None else subprocess.DEVNULL,
                           capture_output=True, timeout=timeout)
        return r.returncode, r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace")

    def key_works(self):
        rc, _, err = self.run("true", timeout=30)
        if rc != 0 and "IDENTIFICATION HAS CHANGED" in err:
            # a new or reset router = a new host key: the old entry for this name is no longer valid
            subprocess.run(["ssh-keygen", "-q", "-R", self.name], stdin=subprocess.DEVNULL, capture_output=True)
            print(f"known_hosts: old host key of {self.name} removed (the router is new or reset)")
            rc, _, err = self.run("true", timeout=30)
        return rc == 0


def main():
    ap = argparse.ArgumentParser(description="Install the motorola-mesh add-on on a Motorola MH7601.")
    ap.add_argument("name", nargs="?", help="SSH name for the router (default: first free routerN)")
    ap.add_argument("--ip", default="192.168.1.1", help="router address (default 192.168.1.1)")
    ap.add_argument("--key", default=str(HOME / ".ssh" / "id_router.pub"), help="public SSH key (ssh-rsa)")
    ap.add_argument("--show-password", action="store_true", help="type the router password visibly (to check spaces etc.)")
    ap.add_argument("--self-test", action="store_true", help=argparse.SUPPRESS)	# build check: payload only, no network
    ap.add_argument("--password", help='router password, in quotes if it has spaces: --password "a b c". Stays in the '
                    "shell history (PowerShell saves it to a file): prefer --show-password")
    a = ap.parse_args()
    if a.self_test:
        _, n, v = build_payload("ssh-rsa SELFTEST self-test")
        spec = importlib.util.spec_from_file_location("b", ROOT / "scripts" / "mh7601-bootstrap.py")
        spec.loader.exec_module(importlib.util.module_from_spec(spec))
        print(f"self-test ok: payload {n} files, version {v}, frozen {FROZEN}")
        return
    name, ip, pub = a.name or free_name(), a.ip, Path(a.key).expanduser()
    if not re.fullmatch(r"[A-Za-z0-9._-]+", name):
        raise Fail(f"bad name: {name}")
    if protected(name):
        raise Fail(f"{name} is a router with your settings (PROTECT in deploy.local); give a new router another name")

    print("=== Step 1/5: preparing this PC")
    find_tools()
    ensure_key(pub)
    from_dir = ROOT / "scripts" / "mh7601-bootstrap.py"
    spec = importlib.util.spec_from_file_location("mh7601_bootstrap", from_dir)
    bs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bs)
    key = bs.read_key(pub)
    payload, nfiles, ver = build_payload(key)
    print(f"payload: {nfiles} files, version {ver}")

    print("=== Step 2/5: looking for the router on the cable")
    if not wait_router(ip):
        raise Fail("the router does not answer. Check: power, the cable from the PC in a LAN port of the router (not WAN), "
                   f"~3 min after power-on. Address not {ip}? python mh7601-install.py {name} --ip ADDRESS")
    print(f"Router: https://{ip}/, SSH name: {name}")
    ssh_config_add(name, ip, pub)
    r = Router(name, ip, pub)

    print("=== Step 3/5: enabling SSH and your key")
    if r.key_works():
        print("SSH with the key already works")
    else:
        for attempt in (1, 2, 3):
            if a.password is not None:
                pw = a.password
            else:
                try:
                    pw = read_password(f"Router administrator password for {ip} (from the sticker under the router)", a.show_password)
                except (KeyboardInterrupt, EOFError):
                    print()
                    raise Fail("cancelled (nothing installed)")
            rc = bs.bootstrap(ip, key, pw)
            n = len(pw)
            del pw
            if rc == 0:
                break
            print(f"  (the password sent had {n} characters, spaces included)")
            if a.password is not None:
                break
            if attempt < 3:
                print(f"Try again (attempt {attempt + 1} of 3). To see what you type: add --show-password")
        if rc != 0:
            raise Fail("login failed. The administrator password is on the sticker under the router, unless it was changed "
                       "(MH7601 panel → Settings → password); if it is unknown, reset the router with the reset button")
        for _ in range(10):
            if r.key_works():
                break
            time.sleep(3)
        else:
            raise Fail('SSH with the key does not work (see docs/en/deploy.md, "If something goes wrong")')
        print("SSH with the key: ok")

    print("=== Step 4/5: checking the router")
    logdir = WORK / "logs"
    logdir.mkdir(exist_ok=True)
    log = logdir / f"install-{name}-{time.strftime('%Y%m%d-%H%M%S')}.log"
    rc, out, err = r.run(f"rm -rf {RDIR} && mkdir -p {RDIR} && tar xf - -C {RDIR}", data=payload)
    if rc != 0:
        raise Fail(f"could not copy the files to the router: {err.strip()}")

    def cleanup():
        r.run(f"rm -rf {RDIR}", timeout=60)

    rc, dev, _ = r.run(f"sh {RDIR}/install.sh device", timeout=60)
    dev = dev.strip()
    if rc != 0:
        cleanup()
        raise Fail(f"this is not a supported router ({dev}). A Motorola MH7601 (brcmbca/bcm947622) is required. Nothing was changed")
    print(f"  {dev}")
    args = ""
    if r.run(f"sh {RDIR}/install.sh fw-tested", timeout=60)[0] != 0:
        print(f"  ! This firmware version was not tested (tested: {TESTED_FW}). Installing is likely to work, but some parts")
        print("    may not; a factory reset (reset button) removes everything if it goes wrong.")
        if not ask("Install on untested firmware?"):
            cleanup()
            raise Fail("cancelled (nothing installed)")
        args = " --force"
    prev = r.run("cat /etc/mh7601/deployed 2>/dev/null", timeout=60)[1].strip()
    if prev:
        print(f"  it already has our firmware: {prev} (will be updated)")
    print("  Will get: the MH7601 panel, SSH login by key only, the Minim cloud disabled. Wi-Fi (name and password) is not changed.")
    print("  Takes ~1 min, the router's Wi-Fi may disappear for ~15 s. Nothing is written to the flash partitions.")
    if not ask(f"Install on {name}?"):
        cleanup()
        raise Fail("cancelled (nothing installed)")

    print(f"=== Step 5/5: installing (log: {log.relative_to(WORK)})")
    p = subprocess.Popen(r.base + [f"sh {RDIR}/install.sh install{args}"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT)
    with open(log, "w", encoding="utf-8", newline="\n") as lf:
        for raw in p.stdout:
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            lf.write(line + "\n")
            if re.match(r"== |  ! |ERROR", line):
                print(line, flush=True)
    if p.wait() != 0:
        cleanup()
        raise Fail(f"installation failed, details: {log.relative_to(WORK)}")
    cleanup()
    time.sleep(3)	# dropbear restarted
    deployed = r.run("cat /etc/mh7601/deployed", timeout=60)[1].strip()
    code = https_ok(ip)
    if not deployed or code not in (200, 403):	# LuCI 22.03 serves its login form with 403
        print(f"  ! check after installation: SSH='{deployed or 'none'}', panel HTTP {code} (details: {log.relative_to(WORK)})")
    print(f"""
Done: {name}, version {deployed or '?'}.
  Panel:    https://{ip}/  (login root, the same password, from the sticker; the browser will warn about the certificate:
            it is normal for a router: "Advanced" → "Proceed"). MH7601 menu, language: Settings → Language.
  SSH:      ssh {name}   (no password, with this PC's key)
  Mesh satellite: install this on the second router too, then cable from a LAN port of the main router → WAN port of
            the satellite, and on the main one MH7601 → Mesh → "Add".""")


if __name__ == "__main__":
    interactive_window = os.name == "nt" and len(sys.argv) == 1	# double-click on Windows: keep the window open
    try:
        main()
        rc = 0
    except Fail as e:
        print(f"ERROR: {e}", file=sys.stderr)
        rc = 1
    except KeyboardInterrupt:
        print("\ncancelled", file=sys.stderr)
        rc = 130
    if interactive_window:
        input("\nPress Enter to close this window.")
    sys.exit(rc)
