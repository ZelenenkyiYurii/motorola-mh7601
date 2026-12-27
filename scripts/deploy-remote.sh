#!/bin/sh
# deploy-remote.sh: runs ON THE ROUTER (BusyBox sh) from /tmp/mh7601-deploy (payload from deploy.sh).
#   sh install.sh check                      report, changes nothing
#   sh install.sh install [options]          install stages 1–6 (idempotent)
#       --lan-ip A.B.C.D    change the LAN address (with a 180 s rollback timer, confirmed by deploy.sh)
#       --activity on|off   client activity accounting (default off)
#       --keep-password     do not disable SSH password login
#       --force             skip the model/version check
#   sh install.sh lan-ok                     confirm the new LAN address (called by deploy.sh)
#   sh install.sh wifi                       apply /tmp/mh7601-wifi.batch (SSID/password/security from deploy.sh)
#   sh install.sh rollback                   restore the state before the first deploy (backup /etc/mh7601/deploy-backup)
#
# Project rules: no writes to /dev/mtd*, fw_setenv, sysupgrade, nvram erase. Only overlay files + UCI + init.

P=$(cd "$(dirname "$0")" && pwd)
BK=/etc/mh7601/deploy-backup
LOGT=mh7601-deploy

say() { echo "  $*"; }
step() { echo "== $*"; logger -t $LOGT "$*"; }
warn() { echo "  ! $*"; logger -t $LOGT "WARN: $*"; }
die() { echo "ERROR: $*" >&2; logger -t $LOGT "ERROR: $*"; exit 1; }

# Minim and unneeded services (stages 3, 3b, 4): stop + disable, nothing is deleted
DISABLE="unum-updater unum unum-support onboard rep_dhcpc_mon_launcher fix_lan_addr crash-collector lxc-auto ttyd miniupnpd odhcpd telnet update_leds"
# our services
OURS="led-status mh7601-log mh7601-activity mh7601-mode mh7601-mesh mh7601-backhaul mh7601-eee mh7601-wanwatch"
# Minim cloud block marker in /etc/firewall.user: old (Ukrainian, routers before 10.5) or new
FWMARK="motorola-mesh: (блок хмари|Minim cloud block)"

# ---------- checks ----------
TESTED_FW="2.0.1.390"	# vendor firmware versions this add-on was tested on (space-separated)
fw_tested() { . /etc/openwrt_release; case " $TESTED_FW " in *" $DISTRIB_RELEASE "*) return 0 ;; esac; return 1; }

check_device() {
	local model target rel
	model=$(cat /proc/environment/mfg_hw_model 2>/dev/null)
	. /etc/openwrt_release
	target=$DISTRIB_TARGET; rel=$DISTRIB_RELEASE
	say "model: ${model:-?}, target: $target, firmware: $rel, kernel: $(uname -r)"
	[ "$model" = MH7601 ] && [ "$target" = brcmbca/bcm947622 ] && return 0
	return 1
}

free_kb() { df -k /overlay | awk 'NR==2 {print $4}'; }

# ---------- report ----------
cmd_check() {
	local m p st same=0 diff=0 miss=0 s
	step "Device"
	check_device || warn "this is not an MH7601 brcmbca/bcm947622: install will refuse without --force"
	fw_tested || warn "firmware not tested (tested: $TESTED_FW): install will refuse without --force"
	say "free in overlay: $(free_kb) KB; LAN: $(uci -q get network.lan.ipaddr); hostname: $(uci -q get system.@system[0].hostname)"
	[ -f /etc/mh7601/deployed ] && say "already installed: $(cat /etc/mh7601/deployed)" || say "our deploy has not been installed yet"
	[ -d $BK ] && say "first deploy backup: present ($BK)"

	step "Files (payload <-> router)"
	while read m p; do
		if [ ! -f "/$p" ]; then miss=$((miss + 1)); [ $miss -le 15 ] && say "missing:   /$p"
		elif cmp -s "$P/files/$p" "/$p"; then same=$((same + 1))
		else diff=$((diff + 1)); say "differs:   /$p"; fi
	done < $P/manifest
	[ $miss -gt 15 ] && say "… $((miss - 15)) more missing"
	say "same: $same, differ: $diff, missing: $miss"

	step "Services"
	for s in $DISABLE; do
		[ -x /etc/init.d/$s ] || continue
		/etc/init.d/$s enabled && say "enabled (will be disabled): $s"
	done
	for s in $OURS; do
		if [ -x /etc/init.d/$s ]; then /etc/init.d/$s enabled && st=enabled || st=disabled; else st=absent; fi
		say "$s: $st"
	done

	step "Access and security"
	grep -q "start unum keys" /etc/dropbear/authorized_keys 2>/dev/null && say "authorized_keys has the Unum key (will be removed)"
	grep -qF "$(cut -d' ' -f2 $P/pubkey)" /etc/dropbear/authorized_keys 2>/dev/null && say "your key: present" || say "your key: missing (will be added)"
	say "dropbear PasswordAuth: $(uci -q get dropbear.@dropbear[0].PasswordAuth), listening: $(netstat -ltn 2>/dev/null | awk '$4 ~ /:22$/ {print $4}' | tr '\n' ' ')"
	say "firewall input: $(uci -q get firewall.@defaults[0].input); Minim block in firewall.user: $(grep -cE "$FWMARK" /etc/firewall.user)"
	say "dnsmasq minim.co: $(uci -q get dhcp.@dnsmasq[0].address | grep -c minim)"
	say "rc.local: $(grep -c sshd_enable /etc/rc.local) sshd_enable lines; LuCI header: $(grep -c motorola-mesh /usr/lib/lua/luci/view/header.htm) (1 = ours)"
	say "time zone: $(uci -q get system.@system[0].zonename || echo UTC), log_size: $(uci -q get system.@system[0].log_size)"
	say "panel language: $(uci -q get luci.main.lang) (en/uk; auto = will be en)"
	say "panel theme: $(uci -q get luci.main.mediaurlbase)"
	[ "$(uci -q get mh7601.ui.advanced)" = 1 ] && say "standard LuCI menus: shown" || say "standard LuCI menus: hidden (Settings → Standard LuCI menus)"
	say "Wi-Fi: SSID 2.4 = $(uci -q get wireless.default_wl0.ssid), 5 = $(uci -q get wireless.default_wl1.ssid), security $(uci -q get wireless.default_wl0.encryption)"
}

# ---------- backup (first time only: the state "before our deploy") ----------
backup_once() {
	local m p
	[ -d $BK ] && { say "backup already exists ($BK), not overwriting"; return; }
	mkdir -p $BK/files
	cp -a /etc/config $BK/config
	for p in etc/rc.local etc/firewall.user etc/dropbear/authorized_keys usr/lib/lua/luci/view/header.htm; do
		[ -f /$p ] && { mkdir -p "$BK/files/$(dirname "$p")"; cp -p /$p $BK/files/$p; }
	done
	: > $BK/new-files
	while read m p; do
		if [ -f "/$p" ]; then mkdir -p "$BK/files/$(dirname "$p")"; cp -p "/$p" "$BK/files/$p"
		else echo "$p" >> $BK/new-files; fi
	done < $P/manifest
	ls /etc/rc.d > $BK/rc.d.list
	[ -d /usr/share/zoneinfo ] || echo "usr/share/zoneinfo" >> $BK/new-dirs
	say "backup: $BK ($(du -sk $BK | cut -f1) KB)"
}

# ---------- installing files ----------
put_file() {	# $1 mode, $2 path (without /), --if-absent
	local m="$1" p="$2"
	[ "$3" = --if-absent ] && [ -f "/$p" ] && return 0
	cmp -s "$P/files/$p" "/$p" 2>/dev/null && { chmod "$m" "/$p"; return 0; }
	[ -d "/$(dirname "$p")" ] || mkdir -p "/$(dirname "$p")"	# only missing dirs; existing ones keep their permissions
	cp "$P/files/$p" "/$p.mh7601-new" && mv "/$p.mh7601-new" "/$p" && chmod "$m" "/$p"
}

install_files() {
	local m p n=0
	while read m p; do
		case "$p" in
			etc/config/*) put_file "$m" "$p" --if-absent ;;	# user configs are not overwritten
			*) put_file "$m" "$p" ;;
		esac
		n=$((n + 1))
	done < $P/manifest
	say "files: $n"
}

# ---------- steps ----------
step_access() {
	local key
	step "Stages 1–2: persistent SSH/LuCI, your key, no Unum key"
	touch /etc/dropbear/authorized_keys; chmod 600 /etc/dropbear/authorized_keys
	key=$(cut -d' ' -f2 $P/pubkey)
	grep -qF "$key" /etc/dropbear/authorized_keys || { cat $P/pubkey >> /etc/dropbear/authorized_keys; say "key added"; }
	if grep -q "start unum keys" /etc/dropbear/authorized_keys; then
		sed -i '/^# start unum keys/,/^# end unum keys/d' /etc/dropbear/authorized_keys
		say "Unum key removed"
	fi
	echo -n 1 > /tmp/enable_admin
	touch /tmp/sshd_enable
}

stop_onboard_loop() {
	# onboard stop runs killall start_on_board_sta.sh, which does not work in BusyBox (comm = sh): kill by PID
	local pid
	for pid in $(ps w | awk '/[s]tart_on_board_sta/ {print $1}'); do kill $pid 2>/dev/null; done
	for pid in $(ps w | awk '/[w]pa_supplicant/ && /wl1\.5/ {print $1}'); do kill $pid 2>/dev/null; done
}

step_services() {
	local s
	step "Stage 3: Minim and unneeded services: stop + disable"
	for s in $DISABLE; do
		[ -x /etc/init.d/$s ] || continue
		/etc/init.d/$s enabled || { /etc/init.d/$s stop >/dev/null 2>&1; continue; }
		/etc/init.d/$s stop >/dev/null 2>&1
		/etc/init.d/$s disable
		say "disabled: $s"
	done
	stop_onboard_loop
}

step_cloud_block() {
	step "Stage 3.2: Minim cloud block (firewall.user, DNS), LuCI diagnostics"
	if ! grep -qE "$FWMARK" /etc/firewall.user; then
		cat $P/firewall.user.block >> /etc/firewall.user
		say "firewall.user: block added"
	fi
	uci -q get dhcp.@dnsmasq[0].address | grep -q "/minim.co/" || uci add_list dhcp.@dnsmasq[0].address='/minim.co/0.0.0.0'
	if uci -q get luci.diag >/dev/null; then
		uci set luci.diag.dns='openwrt.org'; uci set luci.diag.ping='openwrt.org'; uci set luci.diag.route='openwrt.org'
	fi
	uci set firewall.@defaults[0].input='DROP'	# stage 5.1: safety net in case pppoe-wan does not get into the wan zone
	uci commit dhcp; uci commit luci; uci commit firewall
}

step_rclocal() {
	if ! cmp -s $P/files.extra/rc.local /etc/rc.local; then
		[ -f /etc/rc.local.orig ] || cp -p /etc/rc.local /etc/rc.local.orig
		cp $P/files.extra/rc.local /etc/rc.local
		say "rc.local installed (persistent sshd_enable, enable_admin, EEE off)"
	fi
}

step_luci_header() {
	# LuCI resource version + mtime of MH7601 pages: the browser picks up new views by itself after a panel update
	local f=/usr/lib/lua/luci/view/header.htm
	cmp -s $P/files.extra/header.htm $f && return 0
	# factory one or our previous one (then .orig = factory)
	if [ "$(md5sum < $f | cut -c1-32)" = "$(cat $P/header.orig.md5)" ] || \
	   { [ -f $f.orig ] && [ "$(md5sum < $f.orig | cut -c1-32)" = "$(cat $P/header.orig.md5)" ]; }; then
		[ -f $f.orig ] || cp -p $f $f.orig
		cp $P/files.extra/header.htm $f
		rm -rf /tmp/luci-templatecache
		say "LuCI header: resource version follows the panel"
	else
		warn "header.htm is not the factory one (different md5), not changing it"
	fi
}

step_system() {
	step "Stage 5: time zone, log buffer"
	local z
	z=$(uci -q get system.@system[0].zonename)
	if [ -z "$z" ] || [ "$z" = UTC ]; then
		uci set system.@system[0].zonename='Europe/Kiev'
		uci set system.@system[0].timezone='EET-2EEST,M3.5.0/3,M10.5.0/4'
		say "time zone: Kyiv"
	fi
	[ "$(uci -q get system.@system[0].log_size || echo 0)" -ge 256 ] 2>/dev/null || uci set system.@system[0].log_size='256'
	uci commit system
	# panel language (stage 10.1): English by default, the user's choice (en/uk) is not overwritten
	uci -q set luci.languages=internal
	uci -q set luci.languages.en='English'
	uci -q set luci.languages.uk='Українська'
	case "$(uci -q get luci.main.lang)" in en|uk) ;; *) uci -q set luci.main.lang='en'; say "panel language: English" ;; esac
	# "MH7601" theme (Bootstrap + menu with "Advanced"); rollback: uci set luci.main.mediaurlbase=/luci-static/bootstrap
	uci -q set luci.themes.MH7601='/luci-static/mh7601'
	case "$(uci -q get luci.main.mediaurlbase)" in ''|/luci-static/bootstrap)
		uci -q set luci.main.mediaurlbase='/luci-static/mh7601'; rm -rf /tmp/luci-templatecache; say "panel theme: MH7601" ;; esac
	uci commit luci
	# AP-mode parameters that may be missing from an old mh7601 config
	# (ap_ipaddr / ap_gateway are not set: default .2 / .1 of the LAN network, see mh7601-mode). Versions before 10.5 wrote
	# 192.168.77.2/.1 regardless of the network: remove them if LAN is not in that network (otherwise AP mode loses access)
	local lan; lan=$(uci -q get network.lan.ipaddr)
	if [ "$(uci -q get mh7601.main.ap_ipaddr)" = 192.168.77.2 ] && [ "$(uci -q get mh7601.main.ap_gateway)" = 192.168.77.1 ] && \
	   [ "${lan%.*}" != 192.168.77 ] && [ "$(uci -q get mh7601.main.mode)" != ap ]; then
		uci -q delete mh7601.main.ap_ipaddr; uci -q delete mh7601.main.ap_gateway
		say "AP mode addresses: default (.2 / .1 of network ${lan%.*}) instead of 192.168.77.x"
	fi
	local kv
	for kv in "ap_netmask 255.255.255.0" "ap_uplink_wan 1" "ap_hostname MH7601-AP"; do
		set -- $kv; uci -q get mh7601.main.$1 >/dev/null || uci set mh7601.main.$1="$2"
	done
	uci commit mh7601
}

step_ours() {
	local s
	step "Stages 4–6: LED, log, activity, mode"
	[ -n "$ACTIVITY" ] && { uci set mh7601.activity.enabled="$([ "$ACTIVITY" = on ] && echo 1 || echo 0)"; uci commit mh7601; }
	for s in $OURS; do /etc/init.d/$s enable; done
	/etc/init.d/led-status restart
	/etc/init.d/mh7601-log restart
	/etc/init.d/mh7601-activity restart
	/etc/init.d/mh7601-mesh restart
	/etc/init.d/mh7601-wanwatch restart	# new script version (TERM mid-pause brings wan back by itself)
	rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/*
	/etc/init.d/rpcd restart
	say "LED: $(cat /var/run/led_7600.state 2>/dev/null), activity: $(uci -q get mh7601.activity.enabled)"
}

step_wifi() {
	local f=/tmp/mh7601-wifi.batch
	[ -f $f ] || return 0
	step "Wi-Fi: SSID/password/security from the main router"
	# expected lines only (protection against command substitution)
	if grep -v -E "^set wireless\.default_wl[01]\.(ssid|key|encryption)='[^']*'$" $f | grep -q .; then
		rm -f $f; warn "unexpected Wi-Fi settings content, skipped"; return 0
	fi
	uci batch < $f && uci commit wireless
	rm -f $f
	say "SSID: $(uci -q get wireless.default_wl0.ssid) / $(uci -q get wireless.default_wl1.ssid), security: $(uci -q get wireless.default_wl0.encryption) (applied with a Wi-Fi restart ~15 s)"
}

step_lan() {
	# only at the very end of install and in the background: the address change cuts the SSH session, and install must finish completely
	[ -n "$LAN_IP" ] || return 0
	local cur; cur=$(uci -q get network.lan.ipaddr)
	[ "$cur" = "$LAN_IP" ] && { say "LAN address is already $LAN_IP"; return 0; }
	# mh7601-lan: the same checks as in the panel (x.y.z.1, private network, no satellites), moves reserved addresses
	# and port forwards, the network restarts after 2 s, rollback by timer (start-stop-daemon; the firmware has no nohup)
	local why; why=$(/usr/sbin/mh7601-lan check "$LAN_IP") || { warn "LAN address not changed: $why"; return 0; }
	step "LAN address: $cur -> $LAN_IP in 2 s (rollback in 180 s unless deploy.sh confirms)"
	/usr/sbin/mh7601-lan apply "$LAN_IP" 180 >/dev/null || { warn "mh7601-lan apply failed"; return 0; }
	LAN_CHANGED=1
}

step_dropbear() {
	[ "$KEEP_PW" = 1 ] && { say "SSH password login stays (--keep-password)"; return 0; }
	grep -qF "$(cut -d' ' -f2 $P/pubkey)" /etc/dropbear/authorized_keys || { warn "no key, not disabling the password"; return 0; }
	if [ "$(uci -q get dropbear.@dropbear[0].PasswordAuth)" != off ]; then
		[ -f /etc/config/dropbear.orig ] || cp -p /etc/config/dropbear /etc/config/dropbear.orig
		uci set dropbear.@dropbear[0].PasswordAuth='off'; uci set dropbear.@dropbear[0].RootPasswordAuth='off'; uci commit dropbear
		say "SSH: key only (with a dropbear restart)"
	fi
}

cmd_install() {
	check_device || { [ "$FORCE" = 1 ] || die "not an MH7601 brcmbca/bcm947622 (or --force)"; }
	fw_tested || { [ "$FORCE" = 1 ] || die "firmware $DISTRIB_RELEASE was not tested (tested: $TESTED_FW); to try anyway: --force"; }
	[ "$(free_kb)" -gt 2048 ] || die "not enough space in overlay: $(free_kb) KB"
	step "Backup of the state before deploy"
	backup_once
	step "Files (panel, services, LED, zoneinfo)"
	install_files
	step_access
	step_rclocal
	step_luci_header
	step_services
	step_cloud_block
	step_system
	step_wifi
	step_dropbear
	step_ours
	step "Applying: reload_config, firewall, dropbear, EEE"
	( sleep 10; ethtool --set-eee eth0 eee off ) >/dev/null 2>&1 &
	reload_config
	/etc/init.d/firewall restart >/dev/null 2>&1
	/etc/init.d/dropbear restart
	mkdir -p /etc/mh7601
	echo "$(cat $P/version) $(date '+%Y-%m-%d %H:%M')" > /etc/mh7601/deployed
	step "Done: $(cat /etc/mh7601/deployed)"
	step_lan
	return 0
}

cmd_rollback() {
	local p s
	[ -d $BK ] || die "no backup $BK"
	step "Rollback to the state before the first deploy"
	for s in $OURS; do [ -x /etc/init.d/$s ] && { /etc/init.d/$s stop >/dev/null 2>&1; /etc/init.d/$s disable; }; done
	/etc/init.d/mh7601-activity stop >/dev/null 2>&1; rm -f /tmp/dnsmasq.d/mh7601-activity.conf
	while read p; do [ -n "$p" ] && rm -f "/$p"; done < $BK/new-files
	[ -f $BK/new-dirs ] && grep -q zoneinfo $BK/new-dirs && rm -rf /usr/share/zoneinfo
	( cd $BK/files && find . -type f ) | while read p; do p=${p#./}; cp -p "$BK/files/$p" "/$p"; done
	rm -rf /etc/config.mh7601-rollback; mv /etc/config /etc/config.mh7601-rollback && cp -a $BK/config /etc/config
	# services: enable those that were enabled before deploy
	for s in $DISABLE; do
		[ -x /etc/init.d/$s ] || continue
		grep -q "^S[0-9]*$s\$" $BK/rc.d.list && /etc/init.d/$s enable
	done
	rm -f /etc/mh7601/deployed
	say "configs before the rollback: /etc/config.mh7601-rollback; the backup stays in $BK"
	say "REBOOT the router (reboot) so that all services start as before deploy."
	say "Note: after the reboot SSH will again listen only on 127.0.0.1 (as from the factory), access via LuCI admin/minim/start_sshd."
}

# ---------- arguments ----------
ACT="$1"; shift
LAN_IP=""; ACTIVITY=""; KEEP_PW=0; FORCE=0; LAN_CHANGED=0
while [ $# -gt 0 ]; do
	case "$1" in
		--lan-ip) LAN_IP="$2"; shift ;;
		--activity) ACTIVITY="$2"; shift ;;
		--keep-password) KEEP_PW=1 ;;
		--force) FORCE=1 ;;
		*) die "unknown option: $1" ;;
	esac
	shift
done
[ -z "$LAN_IP" ] || echo "$LAN_IP" | grep -qE '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || die "--lan-ip: not IPv4"
case "$ACTIVITY" in ''|on|off) ;; *) die "--activity on|off" ;; esac

case "$ACT" in
	check) cmd_check ;;
	device) d=$(check_device) && echo "${d#  }" || { echo "${d#  }"; exit 1; } ;;	# one line for deploy.sh new
	fw-tested) fw_tested ;;	# exit code only, for deploy.sh new
	install) cmd_install ;;
	lan-ok) /usr/sbin/mh7601-lan confirm >/dev/null && echo ok ;;
	wifi) [ -f /tmp/mh7601-wifi.batch ] || die "no Wi-Fi settings"; step_wifi; reload_config ;;
	rollback) cmd_rollback ;;
	*) sed -n '2,13p' "$0"; exit 1 ;;
esac
