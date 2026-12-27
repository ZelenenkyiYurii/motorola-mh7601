# motorola-mesh: engineering notes

A single reference for humans and AI agents working on this project: how the Motorola MH7601 firmware behaves, how
our replacement for the dead Minim cloud is built, what went wrong along the way and why. It merges the private
working notes (firmware analysis, stage plan, chronological log, wireless backhaul report) into one document.

Conventions:
* **[fact]** was verified on a router or in the code; **[assumption]** / **[not verified]** still needs a test.
* Paths are paths on the router unless they start with a repository folder (`luci-app/`, `scripts/`, `docs/`).
* "Main router" = the router with the internet connection (mode `router`); "satellite" = a second MH7601 in access
  point mode (mode `ap`) connected to the main router by cable (ethernet backhaul).
* Facts were collected in November–December 2026 on three MH7601 units with firmware OpenWrt 2.0.1.390 (Minim).

Contents:
1. Hardware and base firmware
2. Boot chains and vendor services
3. The Minim cloud and how it is disabled
4. Access: SSH and LuCI, first access to a factory router
5. Network: interfaces, firewall, PPPoE
6. Wi-Fi stack (Broadcom)
7. LED
8. LuCI 22.03 specifics
9. Shell and BusyBox pitfalls
10. Architecture of this project
11. Ethernet mesh protocol
12. Wireless backhaul research (Broadcom EasyMesh)
13. Tooling and test practice
14. History of stages
15. Known limitations, open questions, risks

---

## 1. Hardware and base firmware

| Item | Value |
|---|---|
| Model | MH7601 (`mfg_hw_model`), internal name `zoom_7600`, board `96755P2`, SoC Broadcom BCM47622 |
| CPU / RAM | 4× ARMv7 Cortex-A7, 250 MB RAM (about 57 MB available in normal operation), no swap |
| Kernel | Linux 4.19.183 SMP PREEMPT (built 2022-08-03) |
| OS | OpenWrt 2.0.1.390 (based on OpenWrt 19.07 + Broadcom BCA SDK), target `brcmbca/bcm947622` |
| libc / shell | **glibc**, BusyBox 1.34.1 (`ash`; `/bin/bash` also exists) |
| Web UI | LuCI 22.03 (JS views, build `220803`), uhttpd HTTPS only (self-signed certificate) |
| Ports | two: `eth0` = WAN, `eth1` = LAN (UCI lists `eth1 eth2 eth3 eth4`, eth2–eth4 do not exist) |
| Radios | two 2×2 802.11ax radios on PCIe: `wl0` 2.4 GHz, `wl1` 5 GHz; no dedicated backhaul radio |
| RTC | none: the clock starts in 2022 until NTP works |

BusyBox lacks `ss`, `wget` (there are `curl` and `uclient-fetch`), `sftp-server`, `diff` (use `cmp`), `fold`,
`timeout`, `od`, `setsid`, `nohup`, `pkill`. See section 9.

### Flash layout [fact]
SPI-NAND 128 MB with an A/B scheme. **Never write to these partitions** (no `mtd write`, `sysupgrade`, `fw_setenv`,
`nvram erase`, `ubiupdatevol`): the project changes only files in the overlay and UCI.

| mtd | size | name | note |
|---|---|---|---|
| mtd0 | 128M | spi1.0 | whole flash; u-boot env at 0x40000, size 0x8000 |
| mtd1 | 2M | loader | |
| mtd2 | 125M | image | UBI, volumes below |
| mtd3/4 | 1.25K | metadata1/2 | active slot selection |
| mtd5/6 | 8.6M / 20.8M | bootfs1 / rootfs1 | slot A |
| mtd7/8 | 8.1M / 20.1M | bootfs2 / rootfs2 | slot B |
| mtd9 | 20.1M | data | `/data` (`psi_wifi`, device info) |
| mtd10 | 8.1M | defaults | `/mnt/defaults` (read-only factory defaults for `/data`) |
| mtd11 | 20.1M | rootfs_data | overlay |

* `/rom` is squashfs and 100 % full: `opkg remove` frees nothing (it only adds whiteouts), so unneeded packages are
  disabled, never removed.
* `/overlay` (~16.8 MB, almost empty) holds everything we install.
* u-boot env is readable through `/proc/environment/*`: `mfg_provisioned=1`, `mfg_sn`, `mfg_pwd`, `mfg_psk`
  (factory secrets from the sticker: never print or store them), `mfg_ssid_pfx`, `ethaddr` (base MAC).
* Which A/B slot is active, and whether the overlay is shared by both slots, was never determined.

---

## 2. Boot chains and vendor services

Two init chains run [fact]:
1. **procd / OpenWrt**: `/etc/rc.d/S*`. Order (abridged): S00 sysfixtime → S10 boot, system → S12 log, rpcd →
   S19 dnsmasq, dropbear, firewall → S20 network → S25 fix_lan_addr → S50 cron, uhttpd → S95 done (runs
   `/etc/rc.local`) → S96 led → S98 sysntpd → S99 unum*, onboard, update_leds, …
2. **Broadcom SysV**: `/etc/init.d/boot` calls `bcm_boot_launcher start` → `/etc/rc3.d/S*`: mount-fs, restore-defaults,
   **wdtd** (hardware watchdog, 30 s), hndnvram, wlan drivers, `wifi_md` (S75), `openwrt_wifi_agent` (S91),
   `apibdk_sd` (S93). These are not procd services: `/etc/init.d/X disable` does not affect them.

Do not touch the Broadcom chain (`wifi_md`, `wlssk`, `eapd`, `acsd2`, `wps_pbcd`, `toad`, `ceventd`, `debug_monitor`,
`sys_directory`, `devinfo_md`, `openwrt_wifi_agent`, `bcm_msgd`): closed and interdependent. Killing `wdtd`
reboots the router after 30 s.

Vendor init quirks [fact]:
* `rc.common disable` removes both `S*` and `K*` links; `enable` restores both (rollback without files).
* `onboard stop` runs `killall start_on_board_sta.sh`, which does nothing in BusyBox (the process name is `sh`): kill
  such loops by PID.
* `fix_lan_addr.sh` changes the LAN address to 10.10.11.1 by itself when LAN and WAN subnets clash: disabled.
* dnsmasq starts twice at boot (vendor behavior). Its init runs `udhcpc` on br-lan first to look for a foreign DHCP
  server: `udhcpc: no lease, failing` in the output is normal.
* `firewall restart` prints `tcp_syncookies … Unable to write value`: a vendor sysctl, not a rule error.
* Known harmless boot noise: `dhdpcie_pci_probe: chipmatch failed`, `regulatory.db failed`,
  `archer_dpi_construct … Failed to init log`, `CFG80211-ERROR wl_notify_country_code_change`,
  `RDPA routed_mac table is full` (bug in vendor script `25-routermac`), `voip2-fail-led led not found`.
  The Wi-Fi driver logs `wlX: random key value: <hex>` on (re)association.

---

## 3. The Minim cloud and how it is disabled

The routers were managed by the Minim cloud and the MotoSync app; the cloud is dead. What talked to it [fact]:

| Component | Started by | What it does |
|---|---|---|
| `/usr/bin/unum` (agent) | `S99unum` | telemetry, config and Wi-Fi/LED control; its LED "agent up" flag never appears without the cloud |
| `unum -m support` | `S99unum-support` | remote support SSH tunnel; **adds the Unum key to `authorized_keys` on every start** |
| `unum -m updater` | `S99unum-updater` | firmware updates from `releases.minim.co` |
| `start_on_board_sta.sh` | `S99onboard` | STA `wl1.5` keeps looking for SSID `minim-<mac>` (PSK = serial number) to onboard as a repeater |
| `fix_lan_addr.sh` | `S25fix_lan_addr` | changes the LAN IP to 10.10.11.1 on a subnet clash |
| `upload_crash_to_s3.sh` | `crash-collector` | uploads kernel crash logs to S3 (MAC in the path) |
| `update_leds.sh` | `S99update_leds` | without the cloud: cyan blinking forever |

`unum` has `curl --resolve` addresses compiled in (`api/my/releases/provision.minim.co` → `18.215.222.49`; support
session server `52.7.196.251`), so DNS blocking alone is not enough. `restart_config.sh` and `onboard_root.sh`
(nvram commits, network/Wi-Fi restarts, reboots) are called only by unum. No TR-069/CWMP, MQTT or USP.

What the deploy does (stage 3):
* stop + disable: unum, unum-support, unum-updater, onboard, rep_dhcpc_mon_launcher, fix_lan_addr, crash-collector,
  lxc-auto, ttyd, miniupnpd, odhcpd (IPv6 is off in the kernel), telnet (would start **without a password** if
  `mfg_provisioned` disappeared), update_leds. Nothing is deleted.
* `/etc/firewall.user`: DROP in OUTPUT and FORWARD for both IPs (block marked `motorola-mesh: Minim cloud block`).
* dnsmasq `address=/minim.co/0.0.0.0`; LuCI diagnostics targets → `openwrt.org`.
* The Unum key block (`# start unum keys …` / `# end unum keys …`) is removed from `/etc/dropbear/authorized_keys`
  **after** unum-support is disabled (otherwise it comes back on the next start). A factory reset brings it back.

Kept: `dnsmasq-watchdog` (works around a real dnsmasq hang), `minim_inits` (guest isolation with ebtables), `cron`.

---

## 4. Access: SSH and LuCI, first access to a factory router

The LuCI CGI gateway `/www/cgi-bin/luci` shows only a "use the app" landing page while `mfg_provisioned=1`, except
for a few paths and when `/tmp/enable_admin` contains `1` [fact]. Dropbear listens only on 127.0.0.1 unless
`/tmp/sshd_enable` exists. Both flags live in tmpfs and vanish on reboot.

| Endpoint (needs root login) | Action | Persistence |
|---|---|---|
| `admin/minim/enable_admin` | `echo -n 1 > /tmp/enable_admin` | until reboot |
| `admin/minim/start_sshd` | `touch /tmp/sshd_enable; dropbear restart` | until reboot |
| `admin/minim/unprov` | `fw_setenv mfg_provisioned` | **writes u-boot env in mtd0: never call** |

Also never call `dropbear restart_admin_enable` (`fw_setenv`). `/rpc/auth` and `/rpc/uci` are always reachable and
give full UCI access with the root password.

* **Persistence (stages 1–2):** `/etc/rc.local` (run by S95done) sets both flags and restarts dropbear; it also
  contains a fallback for EEE (section 5).
* **First access without a browser** (`scripts/mh7601-bootstrap.py`): POST `luci_username`/`luci_password` to
  `/cgi-bin/luci/admin/minim/start_sshd` (the gateway lets this path through; the reply is 404 by design) → SSH is
  on, and the `sysauth` cookie is a ubus session: `file.write` (append) adds the SSH key to
  `/etc/dropbear/authorized_keys`. The password (from the sticker) is read with `getpass` and never stored.
* Dropbear accepts **only `ssh-rsa`** keys. After setup `PasswordAuth` is off (key only), firewall
  `defaults.input=DROP`.
* LuCI session ACLs are fixed at login: new rpcd methods need a new login.

---

## 5. Network: interfaces, firewall, PPPoE

* `br-lan` = `eth1` + `wl0` + `wl1` (+ `eth0` in satellite mode, so both ports are bridged and the cable from the
  main router can go into any port). The `br-lan` MAC is the smallest member MAC, so it changes when `eth0` joins the
  bridge: identify a router by `/proc/environment/ethaddr`.
* Hardware acceleration (Broadcom fcache/archer/runner) is active. Traffic counters of wired clients are probably
  bypassed by it [not verified]. `br_netfilter` is not loaded, so the firewall does not filter bridged traffic.
* Firewall (fw3): zones `lan` (accept) and `wan` (input/forward drop, masquerade). We set `defaults.input=DROP`
  because a WAN device that is not yet bound to a zone (`pppoe-wan`, `eth0.N`) would otherwise be open to the
  internet until fw3 reloads on `ifup`.
* **Vendor rule:** `/etc/firewall.user` adds `FORWARD ! -s <LAN network>/24 -i br-lan -j DROP` using the LAN network
  at the moment the firewall starts. `firewall reload` / `reload_config` do not rebuild it, so after a LAN address
  change the new network would have no internet: `firewall restart` is required (done by `mh7601-lan`).
* dnsmasq: pool .10–.254, lease 24 h. Mesh satellites take .2–.9; the router is always `.1` of a /24 (the panel
  relies on this).
* **PPPoE** [fact]: built into the kernel, `pppd 2.4.9`, netifd `ppp.sh`. netifd does not start pppd without carrier
  on `eth0`. VLAN (`ifname eth0.N`) creates an 8021q device, but tagged traffic through the Broadcom accelerator was
  **never tested** with a real ISP.
* **EEE and the ONU** [fact]: `ethtool --set-eee eth0 eee off` on a link that is up reconnects `eth0` (~3 s). Done
  from `rc.local` (+10 s) it dropped the just-established PPPoE session at ~37 s of boot. Now `mh7601-eee` (S19)
  disables EEE before the network starts; `rc.local` only acts if EEE is still on.
* **ISP silence after a power cut** [fact]: after the ONU and the router power up together the ISP sometimes does
  not answer PADI for 13+ minutes; netifd restarts `wan` every ~20 s and toggles `eth0` each time. Unplugging the
  cable for a few minutes helped. `mh7601-wanwatch` does the same: link up but `wan` not up for 180 s → `wan` and
  `eth0` off for 3 min, then one clean attempt; next pauses 6, 12, 15 min. Test with a real power cut of ONU +
  router: PPPoE up on the first attempt in ~34 s.
* Simulating a silent ISP without config changes: `tc qdisc add dev eth0 ingress; tc filter add dev eth0 parent
  ffff: protocol 0x8863 u32 match u32 0 0 action drop` (PPPoE discovery frames), with a rollback timer.
* The first `config.change` of the `network` package after every boot restarts Wi-Fi for ~15 s (section 6).
  Changes via `uci commit` + `/etc/init.d/network reload` (no `config.change` event) do not touch Wi-Fi.
* Port forwarding needs a public IP on WAN; behind ISP CGNAT it cannot work.
* **MAC binding** [fact]: some DHCP ISPs only serve the MAC of the previous router. UCI `network.wan.macaddr` on the
  interface is applied to `eth0` by this firmware (`ip link` shows it; `ethtool -P` gives no permanent address here).
  The Internet page has a field for it; rpcd `status` reports the current port MAC as `wan.mac`. With a TP-Link the
  working value was the sticker MAC + 1.

---

## 6. Wi-Fi stack (Broadcom)

* Driver: Broadcom `wl` 17.10 (NIC mode, `wl.ko`), not mac80211. hostapd/wpa_supplicant are Broadcom-patched builds
  outside opkg; their configs `/tmp/wl{0,1}_hapd.conf` are generated by the stack. No 802.11s mesh point.
* **UCI `wireless` is the source of truth** [fact]: on `config.change` (sent by `reload_config` and by LuCI apply)
  `openwrt_wifi_agent` reads `/etc/config/wireless` and calls `wifi_md`, which writes the TR-181 MDM → nvram and runs
  `nvram restart`. A change survives a reboot. The reverse direction (MDM → UCI) also exists and matters with
  EasyMesh (section 12).
* **Any change of `wireless` restarts both radios (~15 s).** The first `config.change network` after every boot also
  restarts Wi-Fi once (the agent has nothing to compare with yet); later ones do not.
* Wi-Fi state is also kept in the binary MDM file **`/data/psi_wifi`**, rewritten on every boot. Any Wi-Fi restore
  must cover nvram + UCI + PSI + reboot; restoring only nvram and UCI is not enough.
* **Keys longer than 23 characters break** [fact]: the agent truncates `wireless.*.key` to 23 characters when it
  copies MDM → UCI. The radio keeps the full key until the next Wi-Fi change, then gets the truncated one and devices
  with the real password cannot connect. The panel therefore allows 8–23 characters.
* Section mapping: `default_wl0` = wl0 (2.4 GHz), `default_wl1` = wl1 (5 GHz), `guest5` = wl0.1, `guest2` = wl1.1
  (names swapped by the vendor). Encryption values the agent understands: `none`, `psk2`, `psk-mixed`, `sae`,
  `sae-mixed` (WPA2/WPA3 transition, works, verified with phones).
* Hidden network: UCI `wireless.default_wl{0,1}.hidden` → MDM `SSIDAdvertisementEnabled` → nvram `wlX_closed` [fact].
* Channels are picked by `acsd2` and change between boots; neighbor routers end up on different channels.
* Roaming [fact]:
  * **802.11k works**: the driver (not hostapd) answers neighbor reports; our mesh agent keeps
    `wl rrm_nbr_add_nbr …` lists on all radios with all mesh BSS. The lists vanish on every Wi-Fi restart, the agent
    restores them within 30 s.
  * **802.11v steering is unusable**: `wl wnm_bsstrans_req` sends a frame without proper candidate info (clients
    ignore it); `hostapd_cli bss_tm_req` makes Broadcom DCS force-disconnect the client, sometimes all clients of
    the radio. Do not use it.
  * **802.11r cannot be enabled the standard way**: the agent maps UCI `ieee80211r` to nvram `wlX_fbt*`, but the FT
    AKM in hostapd is added only for `psk2ft/saeft` tokens in `wlX_akm`, which the agent never sets (and overwrites
    on every change); `mobility_domain` ends up as `0400`.
* Wi-Fi does not depend on unum [fact]: it keeps working after the cloud services are disabled.

---

## 7. LED

* One RGB LED: `/sys/class/leds/led_red|led_green|led_blue`, brightness 0–255 (driver bug: coming from 0 set 255
  first), kernel triggers `none`, `timer`, … (no `heartbeat`, so no smooth "breathing").
* Our `led-status` daemon (procd, S99) replaces vendor `update_leds`. States by priority: `boot` (until Wi-Fi is up,
  max 120 s) → `wifi_err` (fewer than 2 hostapd or a BSS not up) → `wan_down` (no carrier/IPv4 on `wan`; in AP mode:
  the main router does not answer) → `no_inet` (ping hosts fail twice) → `online`. Check every 5 s, ping every 30 s.
* Colors and modes per state in `/etc/config/led_status` (`config state '<state>'`, `config color '<name>'` with
  standard/dim RGB). `preview <color> <mode> [s]` shows a color for a few seconds. State file
  `/var/run/led_7600.state`; vendor states `led_7600_firmware_update` / `factory_defaults` are left alone.
* `procd_add_reload_trigger` alone did not restart the service on config change (procd reload = same parameters);
  `procd_set_param file /etc/config/led_status` fixed it.

---

## 8. LuCI 22.03 specifics

* **No Lua CBI** in this build: pages are JS views (`/www/luci-static/resources/view/...`) talking to an rpcd exec
  backend (`/usr/libexec/rpcd/<name>`: `list` prints the method signatures, `call <method>` reads JSON on stdin).
  ACLs: `/usr/share/rpcd/acl.d/*.json`; menus: `/usr/share/luci/menu.d/*.json`.
* **Menus** (`dispatcher.lua`): `menu.d` files are merged in alphabetical order, a later file overrides `depends` of
  a node; a node whose `depends` is not satisfied is absent and its URL returns nothing. The result is cached in
  `/tmp/luci-indexcache.*.json` (keyed by file stats, so a UCI-dependent menu needs `rm`) and in the browser
  (`sessionStorage`, `ui.menu.flushCache()`). After changing panel files:
  `rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/*; /etc/init.d/rpcd restart`.
* **Browser cache**: LuCI loads views with `?v=<version from header.htm>`; without changing it the browser keeps old
  views even after Ctrl+Shift+R. Our `header.htm` appends the newest mtime of our view folders to the version.
* **Translations**: `i18n.setlanguage()` loads **all** `/usr/lib/lua/luci/i18n/*.<lang>.lmo` into one catalog (the
  domain does not matter). `admin/translations/<lang>` (no login needed) returns `window.TR = {sfh-hash: text}`;
  `_()` in `cbi.js` is `TR[sfh(trimws(s))] || s`. The LMO format and the SuperFastHash are reproduced by
  `scripts/i18n/mh7601-i18n.py` (verified against the router's `cbi.js` on 3022 samples). The language is one for all
  browsers (`luci.main.lang`); `auto` with no `luci.languages` means English.
* **`E()` flattens children only one level** (`dom.append`): a nested array becomes the text
  `[object HTMLSpanElement],…`. Always `concat` lists or wrap them in one element. (This hid the "Unblock" button
  and broke Overview blocks before it was caught; the render test stub now mirrors this.)
* **form.js API of 22.03**: there is no `section.formvalue(sid, option)` (newer LuCI has it). To read another
  option in `validate`: `this.map.lookupOption('start', sid)[0].formvalue(sid)`. Using the newer API made the
  Settings page hang ("this.section.formvalue is not a function").
* LuCI form removes options of inactive `depends` branches on save (switching WAN proto drops the other proto's
  fields). `form.Flag` with `rmempty=false` writes explicit values.
* `uci.set` records a change even for an unchanged value; for Wi-Fi a needless change means a needless restart, so
  our views compare first.
* Standard apply with rollback: `ui.changes.apply(true)` → ubus `uci apply {rollback, timeout}`; if the browser does
  not confirm in time, settings are restored. Wi-Fi uses apply **without** rollback (a password change from a Wi-Fi
  client could never be confirmed).
* Theme: Bootstrap 22.03 has no CSS variables and no dark variant; `mobile.css` switches by
  `max-device-width ≤ 854px` and hides table headers without `data-title` labels. Our own theme "MH7601" =
  Bootstrap templates + own menu renderer + own phone "cards" + `dark.css` (same selectors prefixed with
  `html[data-mh-theme="dark"]`; an inline script in the header sets the attribute before the stylesheets, so there
  is no white flash). Standard Realtime graphs keep an inline white background.
* PWA: the uhttpd certificate is self-signed (CN=OpenWrt, likely identical across units), so Chrome offers only "Add
  to Home screen" (opens as a tab); service worker / standalone would need a trusted certificate.
* uhttpd CGI (`/www/cgi-bin/*`) runs as root with `REMOTE_ADDR`, `QUERY_STRING`, `CONTENT_LENGTH`. ubus `file.write`
  is limited to ACL paths (`authorized_keys`, `rc.local`, `firewall.user`, …), not `/tmp`.
* Without a session every LuCI page answers 403 with the login form (normal).

---

## 9. Shell and BusyBox pitfalls

* **There is no `nohup`** (neither a binary nor an applet): `nohup sh -c … &` silently does not start. This went
  unnoticed for weeks: the auto-rollback timer of the mode switch never ran (only the boot-time rollback worked).
* `setsid` is missing too. Background jobs that must survive the SSH/HTTP session:
  * a script: `start-stop-daemon -S -b -x /path/to/script -- args` (not `-x /bin/sh`: then ssd sees any busybox
    process as "already running" and starts nothing; for scripts it does not match a running instance, so two
    launches both run);
  * an inline command: `start-stop-daemon -S -b -m -p /var/run/<name>.pid -x /bin/sh -- -c '…'` (the pid file is
    mandatory).
  * `( … ) &` and `nohup … &` die with the session. Emergency scripts belong on flash, not in `/tmp`.
* `iwinfo` without arguments segfaults on the main router with PPPoE (exit 139; on a satellite it works; probably
  the `pppoe-wan` interface [unverified]). Use `iwinfo wl0 info` or `wl -i wl0 isup` / `bss` / `chanspec`.
* No `stat` either: when copying files by hand, take modes from the deploy manifest (`chmod MODE` per file), never
  from `stat -c %a` (it fails, and `cp` to a new file then leaves scripts without the exec bit).
* No `pkill`: kill a timer and its child `sleep` by walking `/proc/[0-9]*/status` for `PPid:` (an orphaned `sleep`
  otherwise lives until the pause ends).
* `pgrep -f` inside `ssh '…'` finds its own command line; `killall name.sh` does not match shell scripts (comm =
  `sh`). Use `pidof` or exact `ps | grep`.
* `uci get` takes one key per call (several keys print the usage text). `uci -c <dir> show <config>` reads a copy.
* `logread -f` returns only **new** lines in this firmware.
* **glibc ignores `/etc/TZ`**: time zones need tzfiles in `/usr/share/zoneinfo/` (we ship Europe + UTC under the names
  LuCI uses; `UTC` must exist or switching back to UTC keeps the old link until reboot).
* No RTC: `sysfixtime` sets the clock from the newest file in `/etc` at boot. Our log is flushed there every 5 min,
  so after a reboot without internet the clock is at most ~5 min behind; files written before NTP sync carry 2022
  dates.
* Copying files to the router: `ssh host 'cat > /path' < file` (no sftp); `tar -C /` can break permissions of parent
  directories. Check scripts with `sh -n` before copying.
* Never print secrets: filter `uci show` for key/password/username, `grep -v wpa_passphrase`.
* In the development environment (WSL): `pkill -f <pattern>` can kill the tool's own shell.

---

## 10. Architecture of this project

Everything is plain files in the overlay plus UCI. The same files go to every router; the role (main router or
satellite) is chosen later in the panel. Repository layout:
* `luci-app/root/` — files at their router paths (panel, services, configs with defaults);
* `luci-app/extra/` — changes to existing vendor files (`rc.local`, our LuCI `header.htm` with the md5 of the factory
  one it replaces, the Minim block for `firewall.user`);
* `luci-app/po/` — translations (`.po`; the compiled `.lmo` lives in `luci-app/root/`);
* `deploy.sh` (runs on a PC) + `scripts/deploy-remote.sh` (runs on the router) + `scripts/mh7601-bootstrap.py`;
* `scripts/i18n/` — translation tool and the offline view render test.

### Components on the router
| Component | Files | What it does |
|---|---|---|
| Persistent access | `/etc/rc.local` | `enable_admin`, `sshd_enable` + dropbear restart, EEE fallback |
| Cloud off | 13 services disabled, `/etc/firewall.user` block, dnsmasq `minim.co` | section 3 |
| LED | `/usr/sbin/led-status.sh`, `/etc/init.d/led-status` (S99), `/etc/config/led_status` | section 7 |
| Panel backend | `/usr/libexec/rpcd/mh7601`, ACL `luci-app-mh7601.json` | ubus object `mh7601` |
| Panel pages | `/www/luci-static/resources/view/mh7601/*.js`, `common.js`, `mh7601.css`, `menu.d/*.json` | Overview, Clients, Mesh, Activity, Internet, Wi-Fi, Settings, Log |
| Theme | `/usr/lib/lua/luci/view/themes/mh7601/`, `/www/luci-static/mh7601/{theme,dark}.css`, `resources/mh7601/menu.js` | own menu ("Advanced" holds the standard LuCI menus), dark mode |
| PWA | `resources/mh7601/{manifest.json,icon-*.png}` | "Add to Home screen" |
| Cache busting | `/usr/lib/lua/luci/view/header.htm` | view version follows our files' mtime |
| Time zones | `/usr/share/zoneinfo/` | glibc needs tzfiles |
| Persistent log | `/usr/sbin/mh7601-log.sh`, init S13/K85, `/etc/mh7601/log/boot-NNNNN.log` | flushed every 5 min and on shutdown; 1 MB / 14 days |
| NTP state | `/etc/hotplug.d/ntp/90-mh7601` | "NTP: time corrected" line, `/var/run/mh7601-ntp` |
| Activity | `/usr/sbin/mh7601-activity.sh`, init S18 | dnsmasq query log + conntrack in RAM, per client (main router only, off by default) |
| Operating mode | `/usr/sbin/mh7601-mode`, init S11 | router ↔ ap with auto-rollback (300 s) and boot rollback |
| LAN address | `/usr/sbin/mh7601-lan` | address change with auto-rollback, moves reservations and port forwards |
| Mesh | `/www/cgi-bin/mh7601-mesh`, `/usr/sbin/mh7601-mesh-agent.sh`, init S99, `/usr/share/mh7601/mesh-hosts.sh` | section 11 |
| WAN watchdog | `/usr/sbin/mh7601-wanwatch.sh` (S99), `/etc/init.d/mh7601-eee` (S19) | section 5 |
| Wireless backhaul (experimental, off) | `/usr/sbin/mh7601-backhaul`, init S12 | section 12 |
| Config | `/etc/config/mh7601` | `main.mode`, `ap_*`, `log.*`, `activity.*`, `ui.advanced`, `ui.theme`, `backhaul.experimental` |

### rpcd methods (`ubus call mh7601 <method>`)
Read: `status`, `clients`, `logs`, `mode_status`, `mode_plan`, `mesh_list`, `mesh_status`, `mesh_log_list`,
`mesh_log`, `zones`, `backhaul_status`, `lan_status`. Write: `activity_clear`, `mode_apply`, `mode_confirm`,
`mode_rollback`, `mesh_approve`, `mesh_forget`, `led_preview`, `mesh_backhaul`, `set_lang`, `set_ui`,
`client_block`, `lan_apply`, `lan_confirm`, `lan_rollback`. Rules that keep the panel working:
* the reply must reach the browser **before** the network changes: mode switch, LAN change and LAN rollback run in
  the background via `start-stop-daemon … later …` / `rollback-later` with a 2 s pause;
* every method returns JSON even on error (`{"error": "…"}`); log lines go to syslog in English;
* status adds CPU jiffies (the page computes % from two polls), SoC temperature (`thermal_zone0`, m°C) and radio
  temperature (`wl phy_tempsense`).

### Safety mechanisms
* **Mode switch** (`mh7601-mode apply ap|router [s]`): backs up configs, applies, starts a detached timer; without
  `confirm` the backup is restored after `s` seconds (default 300); if the router reboots unconfirmed, init S11
  restores the backup **before** the network starts. `plan` is a dry run on a copy of the configs.
* **LAN address** (`mh7601-lan`): only in router mode, only `x.y.z.1` of a private /24, not overlapping WAN, refused
  while satellites are approved/joined (their static addresses are in the old network) or while another change is
  unconfirmed. Backup of network/dhcp/firewall (it contains the PPPoE password, so it is deleted after confirm or
  rollback), remap of `dhcp host` and `redirect dest_ip`, `firewall restart`, auto-rollback timer, boot rollback.
* **Internet block per device** (`client_block`): firewall rule `mhblk_<mac>` (lan → wan REJECT by source MAC),
  applied at once without rollback (the router itself stays reachable); open connections are cut with
  `conntrack -D` by the device's IP and `fcctl flush` (otherwise accelerated flows would live on).
* Deploy: a backup of the pre-deploy state in `/etc/mh7601/deploy-backup/` and `deploy.sh rollback <host>`.

### Deploy flow
`./deploy.sh new [NAME]`: checks tools and the SSH key on the PC, waits up to 5 min for a router on the cable (the
DHCP gateway, default 192.168.1.1), adds it to `~/.ssh/config`, runs the bootstrap (sticker password, up to 3 tries),
checks the model (`deploy-remote.sh device`) and the firmware version against `TESTED_FW` in
`deploy-remote.sh` (untested: an extra question, then `install --force`), asks, then `install`. `install` copies the payload (built from
`luci-app/` with a manifest and `sh -n` checks) to `/tmp/mh7601-deploy`, runs `deploy-remote.sh install`, then checks
SSH and the panel. It is idempotent: user configs (`etc/config/*`) are installed only if absent. Full output goes to
`logs/`; on screen only steps, warnings and errors. Optional `deploy.local` (not in git): `PROTECT="router1 …"`
refuses `new` and asks before `install` on routers with your settings.

`mh7601-install.py` (Windows/macOS/Linux) repeats `new` without bash, tar or curl: Python stdlib + the system OpenSSH
client. Bootstrap = `bootstrap()` imported from `scripts/mh7601-bootstrap.py`; the payload is built with `tarfile`
(same files and manifest as `build_payload`, byte-identical; modes by the same path rule, not from the disk, because
Windows has no exec bits; CRLF → LF for text files in case of a Windows checkout, plus `.gitattributes`), streamed
into `ssh … tar xf -`; then the same `install.sh device` / `fw-tested` / `install`. SSH options are passed explicitly
(`HostKeyAlias=NAME`, `+ssh-rsa`, `PubkeyAcceptedKeyTypes` because Windows 10 ships OpenSSH 8.1); ssh never gets the
console as stdin (it would eat the answers). Why not everything over HTTPS `/ubus`: the root session's ACLs
(`/usr/share/rpcd/acl.d`) allow `file.exec` only for a fixed list (ping, `firewall restart`, sysupgrade…), and
`file.write` only for a few paths. The LuCI login page answers HTTP 403 (with the form): both installers accept 200/403.

`mh7601-install.exe`: `.github/workflows/windows-exe.yml` (windows-latest, Python 3.12, PyInstaller pinned) packs the
script with `luci-app/root`, `luci-app/extra`, `deploy-remote.sh`, the bootstrap, CHANGELOG and a `VERSION` file (the
tag) into one exe; frozen, the payload is read from `sys._MEIPASS`, `logs/` and `deploy.local` live next to the exe.
The bootstrap is loaded from a file, so its imports (`json`, `http.cookiejar`, `urllib.parse`) are repeated in the
installer, otherwise PyInstaller leaves them out (caught by `--self-test`, which the workflow runs on the built exe).
On `release: published` the exe and its SHA-256 are attached to the release; manual runs keep an artifact. Unsigned:
SmartScreen asks once ("More info" → "Run anyway").

---

## 11. Ethernet mesh protocol

* Every router runs the agent. In router mode, if WAN got a DHCP address, the gateway is private and
  `GET /cgi-bin/mh7601-mesh?op=ping` answers `{"mh7601":"main"}`, it sends `op=hello` every 10 s with a random
  32-hex token created once (`/etc/mh7601/mesh-token`, trust on first use) and its base MAC as the ID.
* The candidate appears on the main router's Mesh page. **Add** = the main router assigns an address (.2–.9) and a
  name (`MH7601-APn`); the next hello returns the settings (address, gateway, Wi-Fi), the satellite runs
  `mh7601-mode apply ap 300` and confirms by itself once the main router answers at the new address (`joined`).
* In AP mode: hello every 30 s with a POST body (`status` + `clients` of the satellite). The main router keeps it in
  `/tmp/mh7601-mesh/<id>.json` and replies with Wi-Fi (SSID, key, encryption, hidden, `wifi_rev`), LED and time zone
  (`sync_rev`; a satellite can opt out with `led_status.main.sync=0`), its DHCP table (client names; plus pseudo
  leases for the mesh routers themselves, which have static addresses) and the mesh BSS list for 802.11k.
* The main router fetches a satellite's log on request (`op=log_list|log`, only from the main router's address with
  the pair token) into RAM (`/tmp/mh7601-satlog/`, 10 min).
* The CGI accepts only clients from the main router's LAN /24, validates every parameter against a strict pattern,
  hands Wi-Fi secrets only to an approved satellite with the right token. State: `/etc/mh7601/mesh/<mac>` (written
  only when it changes), last contact in `/tmp`.
* **Forget** removes the satellite from the list; it stays an access point with its last settings. To return a
  satellite to router mode: unplug it, open its own panel, Settings → return to main router mode (confirm within
  5 min).
* AP-mode addresses default to `.2` / `.1` of the current LAN network (no hard-coded network).

---

## 12. Wireless backhaul research (Broadcom EasyMesh)

**Result:** a satellite can work over Wi-Fi without a cable (stable for 30 min, survives a power cycle, ~200 Mbit/s
measured with a phone next to the satellite). The code ships **disabled**; the author kept the ethernet backhaul.
Treat it as an experiment: every attempt costs several minutes without Wi-Fi and two reboots on failure.

### How Minim did it [fact, from the vendor scripts]
Minim's mesh is the local Broadcom stack (WBD + IEEE 1905, EasyMesh R2); the cloud only handed out credentials:
* root: `multiap_mode=3` (controller + agent), `map_bss_names="fh bh"`, `fh` = the user's SSID, `bh` = hidden 5 GHz
  backhaul (`<prefix><mac>_bh`, PSK `<factory psk>_bh`), `nvram commit` + `nvram restart`;
* satellite: STA `wl1.5` joined a temporary `minim-<mac>` network, got the config from the cloud, set
  `multiap_mode=2`, rebooted as a repeater; `wbd_slave` then brought up the backhaul. On a satellite `wl1` becomes the
  backhaul station (bSTA), home 5 GHz moves to `wl1.1`.

Our variant: the satellite first joins by cable as usual, then "Backhaul: Wi-Fi" in the Mesh page makes the main
router pass the backhaul SSID/PSK through our mesh agent; WPS is replaced by writing the same nvram keys
(`<if>_ssid`, `<if>_wpa_psk`, `<if>_akm`, `<if>_crypto`, `map_onboarded`) that `libshared.so` writes after WPS.

### What we learned (errors E1–E21, all fixed or worked around)
| # | Problem | Cause | Fix |
|---|---|---|---|
| E1, E14 | The home SSID got the backhaul SSID/password; later the satellite's first UCI section got its new backhaul BSS | `openwrt_wifi_agent` (MDM → UCI, positional) writes the state of a **BSS that was not up before EasyMesh** into the first section `default_wl0` | bring up `wl1.1` (main: UCI `guest2`) and `wl1.2` (satellite: UCI `bhsat`) as the hidden backhaul network the standard way **before** enabling EasyMesh (`prebh`) |
| E2, E9 | Our sync copied the broken UCI to satellites | with EasyMesh the stack, not UCI, owns Wi-Fi | no Wi-Fi sync while the main router is not verified healthy; an EasyMesh satellite never syncs Wi-Fi or runs `reload_config` |
| E3, E4, E13 | Restoring nvram + UCI did not restore Wi-Fi; the stack changed ~87 nvram keys | state also lives in PSI (`/data/psi_wifi`), written asynchronously after `nvram commit` | `restore` = all nvram keys from the snapshot + PSI (wait until the file is stable for 6 s, verify the copy) + UCI + reboot, re-check after boot, second pass if needed |
| E5, E6 | Delayed restore never ran; restore script vanished | `nohup … &` died with SSH; script was in `/tmp` | `start-stop-daemon -b -m -p`; tools on flash |
| E7, E10 | Breakage went unnoticed; no "after" state to analyze | no watchdog on the main router | watchdog after `apply main` (10 checks in 3 min, restore on failure), `snapshot` before every restore |
| E8 | Fallback to cable could not detect the cable | in Wi-Fi mode `eth0` is down and outside the bridge | keep `eth0` up without an address |
| E15 | Satellite AP died after our `reload_config` | our agent synced Wi-Fi on an EasyMesh satellite | see E2 |
| E16 | Endless retry loop | the choice stayed `wifi` after the satellite rolled back | satellite writes `bh-failed`, reports `bhfail=1`, the main router resets the choice to cable |
| E18 | SAE auth failed for the backhaul | keys > 23 characters are truncated in UCI (section 6) | backhaul password 20 characters |
| E19 | Satellite UCI got `disabled`/`hidden` on the home network although the radio was right | `wbd_slave` temporarily blocks fronthaul and hides the backhaul at start; the agent copies these flags into UCI | `heal`: when only those flags differ from the expectation and the radio is right, put them back in UCI (`uci commit`, no `reload_config`) |
| E19b | Restore left 2.4 GHz disabled | UCI was copied before PSI settled; `nvram commit` restarts Wi-Fi and the agent rewrote UCI | copy UCI after PSI with `cmp` verification, `bh-restore-dirty` marker stops Wi-Fi sync |
| E20 | Backhaul shown as `none` | `wl -i wl1 ap` = 1 even in STA mode when VIFs exist | detect STA by `wl1_mode=sta` + BSSID |
| E21 | `plan` was not read-only | regenerated an invalid password file | `plan` never writes |

Other facts: the 5 GHz profile is assigned by the order of `map_bss_names` (first → wl1, second → wl1.1); the
satellite follows the root's channel; after the controller config `wbd_slave` creates `wl1.2` (the satellite's own
backhaul BSS) and restarts Wi-Fi at t≈55 s after boot; the stack enables 802.11r and `wps_pushbutton` on the home
network; changing Wi-Fi from the panel while EasyMesh is active is untested and disabled (Wi-Fi page is view-only).
One 5 GHz radio carries both backhaul and clients, so throughput through a Wi-Fi satellite is roughly halved
[estimate, not measured against cable].

### Trying it (experimental)
User steps: user guide, "Wireless mesh (experimental)". Under the hood:
1. Satellite joined by cable, both routers healthy (`mh7601-backhaul status`, `diff` = 0). `apply` takes the
   "before" snapshot itself (`ensure_backup`, only from role off); extra `snapshot` before is cheap.
2. Mesh page → "Allow connecting satellites without a cable" = rpcd `set_ui {"backhaul": true}` =
   `mh7601.backhaul.experimental=1` (the section does not exist by default). Then "Backhaul: Wi-Fi" per satellite
   (`mesh_backhaul`; refused while `wireless.guest2` is enabled: EasyMesh takes wl1.1).
3. Expect: main router Wi-Fi drops twice for ~20 s, watchdog ~3 min; satellite reconfigures and reboots, confirms
   after 120 s of stable checks (~10 min in total). On failure each side restores itself (5–7 min, two reboots).
4. Back to cable: plug the cable in **first**, then "Backhaul: cable" (allowed even with the flag off). Unticking the
   option = `set_ui {"backhaul": false}`: refused while any satellite has `backhaul=wifi`; on an EasyMesh controller
   (`multiap_mode=3`) it starts `mh7601-backhaul restore manual` in the background (5–7 min without internet, restore
   after EasyMesh normally takes two passes). By hand: `mh7601-backhaul restore manual`.
5. Not verified end to end from the panel: the toggle and its rpcd paths were checked with render-test only; the
   switch itself (steps 3–4) was verified in stage 7 with the same backend.

---

## 13. Tooling and test practice

* **Offline view rendering** (`scripts/i18n/render-test.js` + `render-data.js`): renders a view in node with stubs
  of `E`, `form`, `uci`, `ui`, `rpc`, `poll`, using `_()`/`format` from the router's own `cbi.js`, and prints the
  visible text, options, `cfgvalue`/`validate` results on samples and dialogs. Scenarios use made-up data. The stubs
  mirror the router's API (no `section.formvalue`, one-level `E()` flattening). Run every scenario in en and uk and
  grep the output for `NESTED-ARRAY`, `undefined`, `[object`. `cbi.js` must be copied from a router.
  `node render-test.js <cbi.js> <view.js> <common.js> <tr.json|-> <lang> <scenario>`.
* **Translations** (`scripts/i18n/mh7601-i18n.py`): `extract` (from views, `resources/mh7601/*.js`, menu titles) →
  `fill uk <tsv>` → `compile` → `check` (all translated, placeholders match, `.lmo` up to date). The `.lmo` is
  committed. `selftest <cbi.js>` compares the hash with the router's.
* **Deploy report:** `./deploy.sh check <host>` compares the payload with the router file by file and prints the
  state of services, access and security (changes nothing).
* Practices that paid off: describe a change, get approval, keep `.orig` copies, change, verify, **reboot test**,
  write notes, commit. Network/SSH/firewall changes only with an automatic rollback. Before risky Wi-Fi work take a
  snapshot of nvram + UCI + `/data/psi_wifi` on the router and on the PC. Test risky changes on a spare router.
  Background waits on the PC: poll with timeouts, parse fields per router, expect both routers to look unreachable
  while the one your laptop is cabled to reboots.
* Debug data: the kernel ring buffer of `logread` wraps in ~10 min; use `/etc/mh7601/log/boot-NNNNN.log`.

---

## 14. History of stages

| Stage | What | Result |
|---|---|---|
| 0 | Read-only analysis, full flash backup | done |
| 1–2 | Persistent SSH and LuCI (`rc.local`), EEE off | done |
| 3 | Minim cloud disabled, IP/DNS block, Unum key removed | done |
| 4 | LED shows the real state | done |
| 5 | Panel: Overview, Internet (DHCP/PPPoE/static/VLAN), Wi-Fi, System; SSH key-only; firewall input DROP | done |
| 5B | Resources, Clients, persistent Log, Activity | done |
| 6 | Access point mode with auto-rollback | done (the runtime rollback timer only works since stage 10, see section 9) |
| 8 | `deploy.sh` (`new`, `check`, `install`, `wifi`, `rollback`) | done |
| B | Mesh from the main router's panel: add, Wi-Fi/LED/time zone sync, satellite clients and logs | done |
| R | Roaming: 802.11k works; 802.11r and 802.11v steering not possible with this stack | closed |
| 9 | Phone layout, PWA shortcut (standalone impossible with the self-signed certificate) | done |
| 7 | Wireless backhaul with Broadcom EasyMesh | works, shipped disabled |
| W | PPPoE after power cuts: EEE before network, PPPoE watchdog | done |
| 10.1 | English (default) + Ukrainian panel, English service logs | done |
| 10.2 | Own menu as the main one, standard LuCI menus under "Advanced", own theme | done |
| 10.2c | Reserved addresses, DNS, port forwarding, per-device internet block, hidden network, LAN address + DHCP pool | done |
| 10.3 | Overview+: CPU/memory/flash bars, temperature, clients and access points | done |
| 10.4 | Dark theme (automatic / light / dark) | done |
| 10.5 | Clean public repository: English code comments and messages, docs, export script, GPL-2.0 | this export |

---

## 15. Known limitations, open questions, risks

Not verified / open:
* Tagged VLAN WAN through the Broadcom accelerator with a real ISP.
* Wired clients' traffic counters with hardware acceleration.
* Which A/B slot is active and whether the overlay is shared.
* Reset button: the hold time for a factory reset was not measured on these units (the guides say ~10 s).
* A satellite that boots before the main router after a power cut (logic says it recovers within a minute; not
  tested).
* Wireless backhaul with more than one satellite, and changing Wi-Fi while EasyMesh is active.

Limitations:
* Port forwarding needs a public WAN IP (not CGNAT).
* Roaming is client-driven (802.11k only).
* One panel language for all browsers (LuCI 22.03).
* Satellites keep their own root password (from their sticker); it is not synchronized.
* The first panel save of network settings after a reboot restarts Wi-Fi for ~15 s.

Risks (and mitigations):
| Risk | Mitigation |
|---|---|
| u-boot env / flash writes (`fw_setenv`, `unprov`, `restart_admin_enable`, `sysupgrade`) can brick the router | never used by this project |
| Hardware watchdog reboots in 30 s if `wdtd` stops | Broadcom rc3.d chain is not touched |
| A factory reset (`factory_reset.sh`, long press of reset) wipes the overlay and brings back the Unum key | re-run `./deploy.sh new` |
| `/rpc/uci` and `/rpc/auth` are always reachable with the root password | change the root password; SSH key-only |
| Vendor `header.htm` is replaced (cache busting) | deploy checks the factory md5 first; rollback restores `.orig` |
| `hostapd_cli bss_tm_req` makes DCS disconnect clients | not used |
