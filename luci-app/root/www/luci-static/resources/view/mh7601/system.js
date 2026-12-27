'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require ui';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Settings" page (address admin/settings; the old admin/mh7601/system is an alias).
 *   LED: brightness + color/mode for each state (led_status, daemon /usr/sbin/led-status.sh)
 *   Time: time zone (only those with a tzfile in /usr/share/zoneinfo; glibc ignores /tmp/TZ), NTP, time from the browser
 *   Operating mode: main router / access point (ethernet mesh satellite, /usr/sbin/mh7601-mode, auto-rollback 5 min),
 *   language, standard LuCI menus (rpcd set_ui), administrator password (luci.setPassword), reboot
 * Applying: standard LuCI apply with rollback.
 */

var callStatus = rpc.declare({ object: 'mh7601', method: 'status' });
var callZones = rpc.declare({ object: 'mh7601', method: 'zones', expect: { zones: [] } });
var callLedPreview = rpc.declare({ object: 'mh7601', method: 'led_preview', params: [ 'color', 'mode' ] });
var callTimezones = rpc.declare({ object: 'luci', method: 'getTimezones', expect: { '': {} } });
var callGetLocaltime = rpc.declare({ object: 'luci', method: 'getLocaltime', expect: { result: 0 } });
var callSetLocaltime = rpc.declare({ object: 'luci', method: 'setLocaltime', params: [ 'localtime' ], expect: { result: 0 } });
var callReboot = rpc.declare({ object: 'system', method: 'reboot', expect: { result: 0 } });
var callModeStatus = rpc.declare({ object: 'mh7601', method: 'mode_status' });
var callModePlan = rpc.declare({ object: 'mh7601', method: 'mode_plan', params: [ 'mode' ] });
var callModeApply = rpc.declare({ object: 'mh7601', method: 'mode_apply', params: [ 'mode' ] });
var callModeConfirm = rpc.declare({ object: 'mh7601', method: 'mode_confirm' });
var callModeRollback = rpc.declare({ object: 'mh7601', method: 'mode_rollback' });
var callSetLang = rpc.declare({ object: 'mh7601', method: 'set_lang', params: [ 'lang' ] });
var callSetUi = rpc.declare({ object: 'mh7601', method: 'set_ui', params: [ 'advanced' ] });
var callSetTheme = rpc.declare({ object: 'mh7601', method: 'set_ui', params: [ 'theme' ] });
var callLanStatus = rpc.declare({ object: 'mh7601', method: 'lan_status' });
var callLanApply = rpc.declare({ object: 'mh7601', method: 'lan_apply', params: [ 'ip' ] });
var callLanConfirm = rpc.declare({ object: 'mh7601', method: 'lan_confirm' });
var callLanRollback = rpc.declare({ object: 'mh7601', method: 'lan_rollback' });

/* first/last DHCP pool address in the lanip network (/24) */
/* first three numbers of the LAN address (default AP-mode addresses: .2 / .1) */
function lanPfx() { return (uci.get('network', 'lan', 'ipaddr') || '192.168.1.1').replace(/\.\d+$/, ''); }

function poolIp(lanip, n) { return String(lanip || '').replace(/\.\d+$/, '') + '.' + n; }
var callSetPassword = rpc.declare({ object: 'luci', method: 'setPassword', params: [ 'username', 'password' ], expect: { result: false } });

/* panel languages: each name in its own language (not translated) */
var LANGS = [ [ 'en', 'English' ], [ 'uk', 'Українська' ] ];

var MODE_NAME = { router: _('Main router'), ap: _('Access point (satellite)') };

function this_pending(ms) {
	return [
		E('strong', _('Mode “%s” applied but not confirmed.').format(MODE_NAME[ms.pending] || ms.pending) + ' '),
		_('Without confirmation the router will return to the previous mode by itself in %d s.').format(Math.max(0, ms.remaining || 0)) + ' ',
		E('button', { 'class': 'btn cbi-button-positive', 'click': function() {
			return callModeConfirm().then(function() { window.location.reload(); });
		} }, _('Confirm')), ' ',
		E('button', { 'class': 'btn cbi-button-negative', 'click': function() {
			return callModeRollback().then(function() {
				ui.showModal(_('Mode rollback'), [ E('p', _('Restoring the previous settings. The page may become unavailable at this address; ' +
					'open the address of the previous mode.')) ]);
			});
		} }, _('Cancel (rollback)'))
	];
}

/* must match led-status.sh (COLORS, MODES, state_default) */
var COLORS = [
	[ 'white', _('white') ], [ 'red', _('red') ], [ 'amber', _('amber') ], [ 'yellow', _('yellow') ],
	[ 'green', _('green') ], [ 'blue', _('blue') ], [ 'cyan', _('cyan') ], [ 'purple', _('purple') ]
];
var MODES = [ [ 'steady', _('steady') ], [ 'blink', _('blinking') ], [ 'fast', _('blinking fast') ], [ 'off', _('disabled') ] ];
var STATES = [
	[ 'online',   _('Internet OK'),         'white', 'steady' ],
	[ 'no_inet',  _('WAN up, no internet'), 'amber', 'steady' ],
	[ 'wan_down', _('No WAN connection'),   'amber', 'blink' ],
	[ 'wifi_err', _('Wi-Fi error'),         'red',   'steady' ],
	[ 'boot',     _('Booting'),             'white', 'blink' ]
];

var ZONE_LABEL = { 'UTC': _('UTC (no daylight saving time)'), 'Europe/Kiev': _('Kyiv') };

function has(list, v) { return list.some(function(x) { return x[0] == v; }); }

function setIfDiff(conf, sid, opt, val) {
	if (uci.get(conf, sid, opt) !== val) uci.set(conf, sid, opt, val);
}

function fmtTime(t) {
	/* t = router epoch; shown in the browser's time zone, plus the difference with the browser */
	var d = new Date(t * 1000), diff = Math.round(t - Date.now() / 1000);
	return mh.dateTime(t) +
		(Math.abs(diff) > 60 ? ' ' + _('(behind/ahead of this device by %d min)').format(Math.round(Math.abs(diff) / 60)) : '');
}

/* one "state" row: color + mode + "Show" button; values are written to the led_status.<state> section */
var LedStateValue = form.Value.extend({
	cfgvalue: function() {
		var c = uci.get('led_status', this.ledState, 'color'), m = uci.get('led_status', this.ledState, 'mode');
		return (has(COLORS, c) ? c : this.defColor) + ' ' + (has(MODES, m) ? m : this.defMode);
	},

	renderWidget: function(section_id, option_index, cfgvalue) {
		var v = (cfgvalue || this.cfgvalue(section_id)).split(' '), id = this.cbid(section_id);
		var sel = function(name, list, cur) {
			return E('select', { 'id': id + '.' + name, 'class': 'cbi-input-select', 'style': 'width:auto;margin-right:.5em' },
				list.map(function(x) { return E('option', { 'value': x[0], 'selected': x[0] == cur ? '' : null }, x[1]); }));
		};
		return E('div', { 'id': id }, [
			sel('color', COLORS, v[0]),
			sel('mode', MODES, v[1]),
			E('button', {
				'class': 'btn cbi-button',
				'click': ui.createHandlerFn(this, function() {
					var c = document.getElementById(id + '.color').value, m = document.getElementById(id + '.mode').value;
					return callLedPreview(c, m).then(function(r) {
						if (!r || !r.ok) ui.addNotification(null, E('p', _('Could not show: %s').format((r && r.error) || _('error'))));
					});
				})
			}, _('Show for 5 s'))
		]);
	},

	formvalue: function(section_id) {
		var id = this.cbid(section_id), c = document.getElementById(id + '.color'), m = document.getElementById(id + '.mode');
		return (c && m) ? c.value + ' ' + m.value : this.cfgvalue(section_id);
	},

	write: function(section_id, v) {
		var p = v.split(' '), st = this.ledState;
		if (!uci.get('led_status', st)) uci.add('led_status', 'state', st);
		setIfDiff('led_status', st, 'color', p[0]);
		setIfDiff('led_status', st, 'mode', p[1]);
	},

	remove: function() {}
});

return view.extend({
	load: function() {
		return Promise.all([
			L.resolveDefault(callStatus(), {}),
			L.resolveDefault(callZones(), []),
			L.resolveDefault(callTimezones(), {}),
			L.resolveDefault(callGetLocaltime(), 0),
			uci.load('led_status'),
			uci.load('system'),
			L.resolveDefault(callModeStatus(), {}),
			uci.load('mh7601'),
			L.resolveDefault(callLanStatus(), {}),
			uci.load('dhcp'),
			uci.load('network')
		]);
	},

	render: function(data) {
		var st = data[0] || {}, zones = data[1] || [], tzdb = data[2] || {}, now = data[3];
		var ms = data[6] || {}, ls = data[8] || {}, mLed, mSys, mMode, mLan, s, o;
		this.modeStatus = ms;
		this.lanStatus = ls;

		/* --- LED --- */
		mLed = new form.Map('led_status', _('LED'),
			_('LED color and mode for each router state. “Show for 5 s” turns the selection on immediately, ' +
			'without saving; then the LED returns to the current state.'));

		s = mLed.section(form.NamedSection, 'main', 'led_status');
		s.addremove = false;

		var isAp = ms.mode == 'ap';
		if (isAp) {
			/* satellite: LED as on the main router (mesh agent), or its own settings */
			o = s.option(form.Flag, 'sync', _('Same as on the main router'),
				_('Brightness and colors are taken from the main router (updated within ~30 s after changes there). ' +
				'Uncheck to configure the LED of this router separately.'));
			o.default = '1';
			o.rmempty = false;
		}

		o = s.option(form.ListValue, 'brightness', _('Brightness'));
		if (isAp) { o.depends('sync', '0'); o.remove = function() {}; }
		o.value('standard', _('normal'));
		o.value('dim', _('dimmed'));
		o.value('off', _('off (LED does not light)'));
		o.default = 'standard';
		o.rmempty = false;

		STATES.forEach(function(x) {
			o = s.option(LedStateValue, '_led_' + x[0], x[1]);
			o.ledState = x[0];
			o.defColor = x[2];
			o.defMode = x[3];
			if (isAp) o.depends('sync', '0');
			if (st.led == x[0]) o.description = _('active now');
		});

		/* --- Time --- */
		mSys = new form.Map('system', _('Time'),
			_('Without internet the router clock is not synchronized (there is no battery): after each ' +
			'reboot without WAN you can take the time from this device.'));

		s = mSys.section(form.TypedSection, 'system');
		s.anonymous = true;
		s.addremove = false;

		o = s.option(form.DummyValue, '_now', _('Router time'));
		o.cfgvalue = function() { return now ? fmtTime(now) : '—'; };

		o = s.option(form.Button, '_sync', ' ');
		o.inputtitle = _('Take the time from this device');
		o.inputstyle = 'action';
		o.onclick = function() {
			return callSetLocaltime(Math.floor(Date.now() / 1000)).then(function() {
				return callGetLocaltime();
			}).then(function(t) {
				var el = document.querySelector('[data-name="_now"] .cbi-value-field');
				if (el) el.textContent = fmtTime(t);
			});
		};

		o = s.option(form.ListValue, 'zonename', _('Time zone'));
		zones.forEach(function(z) {
			o.value(z, ZONE_LABEL[z] || z.replace(/^Europe\//, _('Europe') + ' / ').replace(/_/g, ' '));
		});
		o.cfgvalue = function(sid) { return uci.get('system', sid, 'zonename') || 'UTC'; };
		if (isAp) {
			o.readonly = true;
			o.description = _('In access point mode it is taken from the main router.');
		}
		o.write = function(sid, v) {
			/* zonename is needed by /etc/init.d/system for /tmp/localtime, timezone (POSIX) is kept consistent */
			setIfDiff('system', sid, 'zonename', v);
			setIfDiff('system', sid, 'timezone', v == 'UTC' ? 'UTC' : ((tzdb[v] || {}).tzstring || 'UTC'));
		};

		s = mSys.section(form.NamedSection, 'ntp', 'timeserver');
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('Time synchronization (NTP)'), _('Works when there is internet.'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.DynamicList, 'server', _('NTP servers'));
		o.datatype = 'host(0)';

		/* --- Operating mode (AP parameters in UCI mh7601.main; switching with a separate button) --- */
		mMode = new form.Map('mh7601', _('Operating mode'),
			_('“Access point” = ethernet mesh satellite: the router connects to the main router with a cable, serves the same ' +
			'network and takes internet, DHCP and DNS from the main router. Set Wi-Fi (name, password) the same as on the main router. ' +
			'The parameters below apply only when switching to access point mode: first “Save & Apply”, then “Switch”.'));
		s = mMode.section(form.NamedSection, 'main', 'mh7601');
		s.addremove = false;

		o = s.option(form.DummyValue, '_mode', _('Now'));
		o.cfgvalue = function() {
			return (MODE_NAME[ms.mode] || ms.mode || '—') + (ms.pending ? ' ' + _('(waiting for confirmation: %s)').format(MODE_NAME[ms.pending] || ms.pending) : '') +
				', ' + _('address %s').format(ms.lan || '—');
		};

		o = s.option(form.Value, 'ap_ipaddr', _('Address in access point mode'),
			_('A free address in the main router network outside the DHCP pool (pool .10–.254), for example %s, .3 for a second satellite.').format(lanPfx() + '.2'));
		o.datatype = 'ip4addr("nomask")';
		o.placeholder = lanPfx() + '.2';
		o.optional = true;	// empty = .2 of the LAN network (mh7601-mode); required fields would block saving the whole page

		o = s.option(form.Value, 'ap_gateway', _('Main router address'));
		o.datatype = 'ip4addr("nomask")';
		o.placeholder = lanPfx() + '.1';
		o.optional = true;	// empty = .1 of the LAN network

		o = s.option(form.Flag, 'ap_uplink_wan', _('Both ports in the network'),
			_('The cable from the main router can go into either port (WAN or LAN), the other stays free for a wired device. ' +
			'If it does not work through the WAN port, use the LAN port.'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Value, 'ap_hostname', _('Name in access point mode'));
		o.datatype = 'hostname';
		o.placeholder = 'MH7601-AP';

		/* --- Mode and maintenance (no UCI) --- */
		var extra = E('div', { 'class': 'cbi-section-extra' }, [
			E('h2', _('Router')),
			E('div', { 'class': 'cbi-section' }, [
				this.langBlock(),
				this.modeBlock(ms),
				this.passwordBlock(),
				this.themeBlock(),
				this.advancedBlock(),
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title' }, _('Reboot')),
					E('div', { 'class': 'cbi-value-field' }, [
						E('button', { 'class': 'btn cbi-button-negative', 'click': ui.createHandlerFn(this, 'handleReboot') },
							_('Reboot the router')),
						E('div', { 'class': 'cbi-value-description' }, _('Internet and Wi-Fi will be gone for about 2 minutes.'))
					])
				])
			])
		]);

		/* --- Local network (main router only): address (mh7601-lan, with rollback) + DHCP pool (standard apply) --- */
		var lanip = uci.get('network', 'lan', 'ipaddr');
		if (ms.mode != 'ap') {
			mLan = new form.Map('dhcp', _('Local network (LAN)'), null);
			s = mLan.section(form.NamedSection, 'lan', 'dhcp');
			s.addremove = false;
			o = s.option(form.DummyValue, '_addr', _('Router address'));
			o.rawhtml = true;
			o.cfgvalue = function() { return ''; };
			o.renderWidget = L.bind(function() { return this.lanBlock(lanip, ls); }, this);
			o = s.option(form.Value, 'start', _('DHCP: first address'),
				_('Devices get addresses from %s on. .2–.9 stay free for mesh satellites.').format(poolIp(lanip, 'N')));
			o.datatype = 'range(10,250)';
			o.default = '10';
			o.rmempty = false;
			o = s.option(form.Value, 'limit', _('DHCP: number of addresses'));
			o.datatype = 'range(1,245)';
			o.default = '245';
			o.rmempty = false;
			o.validate = function(sid, v) {
				/* LuCI 22.03 has no section.formvalue(sid, option): read another option via map.lookupOption */
				var so = this.map.lookupOption('start', sid), st = +(so && so[0].formvalue(sid)) || 10;
				if (!/^\d+$/.test(v)) return true;
				return st + +v - 1 <= 254 ? true
					: _('The pool must end at .254 or lower (now %s–%s).').format(poolIp(lanip, st), poolIp(lanip, st + +v - 1));
			};
			o = s.option(form.ListValue, 'leasetime', _('DHCP: lease time'),
				_('How long a device keeps its address without renewing it.'));
			[ [ '1h', _('1 hour') ], [ '12h', _('12 hours') ], [ '24h', _('24 hours') ], [ '7d', _('7 days') ] ].forEach(function(x) { o.value(x[0], x[1]); });
			o.default = '24h';
		}

		return Promise.all([ mLed.render(), mSys.render(), mMode.render(), mLan ? mLan.render() : E([]) ]).then(L.bind(function(nodes) {
			return E([], [ ms.pending ? E('div', { 'class': 'alert-message warning' }, this_pending(ms)) : '',
				ls.pending ? this.lanPendingAlert(ls) : '',
				nodes[0], nodes[1], nodes[2], nodes[3], extra ]);
		}, this));
	},

	/* LAN address: current one + change button (dialog with an explanation) */
	lanBlock: function(lanip, ls) {
		return E('div', {}, [
			E('strong', lanip || '—'), ' / 255.255.255.0 ',
			E('button', { 'class': 'btn cbi-button-action', 'disabled': (ls.pending || ls.sats > 0) ? '' : null,
				'click': ui.createHandlerFn(this, 'handleLanChange', lanip) }, _('Change…')),
			E('div', { 'class': 'cbi-value-description' }, ls.sats > 0
				? _('Mesh satellites use addresses of this network. To change it, remove them on the Mesh page first and add them again afterwards.')
				: _('The address of this router and its network. Change it only if it conflicts with another network (for example the provider’s modem uses the same addresses).'))
		]);
	},

	handleLanChange: function(lanip) {
		var inp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': '192.168.50.1' });
		ui.showModal(_('Change the router address'), [
			E('p', _('New address (the network changes with it, the router is always .1): for example 192.168.50.1 or 10.0.0.1.')),
			inp,
			E('ul', {}, [
				E('li', _('Devices get addresses in the new network when they reconnect: after applying, reconnect Wi-Fi or the cable on this computer.')),
				E('li', _('Reserved addresses and port forwarding move to the new network automatically (same last number).')),
				E('li', _('Then open the panel at the new address, log in and press “Confirm”. Without confirmation within 5 minutes the router returns the old address by itself.'))
			]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', { 'class': 'btn cbi-button-negative', 'click': ui.createHandlerFn(this, function() {
					var ip = inp.value.trim();
					if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.1$/.test(ip)) {
						ui.addNotification(null, E('p', _('The address must look like A.B.C.1, for example 192.168.50.1.')), 'warning');
						return;
					}
					return callLanApply(ip).then(function(r) {
						if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
						var url = 'https://' + ip + L.url('admin/settings');
						ui.showModal(_('Address is changing'), [
							E('p', _('In a few seconds the router will be available at %s.').format(ip)),
							E('ol', {}, [
								E('li', _('Reconnect Wi-Fi or the cable on this computer (to get an address in the new network).')),
								E('li', [ _('Open'), ' ', E('a', { 'href': url }, url), ', ', _('log in and press “Confirm”.') ]),
								E('li', _('Without confirmation within 5 minutes the old address %s returns by itself.').format(lanip))
							])
						]);
					}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
				}) }, _('Change the address'))
			])
		]);
	},

	lanPendingAlert: function(ls) {
		return E('div', { 'class': 'alert-message warning' }, [
			E('strong', _('New router address %s is not confirmed yet.').format(ls.pending) + ' '),
			_('Without confirmation the old address returns by itself in %d s.').format(Math.max(0, ls.remaining || 0)), ' ',
			E('button', { 'class': 'btn cbi-button-positive', 'click': ui.createHandlerFn(this, function() {
				return callLanConfirm().then(function() { window.location.reload(); });
			}) }, _('Confirm')), ' ',
			E('button', { 'class': 'btn', 'click': ui.createHandlerFn(this, function() {
				return callLanRollback().then(function() {
					ui.showModal(_('Returning the old address'), [ E('p', _('The router returns the previous address. Reconnect Wi-Fi or the cable and open the panel at the old address.')) ]);
				});
			}) }, _('Return the old address'))
		]);
	},

	/* panel language: applied at once (rpcd set_lang -> luci.main.lang), without "Save & Apply" */
	langBlock: function() {
		var cur = mh.lang();
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('Language')),
			E('div', { 'class': 'cbi-value-field' }, [
				E('select', { 'id': 'mh-lang', 'class': 'cbi-input-select', 'change': ui.createHandlerFn(this, 'handleLang') },
					LANGS.map(function(x) { return E('option', { 'value': x[0], 'selected': x[0] == cur ? '' : null }, x[1]); })),
				E('div', { 'class': 'cbi-value-description' }, _('Panel language for all browsers. Applied immediately, the page reloads.'))
			])
		]);
	},

	handleLang: function(ev) {
		var lang = ev.target.value;
		if (lang == mh.lang()) return;
		return callSetLang(lang).then(function(r) {
			if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
			window.location.reload();
		}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
	},

	/* root password = panel login (SSH is key-only); the same call as the standard LuCI page */
	passwordBlock: function() {
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('Administrator password')),
			E('div', { 'class': 'cbi-value-field' }, [
				E('input', { 'id': 'mh-pw1', 'type': 'password', 'class': 'cbi-input-password', 'autocomplete': 'new-password',
					'placeholder': _('New password') }),
				E('br'),
				E('input', { 'id': 'mh-pw2', 'type': 'password', 'class': 'cbi-input-password', 'autocomplete': 'new-password',
					'placeholder': _('Repeat the new password') }),
				E('br'),
				E('button', { 'class': 'btn cbi-button-apply', 'click': ui.createHandlerFn(this, 'handlePassword') }, _('Change password')),
				E('div', { 'class': 'cbi-value-description' },
					_('Used to log in to the panel (user root). At least 8 characters. SSH accepts only the key, not the password.'))
			])
		]);
	},

	handlePassword: function() {
		var p1 = document.getElementById('mh-pw1'), p2 = document.getElementById('mh-pw2');
		if (p1.value.length < 8) { ui.addNotification(null, E('p', _('The password must be at least 8 characters long.')), 'warning'); return; }
		if (p1.value != p2.value) { ui.addNotification(null, E('p', _('The passwords do not match.')), 'warning'); return; }
		return callSetPassword('root', p1.value).then(function(ok) {
			if (!ok) throw new Error(_('error'));
			p1.value = p2.value = '';
			ui.addNotification(null, E('p', _('Password changed. Use the new password the next time you log in.')), 'info');
		}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
	},

	/* standard LuCI menus: menu.d/zz-mh7601-ui.json hides them while mh7601.ui.advanced != 1 */
	/* appearance: mh7601.ui.theme; themes/mh7601/header.htm sets the html[data-mh-theme] attribute, here it is set at once */
	themeBlock: function() {
		var cur = uci.get('mh7601', 'ui', 'theme') || 'auto';
		var opts = [ [ 'auto', _('Automatic (as on this device)') ], [ 'light', _('Light') ], [ 'dark', _('Dark') ] ];
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title', 'for': 'mh-theme' }, _('Appearance')),
			E('div', { 'class': 'cbi-value-field' }, [
				E('select', { 'id': 'mh-theme', 'class': 'cbi-input-select', 'style': 'width:auto',
					'change': ui.createHandlerFn(this, 'handleTheme') },
					opts.map(function(o) { return E('option', { 'value': o[0], 'selected': o[0] == cur ? '' : null }, o[1]); })),
				E('div', { 'class': 'cbi-value-description' },
					_('“Automatic” follows the light or dark mode of the phone or computer. Applies to all who open the panel.'))
			])
		]);
	},

	handleTheme: function(ev) {
		var t = ev.target.value;
		return callSetTheme(t).then(function(r) {
			if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
			var q = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
			document.documentElement.setAttribute('data-mh-theme', t == 'auto' ? (q && q.matches ? 'dark' : 'light') : t);
		}).catch(function(e) { ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
	},

	advancedBlock: function() {
		var on = uci.get('mh7601', 'ui', 'advanced') == '1';
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('Standard LuCI menus')),
			E('div', { 'class': 'cbi-value-field' }, [
				E('label', {}, [
					E('input', { 'id': 'mh-adv', 'type': 'checkbox', 'checked': on ? '' : null,
						'change': ui.createHandlerFn(this, 'handleAdvanced') }), ' ',
					_('Show Status, System, Services, Network (advanced)')
				]),
				E('div', { 'class': 'cbi-value-description' },
					_('For experienced users. Not every standard page works with this firmware: change Wi-Fi, Internet and the operating mode only on the MH7601 pages. Applied immediately, the page reloads.'))
			])
		]);
	},

	handleAdvanced: function(ev) {
		var on = ev.target.checked;
		return callSetUi(on).then(function(r) {
			if (!r || !r.ok) throw new Error((r && r.error) || _('error'));
			ui.menu.flushCache();
			window.location.reload();
		}).catch(function(e) {
			ev.target.checked = !on;
			ui.addNotification(null, E('p', _('Failed: %s').format(e.message)));
		});
	},

	modeBlock: function(ms) {
		var target = ms.mode == 'ap' ? 'router' : 'ap';
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('Switch mode')),
			E('div', { 'class': 'cbi-value-field' }, [
				E('button', { 'class': 'btn cbi-button-action', 'disabled': ms.pending ? '' : null,
					'click': ui.createHandlerFn(this, 'handleModeSwitch', target) },
					target == 'ap' ? _('Switch to access point mode…') : _('Return to main router mode…')),
				E('div', { 'class': 'cbi-value-description' }, target == 'ap'
					? _('Only for a second router (satellite)! The main router stops serving internet in this mode.')
					: _('The router becomes the main one again (address, DHCP and internet as before the switch).'))
			])
		]);
	},

	handleModeSwitch: function(target) {
		var ms = this.modeStatus || {};
		var newIp = target == 'ap' ? (uci.get('mh7601', 'main', 'ap_ipaddr') || ms.ap_ipaddr || lanPfx() + '.2') : '';
		return callModePlan(target).then(function(r) {
			var url = target == 'ap' ? 'https://' + newIp + '/cgi-bin/luci/admin/settings' : '';
			ui.showModal(target == 'ap' ? _('Switch to access point mode?') : _('Return to main router mode?'), [
				E('p', target == 'ap'
					? _('The router gets address %s, disables WAN and DHCP and takes internet from the main router over the cable. ' +
					  'Within 5 minutes open %s (from a device in the main router network) and press “Confirm”. ' +
					  'If not confirmed (for example, the page does not open), the router returns to the current mode by itself.').format(newIp, url)
					: _('The router restores the main router mode settings (its previous address, often the same as the main router!). ' +
					  'First disconnect the cable from the main router and connect a computer directly to this router, ' +
					  'otherwise there will be two identical addresses in the network. Within 5 minutes open the panel at the new address and ' +
					  'press “Confirm”, otherwise it rolls back automatically.')),
				E('p', _('Settings changes:')),
				E('pre', { 'style': 'max-height:15em;overflow:auto;font-size:12px' }, (r && (r.plan || r.error)) || '—'),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
					E('button', { 'class': 'btn cbi-button-action important', 'click': function() {
						return callModeApply(target).then(function(a) {
							if (!a || !a.ok) throw new Error((a && a.error) || _('error'));
							ui.showModal(_('Switching…'), [
								E('p', { 'class': 'spinning' }, _('The router is changing mode. In a few seconds this page will become unavailable.')),
								url ? E('p', _('Open <a href="%s">%s</a> and press “Confirm” (within 5 minutes).').format(url, url))
									: E('p', _('Open the panel at the main router address and press “Confirm” (within 5 minutes).'))
							]);
						}).catch(function(e) { ui.hideModal(); ui.addNotification(null, E('p', _('Failed: %s').format(e.message))); });
					} }, _('Switch'))
				])
			]);
		});
	},

	handleReboot: function() {
		ui.showModal(_('Reboot the router?'), [
			E('p', _('Internet and Wi-Fi will be gone for about 2 minutes. Unsaved changes on the page will be lost.')),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': function() {
					callReboot().then(function(r) {
						if (r !== 0) throw new Error(_('code %s').format(r));
						ui.showModal(_('Rebooting…'), [
							E('p', { 'class': 'spinning' }, _('Waiting for the router to become available again (usually up to 2 minutes).'))
						]);
						window.setTimeout(function() { ui.awaitReconnect(); }, 15000);
					}).catch(function(e) {
						ui.hideModal();
						ui.addNotification(null, E('p', _('Reboot failed: %s').format(e.message)));
					});
				} }, _('Reboot the router'))
			])
		]);
	}
});
