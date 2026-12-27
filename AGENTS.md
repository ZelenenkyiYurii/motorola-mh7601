# Instructions for AI agents (and careful humans)

This repository turns Motorola MH7601 routers (Broadcom BCM47622, OpenWrt 2.0.1.390 by Minim, LuCI 22.03,
BusyBox 1.34.1, glibc) into standalone routers with their own panel and ethernet mesh. Before changing anything,
read **`docs/en/engineering.md`**: it explains how the firmware really behaves and lists the traps that already cost
time (no `nohup`, Wi-Fi state in nvram + PSI, 23-character Wi-Fi key limit, LuCI 22.03 API differences, …).

## Safety rules for working on a real router
* **Read-only by default.** Before any change, describe what, why and how to roll it back, and wait for the owner's
  approval.
* **Never write to flash partitions:** no `mtd write`, `/dev/mtd*`, `sysupgrade`, `fw_setenv`, `nvram erase`,
  `ubiupdatevol`, and never call LuCI `admin/minim/unprov` or dropbear `restart_admin_enable`. This project only
  changes overlay files and UCI.
* Back up a file before changing it (`cp f f.orig`, keep a copy on the PC).
* **Network, firewall and SSH changes only with an automatic rollback** that survives the session, e.g.
  `start-stop-daemon -S -b -m -p /var/run/rb.pid -x /bin/sh -- -c 'sleep 120; <rollback>'` (there is no `nohup`;
  `( … ) &` dies with SSH). Cancel the rollback only after verifying from a new session.
* Services: stop and disable first; delete only with explicit permission.
* After each step: notes, commit, **reboot test**.
* Do not touch the Broadcom rc3.d chain or `wdtd` (hardware watchdog reboots in 30 s).
* Before risky Wi-Fi work take a snapshot of nvram + UCI `wireless` + `/data/psi_wifi`, on the router and on the PC.

## Secrets
* Never ask for, print, store or commit passwords and keys. Commands that need a password (`mh7601-install.py`,
  `./deploy.sh new`) are run by the owner.
* Filter output: `uci show … | grep -v -E 'key|password|username'`; never read `/proc/environment/mfg_pwd|mfg_psk`
  into logs.
* Keep router backups, dumps and `deploy.local` out of git.

## Working conventions
* Code comments and messages in English; the panel is bilingual (English default, Ukrainian), translations via
  `scripts/i18n/mh7601-i18n.py` (extract → fill → compile → check).
* Panel changes: run every render-test scenario in both languages (see engineering notes §13) before deploying.
* Shell scripts must pass `sh -n` (BusyBox ash); deploy builds the payload with this check.
* Copy files to a router with `ssh host 'cat > /path' < file`; after panel changes clear the LuCI caches and restart
  rpcd; new rpcd methods need a new LuCI login.
* State what was verified on a real router and what was only tested offline.
