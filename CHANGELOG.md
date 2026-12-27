# Changelog

## v1.0.1 — 2026-12-28

### Install
- `mh7601-install.exe`: the installer for Windows without Python (download from the release, double-click). Built by
  GitHub Actions from this repository and attached to each release with its SHA-256; tested from Windows 11.

## v1.0.0 — 2026-12-27

First public release. Tested on three MH7601 units with vendor firmware 2.0.1.390 (main router with PPPoE, one
ethernet satellite, one router with DHCP WAN).

### Panel (LuCI 22.03 JS views + rpcd backend, English and Ukrainian, light/dark theme, phone layout)
- Overview: internet, Wi-Fi, CPU/memory/flash, temperature, clients, access points.
- Clients: signal, traffic, reserved IP addresses, per-device internet block, list of blocked devices.
- Mesh: add and remove satellites, their state and clients.
- Activity: domains and connections per device (off by default).
- Internet: DHCP / PPPoE / static, VLAN, DNS, WAN MAC address, port forwarding.
- Wi-Fi: one network for both bands, WPA2/WPA3, hidden network.
- Settings: LED colors, time, operating mode, LAN address and DHCP, language, appearance, password.
- Log: persistent across reboots.

### System
- Minim cloud services disabled and blocked in the firewall, the vendor's remote-support SSH key removed,
  SSH by key only.
- LED shows the real state: booting, online, no internet, no WAN, Wi-Fi error.
- Ethernet mesh: Wi-Fi, LED and time settings synchronized to satellites, 802.11k neighbor lists.
- Operating mode and LAN address changes roll back automatically unless confirmed.
- PPPoE watchdog for ISPs that do not answer after a power cut; EEE disabled on the WAN port before the network starts.

### Install
- `mh7601-install.py`: installer for Windows, macOS and Linux (Python 3 + the built-in OpenSSH client).
- `./deploy.sh new` (Linux/WSL): one command for a factory router (SSH via LuCI, key, model and firmware check, install,
  check afterwards); `check`, `install`, `wifi`, `rollback` for later use.
- Untested firmware versions: warning and confirmation (`new`) or `--force` (`install`).
- Nothing is written to flash partitions; a factory reset removes everything.

### Experimental, off by default
- Wireless mesh: a satellite over Wi-Fi via the Broadcom EasyMesh stack. Switched on and off in the Mesh page,
  automatic rollback on failure; tested with one satellite. Instructions: user guide, "Wireless mesh".
