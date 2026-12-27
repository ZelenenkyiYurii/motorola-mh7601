# motorola-mesh

Standalone firmware add-on for the **Motorola MH7601** mesh router (Minim/MotoSync), whose cloud and app no longer
work. It keeps the vendor firmware (OpenWrt 2.0.1.390, Broadcom BCM47622) and installs, as plain files and settings,
everything needed to run the routers without the cloud. Flash partitions are never written.

[Українською](docs/uk/user-guide.md)

## Features
* **Own web panel** (LuCI 22.03 JS views + rpcd backend), English and Ukrainian, light/dark theme, phone layout:
  Overview (internet, Wi-Fi, CPU/memory/flash, temperature, clients, access points), Clients (signal, traffic,
  reserved IP addresses, per-device internet block), Mesh, Activity (domains and connections per device), Internet
  (DHCP / PPPoE / static, VLAN, DNS, port forwarding), Wi-Fi (one network for both bands, WPA2/WPA3, hidden network),
  Settings (LED, time, operating mode, LAN address and DHCP, language, password), persistent Log.
* **Minim cloud disabled and blocked**, the vendor's remote-support SSH key removed, SSH by key only.
* **LED shows the real state** (booting, online, no internet, no WAN, Wi-Fi error), with configurable colors.
* **Ethernet mesh**: plug a second MH7601 into the main router's LAN port, press "Add" on the Mesh page; Wi-Fi,
  LED and time settings are synchronized, satellite clients and logs are visible on the main router, 802.11k neighbor
  lists for fast roaming.
* **Safe changes**: operating mode and LAN address changes roll back automatically unless confirmed; a deploy backup
  with `rollback`.
* **PPPoE watchdog** for ISPs that do not answer after a power cut.
* **One-command install** on a factory router from Windows, macOS or Linux: `mh7601-install.py` (or `./deploy.sh new`).
* Experimental, off by default: **wireless mesh** (satellite over Wi-Fi, no cable) via the Broadcom EasyMesh stack,
  switched on in the Mesh page; tested with one satellite, see the user guide, "Wireless mesh".

## Quick start
**Windows, easiest:** download `mh7601-install.exe` from the [latest release](../../releases/latest), connect the PC to
a LAN port of the router (factory state), double-click the exe and enter the administrator password from the router's
sticker. Windows may warn about an unknown publisher (the exe is not signed): "More info" → "Run anyway". The exe is
built from this repository by GitHub Actions (`.github/workflows/windows-exe.yml`); its SHA-256 is next to it.

**Any system:** a PC with **Windows, macOS or Linux** with Python 3 (the OpenSSH client is built into Windows 10/11 and
macOS), an Ethernet cable, and the administrator password from the router's sticker.
Get a copy of this repository ("Code" → "Download ZIP" or `git clone`), connect the PC to a LAN port of the router
(factory state), then in the repository folder:
```
python mh7601-install.py        # Windows (or double-click it); macOS/Linux: python3 mh7601-install.py
```
On Linux/WSL `./deploy.sh new` does the same and also has maintenance commands. Then open `https://192.168.1.1/`
(login `root`, sticker password). Details: [docs/en/deploy.md](docs/en/deploy.md).

## Documentation
| | English | Українська |
|---|---|---|
| User guide | [docs/en/user-guide.md](docs/en/user-guide.md) | [docs/uk/user-guide.md](docs/uk/user-guide.md) |
| Installation | [docs/en/deploy.md](docs/en/deploy.md) | [docs/uk/deploy.md](docs/uk/deploy.md) |
| Engineering notes: firmware internals, architecture, pitfalls, research | [docs/en/engineering.md](docs/en/engineering.md) | |
| Rules for AI agents and contributors | [AGENTS.md](AGENTS.md) | |
| Changes by version | [CHANGELOG.md](CHANGELOG.md) | |

## Status and limitations
Tested on three MH7601 units with firmware 2.0.1.390 (main router with PPPoE, one ethernet satellite). Not tested:
tagged VLAN WAN with a real ISP, more than one satellite over Wi-Fi. Roaming is client-driven (802.11k only: 802.11r
and 802.11v steering are not usable with this Broadcom stack). Port forwarding needs a public IP. A factory reset
removes everything; run the installer again. The installer `mh7601-install.py` was tested from Windows 11 and Linux;
macOS is not tested yet (reports welcome).

Use at your own risk. This project is not affiliated with Motorola or Minim.

## License
GPL-2.0, see [LICENSE](LICENSE). The theme templates and the menu renderer (`luci-app/root/usr/lib/lua/luci/view/themes/mh7601/`,
`luci-app/extra/header.htm`, `luci-app/root/www/luci-static/resources/mh7601/menu.js`) are derived from LuCI and
remain under the Apache License 2.0 of their original authors (notices kept in the files).
