#!/bin/sh
# PPPoE watchdog (router mode only, wan proto pppoe).
# Problem (seen on a main router with PPPoE): after the ONU and the router are powered on together the ISP does not answer PADI
# (Timeout waiting for PADO) for 13+ min. Meanwhile the router restarts wan every ~20 s, and netifd toggles eth0 each time.
# After 4 min without the cable the very first request went through. The watchdog does the same by itself: if the link is up but wan
# does not come up within AFTER s, wan and eth0 are turned off for PAUSE s, then one clean attempt. Each next pause is twice as long, up to MAXP.
# UCI (optional): mh7601.wanwatch.enabled (1), .after (180), .pause (180), .maxpause (900)

TAG=mh7601-wanwatch
STATE=/var/run/mh7601-wanwatch
log() { logger -t $TAG "$*"; }
cfg() { local v; v=$(uci -q get mh7601.wanwatch.$1); case "$v" in ''|*[!0-9]*) echo $2 ;; *) echo $v ;; esac; }
now() { cut -d. -f1 /proc/uptime; }

ENABLED=$(cfg enabled 1); AFTER=$(cfg after 180); PAUSE=$(cfg pause 180); MAXP=$(cfg maxpause 900)
[ "$ENABLED" = 1 ] || { log "disabled (mh7601.wanwatch.enabled=0)"; echo off > $STATE; while :; do sleep 86400; done; }
[ $AFTER -ge 60 ] || AFTER=60; [ $PAUSE -ge 30 ] || PAUSE=30; [ $MAXP -ge $PAUSE ] || MAXP=$PAUSE

PAUSING=0
restore() {	# after a pause or if the service was stopped mid-pause: wan must not stay off
	ip link set eth0 up
	ifup wan
	PAUSING=0
}
trap '[ $PAUSING = 1 ] && { restore; log "stopped during a pause, wan enabled"; }; exit 0' TERM INT

active() {	# 0 = the watchdog makes sense: router + pppoe + wan not disabled by hand
	[ "$(uci -q get mh7601.main.mode)" != ap ] || return 1
	[ "$(uci -q get network.wan.proto)" = pppoe ] || return 1
	[ "$(echo "$1" | jsonfilter -e '@.autostart')" = true ]
}

log "started (after=${AFTER}s pause=${PAUSE}s maxpause=${MAXP}s)"
down_since=$(now); nocarrier=0; pause=$PAUSE
while :; do
	sleep 10
	st=$(ubus call network.interface.wan status 2>/dev/null)
	t=$(now)
	if ! active "$st" || [ "$(echo "$st" | jsonfilter -e '@.up')" = true ]; then
		[ "$pause" != "$PAUSE" ] && log "WAN is up, watchdog back to normal mode"
		down_since=$t; nocarrier=0; pause=$PAUSE; echo ok > $STATE
		continue
	fi
	# no link for a long time (cable unplugged, ONU off): pppd is not knocking anyway, count from when the link appears
	if [ "$(cat /sys/class/net/eth0/carrier 2>/dev/null)" != 1 ]; then
		nocarrier=$((nocarrier + 10))
		[ $nocarrier -ge 30 ] && down_since=$t
		echo nocarrier > $STATE
		continue
	fi
	nocarrier=0
	echo "waiting $((t - down_since))" > $STATE
	[ $((t - down_since)) -ge $AFTER ] || continue

	log "PPPoE not up for $((t - down_since)) s with link present: pause ${pause} s (wan and eth0 disabled, like unplugging the cable)"
	echo "pause $pause" > $STATE
	PAUSING=1
	ifdown wan
	sleep 2
	ip link set eth0 down
	sleep $pause & wait $!
	restore
	log "pause over, eth0 and wan enabled, new PPPoE attempt"
	down_since=$(now)
	pause=$((pause * 2)); [ $pause -le $MAXP ] || pause=$MAXP
done
