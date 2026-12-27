# MH7601 user guide

For a Motorola MH7601 running this standalone firmware (no Minim cloud, no MotoSync app). Installation:
[deploy.md](deploy.md). Українською: [../uk/user-guide.md](../uk/user-guide.md).

## Opening the panel
1. Connect to the router by cable (LAN port) or Wi-Fi.
2. Open **https://192.168.1.1** (the factory address; use your own if you changed it in Settings). The browser warns
   about the certificate: it is self-signed, which is normal for a router ("Advanced" → "Proceed").
3. Log in as `root` with the administrator password (from the sticker under the router unless you changed it in
   **Settings → Administrator password**).
4. Menu: **Overview, Clients, Mesh, Activity, Internet, Wi-Fi, Settings, Log**. The standard OpenWrt/LuCI pages are
   hidden; Settings → "Standard LuCI menus" shows them under **Advanced** (for experienced users: change Wi-Fi,
   Internet and the operating mode only on the MH7601 pages).
5. Language (English / Українська) and appearance (automatic / light / dark): **Settings**.

On a phone the tables turn into cards. Android/Chrome: menu ⋮ → **Add to Home screen** adds an MH7601 icon (it opens
as a browser tab, because the router's certificate is self-signed).

## Overview
Router (model, uptime, temperature), internet connection (state, address, traffic and speed), Wi-Fi radios,
resources (CPU, memory, flash, connections), clients (Wi-Fi/cable, top devices by traffic) and, with satellites, the
state of every access point. Updates while the tab is visible.

## Internet
1. Plug the provider's cable into the **WAN** port.
2. **Internet** → connection type from your contract:
   * **DHCP (automatic)**: nothing to enter;
   * **PPPoE**: login and password (service name is usually empty);
   * **Static IP address**: address, netmask, gateway, DNS.
3. DNS: by default the provider's; uncheck "Provider DNS" to set your own (e.g. 1.1.1.1, 8.8.8.8, 9.9.9.9). Devices
   keep using the router as their DNS.
4. VLAN ID and MTU only if the provider requires them (VLAN is not tested on this hardware).
   **MAC address**: if the internet worked with your previous router but not with this one, the provider has probably
   bound the connection to the old router's MAC. Enter the old router's **WAN** MAC (shown in its panel; often the MAC
   on its sticker + 1 in the last digit, e.g. `…:80` → `…:81`) and disconnect the old router. Empty = own address.
5. **Save & Apply.** If the page does not answer for ~90 s after applying, the old settings come back by themselves.

The first save of this page after every reboot restarts Wi-Fi for about 15 seconds (firmware behavior); the cable
connection is not interrupted.

**Port forwarding** (main router only): name, protocol, external port (or range), device, port on the device. It
works only if your connection has a public IP address; behind the provider's CGNAT it cannot work.

**After a power cut (PPPoE).** Sometimes the provider does not answer for several minutes after the ONU and the
router power up together (the LED blinks amber). The router handles it: if there is no internet within 3 minutes it
turns the WAN port off for 3 minutes (as if the cable were unplugged) and tries again; next pauses are longer (6, 12,
15 min). In the **Log** these are `mh7601-wanwatch` lines.

## Wi-Fi
* One network name and password (8–23 characters: the firmware truncates longer ones) for 2.4 and 5 GHz; a
  separate 5 GHz name if you really need it.
* Turn each band on or off; security **WPA2** (all devices) or **WPA2/WPA3**; the channel is automatic.
* **Hidden network**: the name is not broadcast. Devices must enter the name and password by hand; connected devices
  stay connected. It adds no real security, and some old devices and TVs handle hidden networks badly.

After "Save & Apply" Wi-Fi restarts for ~15 s. **There is no automatic rollback here**: check the name and password
first. If something goes wrong, connect by **cable** and fix it. Satellites take the new settings within a minute.

## Clients
All devices on the network, including those connected to satellites (column "access point"). For Wi-Fi: signal
(≥ −55 dBm excellent, to −67 good, to −75 fair, below weak), rate, connected time, traffic. For cable devices only IP
and activity are known.

* **Reserve** (main router only): always give a device the same IP address. Reserved addresses are listed below the
  table; saving uses the standard apply with automatic rollback.
* **Block** cuts the device off from the internet at once (it stays on the local network; open connections are
  dropped). **Unblock** lifts it. The **Blocked devices** list shows all blocked devices, including those not
  connected now.

## Mesh: a second router (satellite)
A satellite extends the same Wi-Fi to another part of the home; addresses and internet come from the main router.
1. Install this firmware on the new router once (`mh7601-install.py` or `./deploy.sh new`, see
   [deploy.md](deploy.md)).
2. Cable: **LAN port of the main router → WAN port of the new one**. Within ~1 min the main router's **Mesh** page
   shows it as found, waiting for "Add".
3. **Add as access point**: within ~1 min the state is "Working" and its LED behaves like the main router's. Wi-Fi
   name, password, security, LED colors and time zone are copied automatically and follow later changes.
4. The satellite's LAN port is free for a wired device.
5. **Forget** removes it from the list (it stays an access point with its last settings).
6. The "panel" link opens the satellite's own panel (its own password, from its sticker).

To make a satellite a main router again: disconnect it from the main router, open its panel, **Settings →
Operating mode → Return to main router mode**, confirm within 5 minutes.

**Roaming:** phones and laptops decide themselves when to move to another router or band. The routers tell them about
all mesh access points (802.11k), so moving is quick (~0.3–1 s), but forced steering is not possible with this
Wi-Fi driver.

## Wireless mesh (experimental)
A satellite can also connect to the main router over Wi-Fi, without a cable. It uses the Broadcom EasyMesh stack of
the vendor firmware. **It is an experiment:** it worked with one satellite (30 min stable, survived a power cut), but
every switch costs several minutes without Wi-Fi, and a failure is rolled back automatically with one or two reboots.
If a stable connection matters more than the missing cable, keep the cable.

Before you start: the satellite is already added by cable and its state is "Working"; plan ~15 minutes when
nobody needs the internet.
1. Main router → **Mesh** → section **Wi-Fi backhaul (experimental)** → tick **Allow connecting satellites without a
   cable** and confirm. Nothing changes yet; a **Backhaul: Wi-Fi** button appears next to each satellite.
2. Press **Backhaul: Wi-Fi** next to the satellite, read the warning and confirm. The main router's Wi-Fi drops twice
   for ~20 s, then it checks itself for ~3 min. The satellite then reboots and connects over Wi-Fi. ~10 minutes in
   total; the **Backhaul** column then shows Wi-Fi.
3. Now unplug the cable and move the satellite. Its own panel (**Mesh** page) shows the Wi-Fi signal to the main
   router: put it where the signal is good, usually not more than one or two walls away.

While it is on:
* the **Wi-Fi** page is view-only (to change the name or password, return to cable first);
* the 5 GHz guest network is unavailable (the backhaul takes it);
* the satellite is slower than with a cable: one 5 GHz radio carries both the backhaul and the clients;
* not tested: more than one satellite over Wi-Fi.

If something goes wrong: each router restores its previous settings by itself (5–7 minutes, one or two reboots); a
satellite that loses the main router returns to cable, so plug the cable back in. As a last resort, a factory reset
(reset button) removes everything; then run the installer again.

**Back to cable:** first plug the cable in (LAN of the main router → WAN of the satellite), then **Backhaul: cable**:
the satellite reboots. To switch EasyMesh off on the main router as well, untick **Allow connecting satellites without
a cable**: the main router restores its Wi-Fi settings from before EasyMesh and reboots (~5–7 minutes without Wi-Fi
and internet).

## Activity
Which domains each device asks for and which IP addresses it connects to (last 24 h, kept only in the router's
memory, gone after a reboot). Devices with encrypted DNS (Chrome "Secure DNS", Android "Private DNS") are not visible
in the domain list, only in the IP list. You can turn it off or clear the data on the same page. Off by default.

## Settings
* **LED**: brightness and a color and mode for every state; "Show for 5 s" previews without saving. A satellite can
  follow the main router's LED or use its own.
* **Time**: time zone (Kyiv by default), NTP servers, "Take the time from this device" (there is no clock battery; with
  internet the time is set automatically).
* **Operating mode**: main router or access point (satellite). A switch has an automatic rollback: confirm it within
  5 minutes. Normally the Mesh page switches a satellite for you; use this only to return a satellite to router mode.
* **Local network (LAN)** (main router only): the router address (always `.1`, e.g. 192.168.50.1) with automatic
  rollback: open the new address and press **Confirm** within 5 minutes. Reserved addresses and port forwards move
  to the new network. Not possible while satellites are added (forget them first, add them again afterwards).
  DHCP: first address, number of addresses, lease time.
* **Language**, **Appearance** (automatic / light / dark), **Standard LuCI menus**, **Administrator password**
  (also the panel login; SSH uses keys only), **Reboot** (internet and Wi-Fi are gone for ~2 min).

## LED
| State | Default | What to do |
|---|---|---|
| Booting | white, blinking | wait up to 2 minutes |
| Internet OK | white | nothing |
| WAN up, no internet | amber | provider problem or wrong settings (DNS) |
| No WAN connection | amber, blinking | check the cable; for PPPoE the login/password |
| Wi-Fi error | red | wait a minute; if it stays, reboot the router |

On a satellite "WAN" means the connection to the main router.

## Log
The router log is kept across reboots (each boot separately). To send it for diagnostics: choose a boot (the current
one, or the previous if the problem happened before a reboot), "last lines" or a time range, **Show**, then **Copy**.
The PPPoE login and password are always hidden; MACs and external IPs are hidden with a checkbox. After a reboot
without internet the clock may lag until the line "NTP: time corrected" appears.

## If something goes wrong
* **No access over Wi-Fi:** connect a cable to the LAN port and open the panel.
* **Forgot the Wi-Fi password:** panel (by cable) → Wi-Fi → the "eye" icon next to the password.
* **No access at all:** power the router off for 10 seconds. **Do not hold the reset button long**: that is a
  factory reset, the panel and your settings disappear and the firmware has to be installed again.
