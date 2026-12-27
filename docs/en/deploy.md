# Installing on a new router

One command turns a factory (or reset) Motorola MH7601 into a standalone router: the MH7601 panel in English and
Ukrainian, the Minim cloud disabled, SSH by key only. **Flash partitions are never written**: only files and settings
change, as the panel itself would do. Running it again is safe. Українською: [../uk/deploy.md](../uk/deploy.md).

Every router gets the same firmware; the role (main router or mesh satellite) is chosen later in the panel.

There are three ways that do the same:
* **`mh7601-install.exe`** (Windows, nothing to install): download it from the latest release on GitHub and
  double-click it. Windows SmartScreen may say "Windows protected your PC" (the exe is not signed): "More info" →
  "Run anyway". It is `mh7601-install.py` packed with Python by GitHub Actions; options work the same
  (`mh7601-install.exe router3 --ip ADDRESS`), the log goes to `logs\` next to the exe.
* **`mh7601-install.py`**: Windows, macOS and Linux. Needs Python 3 and the OpenSSH client, nothing else.
* **`./deploy.sh new`**: Linux or Windows with WSL (bash, `ssh`, `curl`, `python3`); also has the maintenance commands
  (`check`, `wifi`, `rollback`, see below).

## What you need
* A Motorola **MH7601** and its **administrator password from the sticker** underneath (after a reset this is the one
  that works).
* A copy of this repository (on GitHub: "Code" → "Download ZIP", then unpack; or `git clone`).
* **Python 3**:
  * Windows: install from [python.org](https://www.python.org/downloads/) (tick "Add python.exe to PATH") or from the
    Microsoft Store. The OpenSSH client is built into Windows 10/11; if `ssh` is missing: Settings → Apps → Optional
    features → add "OpenSSH Client".
  * macOS: open Terminal and run `python3 --version`; if it is missing, macOS offers to install it (Command Line Tools).
  * Linux: usually already there (`sudo apt install python3 openssh-client` otherwise).
* An Ethernet cable.

## 0. (If the router was used before) factory reset
With the router powered on, press and hold the **reset** button (with a thin object) for about 10 s, release. The
router reboots (~3 min). *The hold time was not measured on these units.* Signs of success: a Wi-Fi network with the
name from the sticker appears, and a PC on the cable gets a `192.168.1.x` address.

## 1. Connecting
```
PC ──cable── LAN port of the router      (the WAN port stays empty for now)
PC ──Wi-Fi── any network with internet   (optional; the installation itself does not need internet)
```
* **Windows with WSL (`deploy.sh`) only, once** (PowerShell as administrator), so that internet goes over Wi-Fi and the cable only reaches
  the router:
  ```powershell
  Set-NetIPInterface -InterfaceAlias Ethernet -Dhcp Enabled -InterfaceMetric 500
  ```
  If the script does not see the router although `ping 192.168.1.1` works from Windows: `wsl --shutdown` in
  PowerShell and open the WSL terminal again (a network that appeared after WSL started is sometimes not picked up).

## 2. Installing
Open a terminal in the repository folder (Windows: in the folder, type `cmd` in the address bar and press Enter;
macOS: Terminal, `cd ` and drag the folder in) and run, **yourself** (it asks for the password):
```
python mh7601-install.py          (Windows)
python3 mh7601-install.py         (macOS, Linux)
```
On Windows a double-click on `mh7601-install.py` works too. With `deploy.sh` (Linux/WSL) the same is
`./deploy.sh new`.

The name for SSH is picked automatically (the first free `router1`, `router2`, …) or use your own:
`python mh7601-install.py router3`. Router not at `192.168.1.1`: add `--ip ADDRESS`.
Five steps follow; only the essentials are shown (the full log goes to `logs/install-<name>-<time>.log`, with
`deploy.sh` to `logs/deploy-<name>-<time>.log`):

1. **Preparing this PC.** If the SSH key `~/.ssh/id_router` does not exist, the script offers to create it (answer
   `yes`). Keep `~/.ssh`: without the key the routers are reachable over SSH only after a reset.
2. **Looking for the router.** Waits up to 5 min for the router on the cable (you can start right after powering it
   on). Adds it to `~/.ssh/config` under this name (`mh7601-install.py` leaves an existing name alone, `deploy.sh`
   asks whether to change its address).
3. **SSH and your key.** The sticker password (characters are not shown, that is normal), up to 3 attempts. No
   browser needed.
4. **Check.** Shows the model and firmware version. If it is not an MH7601 it stops without changing anything.
   If the firmware version was not tested (tested: 2.0.1.390), it warns and asks whether to continue.
   "Install on …?" — answer `yes`.
5. **Installing** (~1 min, the router's Wi-Fi may disappear for ~15 s), then a check: SSH and the panel.

At the end a "Done" block shows the panel address and the next steps.

## 3. After installation
* Panel: `https://192.168.1.1/`, login `root`, the same sticker password. The browser warns about the certificate,
  normal for a router ("Advanced" → "Proceed"). Language: **Settings → Language**.
* Wi-Fi keeps its name and password (from the sticker); change them in **Wi-Fi**.
* `ssh router3` works without a password. A report at any time: `./deploy.sh check router3` (changes nothing).
* **Mesh satellite:** cable **LAN port of the main router → WAN port** of this router, then on the main router
  **Mesh** → "Add as access point" (see [user-guide.md](user-guide.md), "Mesh").
* Optional: create `deploy.local` next to `deploy.sh` with `PROTECT="router1"` to protect routers that carry your
  settings (`new` is refused on them, `install` asks first). The file is not tracked by git.

## What the installation does
* saves the state before changes in `/etc/mh7601/deploy-backup/` (for `./deploy.sh rollback <name>`);
* keeps SSH and the full LuCI after reboots, adds your key, removes the Minim (Unum) key, SSH login by key only;
* disables the Minim cloud and unneeded services (stop + disable, nothing deleted), blocks the Minim IPs and domain,
  firewall `input DROP`;
* installs the LED daemon, the MH7601 panel and theme (English by default), the persistent log, time zones (Kyiv by
  default), the operating mode switch, the mesh agent and the PPPoE watchdog.

It never writes flash partitions (`/dev/mtd*`, `fw_setenv`, `sysupgrade`).

## Other commands
| Command | What it does |
|---|---|
| `./deploy.sh check router3` | report, changes nothing |
| `./deploy.sh install router3` | install again (after updating the repository) |
| `./deploy.sh install router3 --lan-ip 192.168.50.1` | also change the LAN address (rolled back if not confirmed) |
| `./deploy.sh wifi router3 --from router1` | copy Wi-Fi name/password/security from router1 (the PC must reach both) |
| `./deploy.sh bootstrap router3` | only add your SSH key (if SSH with a password is already on) |
| `./deploy.sh rollback router3` | restore the state before the first installation, then `ssh router3 reboot` |

## If something goes wrong
* **"the router does not answer"**: cable in a **LAN** port (not WAN), router on for ≥ 3 min; if its address is not
  `192.168.1.1` (it was configured before): add `--ip ADDRESS` (`python mh7601-install.py router3 --ip ADDRESS` or
  `./deploy.sh new router3 --ip ADDRESS`), or reset it.
* **"missing programs: ssh ssh-keygen"** (Windows): add the "OpenSSH Client" optional feature, open a new window.
* **"login failed"** three times: the password is not the sticker one (the router was configured before): reset and
  repeat. To see exactly what you type (spaces!): add `--show-password`; or pass it in quotes:
  `--password "the password"` (stays in the shell history).
* **"SSH with the key does not work"**: run the installer again (safe); if that does not help, look at the
  log in `logs/`.
* **Cancel**: Ctrl+C or anything but `yes` at the question; before step 5 the router only got SSH enabled and your
  key added.
* Router log for diagnostics: panel → **Log** → "Copy".
