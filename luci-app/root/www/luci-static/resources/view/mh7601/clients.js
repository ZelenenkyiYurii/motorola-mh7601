'use strict';
'require view';
'require rpc';
'require poll';
'require uci';
'require form';
'require ui';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Clients" page. Reserved addresses (uci dhcp host: name/mac/ip; router mode only, on a satellite
 * the main router does DHCP): "Reserve" button next to the IP + table below, saved with the standard LuCI apply with rollback.
 * Internet block (rpcd client_block: firewall rule mhblk_<mac>, immediate, open connections are cut):
 * button under the MAC, all blocked devices in a separate list. Data: ubus mh7601 clients (this router) + mesh_status
 * (satellites' Wi-Fi clients, reported every 30 s). Satellite clients are seen here through the bridge as "wired": such entries
 * are replaced with the satellite's data (by MAC), name/IP come from this router's DHCP.
 * Wi-Fi: wl driver (sta_info): signal, rate, connected time, bytes.
 * Cable: br-lan ARP table (IP/MAC/name only; wired clients' traffic is not counted yet:
 * Broadcom hardware acceleration probably bypasses the counters, [to check]).
 */

var callClients = rpc.declare({ object: 'mh7601', method: 'clients' });
var callMesh = rpc.declare({ object: 'mh7601', method: 'mesh_status' });
var callBlock = rpc.declare({ object: 'mh7601', method: 'client_block', params: [ 'mac', 'block' ] });


/* wired client: rpcd returns link 'wired' (before stage 10.1: 'кабель'; an old rpcd may run on a satellite during an update) */
function isWired(c) { return mh.isWired(c); }

/* connection name: cable or Wi-Fi band (+ guest) */
function linkText(c) { return isWired(c) ? _('cable') : (c.link || '—') + (c.guest ? ' ' + _('(guest)') : ''); }

function load() {
	return Promise.all([ L.resolveDefault(callClients(), {}), L.resolveDefault(callMesh(), {}) ]);
}

function isRouter() { return uci.get('mh7601', 'main', 'mode') != 'ap'; }

/* reserved addresses (including unsaved changes on the page) */
function hosts() {
	return uci.sections('dhcp', 'host').map(function(h) {
		return { sid: h['.name'], name: h.name || '', ip: h.ip || '', mac: String(h.mac || '').toLowerCase() };
	});
}

/* address to reserve: in the router's network (common.js) */
function lanCheck(ip) { return mh.lanCheck(ip, uci.get('network', 'lan', 'ipaddr'), uci.get('network', 'lan', 'netmask')); }

/* MACs of blocked devices (mhblk_* rules, rpcd client_block) */
function blocked() {
	return uci.sections('firewall', 'rule').filter(function(r) { return r.name == 'mh7601-block' && r.src_mac; })
		.map(function(r) { return String(r.src_mac).toLowerCase(); });
}

function setBlock(mac, on, label) {
	if (on && !confirm(_('Block internet for %s? The device stays connected to the network but cannot reach the internet. Already open connections are cut.').format(label)))
		return;
	return callBlock(mac, on).then(function(r) {
		if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
		uci.unload('firewall');
		return uci.load('firewall');
	}).then(function() { return load(); }).then(function(n) {
		var old = document.getElementById('mh7601-clients');
		if (old) old.parentNode.replaceChild(build(n), old);
	}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
}

function blockCtl(c, isBlocked) {
	var label = c.name || c.mac;
	/* always one element: E() flattens one array level only, a nested array would become the text "[object …]" */
	return isBlocked
		? E('span', {}, [ E('span', { 'class': 'mh-blocked' }, '⛔ ' + _('internet blocked')), ' ',
			E('button', { 'class': 'btn cbi-button', 'click': function() { return setBlock(c.mac, false, label); } }, _('Unblock')) ])
		: E('button', { 'class': 'btn cbi-button-negative', 'click': function() { return setBlock(c.mac, true, label); } }, _('Block'));
}

var CUR = [];	/* last client list (for the "address in use" check) */

function signal(rssi) {
	if (rssi == null) return '—';
	var q = rssi >= -55 ? [ _('excellent'), 4, '#2e7d32' ] : rssi >= -67 ? [ _('good'), 3, '#689f38' ]
		: rssi >= -75 ? [ _('fair'), 2, '#f9a825' ] : [ _('weak'), 1, '#c62828' ];
	var bars = '';
	for (var i = 1; i <= 4; i++) bars += i <= q[1] ? '▮' : '▯';
	return E('span', { 'title': q[0] }, [
		E('span', { 'style': 'color:' + q[2] + ';letter-spacing:1px' }, bars), ' ' + rssi + ' dBm (' + q[0] + ')'
	]);
}

function ipCell(c) {
	if (!isRouter() || c.sat || !c.mac) return c.ip || '—';
	var h = hosts().filter(function(x) { return x.mac == c.mac; })[0];
	if (h) return [ c.ip || '—', E('br'), E('small', { 'title': _('Reserved address') }, '📌 ' + (h.ip || '?')) ];
	return [ c.ip || '—', E('br'), E('button', { 'class': 'btn cbi-button mh-reserve', 'click': function() { reserveModal(c); } }, _('Reserve')) ];
}

function reserveModal(c) {
	var name = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': (c.name || '').replace(/[^A-Za-z0-9-]/g, '-').replace(/^-+|-+$/g, '') });
	var ip = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': c.ip || '' });
	ui.showModal(_('Reserve an address'), [
		E('p', _('Device %s will always get the same address from the router. It takes effect at its next connection (reconnect Wi-Fi or the cable to apply it now).').format(c.mac)),
		E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, _('Name')), E('div', { 'class': 'cbi-value-field' }, [ name,
			E('div', { 'class': 'cbi-value-description' }, _('Latin letters, digits and “-”; also used as its name in the network.')) ]) ]),
		E('div', { 'class': 'cbi-value' }, [ E('label', { 'class': 'cbi-value-title' }, 'IP'), E('div', { 'class': 'cbi-value-field' }, ip) ]),
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
			E('button', { 'class': 'btn cbi-button-positive', 'click': function() {
				var err = reserveCheck(c.mac, name.value, ip.value);
				if (err !== true) { ui.addNotification(null, E('p', err), 'warning'); return; }
				var sid = uci.add('dhcp', 'host');
				if (name.value) uci.set('dhcp', sid, 'name', name.value);
				uci.set('dhcp', sid, 'mac', c.mac);
				uci.set('dhcp', sid, 'ip', ip.value);
				uci.set('dhcp', sid, 'dns', '1');
				ui.hideModal();
				return uci.save().then(function() { return ui.changes.apply(true); });
			} }, _('Reserve'))
		])
	]);
}

/* true or error text */
function reserveCheck(mac, name, ip) {
	var lc = lanCheck(ip);
	if (lc !== true) return lc;
	if (name && !/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(name)) return _('Name: Latin letters, digits and “-” only (not at the start or end).');
	var dup = hosts().filter(function(h) { return h.mac != mac && h.ip == ip; })[0];
	if (dup) return _('Address %s is already reserved for %s.').format(ip, dup.name || dup.mac);
	var busy = CUR.filter(function(x) { return x.mac != mac && x.ip == ip; })[0];
	if (busy) return _('Address %s is used now by %s. Choose another one.').format(ip, busy.name || busy.mac);
	return true;
}

function row(c) {
	var wifi = !isWired(c);
	return E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left' }, [ E('strong', c.name || _('no name')), E('br'), E('small', c.mac) ].concat(
			isRouter() && !c.sat && c.mac ? [ E('br'), blockCtl(c, blocked().indexOf(c.mac) >= 0) ] : [])),
		E('td', { 'class': 'td left' }, ipCell(c)),
		E('td', { 'class': 'td left' }, c.ap ? [ linkText(c), E('br'), E('small', c.ap) ] : (c.sat ? _('cable (mesh)') : linkText(c))),
		E('td', { 'class': 'td left' }, wifi ? signal(c.rssi) : '—'),
		E('td', { 'class': 'td left' }, wifi ? [ '↓ ' + mh.rate(c.tx_rate), E('br'), '↑ ' + mh.rate(c.rx_rate) ] : '—'),
		E('td', { 'class': 'td left' }, wifi ? mh.dur(c.connected) : '—'),
		E('td', { 'class': 'td left' }, wifi ? [ '↓ ' + mh.bytes(c.tx_bytes), E('br'), '↑ ' + mh.bytes(c.rx_bytes) ] : '—'),
		E('td', { 'class': 'td left' }, wifi ? (c.auth || '—') : (c.state == 'REACHABLE' ? _('active') : _('inactive')))
	]);
}

function build(d) {
	var m = mh.merge(d[0], d[1]), list = m.list;
	CUR = list;
	var online = {}, names = {};
	hosts().forEach(function(h) { if (h.name) names[h.mac] = h.name; });
	list.forEach(function(c) { online[c.mac] = true; if (c.name) names[c.mac] = c.name; });
	var blk = isRouter() ? blocked() : [];
	var nwifi = list.filter(function(c) { return !isWired(c); }).length;
	var down = m.sats.filter(function(s) { return !s.fresh; }).map(function(s) { return s.name || s.ip; });
	var head = E('tr', { 'class': 'tr table-titles' }, [
		_('Device'), 'IP', _('Connection / access point'), _('Signal'), _('Speed ↓/↑'), _('Connected'), _('Transferred ↓/↑'), _('Security / state')
	].map(function(t) { return E('th', { 'class': 'th left' }, t); }));

	return E('div', { 'id': 'mh7601-clients' }, [
		E('p', (m.sats.length ? _('Wi-Fi: %d, cable: %d. Updated every 5 seconds (satellite clients: every 30 seconds).')
			: _('Wi-Fi: %d, cable: %d. Updated every 5 seconds.')).format(nwifi, list.length - nwifi)),
		down.length ? E('div', { 'class': 'alert-message warning' },
			_('No connection to satellite: %s. Its clients are not shown here.').format(down.join(', '))) : '',
		mh.cards(E('table', { 'class': 'table' }, [ head ].concat(list.length ? list.map(row)
			: [ E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td', 'colspan': 8 }, _('No connected devices')) ]) ]))),
		/* all blocked devices, connected or not: a block can be removed from an absent device too */
		blk.length ? E('div', { 'class': 'cbi-section', 'id': 'mh-blocked-list' }, [
			E('h3', _('Blocked devices')),
			mh.cards(E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr table-titles' }, [ _('Device'), 'MAC', _('State'), '' ].map(function(t) { return E('th', { 'class': 'th left' }, t); }))
			].concat(blk.map(function(mac) {
				return E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, names[mac] || _('no name')),
					E('td', { 'class': 'td left' }, E('small', mac)),
					E('td', { 'class': 'td left' }, online[mac] ? _('connected now') : _('not connected now')),
					E('td', { 'class': 'td left' }, E('button', { 'class': 'btn cbi-button', 'click': function() {
						return setBlock(mac, false, names[mac] || mac); } }, _('Unblock')))
				]);
			}))))
		]) : ''
	]);
}

return view.extend({
	load: function() {
		return Promise.all([ load(), uci.load('mh7601'), uci.load('network'), uci.load('dhcp'), uci.load('firewall') ]).then(function(r) { return r[0]; });
	},

	/* reserved addresses table (router mode only) */
	renderHosts: function() {
		var m, s, o;
		if (!isRouter())
			return Promise.resolve(E('div', { 'class': 'cbi-section' }, [ E('h3', _('Reserved addresses')),
				E('p', _('In access point mode addresses are given out by the main router: reserve them on its Clients page.')) ]));
		m = new form.Map('dhcp', null, null);
		s = m.section(form.GridSection, 'host', _('Reserved addresses'),
			_('These devices always get the same address. Changes take effect at the device’s next connection.'));
		s.anonymous = true;
		s.addremove = true;
		s.nodescriptions = true;
		s.filter = function(sid) { return !!uci.get('dhcp', sid, 'mac') || !uci.get('dhcp', sid, 'name'); };	/* DNS-only names without a MAC are not ours */
		o = s.option(form.Value, 'name', _('Name'));
		o.datatype = 'hostname';
		o = s.option(form.Value, 'mac', 'MAC');
		o.datatype = 'macaddr';
		o.rmempty = false;
		o = s.option(form.Value, 'ip', 'IP');
		o.datatype = 'ip4addr("nomask")';
		o.rmempty = false;
		o.validate = function(sid, v) {
			if (!v) return true;
			var lc = lanCheck(v);
			if (lc !== true) return lc;
			var dup = hosts().filter(function(h) { return h.sid != sid && h.ip == v; })[0];
			return dup ? _('Address %s is already reserved for %s.').format(v, dup.name || dup.mac) : true;
		};
		return m.render();
	},

	render: function(d) {
		poll.add(function() {
			return load().then(function(n) {
				var old = document.getElementById('mh7601-clients');
				if (old) old.parentNode.replaceChild(build(n), old);
			});
		}, 5);

		return this.renderHosts().then(function(hostsNode) { return E([], [
			E('h2', _('Clients')),
			E('div', { 'class': 'cbi-map-descr' },
				_('↓ = from the router to the device (download), ↑ = from the device. Speed is that of the last packet ' +
				'(may be low when idle, this is normal). For wired devices only the IP and whether it is active are shown ' +
				'(traffic counters are not available for them yet).')),
			build(d),
			hostsNode
		]); });
	},

	/* "Save & Apply" buttons only for the reserved addresses table (router mode) */
	addFooter: function() {
		return isRouter() ? this.super('addFooter', []) : E([]);
	}
});
