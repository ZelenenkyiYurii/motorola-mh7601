'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require ui';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Wi-Fi" page (main network, UCI wireless.default_wl0 / default_wl1).
 * UCI is the source of truth: openwrt_wifi_agent on config.change moves the changes into nvram and restarts Wi-Fi
 * (both radios, ~15 s; verified 29.11.2026, analysis.md §8).
 * Applied WITHOUT rollback: otherwise a password change from a Wi-Fi client would always be rolled back
 * (the browser loses the connection and cannot confirm). Access by cable to LAN is not affected.
 * Guest networks (guest2/guest5) are left alone.
 */

var callStatus = rpc.declare({ object: 'mh7601', method: 'status' });
var callBhStatus = rpc.declare({ object: 'mh7601', method: 'backhaul_status' });

var S24 = 'default_wl0', S5 = 'default_wl1';
var IFACES = [ S24, S5 ];

function get(sid, opt) { return uci.get('wireless', sid, opt); }

/* uci.set in this LuCI records a change even for the same value; a needless change = a needless Wi-Fi restart */
function setIfDiff(sid, opt, val) {
	var cur = get(sid, opt);
	if (val == null || val === '') {
		if (cur != null) uci.unset('wireless', sid, opt);
	}
	else if (cur !== val) {
		uci.set('wireless', sid, opt, val);
	}
}

function byteLen(s) {
	return unescape(encodeURIComponent(s)).length;
}

function validSsid(sid, v) {
	if (v == null || v === '') return _('Enter the network name');
	var n = byteLen(v);
	if (n > 32) return _('Name too long: %d bytes, maximum 32 (non-Latin letters take 2 bytes each)').format(n);
	return true;
}

function validKey(sid, v) {
	if (v == null || v === '') return _('Enter the password');
	if (!/^[\x20-\x7e]+$/.test(v)) return _('Only Latin letters, digits and ASCII symbols');
	// not 63 (WPA): the firmware's Wi-Fi agent keeps only 23 characters in UCI, and after the next Wi-Fi change the radio gets
	// a truncated password, devices with the real password cannot connect (E18 in docs/en/engineering.md, verified on a satellite)
	if (v.length < 8 || v.length > 23) return _('From 8 to 23 characters (now %d): the router firmware truncates longer ones').format(v.length);
	return true;
}

function radioOf(st, ifname) {
	return (st.radios || []).filter(function(r) { return r.ifname == ifname; })[0] || {};
}

function radioState(r) {
	if (!r.ifname) return '—';
	return (r.up ? _('running') : _('disabled')) +
		(r.up && r.chanspec ? ', ' + _('channel %s').format(r.chanspec) : '') +
		(r.up ? ', ' + _('clients: %s').format(r.clients) : '');
}

function bandFlag(s, name, sid, title, ifname, st) {
	var o = s.option(form.Flag, name, title);
	o.rmempty = false;
	o.cfgvalue = function() { return get(sid, 'disabled') == '1' ? '0' : '1'; };
	o.write = function(_, v) { setIfDiff(sid, 'disabled', v == '1' ? null : '1'); };
	o.remove = function() {};
	o.description = _('Now: %s').format(radioState(radioOf(st, ifname)));
	return o;
}

return view.extend({
	load: function() {
		return Promise.all([
			L.resolveDefault(callStatus(), {}),
			uci.load('wireless'),
			L.resolveDefault(callBhStatus(), {})
		]);
	},

	render: function(data) {
		var st = data[0] || {}, bh = data[2] || {}, m, s, o;

		/* stage 7: with EasyMesh the Broadcom stack (nvram/PSI) owns the Wi-Fi state; a change from the panel is untested and to
		   the backhaul watchdog it would look like a failure (restore with reboot), so view only */
		if (bh.role && bh.role != 'off') {
			this.handleSave = this.handleSaveApply = this.handleReset = null;
			return E([], [ E('h2', 'Wi-Fi'), E('div', { 'class': 'alert-message warning' },
				_('Wi-Fi backhaul is enabled (EasyMesh, experimental): Wi-Fi changes on this page are temporarily disabled. ' +
				'To change the name or password, first switch the backhaul back to cable (main router → Mesh).')),
				E('p', _('Network name: %s').format(uci.get('wireless', S24, 'ssid') || '—')) ]);
		}

		m = new form.Map('wireless', 'Wi-Fi',
			_('Main network for 2.4 and 5 GHz. After “Save & Apply” Wi-Fi restarts (~15 seconds): ' +
			'devices disconnect and should reconnect (with the new name/password if you changed them). ' +
			'Wired connections to the router are not interrupted.'));

		/* all options live in the default_wl0 section; values for 5 GHz are written explicitly */
		s = m.section(form.NamedSection, S24, 'wifi-iface');
		s.addremove = false;

		bandFlag(s, '_on24', S24, _('Enable 2.4 GHz'), 'wl0', st);
		bandFlag(s, '_on5', S5, _('Enable 5 GHz'), 'wl1', st);

		o = s.option(form.Value, '_ssid', _('Network name (SSID)'));
		o.rmempty = false;
		o.validate = validSsid;
		o.cfgvalue = function() { return get(S24, 'ssid'); };
		o.forcewrite = true;	/* always written: so 5 GHz gets the same name when "separate name" is off */
		o.write = function(_, v) { IFACES.forEach(function(sid) { setIfDiff(sid, 'ssid', v); }); };
		o.remove = function() {};

		o = s.option(form.Flag, '_split', _('Separate name for 5 GHz'),
			_('Usually not needed: with one name the device picks the band itself.'));
		o.rmempty = false;
		o.cfgvalue = function() { return get(S24, 'ssid') !== get(S5, 'ssid') ? '1' : '0'; };
		o.write = function() {};
		o.remove = function() {};

		/* comes after _ssid: if enabled, overwrites the 5 GHz name */
		o = s.option(form.Value, '_ssid5', _('5 GHz network name'));
		o.depends('_split', '1');
		o.rmempty = false;
		o.validate = validSsid;
		o.cfgvalue = function() { return get(S5, 'ssid'); };
		o.forcewrite = true;
		o.write = function(_, v) { setIfDiff(S5, 'ssid', v); };
		o.remove = function() {};

		o = s.option(form.Value, '_key', _('Password'), _('From 8 to 23 characters (firmware limit), shared by 2.4 and 5 GHz.'));
		o.password = true;
		o.rmempty = false;
		o.validate = validKey;
		o.cfgvalue = function() { return get(S24, 'key'); };
		o.forcewrite = true;
		o.write = function(_, v) { IFACES.forEach(function(sid) { setIfDiff(sid, 'key', v); }); };
		o.remove = function() {};

		o = s.option(form.ListValue, '_enc', _('Security'));
		o.value('psk2+aes', _('WPA2 (compatible with all devices)'));
		o.value('sae-mixed', _('WPA2/WPA3 (newer devices use WPA3)'));
		o.rmempty = false;
		o.cfgvalue = function() {
			var e = get(S24, 'encryption');
			return (e == 'sae-mixed') ? 'sae-mixed' : 'psk2+aes';
		};
		o.forcewrite = true;
		o.write = function(_, v) { IFACES.forEach(function(sid) { setIfDiff(sid, 'encryption', v); }); };
		o.remove = function() {};

		/* hidden network: uci hidden on both radios (Wi-Fi agent -> SSIDAdvertisementEnabled -> nvram wlX_closed) */
		o = s.option(form.Flag, '_hidden', _('Hidden network'),
			_('The network name is not shown in the list of networks: to connect, enter the name and the password manually. Already connected devices stay connected. This does not add real security, and some older devices and TVs connect to hidden networks less reliably.'));
		o.rmempty = false;
		o.cfgvalue = function() { return get(S24, 'hidden') == '1' ? '1' : '0'; };
		o.forcewrite = true;
		o.write = function(_, v) { IFACES.forEach(function(sid) { setIfDiff(sid, 'hidden', v == '1' ? '1' : null); }); };
		o.remove = function() {};

		o = s.option(form.DummyValue, '_chan', _('Channel'),
			_('Selected automatically (acsd2).'));
		o.cfgvalue = function() {
			return [ [ 'wl0', _('2.4 GHz') ], [ 'wl1', _('5 GHz') ] ].map(function(x) {
				var r = radioOf(st, x[0]);
				return x[1] + ': ' + (r.up && r.chanspec ? r.chanspec : '—');
			}).join(', ');
		};

		return m.render();
	},

	handleSaveApply: function(ev, mode) {
		return this.handleSave(ev).then(function() {
			ui.showModal(_('Apply Wi-Fi settings?'), [
				E('p', _('Wi-Fi will restart for about 15 seconds. If you are connected over Wi-Fi, the page ' +
					'will lose connection for that time: reconnect (with the new details if you changed them) ' +
					'and reload the page.')),
				E('p', _('There is no automatic rollback: check the name and password before applying.')),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
					E('button', { 'class': 'btn cbi-button-action important', 'click': function() {
						ui.hideModal();
						ui.changes.apply(false);
					} }, _('Apply'))
				])
			]);
		});
	}
});
