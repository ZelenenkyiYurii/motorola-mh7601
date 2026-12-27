'use strict';
'require view';
'require rpc';
'require poll';
'require ui';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Mesh" page (main router). Satellites register themselves via /cgi-bin/mh7601-mesh
 * when their WAN port is connected by cable to the main router's LAN. "Add" = the main router hands out an address and Wi-Fi,
 * the satellite switches itself to access point mode (auto-rollback in 5 min if the main router is unreachable).
 */

var callList = rpc.declare({ object: 'mh7601', method: 'mesh_list' });
var callApprove = rpc.declare({ object: 'mh7601', method: 'mesh_approve', params: [ 'mac' ] });
var callForget = rpc.declare({ object: 'mh7601', method: 'mesh_forget', params: [ 'mac' ] });
var callModeStatus = rpc.declare({ object: 'mh7601', method: 'mode_status' });
var callMeshStatus = rpc.declare({ object: 'mh7601', method: 'mesh_status' });
var callBackhaul = rpc.declare({ object: 'mh7601', method: 'mesh_backhaul', params: [ 'mac', 'mode' ] });
var callBhStatus = rpc.declare({ object: 'mh7601', method: 'backhaul_status' });
var callSetUi = rpc.declare({ object: 'mh7601', method: 'set_ui', params: [ 'backhaul' ] });

var LED = { boot: _('booting'), wifi_err: _('Wi-Fi error'), wan_down: _('no connection to the main router'),
	no_inet: _('no internet'), online: _('internet OK'), preview: _('color preview') };

/* satellite state from its report (status from its rpcd) */
function health(r, now) {
	if (!r || !r.data || !r.data.status || now - (r.seen || 0) > 120) return '—';
	var st = r.data.status, sys = st.sys || {}, mem = sys.mem_total ? Math.round((sys.mem_total - sys.mem_avail) * 100 / sys.mem_total) : null;
	return E('small', [
		_('up %s').format(mh.dur(st.uptime)), E('br'),
		_('load %s').format((sys.load || '—').split(' ')[0]) + (mem != null ? ', ' + _('memory %d%%').format(mem) : ''), E('br'),
		_('LED: %s').format(LED[st.led] || st.led || '—'), E('br'),
		'Wi-Fi: ' + (st.radios || []).map(function(x) { return x.band + (x.guest ? ' ' + _('(guest)') : '') + ' ' + (x.up ? (x.chanspec || 'up') : _('off')); }).join(', ')
	]);
}

/* satellite backhaul (stage 7): actual (from the report) and the one chosen in the panel */
function bhText(n, fresh, bhState) {
	var cur = fresh ? n.bh : '', want = n.backhaul == 'wifi' ? 'wifi' : 'eth';
	var t = cur == 'wifi' ? 'Wi-Fi' + (n.bhrssi ? ' (' + n.bhrssi + ' dBm)' : '') : cur == 'eth' ? _('cable') : '—';
	if (n.state == 'joined' && fresh && cur && cur != want)
		t += ' → ' + (want == 'eth' ? _('switching to cable')
			: bhState == 'ok' ? _('switching to Wi-Fi') : _('main router is checking EasyMesh (~3 min)'));
	return t;
}

function ago(now, t) {
	if (!t) return _('no reply yet');
	return mh.ago(now - t);
}

function stateText(n, now) {
	var fresh = n.seen && (now - n.seen) < 180;
	if (n.state == 'candidate') return [ _('Found, waiting for “Add”'), '#1565c0' ];
	if (n.state == 'approved') return [ fresh && n.mode == 'ap' ? _('Switching…') : _('Being added (switching to access point mode)'), '#f9a825' ];
	if (n.state == 'joined') return fresh ? [ _('Working'), '#2e7d32' ] : [ _('No connection'), '#c62828' ];
	return [ n.state || '—', '' ];
}

return view.extend({
	load: function() {
		return Promise.all([ L.resolveDefault(callList(), {}), L.resolveDefault(callModeStatus(), {}), L.resolveDefault(callMeshStatus(), {}) ]);
	},

	handleApprove: function(mac) {
		return callApprove(mac).then(function(r) {
			if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
			ui.addNotification(null, E('p', _('Added: the satellite will get address %s and switch within ~1 min ' +
				'(its Wi-Fi will restart).').format(r.ip)), 'info');
		}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
	},

	handleBackhaul: function(n, mode, ev) {
		var name = n.name || n.mac, d = this.lastList || {};
		var msg = mode == 'wifi'
			? _('Switch %s to Wi-Fi backhaul (experimental)?').format(name) + '\n\n' +
			  (d.bh_role != 'main' ? '• ' + _('This router will enable EasyMesh: Wi-Fi here will drop twice for about 20 seconds, then ~3 minutes ' +
			    'of checking the network name and password. If they change, the router restores the settings itself and reboots ' +
			    '(~5 minutes without internet). The 5 GHz guest network on this router becomes unavailable (the backhaul takes its channel).') + '\n' : '') +
			  '• ' + _('After the check the satellite reboots and connects to this router over Wi-Fi (its WAN port leaves the network).') + '\n' +
			  '• ' + _('If there is no connection within 5 minutes after start or its Wi-Fi changes, the satellite returns to cable by itself.') + '\n' +
			  '• ' + _('While the Wi-Fi backhaul works, changes on the Wi-Fi page are disabled.') + '\n' +
			  '• ' + _('After the “Wi-Fi” status the cable can be unplugged.')
			: _('Return %s to cable backhaul?').format(name) + '\n\n' + _('FIRST connect the cable: LAN of this router → WAN of the satellite. ' +
			  'The satellite will reboot.');
		if (!confirm(msg)) return;
		return callBackhaul(n.mac, mode).then(function(r) {
			if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
			ui.addNotification(null, E('p', (r.main_restart ? _('Wi-Fi of this router will restart twice (~20 s), then ~3 min of checking.') + ' ' : '') +
				_('Then the satellite switches and reboots (2–3 min).')), 'info');
		}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
	},

	handleForget: function(n) {
		if (!confirm(_('Forget %s?').format(n.name || n.mac) + (n.state == 'joined'
			? '\n\n' + _('The satellite stays in access point mode, but stops receiving Wi-Fi changes and disappears from the list. ' +
			  'To make it a normal router again: disconnect it from the main router and switch the mode in its panel.') : '')))
			return;
		return callForget(n.mac);
	},

	table: function(d, ms) {
		this.lastList = d;
		var reports = {};
		((ms && ms.nodes) || []).forEach(function(r) { reports[r.mac] = r; });
		var self = this, now = d.now || 0, nodes = (d.nodes || []).slice().sort(function(a, b) {
			return (a.state == 'candidate') - (b.state == 'candidate') || (a.ip || '').localeCompare(b.ip || '');
		});
		var head = [ _('Router'), _('State'), _('Address'), _('Backhaul'), _('Wi-Fi clients'), _('Satellite status'), _('Last contact'), '' ];
		var exp = !!d.bh_experimental;
		var rows = nodes.map(function(n) {
			var st = stateText(n, now);
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ E('strong', n.name || n.host || 'MH7601'), E('br'),
					E('small', n.mac + (n.serial ? ', S/N ' + n.serial : '')) ]),
				E('td', { 'class': 'td left' }, E('span', { 'style': 'color:' + st[1] + ';font-weight:bold' }, st[0])),
				E('td', { 'class': 'td left' }, n.state == 'joined' || n.state == 'approved'
					? [ n.ip || '—', n.ip ? E('br') : '', n.ip ? E('a', { 'href': 'https://' + n.ip + '/', 'target': '_blank' }, _('panel')) : '' ]
					: (n.addr ? _('%s (temporary)').format(n.addr) : '—')),
				E('td', { 'class': 'td left' }, n.state == 'joined' ? bhText(n, n.seen && (now - n.seen) < 180, d.bh_state) : '—'),
				E('td', { 'class': 'td left' }, n.mode == 'ap' && n.clients != null ? String(n.clients) : '—'),
				E('td', { 'class': 'td left' }, health(reports[n.mac], now)),
				E('td', { 'class': 'td left' }, ago(now, n.seen)),
				E('td', { 'class': 'td right' }, [
					n.state == 'candidate' ? E('button', { 'class': 'btn cbi-button-positive',
						'click': ui.createHandlerFn(self, 'handleApprove', n.mac) }, _('Add as access point')) : '',
					(exp || n.backhaul == 'wifi') && n.state == 'joined' ? E('button', { 'class': 'btn cbi-button-action',
						'click': ui.createHandlerFn(self, 'handleBackhaul', n, n.backhaul == 'wifi' ? 'eth' : 'wifi') },
						n.backhaul == 'wifi' ? _('Backhaul: cable') : _('Backhaul: Wi-Fi')) : '',
					' ',
					E('button', { 'class': 'btn cbi-button-negative', 'click': ui.createHandlerFn(self, 'handleForget', n) }, _('Forget'))
				])
			]);
		});
		return mh.cards(E('table', { 'class': 'table', 'id': 'mesh-table' }, [
			E('tr', { 'class': 'tr table-titles' }, head.map(function(h) { return E('th', { 'class': 'th left' }, h); }))
		].concat(rows.length ? rows : [ E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td', 'colspan': 8 },
			_('No satellites yet. Connect a new router (after ./deploy.sh new) with a cable: LAN port of this router → ' +
			'WAN port of the new one. It will appear here in ~1 min.')) ]) ])));
	},

	render: function(data) {
		var self = this, d = data[0] || {}, ms = data[1] || {}, rep = data[2] || {};
		if (ms.mode == 'ap')
			return L.resolveDefault(callBhStatus(), {}).then(function(b) {
				var bh = b.backhaul == 'wifi' ? 'Wi-Fi' + (b.bsta_rssi ? ' (' + _('signal %s dBm').format(b.bsta_rssi) +
					(b.bsta_chanspec ? ', ' + _('channel %s').format(b.bsta_chanspec) : '') + ')' : '')
					: b.backhaul == 'eth' ? _('cable (WAN port)') : _('none');
				return E([], [ E('h2', 'Mesh'), E('div', { 'class': 'alert-message' },
					(ms.lan ? _('This router works as an access point (satellite). Mesh is managed on the main router (the gateway of this network), page MH7601 → Mesh.')
						: _('This router works as an access point (satellite). Mesh is managed on the main router, page MH7601 → Mesh.'))),
					E('p', [ _('Connection to the main router (backhaul):') + ' ', E('strong', bh),
						b.pending ? ' — ' + _('switch not confirmed yet') : '' ]) ]);
			});

		poll.add(function() {
			return Promise.all([ L.resolveDefault(callList(), {}), L.resolveDefault(callMeshStatus(), {}) ]).then(function(r) {
				var old = document.getElementById('mesh-table');
				if (old) old.parentNode.replaceChild(self.table(r[0], r[1]), old);
			});
		}, 5);

		return E([], [
			E('h2', 'Mesh'),
			E('div', { 'class': 'cbi-map-descr' }, [
				_('A satellite is another MH7601 with our firmware, connected to this router with a cable. It serves the same ' +
				'Wi-Fi network (name and password are synchronized automatically) and takes addresses and internet from here.') + ' ',
				E('br'), E('span', _('How to add: cable from the <strong>LAN port of this router</strong> to the <strong>WAN port of the new one</strong>, ' +
					'wait ~1 min, press “Add as access point”. At the end the satellite LED shows the same as here.'))
			]),
			this.table(d, rep),
			this.bhBlock(d)
		]);
	},

	/* stage 7, off by default: mh7601.backhaul.experimental (rpcd set_ui backhaul); docs: user guide "Wireless mesh" */
	bhBlock: function(d) {
		var on = !!d.bh_experimental, onWifi = (d.nodes || []).some(function(n) { return n.backhaul == 'wifi'; });
		return E('div', { 'class': 'cbi-section' }, [
			E('h3', _('Wi-Fi backhaul (experimental)')),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Satellites over Wi-Fi')),
				E('div', { 'class': 'cbi-value-field' }, [
					E('label', {}, [
						E('input', { 'id': 'mh-bh', 'type': 'checkbox', 'checked': on ? '' : null, 'disabled': on && onWifi ? '' : null,
							'change': ui.createHandlerFn(this, 'handleBhToggle', d) }), ' ',
						_('Allow connecting satellites without a cable')
					]),
					E('div', { 'class': 'cbi-value-description' }, on && onWifi
						? _('To turn it off, first return all satellites to cable (button “Backhaul: cable”).')
						: _('Uses the Broadcom EasyMesh stack of the vendor firmware. Works with one satellite, but it is an experiment: ' +
						  'every switch costs several minutes without Wi-Fi, a failure is rolled back automatically with reboots. ' +
						  'While it is active the Wi-Fi page is view-only and the 5 GHz guest network is unavailable. ' +
						  'When enabled, a “Backhaul: Wi-Fi” button appears next to each satellite. Details: user guide, “Wireless mesh”.'))
				])
			])
		]);
	},

	handleBhToggle: function(d, ev) {
		var on = ev.target.checked;
		var msg = on
			? _('Enable the experimental Wi-Fi backhaul?') + '\n\n' + _('Nothing changes yet: a “Backhaul: Wi-Fi” button appears next to each satellite. ' +
			  'Possible problems: several minutes without Wi-Fi during a switch, automatic rollback with reboots, slower satellite ' +
			  '(one 5 GHz radio carries both the backhaul and the clients). Tested only with one satellite.')
			: _('Disable the experimental Wi-Fi backhaul?') + (d.bh_role == 'main'
				? '\n\n' + _('This router still runs EasyMesh: it will restore its Wi-Fi settings from before EasyMesh and reboot ' +
				  '(~5–7 minutes without Wi-Fi and internet, sometimes two reboots).') : '');
		if (!confirm(msg)) { ev.target.checked = !on; return; }
		return callSetUi(on).then(function(r) {
			if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
			if (r.restore) ui.addNotification(null, E('p', _('Restore started: the router will reboot in a few minutes. Open the panel again in ~7 minutes.')), 'info');
			else window.location.reload();
		}).catch(function(e) {
			ev.target.checked = !on;
			ui.addNotification(null, E('p', _('Failed: %s').format(e.message)));
		});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
