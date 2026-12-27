#!/bin/sh
# mh7601-log.sh: persistent log (stage 5B.3, motorola-mesh).
# logread -f -> buffer in /tmp -> every log.interval s and on stop it is appended to flash:
#   /etc/mh7601/log/boot-NNNNN.log (a separate file per boot).
# Limits: log.max_kb (all files together), log.max_days. The oldest files are deleted, the current one is trimmed from the start.
# Side effect: after a reboot sysfixtime takes the time from the newest file in /etc, so the clock lags by at most interval.

DIR=/etc/mh7601/log
BUF=/tmp/mh7601-log.buf		# not yet flushed to flash (the "Log" page reads it too)
FIFO=/tmp/mh7601-log.fifo
BOOT=/tmp/mh7601-log.boot	# "<boot_id> <seq>" of the current boot
LAST=/tmp/mh7601-log.last	# last flushed line (so a service restart does not duplicate)

cfg() { v=$(uci -q get mh7601.log.$1); echo "${v:-$2}"; }
ENABLED=$(cfg enabled 1)
INTERVAL=$(cfg interval 300)
MAX_KB=$(cfg max_kb 1024)
MAX_DAYS=$(cfg max_days 14)
[ "$ENABLED" = 1 ] || exit 0
case "$INTERVAL" in ''|*[!0-9]*) INTERVAL=300 ;; esac; [ "$INTERVAL" -lt 30 ] && INTERVAL=30
case "$MAX_KB" in ''|*[!0-9]*) MAX_KB=1024 ;; esac; [ "$MAX_KB" -lt 64 ] && MAX_KB=64
case "$MAX_DAYS" in ''|*[!0-9]*) MAX_DAYS=14 ;; esac

up() { cut -d. -f1 /proc/uptime; }

mkdir -p $DIR
bid=$(cat /proc/sys/kernel/random/boot_id)
new_boot=0
if [ "$(cut -d' ' -f1 $BOOT 2>/dev/null)" != "$bid" ]; then
	seq=$(( $(cat $DIR/seq 2>/dev/null || echo 0) + 1 ))
	echo $seq > $DIR/seq
	echo "$bid $seq" > $BOOT
	rm -f $LAST $BUF
	new_boot=1
else
	seq=$(cut -d' ' -f2 $BOOT)
fi
FILE=$DIR/boot-$(printf %05d $seq).log

prune() {
	local f total kb
	# by age (except the current one); files dated before 2024 were written before NTP sync (clock in 2022),
	# their age is unknown: they are left alone (the size limit below still applies)
	[ "$MAX_DAYS" -gt 0 ] && find $DIR -name 'boot-*.log' -mtime +$MAX_DAYS 2>/dev/null | while read f; do
		[ "$f" = "$FILE" ] && continue
		[ "$(date -r "$f" +%s 2>/dev/null || echo 0)" -lt 1704067200 ] && continue
		rm -f "$f"
	done
	# by size: delete the oldest while the total > MAX_KB
	while :; do
		total=$(du -ck $DIR/boot-*.log 2>/dev/null | tail -1 | cut -f1)
		[ "${total:-0}" -le "$MAX_KB" ] && break
		f=$(ls $DIR/boot-*.log | head -1)
		if [ "$f" = "$FILE" ]; then
			# only the current one is left: trim it from the start to 3/4 of the limit
			kb=$(( MAX_KB * 3 / 4 ))
			tail -c $(( kb * 1024 )) "$f" | sed 1d > "$f.tmp" && mv "$f.tmp" "$f"
			break
		fi
		rm -f "$f"
	done
}

flush() {
	[ -s $BUF ] || return 0
	cat $BUF >> $FILE && tail -n 1 $BUF > $LAST && : > $BUF
	prune
}

# service restart within the same boot: first save what is left in the buffer (otherwise the logread dump duplicates it)
flush

PEND=/tmp/mh7601-log.pend
edge=""
rm -f $FIFO; mkfifo $FIFO
logread -f > $FIFO &		# in this firmware logread -f returns only NEW lines
LPID=$!
exec 3< $FIFO

cleanup() { [ -n "$edge" ] && cat $PEND >> $BUF; flush; kill $LPID 2>/dev/null; rm -f $FIFO $PEND; exit 0; }
trap cleanup TERM INT
trap flush USR1	# /etc/init.d/mh7601-log flush

# snapshot of what is already in the logd ring buffer; after a service restart: only after the last saved line
SNAP=/tmp/mh7601-log.snap
logread | awk -v last="$(cat $LAST 2>/dev/null)" '
	{ l[NR] = $0; if (last != "" && $0 == last) from = NR }
	END { s = (last == "" || !from) ? 1 : from + 1; for (i = s; i <= NR; i++) print l[i] }' > $SNAP
cat $SNAP >> $BUF
edge=$(tail -n 1 $SNAP)		# lines up to it that also got into the FIFO are dropped
: > $PEND
rm -f $SNAP

[ $new_boot = 1 ] && logger -t mh7601-log "=== Boot #$seq (uptime $(up) s). Until NTP sync the router time may lag ==="

last_flush=$(up)
while :; do
	if read -t 2 -u 3 line; then
		if [ -n "$edge" ]; then
			# overlap of the snapshot and the FIFO: everything up to and including edge is already in the snapshot
			if [ "$line" = "$edge" ]; then : > $PEND; edge=""; else echo "$line" >> $PEND; fi
			continue
		fi
		echo "$line" >> $BUF
	else
		if [ -n "$edge" ]; then cat $PEND >> $BUF; : > $PEND; edge=""; fi	# there was no overlap
		kill -0 $LPID 2>/dev/null || { flush; rm -f $FIFO; exit 1; }		# procd will restart it
	fi
	now=$(up)
	if [ $((now - last_flush)) -ge "$INTERVAL" ]; then
		flush
		last_flush=$now
	fi
done
