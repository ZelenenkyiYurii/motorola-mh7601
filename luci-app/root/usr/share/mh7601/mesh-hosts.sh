# Mesh routers as DHCP "leases" (format of /tmp/dhcp.leases: time mac ip name id), so that the "Clients" page shows their
# names: the routers themselves have static addresses and no leases. Only on the main router (router mode): itself + satellites in state
# /etc/mh7601/mesh/<mac> (joined/approved). The main router adds these lines to the lease table it sends to satellites (CGI mh7601-mesh),
# and uses them itself (rpcd mh7601). Usage: . /usr/share/mh7601/mesh-hosts.sh
mesh_hosts() {
	[ "$(uci -q get mh7601.main.mode)" = ap ] && return 0
	local f
	echo "0 $(cat /sys/class/net/br-lan/address) $(uci -q get network.lan.ipaddr) $(uci -q get system.@system[0].hostname || echo MH7601) mh7601-main"
	for f in /etc/mh7601/mesh/*; do
		[ -f "$f" ] && grep -qE '^state=(joined|approved)$' "$f" || continue
		awk -F= '$1 == "mac" { m = $2 } $1 == "ip" { i = $2 } $1 == "name" { n = $2 }
			END { if (m != "" && i != "") print "0", m, i, (n != "" ? n : "MH7601"), "mh7601-sat" }' "$f"
	done
}
