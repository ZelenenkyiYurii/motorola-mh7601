#!/usr/bin/env python3
"""First access to a factory MH7601 (Minim) without a browser: one LuCI login -> SSH + your key.
    mh7601-bootstrap.py IP PUBKEY
1. Login POST to /cgi-bin/luci/admin/minim/start_sshd: the Minim gateway lets this path through, LuCI logs in root
   and runs start_sshd (touch /tmp/sshd_enable + dropbear restart). A 404 reply is normal.
2. Cookie sysauth = ubus session: via /ubus file.write (append) the key is appended to /etc/dropbear/authorized_keys
   (the same access as the LuCI "SSH keys" page).
The password is read with getpass and is never stored.
Also imported by mh7601-install.py (bootstrap()).
"""
import getpass
import http.cookiejar
import json
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request


def bootstrap(ip, key, password):
    """Returns 0 = ok, 1 = login failed; raises SystemExit on other errors."""
    base = f"https://{ip}"
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE	# the router's self-signed certificate
    jar = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx), urllib.request.HTTPCookieProcessor(jar))

    def post(path, data, ctype):
        req = urllib.request.Request(base + path, data=data, headers={"Content-Type": ctype})
        try:
            with op.open(req, timeout=20) as r:
                return r.status, r.read().decode(errors="replace")
        except urllib.error.HTTPError as e:	# 404/403 is a reply too
            return e.code, e.read().decode(errors="replace")

    def ubus(sid, obj, method, args):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "call", "params": [sid, obj, method, args]}).encode()
        _, txt = post("/ubus", body, "application/json")
        res = json.loads(txt).get("result", [-1])
        return res[0], (res[1] if len(res) > 1 else None)

    form = urllib.parse.urlencode({"luci_username": "root", "luci_password": password}).encode()
    code, _ = post("/cgi-bin/luci/admin/minim/start_sshd", form, "application/x-www-form-urlencoded")
    sid = next((c.value for c in jar if c.name.startswith("sysauth")), None)
    if not sid:
        print(f"Login failed (HTTP {code}): wrong password or this is not a factory MH7601.", file=sys.stderr)
        return 1
    print(f"Login ok; start_sshd done (HTTP {code}, 404 = normal)")

    # full LuCI flag until reboot (the install makes it persistent)
    try:
        op.open(base + "/cgi-bin/luci/admin/minim/enable_admin", timeout=20)
    except urllib.error.HTTPError:
        pass

    rc, cur = ubus(sid, "file", "read", {"path": "/etc/dropbear/authorized_keys"})
    existing = (cur or {}).get("data", "") if rc == 0 else ""
    if key.split()[1] in existing:
        print("The key is already in authorized_keys")
    else:
        rc, _ = ubus(sid, "file", "write", {"path": "/etc/dropbear/authorized_keys", "data": key + "\n", "append": True, "mode": 0o600})
        if rc != 0:
            sys.exit(f"Could not write the key (ubus code {rc})")
        print("Key added to /etc/dropbear/authorized_keys")
    ubus(sid, "session", "destroy", {})
    return 0


def read_key(path):
    key = open(path).read().strip()
    if not key.startswith(("ssh-rsa ", "ssh-ed25519 ")):
        sys.exit(f"{path}: does not look like a public key")
    return key


if __name__ == "__main__":
    ip, pubkey_path = sys.argv[1], sys.argv[2]
    key = read_key(pubkey_path)
    try:
        pw = getpass.getpass(f"Router administrator password for {ip} (from the sticker under the router; characters are not shown): ")
    except (KeyboardInterrupt, EOFError):
        print()
        sys.exit(130)	# cancelled: deploy.sh does not retry
    rc = bootstrap(ip, key, pw)
    del pw
    sys.exit(rc)
