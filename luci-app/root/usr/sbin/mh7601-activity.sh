#!/bin/sh
# mh7601-activity.sh: client activity (stage 5B.4, motorola-mesh). RAM only (/tmp/mh7601-act).
# Once every interval s: takes the dnsmasq query log (log-facility=$LOG, reopened on SIGUSR2) and a conntrack snapshot,
# one awk pass aggregates:
#   domains.tsv: client  domain  count  first  last
#   ips.tsv:     client  ip  proto/port  domain  first  last
#   dnsmap.tsv:  ip  domain  last      (from DNS answers, to label IPs)
# dnsmasq lines that are not DNS queries (DHCP etc.) are forwarded to syslog (logger -t dnsmasq).

DIR=/tmp/mh7601-act
LOG=/tmp/mh7601-dns.log
WORK=$DIR/work.log
LAN=$(uci -q get network.lan.ipaddr); LAN=${LAN%.*}.	# "192.168.1."

cfg() { v=$(uci -q get mh7601.activity.$1); echo "${v:-$2}"; }
INTERVAL=$(cfg interval 60)
RET_H=$(cfg retention_h 24)
MAXR=$(cfg max_per_client 300)
MAXLOG_KB=8192	# emergency limit for the query file between passes

mkdir -p $DIR
touch $DIR/domains.tsv $DIR/ips.tsv $DIR/dnsmap.tsv

# sort + trim: keep the newest MAXR rows per client; $1 file, $2 number of the last column
cap() {
	sort -t '	' -k1,1 -k"$2","$2"nr "$1" | awk -F '\t' -v m="$MAXR" '$1 != c { c = $1; n = 0 } ++n <= m' > "$1.new" && mv "$1.new" "$1"
}

run() {
	local now cut pid
	now=$(date +%s); cut=$((now - RET_H * 3600))
	: > $WORK
	if [ -s $LOG ]; then
		mv $LOG $WORK
		pid=$(pidof dnsmasq | cut -d' ' -f1)
		[ -n "$pid" ] && kill -USR2 $pid	# dnsmasq opens a new $LOG
		sleep 1
		[ $(( $(wc -c < $WORK) / 1024 )) -gt $MAXLOG_KB ] && { logger -t mh7601-activity "query log too large, skipped"; : > $WORK; }
	fi

	# 1) DNS: queries and answers; the rest -> syslog
	awk -F '\t' -v now="$now" -v cut="$cut" -v lan="$LAN" -v dom="$DIR/domains.tsv" -v map="$DIR/dnsmap.tsv" -v fwd="$DIR/fwd.txt" '
		FILENAME == dom { if ($5 >= cut) { k = $1 "\t" $2; c[k] = $3; f[k] = $4; l[k] = $5 } next }
		FILENAME == map { if ($3 >= cut) { mp[$1] = $2; ml[$1] = $3 } next }
		{
			# "Nov 29 15:30:01 dnsmasq[123]: query[A] example.com from 192.168.1.63"
			i = index($0, "]: "); if (!i) next
			msg = substr($0, i + 3)
			if (msg ~ /^query\[/) {
				n = split(msg, a, " ")
				if (a[n - 1] != "from" || index(a[n], lan) != 1 || a[2] ~ /\.(lan|arpa)$/ || a[2] !~ /\./) next
				k = a[n] "\t" tolower(a[2])
				if (!(k in c)) { c[k] = 0; f[k] = now }
				c[k]++; l[k] = now
			} else if (msg ~ /^(reply|cached) / ) {
				n = split(msg, a, " ")
				if (a[3] == "is" && a[4] ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) { mp[a[4]] = tolower(a[2]); ml[a[4]] = now }
			} else if (msg !~ /^(forwarded|config|validation|\/etc\/hosts|\/tmp\/hosts|read |using |dnssec|query)/ && $0 ~ /dnsmasq/) {
				print substr($0, index($0, "dnsmasq")) > fwd
			}
		}
		END {
			for (k in c) print k "\t" c[k] "\t" f[k] "\t" l[k] > (dom ".new")
			for (ip in mp) print ip "\t" mp[ip] "\t" ml[ip] > (map ".new")
		}' $DIR/domains.tsv $DIR/dnsmap.tsv $WORK
	[ -f $DIR/domains.tsv.new ] && mv $DIR/domains.tsv.new $DIR/domains.tsv || : > $DIR/domains.tsv
	[ -f $DIR/dnsmap.tsv.new ] && mv $DIR/dnsmap.tsv.new $DIR/dnsmap.tsv || : > $DIR/dnsmap.tsv
	if [ -s $DIR/fwd.txt ]; then
		while read -r l; do logger -t "${l%%:*}" "${l#*: }"; done < $DIR/fwd.txt
	fi
	rm -f $DIR/fwd.txt

	# 2) conntrack: LAN client -> external IP (TSV without spaces in fields, so the default FS fits all three files)
	awk -v now="$now" -v cut="$cut" -v lan="$LAN" -v ips="$DIR/ips.tsv" -v map="$DIR/dnsmap.tsv" '
		FILENAME == map { mp[$1] = $2; next }
		FILENAME == ips { if ($6 >= cut) { k = $1 "\t" $2 "\t" $3; d[k] = $4; f[k] = $5; l[k] = $6 } next }
		{
			src = ""; dst = ""; dp = ""; proto = $3
			for (i = 1; i <= NF; i++) {
				if (src == "" && $i ~ /^src=/) src = substr($i, 5)
				else if (dst == "" && $i ~ /^dst=/) dst = substr($i, 5)
				else if (dp == "" && $i ~ /^dport=/) { dp = substr($i, 7); break }
			}
			if (index(src, lan) != 1 || index(dst, lan) == 1 || dst ~ /^(224|239|255)\./ || dst !~ /^[0-9.]+$/) next
			k = src "\t" dst "\t" proto (dp != "" ? "/" dp : "")
			if (!(k in f)) f[k] = now
			l[k] = now
			if (dst in mp) d[k] = mp[dst]
		}
		END { for (k in l) print k "\t" (d[k] != "" ? d[k] : "-") "\t" f[k] "\t" l[k] }
	' $DIR/dnsmap.tsv $DIR/ips.tsv /proc/net/nf_conntrack > $DIR/ips.tsv.new && mv $DIR/ips.tsv.new $DIR/ips.tsv

	cap $DIR/domains.tsv 5
	cap $DIR/ips.tsv 6
	echo "$now $(wc -l < $DIR/domains.tsv) $(wc -l < $DIR/ips.tsv) $(wc -l < $DIR/dnsmap.tsv)" > $DIR/status
	: > $WORK
}

trap 'run; exit 0' TERM INT
while :; do
	sleep "$INTERVAL" &
	wait $!
	run
done
