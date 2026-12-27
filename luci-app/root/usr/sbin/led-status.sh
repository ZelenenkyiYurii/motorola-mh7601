#!/bin/sh
# led-status.sh: RGB LED shows real router state (replaces Minim update_leds.sh).
# Stage 4, motorola-mesh. Writes /sys/class/leds directly; no cloud dependency.
#
# States (priority from top):
#   yield     led.sh firmware_update / factory_defaults active -> do not touch LED
#   boot      white blink 1s      first BOOT_GRACE s of uptime until Wi-Fi is up
#   wifi_err  red steady          hostapd count < 2 or wl0/wl1 bss not up
#   wan_down  amber blink 1s      WAN no carrier or no IP lease (mode ap: LAN gateway does not answer)
#   no_inet   amber steady        WAN up, ping to all hosts fails (2 times in a row)
#   online    white steady        WAN up, ping OK
#
# Config: /etc/config/led_status (all options optional).
#   config state '<state>'  option color '<palette name>'  option mode 'steady|blink|fast|off'
#     (no section = defaults above)
#   config color '<name>'   option standard 'r g b'  option dim 'r g b'   (override/calibrate palette)
#
# Preview (panel, stage 5.5): led-status.sh preview <color> <mode> [seconds]
#   shows the colour, daemon yields for N s (default 5), then restores the real state.

LEDS=/sys/class/leds
R=led_red G=led_green B=led_blue
LED_STATE=/var/run/led_7600.state   # shared with /sbin/led.sh
MARK=led_status                     # our marker in LED_STATE

cfg() { v=$(uci -q get led_status.main.$1); echo "${v:-$2}"; }

ENABLED=$(cfg enabled 1)
BRIGHT=$(cfg brightness standard)        # standard | dim | off
HOSTS=$(cfg ping_hosts "1.1.1.1 8.8.8.8")
INTERVAL=$(cfg interval 5)
PING_INTERVAL=$(cfg ping_interval 30)
BOOT_GRACE=$(cfg boot_grace 120)
WAN_IF=$(cfg wan_iface wan)
# access point mode (stage 6): "WAN" = uplink to the main router (ping of the LAN gateway)
MODE=$(uci -q get mh7601.main.mode); MODE=${MODE:-router}
AP_GW=$(uci -q get network.lan.gateway)


log() { logger -t led-status "$*"; }

# palette: "standard" and "dim" levels (white/amber/red = Minim led.sh balance, SW-1299; rest: stage 5.5)
COLORS="white red amber yellow green blue cyan purple"
MODES="steady blink fast off"
STATES="boot wifi_err wan_down no_inet online"

pal_default() {
	case "$1:$2" in
		white:dim)  echo "10 13 10" ;;   white:*)  echo "120 255 120" ;;
		red:dim)    echo "10 0 0" ;;     red:*)    echo "255 0 0" ;;
		amber:dim)  echo "10 10 0" ;;    amber:*)  echo "255 120 0" ;;
		yellow:dim) echo "10 13 0" ;;    yellow:*) echo "255 220 0" ;;
		green:dim)  echo "0 10 0" ;;     green:*)  echo "0 255 0" ;;
		blue:dim)   echo "0 0 10" ;;     blue:*)   echo "0 0 255" ;;
		cyan:dim)   echo "0 10 10" ;;    cyan:*)   echo "0 255 255" ;;
		purple:dim) echo "10 0 10" ;;    purple:*) echo "255 0 255" ;;
		*)          echo "0 0 0" ;;
	esac
}

# rgb <colour>: "r g b" for current brightness; UCI override must be 3 numbers 0..255
rgb() {
	local v
	[ "$BRIGHT" = off ] && { echo "0 0 0"; return; }
	v=$(uci -q get led_status.$1.$BRIGHT)
	echo "$v" | grep -qE '^([0-9]{1,3} ){2}[0-9]{1,3}$' && \
		[ $(echo $v | tr ' ' '\n' | awk '$1>255' | wc -l) = 0 ] && { echo "$v"; return; }
	pal_default "$1" "$BRIGHT"
}

state_default() {
	case "$1" in
		boot)     echo "white blink" ;;
		wifi_err) echo "red steady" ;;
		wan_down) echo "amber blink" ;;
		no_inet)  echo "amber steady" ;;
		*)        echo "white steady" ;;
	esac
}

inlist() { case " $2 " in *" $1 "*) return 0 ;; esac; return 1; }

# show <colour> <mode>
show() {
	case "$2" in
		off)   steady "0 0 0" ;;
		blink) blink "$(rgb $1)" 1000 ;;
		fast)  blink "$(rgb $1)" 250 ;;
		*)     steady "$(rgb $1)" ;;
	esac
}

# Broadcom CLED quirk: from 0, a value other than 255 is ignored -> write 255 first
_br() {
	local f=$LEDS/$1/brightness cur
	cur=$(cat $f)
	[ "$2" != 0 ] && [ "$2" != 255 ] && [ "$cur" = 0 ] && echo 255 > $f
	echo $2 > $f
}

# steady colour: $1 = "r g b"
steady() {
	set -- $1
	local led val
	for led in $R $G $B; do
		echo none > $LEDS/$led/trigger
	done
	for led in $R $G $B; do
		val=$1; shift
		[ "$val" = 0 ] && continue
		echo default-on > $LEDS/$led/trigger
		_br $led $val
	done
}

# blinking colour: $1 = "r g b", $2 = ms on/off
blink() {
	local ms=$2 led val
	set -- $1
	for led in $R $G $B; do
		echo none > $LEDS/$led/trigger
	done
	for led in $R $G $B; do
		val=$1; shift
		[ "$val" = 0 ] && continue
		echo timer > $LEDS/$led/trigger
		[ -e $LEDS/$led/delay_on ] && { echo $ms > $LEDS/$led/delay_on; echo $ms > $LEDS/$led/delay_off; }
		_br $led $val
	done
}

apply() {
	local def c m
	def=$(state_default "$1")
	c=$(uci -q get led_status.$1.color); inlist "$c" "$COLORS" || c=${def% *}
	m=$(uci -q get led_status.$1.mode);  inlist "$m" "$MODES"  || m=${def#* }
	show "$c" "$m"
	echo "$MARK:$1" > $LED_STATE
}

# one-shot preview, then exit (daemon sees MARK_preview:<until> and waits)
if [ "$1" = preview ]; then
	inlist "$2" "$COLORS" || { echo "bad colour" >&2; exit 1; }
	inlist "$3" "$MODES"  || { echo "bad mode" >&2; exit 1; }
	secs=${4:-5}; case "$secs" in ''|*[!0-9]*) secs=5 ;; esac; [ $secs -gt 30 ] && secs=30
	case "$(cat $LED_STATE 2>/dev/null)" in
		led_7600_firmware_update|led_7600_factory_defaults) echo "busy" >&2; exit 1 ;;
	esac
	[ "$BRIGHT" = off ] && BRIGHT=standard   # preview must be visible
	show "$2" "$3"
	echo "${MARK}_preview:$(( $(cut -d. -f1 /proc/uptime) + secs ))" > $LED_STATE
	exit 0
fi

wifi_ok() {
	local n
	n=$(pidof hostapd | wc -w)
	[ "$n" -ge 2 ] || return 1
	[ "$(wl -i wl0 bss 2>/dev/null)" = up ] || return 1
	[ "$(wl -i wl1 bss 2>/dev/null)" = up ] || return 1
}

wan_up() {
	local st dev
	if [ "$MODE" = ap ]; then
		[ -n "$AP_GW" ] && ping -q -c 1 -W 1 "$AP_GW" >/dev/null 2>&1
		return
	fi
	st=$(ubus -S call network.interface.$WAN_IF status 2>/dev/null) || return 1
	[ "$(echo "$st" | jsonfilter -e '@.up')" = true ] || return 1
	dev=$(echo "$st" | jsonfilter -e '@.l3_device')
	[ -n "$dev" ] && [ "$(cat /sys/class/net/$dev/carrier 2>/dev/null)" = 1 ] || return 1
	echo "$st" | jsonfilter -e '@["ipv4-address"][0].address' | grep -q .
}

inet_ok() {
	local h
	for h in $HOSTS; do
		ping -q -c 1 -W 2 $h >/dev/null 2>&1 && return 0
	done
	return 1
}

uptime_s() { cut -d. -f1 /proc/uptime; }

[ "$ENABLED" = 1 ] || exit 0

cur=""          # last applied state
inet=1          # last internet result (assume ok until proven otherwise)
fails=0
last_ping=0
booted=0

log "started (mode=$MODE brightness=$BRIGHT hosts=$HOSTS)"

while :; do
	now=$(uptime_s)

	# let factory reset / firmware update sequences from led.sh run untouched
	ext=$(cat $LED_STATE 2>/dev/null)
	case "$ext" in
		led_7600_firmware_update|led_7600_factory_defaults)
			cur=""; sleep $INTERVAL; continue ;;
		${MARK}_preview:*)
			# preview active: wait; afterwards ext != MARK:cur, so the real state is re-applied below
			[ "$now" -lt "${ext#*:}" ] 2>/dev/null && { sleep 1; continue; } ;;
	esac

	if wifi_ok; then
		booted=1
		wifi=1
	else
		wifi=0
	fi
	[ "$now" -ge "$BOOT_GRACE" ] && booted=1

	if [ $booted = 0 ]; then
		new=boot
	elif [ $wifi = 0 ]; then
		new=wifi_err
	elif ! wan_up; then
		new=wan_down
		inet=1; fails=0; last_ping=0
	else
		if [ $((now - last_ping)) -ge $PING_INTERVAL ] || [ $fails -eq 1 ] || [ "$cur" != online -a "$cur" != no_inet ]; then
			last_ping=$now
			if inet_ok; then
				fails=0; inet=1
			else
				fails=$((fails + 1))
				[ $fails -ge 2 ] && inet=0
			fi
		fi
		[ $inet = 1 ] && new=online || new=no_inet
	fi

	# re-apply if state changed or somebody else (led.sh) touched the LED
	if [ "$new" != "$cur" ] || [ "$ext" != "$MARK:$cur" ]; then
		apply $new
		[ "$new" != "$cur" ] && log "state $cur -> $new"
		cur=$new
	fi

	sleep $INTERVAL
done
