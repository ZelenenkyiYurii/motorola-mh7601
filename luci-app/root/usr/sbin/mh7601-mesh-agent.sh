#!/bin/sh
# mh7601-mesh-agent.sh: ethernet mesh satellite agent (stage B). Runs on each of our routers.
#   router mode: if WAN got a DHCP address and the gateway = our main router (op=ping), registers as a candidate
#                 (op=hello every 10 s); after "Add" in the main router's panel it receives the settings, writes them and
#                 switches: mh7601-mode apply ap (auto-rollback 300 s);
#   ap mode:     hello to the main router (network.lan.gateway) every 30 s (10 s until the mode is confirmed), with the state
#                 and the satellite's Wi-Fi clients in the POST body;
#                 confirms the mode when the main router is reachable at the new address; syncs Wi-Fi (wifi_rev).
#   backhaul (stage 7): the satellite reports bh=eth|wifi; the main router (only when healthy, bh_state=ok) may request
#                 backhaul=wifi|eth (button in Mesh): the agent calls mh7601-backhaul apply sat (reboot, auto-rollback)
#                 or restore; after the reboot it confirms (confirm checks Wi-Fi). Main router: mh7601-backhaul tick.
#                 While the lab runs (/tmp/mh7601-bh-lab) or the main router is not healthy, Wi-Fi is not synced.
#                 EasyMesh satellite (multiap_mode=2): Wi-Fi comes from the controller, the agent does not sync Wi-Fi, does not touch
#                 neighbor lists and does not run reload_config (test #2 phase B, E15: our reload_config stopped the satellite's hostapd).
#                 If the satellite rolled back from Wi-Fi by itself (/etc/mh7601/bh-failed), it reports bhfail=1 and does not retry
#                 until the main router resets the choice to cable (E16: retry loop).
# Satellite token: /etc/mh7601/mesh-token (created once). Secrets are never written to the log.

TOKF=/etc/mh7601/mesh-token
LOGT=mh7601-mesh
CURL="curl -sk --max-time 8"

log() { logger -t $LOGT "$*"; }

mkdir -p /etc/mh7601
if ! grep -qE '^[0-9a-f]{32}$' $TOKF 2>/dev/null; then
	head -c 16 /dev/urandom | hexdump -e '16/1 "%02x"' > $TOKF
	chmod 600 $TOKF
fi
TOKEN=$(cat $TOKF)
# stable identifier: base MAC from the u-boot env (the br-lan MAC changes when eth0 is added to the bridge in ap mode)
MAC=$(tr -d '\n' < /proc/environment/ethaddr 2>/dev/null | tr A-F a-f)
echo "$MAC" | grep -qE '^([0-9a-f]{2}:){5}[0-9a-f]{2}$' || MAC=$(cat /sys/class/net/eth1/address)
SERIAL=$(tr -cd 'A-Za-z0-9' < /proc/environment/mfg_sn 2>/dev/null | cut -c1-32)

# UCI Wi-Fi section for clients: 2.4 = default_wl0; 5 GHz = default_wl1, and with Wi-Fi backhaul (wl1 = station) guest2 (wl1.1)
fh_sec() {
	if [ "$1" = 1 ] && [ "$(uci -q get wireless.default_wl1.mode)" = sta ]; then echo guest2; else echo default_wl$1; fi
}

wifi_rev() {
	local i s
	for i in 0 1; do
		s=$(fh_sec $i)
		uci -q get wireless.$s.ssid; uci -q get wireless.$s.key; uci -q get wireless.$s.encryption
		[ "$(uci -q get wireless.$s.hidden)" = 1 ] && echo hidden	# as in the main router's CGI
	done | md5sum | cut -d' ' -f1
}

clients() {
	local n=0 i
	for i in wl0 wl1; do n=$((n + $(wl -i $i assoclist 2>/dev/null | grep -c assoclist))); done
	echo $n
}

hello() {	# $1 main router address, $2 mode; in ap mode the POST body has the satellite's state and Wi-Fi clients (for the main router's panel)
	local VER url body=/tmp/mh7601-mesh-report.json
	local bh bhr
	VER=$(cut -d' ' -f1 /etc/mh7601/deployed 2>/dev/null | tr -cd 'A-Za-z0-9.-')
	set -- "$1" "$2" $(/usr/sbin/mh7601-backhaul bh 2>/dev/null)
	bh=$3; bhr=$(echo "$4" | grep -E '^-?[0-9]{1,3}$')
	url="https://$1/cgi-bin/mh7601-mesh?op=hello&mac=$MAC&token=$TOKEN&serial=$SERIAL&host=$(uci -q get system.@system[0].hostname | tr -cd 'A-Za-z0-9-')&ver=${VER:-0}&mode=$2&clients=$(clients)&rev=$(wifi_rev)&bh=${bh:-none}&bhrssi=$bhr&bhfail=$([ -f /etc/mh7601/bh-failed ] && echo 1 || echo 0)"
	if [ "$2" = ap ]; then
		{ printf '{"status":'; ubus call mh7601 status 2>/dev/null || printf '{}'
		  printf ',"clients":'; ubus call mh7601 clients 2>/dev/null || printf '{}'; printf '}'; } > $body
		$CURL -H 'Content-Type: application/json' --data-binary @$body "$url"
	else
		$CURL "$url"
	fi
}

jf() { echo "$1" | jsonfilter -q -e "$2"; }

# write Wi-Fi from the main router's reply; 0 = something changed
apply_wifi() {
	local r="$1" i v sec changed=1
	for i in 0 1; do
		for v in ssid key enc; do
			val=$(jf "$r" "@.config.$v$i")
			[ -n "$val" ] || continue
			opt=$v; [ $v = enc ] && opt=encryption
			sec=$(fh_sec $i)
			[ "$(uci -q get wireless.$sec.$opt)" = "$val" ] && continue
			uci set "wireless.$sec.$opt=$val"; changed=0
		done
		# hidden network (an older main router does not send hidden$i: then leave it alone)
		val=$(jf "$r" "@.config.hidden$i")
		sec=$(fh_sec $i)
		case "$val" in
			1) [ "$(uci -q get wireless.$sec.hidden)" = 1 ] || { uci set "wireless.$sec.hidden=1"; changed=0; } ;;
			0) [ -z "$(uci -q get wireless.$sec.hidden)" ] || { uci -q delete "wireless.$sec.hidden"; changed=0; } ;;
		esac
	done
	[ $changed = 0 ] && uci commit wireless
	return $changed
}

# LED (if led_status.main.sync != 0) and time zone from the main router; 0 = something applied
apply_sync() {
	local r="$1" txt rev led st z tz sec l
	txt=$(jf "$r" '@.config.sync'); rev=$(jf "$r" '@.config.sync_rev')
	[ -n "$txt" ] && [ -n "$rev" ] || return 1
	led=$(uci -q get led_status.main.sync); [ "$led" = 0 ] || led=1
	[ "$rev-$led" = "$(cat /etc/mh7601/sync-rev 2>/dev/null)" ] && return 1
	# expected lines only
	if echo "$txt" | grep -v -E "^led_status\.(main\.brightness='[a-z]+'|[a-z_]+=(state|color)|[a-z_]+\.(color|mode)='[a-z]+'|[a-z_]+\.(standard|dim)='[0-9 ]+')$|^system\.zonename='[A-Za-z0-9/_ +-]*'$|^system\.timezone='[A-Za-z0-9,./<>+-]*'$" | grep -q .; then
		log "unexpected sync settings from the main router, skipped"; return 1
	fi
	if [ $led = 1 ]; then
		for sec in $(uci -q show led_status | sed -n "s/^led_status\.\([a-z_]*\)=\(state\|color\)$/\1/p"); do uci delete led_status.$sec; done
		echo "$txt" | grep '^led_status\.' | sed 's/^/set /' | uci batch
		uci commit led_status
	fi
	z=$(echo "$txt" | sed -n "s/^system\.zonename='\(.*\)'$/\1/p"); tz=$(echo "$txt" | sed -n "s/^system\.timezone='\(.*\)'$/\1/p")
	if [ -n "$tz" ] && [ "$(uci -q get system.@system[0].timezone)" != "$tz" ]; then
		uci set system.@system[0].zonename="$z"; uci set system.@system[0].timezone="$tz"; uci commit system
	fi
	echo "$rev-$led" > /etc/mh7601/sync-rev
	log "synchronized with the main router: $([ $led = 1 ] && echo 'LED, ')time zone"
	return 0
}

# --- 802.11k: neighbor lists (stage R1) ---
# mesh BSS: lines "bssid channel chanspec_hex"; on the main router = own + satellites (fresh reports), the main router passes it to satellites
BSSF=/tmp/mh7601-bss.list

local_bss() {
	local i cs
	for i in wl0 wl1; do
		[ "$(wl -i $i bss 2>/dev/null)" = up ] || continue
		cs=$(wl -i $i chanspec 2>/dev/null)
		echo "$(wl -i $i cur_etheraddr | awk '{print tolower($2)}') ${cs%%[/ ]*} $(echo "$cs" | sed -n 's/.*(\(0x[0-9a-f]*\)).*/\1/p')"
	done
}

mesh_bss_main() {	# main router: own BSS + satellites' BSS from reports newer than 120 s
	local f now seen n i
	now=$(date +%s)
	{
		local_bss
		for f in /tmp/mh7601-mesh/*.json; do
			[ -f "$f" ] && [ -f "/etc/mh7601/mesh/$(basename "$f" .json)" ] || continue
			seen=$(jsonfilter -i "$f" -e '@.seen'); [ $((now - ${seen:-0})) -lt 120 ] || continue
			n=$(jsonfilter -i "$f" -e '@.data.status.radios[*].bssid' | wc -l)
			i=0
			while [ $i -lt $n ]; do
				echo "$(jsonfilter -i "$f" -e "@.data.status.radios[$i].bssid") $(jsonfilter -i "$f" -e "@.data.status.radios[$i].chanspec" | sed 's|[/ ].*||') $(jsonfilter -i "$f" -e "@.data.status.radios[$i].chanspec_hex")"
				i=$((i + 1))
			done
		done
	} | grep -E '^([0-9a-f]{2}:){5}[0-9a-f]{2} [0-9]+ ' | sort -u
}

opclass() {	# channel -> operating class (20 MHz)
	if [ "$1" -le 14 ]; then echo 81; elif [ "$1" -le 48 ]; then echo 115; elif [ "$1" -le 64 ]; then echo 118
	elif [ "$1" -le 144 ]; then echo 121; else echo 125; fi
}

# bring the wl0/wl1 neighbor lists in line with the mesh BSS (all except the radio's own BSS)
apply_nbrs() {
	local list="$1" i own cur b ch hex info phy pref ssid changed=0
	ssid=$(uci -q get wireless.default_wl0.ssid)
	for i in wl0 wl1; do
		[ "$(wl -i $i bss 2>/dev/null)" = up ] || continue
		own=$(wl -i $i cur_etheraddr | awk '{print tolower($2)}')
		cur=$(wl -i $i rrm_nbr_list 2>/dev/null | sed -n 's/.*bssid \([0-9A-Fa-f:]*\) .*/\1/p' | tr A-F a-f)
		for b in $cur; do
			echo "$list" | grep -q "^$b " && [ "$b" != "$own" ] && continue
			wl -i $i rrm_nbr_del_nbr "$b" >/dev/null 2>&1; changed=1
		done
		echo "$list" | while read b ch hex; do
			[ -n "$b" ] && [ "$b" != "$own" ] || continue
			echo "$cur" | grep -qx "$b" && continue
			if [ "$ch" -le 14 ]; then info=0x088f; phy=7; pref=100; else info=0x188f; phy=9; pref=200; fi
			wl -i $i rrm_nbr_add_nbr "$b" $info $(opclass $ch) $ch $phy "$ssid" ${hex:-0} $pref >/dev/null 2>&1
			echo added
		done | grep -q added && changed=1
	done
	[ $changed = 1 ] && log "802.11k: neighbor list updated ($(echo "$list" | grep -c .) BSS in mesh)"
	return 0
}

# main router: BSS list for satellites (served by the CGI) and its own neighbor lists
main_main() {
	/usr/sbin/mh7601-backhaul tick >/dev/null 2>&1	# EasyMesh: Wi-Fi stays as expected, otherwise restore
	ls /etc/mh7601/mesh/* >/dev/null 2>&1 || return 0
	grep -lq '^state=joined' /etc/mh7601/mesh/* 2>/dev/null || return 0
	mesh_bss_main > $BSSF.new && mv $BSSF.new $BSSF
	apply_nbrs "$(cat $BSSF)"
}

main_router() {
	local gw r st
	[ "$(uci -q get network.wan.proto)" = dhcp ] || return 1
	gw=$(ifstatus wan 2>/dev/null | jsonfilter -q -e '@.route[@.target="0.0.0.0"].nexthop')
	[ -n "$gw" ] || return 1
	case "$gw" in 10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*) ;; *) return 1 ;; esac
	[ "$(jf "$($CURL "https://$gw/cgi-bin/mh7601-mesh?op=ping")" '@.mh7601')" = main ] || return 1
	r=$(hello "$gw" router); st=$(jf "$r" '@.state')
	[ "$st" = "$LAST" ] || { log "main $gw: state $st"; LAST=$st; }
	[ "$st" = approved ] || [ "$st" = joined ] || return 0
	ip=$(jf "$r" '@.config.ap_ipaddr'); gwl=$(jf "$r" '@.config.ap_gateway')
	echo "$ip" | grep -qE '^([0-9]{1,3}\.){3}[0-9]{1,3}$' && [ -n "$gwl" ] || { log "invalid settings from the main router"; return 0; }
	log "approved by the main router: address $ip, gateway $gwl; switching to access point mode"
	uci set mh7601.main.ap_ipaddr="$ip"
	uci set mh7601.main.ap_gateway="$gwl"
	uci set mh7601.main.ap_netmask="$(jf "$r" '@.config.ap_netmask')"
	n=$(jf "$r" '@.config.ap_hostname'); [ -n "$n" ] && uci set mh7601.main.ap_hostname="$n"
	uci set mh7601.main.ap_uplink_wan='1'
	uci commit mh7601
	apply_wifi "$r"
	/usr/sbin/mh7601-mode apply ap 300 >/dev/null 2>&1
	return 0
}

# main router's backhaul request (stage 7): wifi -> apply sat (reboot), eth -> restore (reboot; the cable must be plugged in)
backhaul() {
	local want mm s p
	want=$(jf "$1" '@.config.backhaul')
	mm=$(nvram get multiap_mode 2>/dev/null)
	# after its own rollback: wait until the main router resets the choice (it sees bhfail=1); cable: retrying is allowed again
	if [ -f /etc/mh7601/bh-failed ]; then
		if [ "$want" = eth ]; then
			rm -f /etc/mh7601/bh-failed; log "main router reset the backhaul choice to cable: Wi-Fi backhaul can be enabled again"
		elif [ "$want" = wifi ]; then
			[ "$BHFAILLOG" = 1 ] || log "Wi-Fi backhaul already failed ($(cat /etc/mh7601/bh-failed)): not retrying until cable is selected on the main router"
			BHFAILLOG=1
			return 0
		fi
	fi
	if [ "$want" = wifi ] && [ "${mm:-0}" = 0 ] && [ "$(jf "$1" '@.config.bh_state')" = ok ] && [ ! -f /etc/mh7601/bh-pending ] && [ "$BHERR" != 1 ]; then
		s=$(jf "$1" '@.config.bh_ssid'); p=$(jf "$1" '@.config.bh_psk')
		echo "$s" | grep -qE '^MH7601-BH-[0-9a-f]{4}$' && echo "$p" | grep -qE '^[A-Za-z0-9]{20,23}$' ||	# ≤ 23: E18
			{ [ "$BHERR" = 1 ] || log "main router requests Wi-Fi backhaul, but without valid credentials"; BHERR=1; return 0; }
		log "main router requests Wi-Fi backhaul ($s): switching"
		BH_SSID=$s BH_PSK=$p /usr/sbin/mh7601-backhaul apply sat 420 >/dev/null 2>&1 || { log "switching to Wi-Fi backhaul failed"; BHERR=1; }
		return 1
	fi
	if [ "$want" = eth ] && [ "$mm" = 2 ] && [ -s /etc/mh7601/bh-backup/nvram.txt ]; then
		log "main router requests cable backhaul: restoring settings (reboot)"
		/usr/sbin/mh7601-backhaul restore requested >/dev/null 2>&1
		return 1
	fi
	return 0
}

# Wi-Fi backhaul safety net (after confirmation): main router unreachable for 10 min and a cable in WAN -> back to cable
# (in Wi-Fi mode eth0 is outside the bridge and down: keep it up without an address to see carrier)
bh_heal() {
	local now
	[ "$(nvram get multiap_mode 2>/dev/null)" = 2 ] && [ -s /etc/mh7601/bh-backup/nvram.txt ] && [ ! -f /etc/mh7601/bh-pending ] || return 0
	ip link set eth0 up 2>/dev/null
	now=$(cut -d. -f1 /proc/uptime)
	[ -n "$BHFAIL" ] || BHFAIL=$now
	[ $((now - BHFAIL)) -ge 600 ] && [ "$(cat /sys/class/net/eth0/carrier 2>/dev/null)" = 1 ] || return 0
	log "Wi-Fi backhaul: main router unreachable for $((now - BHFAIL)) s, WAN cable present: returning to cable"
	/usr/sbin/mh7601-backhaul restore no-main >/dev/null 2>&1
}

# EasyMesh lab on this router (mh7601-backhaul lab), it is the controller itself in ap mode, or after restore a state check
# is still running (bh-restore-check: a sync in this window would lock in a dirty UCI, test #2 V1): leave Wi-Fi alone
# bh-restore-dirty: restore did not give a clean state, a sync with reload_config would hand the dirty UCI to the radio (E19b)
bh_lab() { [ -f /tmp/mh7601-bh-lab ] || [ -f /etc/mh7601/bh-restore-check ] || [ -f /etc/mh7601/bh-restore-dirty ] ||
	[ "$(nvram get multiap_mode 2>/dev/null)" = 3 ]; }

main_ap() {
	local gw r st
	gw=$(uci -q get network.lan.gateway)
	[ -n "$gw" ] || return 1
	r=$(hello "$gw" ap); st=$(jf "$r" '@.state')
	[ "$st" = "$LAST" ] || { log "main $gw: state ${st:-no reply}"; LAST=$st; }
	if [ "$st" != joined ] && [ "$st" != approved ]; then
		bh_heal
		return 1
	fi
	BHFAIL=
	# client names and IPs for the satellite's panel (the main router does DHCP)
	jf "$r" '@.config.leases' > /tmp/mh7601-mesh-leases.new && mv /tmp/mh7601-mesh-leases.new /tmp/mh7601-mesh-leases
	if [ -f /etc/mh7601/mode-pending ]; then
		/usr/sbin/mh7601-mode confirm >/dev/null 2>&1 && log "access point mode confirmed (main router reachable)"
	fi
	# switch confirmation: main router reachable + satellite Wi-Fi = expected (confirm itself restores after 6 failures)
	[ -f /etc/mh7601/bh-pending ] && { /usr/sbin/mh7601-backhaul confirm >/dev/null 2>&1 || return 0; }
	bh_lab && return 0
	backhaul "$r" || return 0
	# EasyMesh satellite: Wi-Fi is configured by the controller (1905), here only LED/time zone without reload_config (E15)
	if [ "$(nvram get multiap_mode 2>/dev/null)" = 2 ]; then
		/usr/sbin/mh7601-backhaul heal >/dev/null 2>&1	# UCI flags after restarts by the stack (E19)
		apply_sync "$r" && /etc/init.d/system reload >/dev/null 2>&1
		return 0
	fi
	local need=1 bst
	# Wi-Fi from the main router only when it is healthy (bh_state: off|ok; starting = the EasyMesh watchdog is still checking)
	# and the name is not the backhaul network (test #1, E1/E9)
	bst=$(jf "$r" '@.config.bh_state')
	if [ "$bst" = starting ] || jf "$r" '@.config.ssid0' | grep -q '^MH7601-BH-' || jf "$r" '@.config.ssid1' | grep -q '^MH7601-BH-'; then
		[ "$WIFIHOLD" = 1 ] || log "Wi-Fi sync with the main router postponed (main router EasyMesh not verified yet)"
		WIFIHOLD=1
	elif [ "$(jf "$r" '@.config.wifi_rev')" != "$(wifi_rev)" ] && apply_wifi "$r"; then
		log "Wi-Fi synchronized with the main router"; need=0; WIFIHOLD=
	else
		WIFIHOLD=
	fi
	apply_sync "$r" && need=0
	# 802.11k: mesh BSS from the main router
	l=$(jf "$r" '@.config.bss' | grep -E '^([0-9a-f]{2}:){5}[0-9a-f]{2} [0-9]+( 0x[0-9a-f]+)?$')
	[ -n "$l" ] && apply_nbrs "$l"
	[ $need = 0 ] && reload_config
	return 0
}

LAST=""
while :; do
	case "$(uci -q get mh7601.main.mode)" in
		ap) main_ap; [ -f /etc/mh7601/mode-pending ] || [ -f /etc/mh7601/bh-pending ] && sleep 10 || sleep 30 ;;
		*) main_main; main_router && sleep 10 || sleep 30 ;;
	esac
done
