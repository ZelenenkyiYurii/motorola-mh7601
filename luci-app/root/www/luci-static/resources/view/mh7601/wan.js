'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require poll';
'require fs';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Internet" page (network.wan).
 * Saving: the standard LuCI "Save & Apply" = uci apply with rollback
 * (if the browser does not confirm the connection after applying, the settings are restored).
 * This page does not change LAN or SSH; firewall only for port forwarding (redirect DNAT wan -> lan, separate table).
 */

var callStatus = rpc.declare({ object: 'mh7601', method: 'status' });

var WAN_PHY = 'eth0';

function wanState(w) {
	if (!w || !w.carrier) return _('cable not connected');
	if (!w.up) return _('cable connected, no connection');
	return _('connected') + ', ' + w.ipaddr + '/' + w.mask + (w.gateway ? ', ' + _('gateway %s').format(w.gateway) : '');
}

function notEmpty(msg) {
	return function(sid, v) { return (v != null && String(v).trim() !== '') ? true : msg; };
}

return view.extend({
	load: function() {
		return Promise.all([ L.resolveDefault(callStatus(), {}), L.resolveDefault(uci.load('mh7601'), null),
			L.resolveDefault(uci.load('firewall'), null), L.resolveDefault(uci.load('dhcp'), null),
			L.resolveDefault(fs.read('/tmp/dhcp.leases'), '') ]).then(function(r) { this.leases = r[4] || ''; return r[0]; }.bind(this));
	},

	render: function(st) {
		var m, s, o;

		if (uci.get('mh7601', 'main', 'mode') == 'ap')
			return E([], [ E('h2', _('Internet (WAN)')), E('div', { 'class': 'alert-message' },
				_('The router works in access point mode: internet comes from the main router over the cable, WAN is not used. ' +
				'The mode is changed on the “Settings” page.')) ]);

		m = new form.Map('network', _('Internet (WAN)'),
			_('The connection type is given by your provider. PPPoE needs the login and password from the contract. ' +
			'After “Save & Apply” the LED should turn white (internet OK) or amber ' +
			'(no cable/connection/internet).'));

		s = m.section(form.NamedSection, 'wan', 'interface');
		s.addremove = false;

		o = s.option(form.DummyValue, '_state', _('Current state'));
		o.cfgvalue = function() { return wanState(st.wan); };

		o = s.option(form.ListValue, 'proto', _('Connection type'));
		o.value('dhcp', _('DHCP (automatic)'));
		o.value('pppoe', _('PPPoE (login and password)'));
		o.value('static', _('Static IP address'));
		o.default = 'dhcp';

		/* PPPoE */
		o = s.option(form.Value, 'username', _('PPPoE login'));
		o.depends('proto', 'pppoe');
		o.rmempty = false;
		o.validate = notEmpty(_('Enter the login'));

		o = s.option(form.Value, 'password', _('PPPoE password'));
		o.depends('proto', 'pppoe');
		o.password = true;
		o.rmempty = false;
		o.validate = notEmpty(_('Enter the password'));

		o = s.option(form.Value, 'service', _('Service name'),
			_('Usually empty. Fill in only if your provider requires it.'));
		o.depends('proto', 'pppoe');
		o.optional = true;

		/* Static */
		o = s.option(form.Value, 'ipaddr', _('IP address'));
		o.depends('proto', 'static');
		o.datatype = 'ip4addr("nomask")';
		o.rmempty = false;

		o = s.option(form.Value, 'netmask', _('Netmask'));
		o.depends('proto', 'static');
		o.datatype = 'ip4addr("nomask")';
		o.value('255.255.255.0');
		o.value('255.255.255.252');
		o.value('255.255.0.0');
		o.rmempty = false;

		o = s.option(form.Value, 'gateway', _('Gateway'));
		o.depends('proto', 'static');
		o.datatype = 'ip4addr("nomask")';
		o.rmempty = false;

		/* DNS */
		o = s.option(form.Flag, 'peerdns', _('Provider DNS'),
			_('Uncheck to set your own DNS servers below.'));
		o.depends('proto', 'dhcp');
		o.depends('proto', 'pppoe');
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.DynamicList, 'dns', _('DNS servers'),
			_('For example 1.1.1.1 (Cloudflare), 8.8.8.8 (Google), 9.9.9.9 (Quad9). Devices keep using the router as DNS; the router asks these servers. Applying reconnects the internet for a few seconds.'));
		o.depends('proto', 'static');
		o.depends({ proto: 'dhcp', peerdns: '0' });
		o.depends({ proto: 'pppoe', peerdns: '0' });
		o.datatype = 'ip4addr("nomask")';

		/* Advanced */
		o = s.option(form.Value, '_vlan', _('VLAN ID'),
			_('Only if your provider requires a tagged VLAN (1–4094). Empty = no VLAN. ' +
			'Experimental: not yet tested on this hardware.'));
		o.datatype = 'range(1,4094)';
		o.optional = true;
		o.cfgvalue = function(sid) {
			var ifn = uci.get('network', sid, 'ifname') || '';
			var mm = ifn.match(/^eth0\.(\d+)$/);
			return mm ? mm[1] : '';
		};
		o.write = function(sid, v) { uci.set('network', sid, 'ifname', WAN_PHY + '.' + v); };
		o.remove = function(sid) { uci.set('network', sid, 'ifname', WAN_PHY); };

		o = s.option(form.Value, 'mtu', _('MTU'),
			_('Empty = automatic (1500, 1492 for PPPoE).'));
		o.datatype = 'range(576,1500)';
		o.optional = true;

		/* MAC override: some providers bind the connection to the MAC of the previous router */
		o = s.option(form.Value, 'macaddr', _('MAC address'),
			_('Empty = the router\'s own address. If the provider binds the connection to your previous router, enter its WAN MAC ' +
			'(often the address on its sticker + 1 in the last digit) and disconnect the previous router.') +
			(st.wan && st.wan.mac ? ' ' + _('Now: %s').format(st.wan.mac.toUpperCase()) : ''));
		o.optional = true;
		o.placeholder = 'AA:BB:CC:DD:EE:FF';
		o.validate = function(sid, v) {
			if (v == null || v === '') return true;
			if (!/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/.test(v)) return _('Format: six pairs of hex digits separated by colons, e.g. AA:BB:CC:DD:EE:FF');
			if (parseInt(v.substr(0, 2), 16) & 1) return _('Multicast address: the first pair must be even');
			if (/^(00:){5}00$/.test(v)) return _('Invalid address');
			return true;
		};
		o.write = function(sid, v) { uci.set('network', sid, 'macaddr', v.toUpperCase()); };

		poll.add(function() {
			return L.resolveDefault(callStatus(), {}).then(function(n) {
				st = n;
				var el = document.querySelector('[data-name="_state"] .cbi-value-field');
				if (el) el.textContent = wanState(n.wan);
			});
		}, 10);

		return Promise.all([ m.render(), this.renderForwards() ]).then(function(n) { return E([], n); });
	},

	/* port forwarding: firewall redirect (src wan, dest lan, DNAT); other redirect rules are neither shown nor changed */
	renderForwards: function() {
		var m = new form.Map('firewall', null, null), s, o, devs = {};

		/* devices to choose from: DHCP leases + reserved addresses */
		String(this.leases || '').split('\n').forEach(function(l) {
			var f = l.split(' ');
			if (f[2]) devs[f[2]] = f[3] && f[3] != '*' ? f[3] : f[1];
		});
		uci.sections('dhcp', 'host').forEach(function(h) { if (h.ip) devs[h.ip] = h.name || h.mac || h.ip; });

		s = m.section(form.GridSection, 'redirect', _('Port forwarding'),
			_('Connections from the internet to an external port go to a device in the home network. Works only if the provider gives the router a public IP address (not behind the provider’s NAT).'));
		s.anonymous = true;
		s.addremove = true;
		s.nodescriptions = true;
		s.filter = function(sid) {
			var t = uci.get('firewall', sid, 'target');
			return (t == null || t == 'DNAT') && uci.get('firewall', sid, 'src') == 'wan';
		};
		s.handleAdd = function(ev) {
			var sid = this.map.data.add('firewall', 'redirect');
			this.map.data.set('firewall', sid, 'target', 'DNAT');
			this.map.data.set('firewall', sid, 'src', 'wan');
			this.map.data.set('firewall', sid, 'dest', 'lan');
			this.map.data.set('firewall', sid, 'proto', 'tcp udp');
			this.addedSection = sid;
			return this.renderMoreOptionsModal(sid);
		};

		o = s.option(form.Value, 'name', _('Name'));
		o.placeholder = _('for example, NAS');

		o = s.option(form.ListValue, 'proto', _('Protocol'));
		o.value('tcp udp', 'TCP + UDP');
		o.value('tcp', 'TCP');
		o.value('udp', 'UDP');
		o.default = 'tcp udp';

		o = s.option(form.Value, 'src_dport', _('External port'), _('A port or a range, for example 8080 or 5000-5010.'));
		o.datatype = 'portrange';
		o.rmempty = false;

		o = s.option(form.Value, 'dest_ip', _('Device'));
		Object.keys(devs).sort(function(a, b) { return (mh.ip2n(a) || 0) - (mh.ip2n(b) || 0); })
			.forEach(function(ip) { o.value(ip, devs[ip] + ' (' + ip + ')'); });
		o.rmempty = false;
		o.validate = function(sid, v) {
			return v ? mh.lanCheck(v, uci.get('network', 'lan', 'ipaddr'), uci.get('network', 'lan', 'netmask')) : _('Choose a device.');
		};

		o = s.option(form.Value, 'dest_port', _('Port on the device'), _('Empty = the same as the external port.'));
		o.datatype = 'portrange';
		o.placeholder = _('same');

		o = s.option(form.Flag, 'enabled', _('Enabled'));
		o.default = '1';
		o.editable = true;

		return m.render();
	}
});
