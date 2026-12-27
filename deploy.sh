#!/usr/bin/env bash
# deploy.sh: rolls the motorola-mesh firmware changes (stages 1–6) onto a Motorola MH7601 from this PC.
# Guide: docs/en/deploy.md
#
#   ./deploy.sh new [NAME] [--ip IP]       a NEW (or button-reset) router in one step: waits for the router on the cable,
#                                           SSH via LuCI (password from the sticker), key, NAME entry in ~/.ssh/config,
#                                           model check, install, check afterwards. NAME defaults to the first free routerN
#   ./deploy.sh bootstrap HOST              add your SSH key via ssh with a password (if SSH is already on)
#   ./deploy.sh check   HOST                report: what is installed, what will change (changes nothing)
#   ./deploy.sh install HOST [options]      install
#        --lan-ip A.B.C.D      new LAN address (with auto-rollback if deploy.sh does not confirm login at it)
#        --wifi-from HOST1     copy SSID/password/security of the main network from another router (e.g. the main one)
#        --activity on|off     client activity accounting (default off)
#        --keep-password       do not disable SSH password login
#        --force               skip the model and firmware version check (tested firmware: 2.0.1.390)
#   ./deploy.sh wifi HOST --from HOST1      copy SSID/password/security of the main network from HOST1 to HOST
#   ./deploy.sh rollback HOST               restore the state before the first deploy (then reboot)
#
# HOST = alias from ~/.ssh/config (see docs/en/deploy.md). Key: ~/.ssh/id_router.pub (change: KEY=path ./deploy.sh ...).
# Local settings (not in git): deploy.local, e.g. PROTECT="router1": routers with your settings, new is refused
# on them, install asks for confirmation.

set -euo pipefail
cd "$(dirname "$0")"
ROOT=$(pwd)
KEY=${KEY:-$HOME/.ssh/id_router.pub}
RDIR=/tmp/mh7601-deploy
SSHO=(-o ConnectTimeout=10 -o ServerAliveInterval=15)
PROTECT=""
[ -f deploy.local ] && . ./deploy.local
protected() { case " $PROTECT " in *" $1 "*) return 0 ;; esac; return 1; }

die() { echo "ERROR: $*" >&2; exit 1; }
usage() { sed -n '2,22p' "$0"; exit 1; }

[ $# -ge 1 ] || usage
ACT=$1; shift
# first free routerN name (N >= 2) in ~/.ssh/config
free_name() {
	local n=2
	while grep -qE "^Host[[:space:]]+router$n\$" "$HOME/.ssh/config" 2>/dev/null; do n=$((n + 1)); done
	echo "router$n"
}
if [ "$ACT" = new ]; then
	HOST=$(free_name)
	case "${1:-}" in ''|--*) ;; *) HOST=$1; shift ;; esac
else
	[ $# -ge 1 ] || usage
	HOST=$1; shift
fi

# ---------- payload ----------
build_payload() {
	local st=$1 f m
	mkdir -p "$st/files" "$st/files.extra"
	: > "$st/manifest"
	add() {	# $1 source, $2 path on the router (without /), $3 mode
		mkdir -p "$st/files/$(dirname "$2")"
		cp "$1" "$st/files/$2"
		echo "$3 $2" >> "$st/manifest"
	}
	# panel and services (luci-app/root)
	while IFS= read -r f; do
		case "$f" in
			usr/libexec/rpcd/*|usr/sbin/*|etc/init.d/*|www/cgi-bin/*) m=755 ;;
			*) m=644 ;;
		esac
		add "luci-app/root/$f" "$f" $m
	done < <(cd luci-app/root && find . -type f | sed 's|^\./||' | sort)
	# LED (stage 4: usr/sbin/led-status.sh, etc/init.d/led-status, default etc/config/led_status) and time zones
	# (usr/share/zoneinfo: glibc ignores /etc/TZ) are in luci-app/root, above. Not files but changes to existing ones (luci-app/extra):
	# rc.local (stages 1–2), LuCI header (resource version from the mtime of MH7601 pages: otherwise the browser keeps old views),
	# Minim cloud block for firewall.user (stage 3.2)
	cp luci-app/extra/rc.local luci-app/extra/header.htm "$st/files.extra/"
	cp luci-app/extra/header.htm.orig.md5 "$st/header.orig.md5"
	cp luci-app/extra/firewall.user.block "$st/firewall.user.block"
	cp scripts/deploy-remote.sh "$st/install.sh"
	[ -f "$KEY" ] || die "no public key $KEY"
	grep -qE '^ssh-(rsa|ed25519) ' "$KEY" || die "$KEY does not look like a public key"
	cp "$KEY" "$st/pubkey"
	echo "$(git rev-parse --short HEAD 2>/dev/null || echo nogit)$(git diff --quiet 2>/dev/null || echo -dirty)" > "$st/version"
	for f in $(awk '{print $2}' "$st/manifest" | grep -E '\.sh$|^etc/init.d/|^usr/sbin/|^usr/libexec/rpcd/') "../install.sh"; do
		sh -n "$st/files/$f" 2>/dev/null || bash -n "$st/files/$f" || die "syntax: $f"
	done
	echo "payload: $(wc -l < "$st/manifest") files, version $(cat "$st/version")"
}

send_payload() {
	local st
	st=$(mktemp -d)
	trap 'rm -rf "$st"' RETURN
	build_payload "$st"
	tar cf - -C "$st" . | ssh "${SSHO[@]}" "$HOST" "rm -rf $RDIR && mkdir -p $RDIR && tar xf - -C $RDIR"
}

remote() { ssh "${SSHO[@]}" "$HOST" "sh $RDIR/install.sh $*"; }
cleanup_remote() { ssh "${SSHO[@]}" "$HOST" "rm -rf $RDIR" 2>/dev/null || true; }

# SSID/password/security: streamed between routers, never printed or written to the PC disk
wifi_copy() {	# $1 = source
	ssh "${SSHO[@]}" "$1" "uci show wireless | grep -E '^wireless\.default_wl[01]\.(ssid|key|encryption)='" \
		| sed 's/^/set /' \
		| ssh "${SSHO[@]}" "$HOST" 'umask 077; cat > /tmp/mh7601-wifi.batch'
	echo "Wi-Fi: settings from $1 passed to $HOST"
}

# new router address = DHCP gateway on the cable (Windows via WSL), otherwise 192.168.1.1
detect_ip() {
	local gw=""
	command -v powershell.exe >/dev/null && gw=$(powershell.exe -NoProfile -Command \
		"(Get-NetIPConfiguration -InterfaceAlias Ethernet -ErrorAction SilentlyContinue).IPv4DefaultGateway.NextHop" 2>/dev/null | tr -d '\r' | head -1)
	echo "${gw:-192.168.1.1}"
}

ssh_config_add() {	# $1 alias, $2 ip
	local cfg=$HOME/.ssh/config
	mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
	if grep -qE "^Host[[:space:]]+$1\$" "$cfg" 2>/dev/null; then
		local cur; cur=$(ssh -G "$1" | awk '$1=="hostname" {print $2}')
		[ "$cur" = "$2" ] && return 0
		ask "In ~/.ssh/config the name $1 now has address $cur, but the router on the cable is $2. Write $2?" \
			|| die "cancelled: choose another name (./deploy.sh new router5) or fix ~/.ssh/config"
		# HostName only in the "Host $1" block
		awk -v h="$1" -v ip="$2" '/^Host[[:space:]]/ { inb = ($2 == h) }
			inb && $1 == "HostName" { sub(/HostName[[:space:]]+.*/, "HostName " ip) } { print }' "$cfg" > "$cfg.new" \
			&& chmod 600 "$cfg.new" && mv "$cfg.new" "$cfg"
		[ "$(ssh -G "$1" | awk '$1=="hostname" {print $2}')" = "$2" ] \
			|| die "could not update the address of $1 (another block above overrides it?): fix ~/.ssh/config"
		echo "~/.ssh/config: $1 -> $2"
		return 0
	fi
	touch "$cfg" && chmod 600 "$cfg"
	cat >> "$cfg" <<-EOF

	Host $1
	    HostName $2
	    HostKeyAlias $1
	    User root
	    IdentityFile ${KEY%.pub}
	    IdentitiesOnly yes
	    HostKeyAlgorithms +ssh-rsa
	    PubkeyAcceptedAlgorithms +ssh-rsa
	    StrictHostKeyChecking accept-new
	    ServerAliveInterval 15
	EOF
	echo "~/.ssh/config: added Host $1 ($2)"
}

ask() {	# $1 question; true if the answer is yes/так/y
	local a
	read -r -p "$1 [yes/no]: " a
	case "$a" in yes|YES|Yes|y|Y|так|Так|ТАК|t) return 0 ;; *) return 1 ;; esac
}

# before new: programs and SSH key on this PC
need_tools() {
	local t miss=""
	for t in ssh ssh-keygen curl python3 tar awk; do command -v $t >/dev/null || miss="$miss $t"; done
	[ -z "$miss" ] || die "missing programs:$miss. Ubuntu/WSL: sudo apt install openssh-client curl python3"
	if [ ! -f "$KEY" ]; then
		echo "SSH key $KEY does not exist yet (this PC will use it to log in to the routers without a password)."
		ask "Create the key now?" || die "cannot continue without a key: create one or set KEY=path.pub"
		# the firmware's Dropbear accepts only ssh-rsa
		ssh-keygen -q -t rsa -b 3072 -N "" -C "motorola-mesh $(hostname)" -f "${KEY%.pub}" || die "ssh-keygen failed"
		echo "Key created: $KEY (keep the ~/.ssh folder: without it the routers can only be accessed after a reset)"
	fi
}

# waits until a router appears on the cable (after power-on/reset up to ~3 min)
wait_router() {	# prints the IP
	local ip i
	for i in $(seq 1 60); do
		ip=${IP:-$(detect_ip)}
		curl -sk --max-time 4 -o /dev/null "https://$ip/" && { echo "$ip"; return 0; }
		[ "$i" = 1 ] && printf 'Waiting for the router on the cable (https://%s/), up to 5 min' "$ip" >&2
		printf . >&2
		sleep 5
	done
	echo >&2
	return 1
}

LOGDIR=$ROOT/logs
log_start() {	# full output to a file, only steps and warnings on screen
	mkdir -p "$LOGDIR"
	LOG=$LOGDIR/deploy-$HOST-$(date +%Y%m%d-%H%M%S).log
}
quiet() {	# command | everything to the log, on screen steps (==), warnings (!), errors
	local rc
	"$@" 2>&1 | tee -a "$LOG" | grep --line-buffered -E '^== |^  ! |ERROR|^payload'
	rc=${PIPESTATUS[0]}	# exit code of the command itself, not grep
	return "$rc"
}

case "$ACT" in
	new)
		IP=""
		while [ $# -gt 0 ]; do
			case "$1" in --ip) IP=$2; shift ;; *) die "unknown option: $1" ;; esac
			shift
		done
		protected "$HOST" && die "$HOST is a router with your settings (PROTECT in deploy.local); give a new router another name"
		echo "=== Step 1/5: preparing this PC"
		need_tools
		echo "=== Step 2/5: looking for the router on the cable"
		IP=$(wait_router) || die "the router does not answer. Check: power, the cable from the PC in a LAN port of the router (not WAN),
           ~3 min after power-on. Address not 192.168.1.1? ./deploy.sh new $HOST --ip ADDRESS"
		echo "Router: https://$IP/, SSH name: $HOST"
		log_start
		ssh_config_add "$HOST" "$IP"
		# a new or reset router = a new host key: the old entry for this name is no longer valid
		ssh-keygen -F "$HOST" >/dev/null 2>&1 && ssh-keygen -q -R "$HOST" >/dev/null 2>&1 \
			&& echo "known_hosts: old host key of $HOST removed (the router is new or reset)"
		echo "=== Step 3/5: enabling SSH and your key"
		if ssh -o BatchMode=yes -o ConnectTimeout=5 "$HOST" true 2>/dev/null; then
			echo "SSH with the key already works"
		else
			ok=0
			for try in 1 2 3; do
				rc=0; python3 scripts/mh7601-bootstrap.py "$IP" "$KEY" || rc=$?
				[ "$rc" = 0 ] && { ok=1; break; }
				[ "$rc" = 130 ] && die "cancelled (nothing installed)"
				[ "$try" -lt 3 ] && echo "Try again (attempt $((try + 1)) of 3)."
			done
			[ "$ok" = 1 ] || die "login failed. The administrator password is on the sticker under the router; if the router was
           configured before and the password is unknown, reset it with the reset button and try again"
			for i in $(seq 1 10); do
				ssh -o BatchMode=yes -o ConnectTimeout=5 "$HOST" true 2>/dev/null && break
				sleep 3
			done
			ssh -o BatchMode=yes -o ConnectTimeout=5 "$HOST" true 2>/dev/null || die "SSH with the key does not work (see docs/en/deploy.md, \"If something goes wrong\")"
			echo "SSH with the key: ok"
		fi
		echo "=== Step 4/5: checking the router"
		send_payload >> "$LOG"
		remote check >> "$LOG" 2>&1 || true
		dev=$(remote device 2>/dev/null) || {
			cleanup_remote
			die "this is not a supported router ($dev). A Motorola MH7601 (brcmbca/bcm947622) is required. Nothing was changed"; }
		echo "  $dev"
		iargs=()
		if ! remote fw-tested 2>/dev/null; then
			echo "  ! This firmware version was not tested (tested: 2.0.1.390). Installing is likely to work, but some parts"
			echo "    may not; a factory reset (reset button) removes everything if it goes wrong."
			ask "Install on untested firmware?" || { cleanup_remote; die "cancelled (nothing installed)"; }
			iargs=(--force)
		fi
		grep -q "already installed" "$LOG" && echo "  it already has our firmware: $(grep -m1 'already installed' "$LOG" | sed 's/.*: //') (will be updated)"
		echo "  Will get: the MH7601 panel, SSH login by key only, the Minim cloud disabled. Wi-Fi (name and password) is not changed."
		echo "  Takes ~1 min, the router's Wi-Fi may disappear for ~15 s. Nothing is written to the flash partitions."
		ask "Install on $HOST?" || { cleanup_remote; die "cancelled (nothing installed)"; }
		echo "=== Step 5/5: installing (log: ${LOG#$ROOT/})"
		quiet remote install "${iargs[@]}" || { cleanup_remote; die "installation failed, details: ${LOG#$ROOT/}"; }
		cleanup_remote
		# check afterwards: SSH (dropbear restarted) and the panel
		sleep 3
		ver=$(ssh -o BatchMode=yes -o ConnectTimeout=8 "$HOST" 'cat /etc/mh7601/deployed' 2>/dev/null) || ver=""
		# LuCI 22.03 serves its login form with HTTP 403
		code=$(curl -sk --max-time 8 -o /dev/null -w '%{http_code}' "https://$IP/cgi-bin/luci/" || true)
		[ -n "$ver" ] && { [ "$code" = 200 ] || [ "$code" = 403 ]; } || echo "  ! check after installation: SSH='${ver:-none}', panel HTTP $code (details: ${LOG#$ROOT/})"
		cat <<-EOF

		Done: $HOST, version ${ver:-?}.
		  Panel:    https://$IP/  (login root, the same password, from the sticker; the browser will warn about the certificate:
		            it is normal for a router: "Advanced" → "Proceed"). MH7601 menu, language: Settings → Language.
		  SSH:      ssh $HOST   (no password, with this PC's key)
		  Check later: ./deploy.sh check $HOST
		  Mesh satellite: cable from a LAN port of the main router → WAN port of this router, on the main one MH7601 → Mesh → "Add".
		EOF
		;;
	bootstrap)
		[ -f "$KEY" ] || die "no $KEY"
		echo "Adding key $(cut -d' ' -f3- "$KEY") to $HOST. Enter the router's root password when asked."
		ssh -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive \
			-o HostKeyAlgorithms=+ssh-rsa -o StrictHostKeyChecking=accept-new "$HOST" \
			'k=$(cat); f=/etc/dropbear/authorized_keys; touch $f; chmod 600 $f; grep -qF "$k" $f || echo "$k" >> $f; echo "key is in $f"' < "$KEY"
		;;
	check)
		send_payload
		remote check
		cleanup_remote
		;;
	wifi)
		[ "${1:-}" = --from ] && [ -n "${2:-}" ] || die "./deploy.sh wifi HOST --from HOST1"
		send_payload
		wifi_copy "$2"
		remote wifi
		cleanup_remote
		;;
	install)
		args=(); WIFI_FROM=""; LAN_IP=""
		while [ $# -gt 0 ]; do
			case "$1" in
				--lan-ip) LAN_IP=$2; args+=(--lan-ip "$2"); shift ;;
				--wifi-from) WIFI_FROM=$2; shift ;;
				--activity) args+=(--activity "$2"); shift ;;
				--keep-password|--force) args+=("$1") ;;
				*) die "unknown option: $1" ;;
			esac
			shift
		done
		if protected "$HOST"; then
			read -r -p "$HOST is a router with your settings (PROTECT in deploy.local). Really install? Type yes: " a
			[ "$a" = yes ] || die "cancelled"
		fi
		send_payload
		[ -n "$WIFI_FROM" ] && wifi_copy "$WIFI_FROM"
		remote install "${args[@]}" || [ -n "$LAN_IP" ] || die "install finished with an error"
		if [ -n "$LAN_IP" ]; then
			sleep 8	# the address change starts 3 s after install ends
			echo "Checking login at the new address $LAN_IP (up to 150 s)..."
			for i in $(seq 1 30); do
				if ssh -o ConnectTimeout=4 -o HostName="$LAN_IP" "$HOST" "sh $RDIR/install.sh lan-ok" 2>/dev/null; then
					echo "Address $LAN_IP confirmed. Update HostName for $HOST in ~/.ssh/config."
					break
				fi
				sleep 5
				[ "$i" = 30 ] && echo "Could not log in at $LAN_IP: the router will restore the old address by itself in ~3 min."
			done
		else
			cleanup_remote
		fi
		;;
	rollback)
		send_payload
		read -r -p "Rollback of $HOST to the state before the first deploy. Type yes: " a
		[ "$a" = yes ] || die "cancelled"
		remote rollback
		cleanup_remote
		;;
	*) usage ;;
esac
