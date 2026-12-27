'use strict';
'require view';
'require rpc';
'require poll';
'require view.mh7601.common as mh';

/* MH7601 panel: "Overview" page (read-only). Data: ubus mh7601 status (every 10 s), clients + mesh_status
 * ("Clients" and "Access points" blocks, every 30 s). Polling stops while the tab is hidden (common.pauseHidden). */

var callStatus = rpc.declare({ object: 'mh7601', method: 'status' });
var callModeStatus = rpc.declare({ object: 'mh7601', method: 'mode_status' });
var callClients = rpc.declare({ object: 'mh7601', method: 'clients' });
var callMesh = rpc.declare({ object: 'mh7601', method: 'mesh_status' });



var LED = {	/* colors are set on the Settings page, only the state name here */
	boot:     _('Booting'),
	wifi_err: _('Wi-Fi error'),
	wan_down: _('No WAN connection'),
	no_inet:  _('WAN up, no internet'),
	online:   _('Internet OK'),
	preview:  _('Color preview')
};

var MODE = { router: _('Main router'), ap: _('Access point') };
var PROTO = { dhcp: 'DHCP', pppoe: 'PPPoE', static: _('Static IP') };

function pct(used, total) { return total ? ' (' + Math.round(used * 100 / total) + '%)' : ''; }

/* KB -> "12 MB" */
function size(kb) { return mh.bytes((+kb || 0) * 1024); }

/* bytes/s -> "12.5 Mbit/s" */
function rate(Bps) { return mh.rate((+Bps || 0) * 8 / 1000); }

var prevWan = null;	/* for WAN rate between polls */
var prevCpu = null;	/* for CPU load (jiffies) */

/* CPU percent from the difference of two polls; the first one from load1 / cores */
function cpuPct(sys) {
	var cur = { b: +sys.cpu_busy, t: +sys.cpu_total }, p = null;
	if (sys.cpu_total == null) return null;
	if (prevCpu && cur.t > prevCpu.t) p = (cur.b - prevCpu.b) * 100 / (cur.t - prevCpu.t);
	prevCpu = cur;
	return p;
}

function temps(st) {
	var sys = st.sys || {}, out = [];
	if (sys.temp) out.push(_('processor %s °C').format(Math.round(sys.temp / 1000)));
	(st.radios || []).forEach(function(r) { if (r.temp != null) out.push('Wi-Fi %s: %s °C'.format(r.band, r.temp)); });
	return out.join(', ');
}

function wanSpeed(sys) {
	var cur = { t: sys.now, rx: +sys.wan_rx, tx: +sys.wan_tx }, out = _('measuring…');
	if (sys.wan_rx == null) return '—';
	if (prevWan && cur.t > prevWan.t && cur.rx >= prevWan.rx) {
		var dt = cur.t - prevWan.t;
		out = '↓ ' + rate((cur.rx - prevWan.rx) / dt) + ', ↑ ' + rate((cur.tx - prevWan.tx) / dt);
	}
	prevWan = cur;
	return out;
}

function ntpState(sys) {
	if (sys.ntp == 'synced') return _('synchronized (NTP)');
	if (sys.ntp == 'unsync') return _('not synchronized: time may lag');
	return _('not synchronized since boot yet (without internet the time may lag)');
}

function table(rows) {
	return mh.kv(E('table', { 'class': 'table' }, rows.map(function(r) {
		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, r[0]),
			E('td', { 'class': 'td left' }, r[1] != null && r[1] !== '' ? r[1] : '—')
		]);
	})));
}

function section(title, body) {
	return E('div', { 'class': 'cbi-section' }, [ E('h3', title) ].concat(body));	/* body: element or array (E flattens one level only) */
}

return view.extend({
	load: function() {
		return Promise.all([ L.resolveDefault(callStatus(), {}), L.resolveDefault(callModeStatus(), {}),
			Promise.all([ L.resolveDefault(callClients(), {}), L.resolveDefault(callMesh(), {}) ]) ]);
	},

	build: function(st) {
		var w = st.wan || {}, sys = st.sys || {}, led = LED[st.led] || st.led || _('unknown');
		var wanState = !w.carrier ? _('cable not connected')
			: (w.up ? _('connected') : _('cable connected, no connection'));

		var radios = (st.radios || []).map(function(r) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, r.band + (r.guest ? ' ' + _('(guest)') : '')),
				E('td', { 'class': 'td left' }, r.up ? _('enabled') : _('disabled')),
				E('td', { 'class': 'td left' }, r.ssid || '—'),
				E('td', { 'class': 'td left' }, r.chanspec || '—'),
				E('td', { 'class': 'td left' }, String(r.clients))
			]);
		});
		radios.unshift(E('tr', { 'class': 'tr table-titles' }, [ _('Band'), _('State'), 'SSID', _('Channel'), _('Clients') ]
			.map(function(t) { return E('th', { 'class': 'th left' }, t); })));

		return E('div', { 'id': 'mh7601-overview' }, [
			section(_('Router'), table([
				[ _('Mode'), MODE[st.mode] || st.mode ],
				[ _('Name'), st.hostname ],
				[ _('LED'), led ],
				[ _('Firmware'), _('%s / kernel %s').format(st.firmware, st.kernel) ],
				[ _('Uptime'), mh.dur(st.uptime) ],
				[ _('Temperature'), temps(st) ]
			])),
			section(_('Internet (WAN)'), table([
				[ _('Connection type'), PROTO[w.proto] || w.proto ],
				[ _('State'), wanState ],
				[ _('IP address'), w.ipaddr ? w.ipaddr + '/' + w.mask : '' ],
				[ _('Gateway'), w.gateway ],
				[ 'DNS', w.dns ],
				[ _('Connected for'), w.up ? mh.dur(w.uptime) : '' ]
			])),
			section('Wi-Fi', mh.cards(E('table', { 'class': 'table' }, radios))),
			E('div', { 'id': 'mh7601-ov-net' }, this.netNode || ''),
			section(_('Resources'), table([
				[ _('CPU'), sys.load ? this.cpuBar(sys) : '' ],
				[ _('Memory'), sys.mem_total ? mh.bar((sys.mem_total - sys.mem_avail) * 100 / sys.mem_total,
					_('%s used of %s').format(size(sys.mem_total - sys.mem_avail), size(sys.mem_total)) + pct(sys.mem_total - sys.mem_avail, sys.mem_total)) : '' ],
				[ _('Flash (settings, log)'), sys.flash_total ? mh.bar(sys.flash_used * 100 / sys.flash_total,
					_('%s of %s').format(size(sys.flash_used), size(sys.flash_total)) + pct(sys.flash_used, sys.flash_total)) : '' ],
				[ _('RAM disk /tmp'), sys.tmp_total ? _('%s of %s').format(size(sys.tmp_used), size(sys.tmp_total)) : '' ],
				[ _('Active connections'), sys.conn_max ? mh.bar(sys.conn * 100 / sys.conn_max, _('%s of %s').format(sys.conn, sys.conn_max)) : '' ],
				[ _('WAN traffic since connected'), sys.wan_rx != null ? '↓ ' + mh.bytes(sys.wan_rx) + ', ↑ ' + mh.bytes(sys.wan_tx) : '' ],
				[ _('WAN speed now'), wanSpeed(sys) ],
				[ _('Router time'), sys.now ? mh.dateTime(sys.now) + ', ' + ntpState(sys) : '' ]
			]))
		]);
	},

	cpuBar: function(sys) {
		var p = cpuPct(sys), text = _('load %s (cores: %s)').format(sys.load, sys.cpus);
		if (p == null) p = Math.min(100, (parseFloat(sys.load) || 0) * 100 / (sys.cpus || 1));
		else text = _('%s%% busy, load %s').format(Math.round(p), sys.load);
		return mh.bar(p, text);
	},

	/* --- clients and access points (clients + mesh_status data) --- */
	buildNet: function(st, own, mesh) {
		var m = mh.merge(own, mesh), now = (mesh && mesh.now) || 0, bands = {}, wired = 0, sats = [];
		var wifi = m.list.filter(function(c) { return !mh.isWired(c); });
		m.list.forEach(function(c) { if (mh.isWired(c) && !c.sat && c.state != 'FAILED') wired++; });
		wifi.forEach(function(c) { var b = c.link || '?'; bands[b] = (bands[b] || 0) + 1; });
		((mesh && mesh.nodes) || []).forEach(function(n) {
			var fresh = now - (n.seen || 0) < mh.FRESH;
			sats.push({ name: n.name || n.ip, ip: n.ip, fresh: fresh, st: (n.data || {}).status || {},
				clients: wifi.filter(function(c) { return c.ap == (n.name || n.ip); }).length });
		});

		var counts = Object.keys(bands).sort().map(function(b) { return '%s: %d'.format(b, bands[b]); });
		var top = wifi.filter(function(c) { return (+c.tx_bytes || 0) + (+c.rx_bytes || 0) > 0; })
			.sort(function(a, b) { return ((+b.tx_bytes || 0) + (+b.rx_bytes || 0)) - ((+a.tx_bytes || 0) + (+a.rx_bytes || 0)); })
			.slice(0, 5);
		var topRows = top.map(function(c) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ E('strong', c.name || c.mac) ]),
				E('td', { 'class': 'td left' }, [ c.link || '—' ].concat(sats.length ? [ E('br'), E('small', c.ap) ] : [])),
				E('td', { 'class': 'td left' }, '↓ ' + mh.bytes(c.tx_bytes) + ', ↑ ' + mh.bytes(c.rx_bytes))
			]);
		});
		topRows.unshift(E('tr', { 'class': 'tr table-titles' }, [ _('Device'), _('Connection / access point'), _('Transferred ↓/↑') ]
			.map(function(t) { return E('th', { 'class': 'th left' }, t); })));

		var out = [ section(_('Clients'), [
			E('p', [ E('strong', _('Wi-Fi: %d, cable: %d.').format(wifi.length, wired)), ' ', counts.length ? counts.join(', ') + '. ' : '',
				E('a', { 'href': L.url('admin/clients') }, _('All clients →')) ])
		].concat(top.length ? [ E('p', _('Most traffic over Wi-Fi (since connected):')), mh.cards(E('table', { 'class': 'table' }, topRows)) ] : [])) ];

		if (st.mode != 'ap' && sats.length) {
			var rows = [ this.apRow(st.hostname || 'MH7601', _('this router'), true, st, wifi.filter(function(c) { return c.ap == _('this router'); }).length) ]
				.concat(sats.map(L.bind(function(s) { return this.apRow(s.name, s.ip, s.fresh, s.st, s.clients); }, this)));
			rows.unshift(E('tr', { 'class': 'tr table-titles' }, [ _('Access point'), _('State'), _('Uptime'), 'Wi-Fi', _('Clients') ]
				.map(function(t) { return E('th', { 'class': 'th left' }, t); })));
			out.push(section(_('Access points'), [
				mh.cards(E('table', { 'class': 'table' }, rows)),
				E('p', E('a', { 'href': L.url('admin/mesh') }, _('Mesh settings →')))
			]));
		}
		return out;
	},

	apRow: function(name, sub, fresh, s, nclients) {
		var radios = (s.radios || []).filter(function(r) { return !r.guest; }).map(function(r) {
			return r.band + ': ' + (r.up ? (r.chanspec || '?') : _('disabled'));
		}).join(', ');
		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left' }, [ E('strong', name), E('br'), E('small', sub) ]),
			E('td', { 'class': 'td left' }, fresh ? (LED[s.led] || _('working')) : E('span', { 'style': 'color:#c62828' }, _('no connection'))),
			E('td', { 'class': 'td left' }, fresh && s.uptime ? mh.dur(s.uptime) : '—'),
			E('td', { 'class': 'td left' }, fresh ? (radios || '—') : '—'),
			E('td', { 'class': 'td left' }, fresh ? String(nclients) : '—')
		]);
	},

	refreshNet: function(st) {
		var self = this;
		return Promise.all([ L.resolveDefault(callClients(), {}), L.resolveDefault(callMesh(), {}) ]).then(function(r) {
			self.netNode = self.buildNet(st || self.st || {}, r[0], r[1]);
			var el = document.getElementById('mh7601-ov-net');
			if (el) { while (el.firstChild) el.removeChild(el.firstChild); self.netNode.forEach(function(n) { el.appendChild(n); }); }
		});
	},

	render: function(data) {
		var self = this, st = data[0], ms = data[1] || {};
		this.st = st;
		mh.pauseHidden();
		poll.add(function() {
			return L.resolveDefault(callStatus(), {}).then(function(s) {
				self.st = s;
				var old = document.getElementById('mh7601-overview');
				if (old) old.parentNode.replaceChild(self.build(s), old);
			});
		}, 10);
		poll.add(function() { return self.refreshNet(); }, 30);
		if (data[2]) this.netNode = this.buildNet(st, data[2][0], data[2][1]);
		return E([], [
			E('h2', _('MH7601: overview')),
			ms.pending ? E('div', { 'class': 'alert-message warning' }, [
				E('strong', _('Operating mode change is waiting for confirmation.') + ' '),
				_('Without confirmation the router will return to the previous mode in %d s.').format(Math.max(0, ms.remaining || 0)) + ' ',
				E('a', { 'href': L.url('admin/settings') }, _('Confirm on the “Settings” page'))
			]) : '',
			this.build(st)
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
