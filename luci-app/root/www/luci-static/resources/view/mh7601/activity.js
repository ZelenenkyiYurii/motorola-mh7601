'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require fs';
'require ui';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Activity" page (domains and IPs per client). Data only in RAM (/tmp/mh7601-act),
 * collected by /usr/sbin/mh7601-activity.sh once a minute. Accuracy: up to a minute; devices with encrypted DNS (DoH/DoT)
 * are not visible in the domain list, but are visible in the IP list.
 */

var callActivityClear = rpc.declare({ object: 'mh7601', method: 'activity_clear' });

var LIMIT = 300;	/* rows per table on screen */

function tsv(text, ncol) {
	return (text || '').split('\n').map(function(l) { return l.split('\t'); }).filter(function(r) { return r.length >= ncol; });
}

function when(t) {
	t = +t;
	if (!t) return '—';
	var d = new Date(t * 1000), now = new Date();
	var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
	return d.toDateString() == now.toDateString() ? hm : mh.date(d) + ' ' + hm;
}

function table(head, rows) {
	return mh.cards(E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, head.map(function(h) { return E('th', { 'class': 'th left' }, h); }))
	].concat(rows.length ? rows.map(function(r) {
		return E('tr', { 'class': 'tr' }, r.map(function(c) { return E('td', { 'class': 'td left' }, c); }));
	}) : [ E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td', 'colspan': head.length }, _('No data')) ]) ])));
}

return view.extend({
	load: function() {
		var rd = function(p) { return L.resolveDefault(fs.read(p), ''); };
		return Promise.all([
			uci.load('mh7601'),
			rd('/tmp/mh7601-act/domains.tsv'),
			rd('/tmp/mh7601-act/ips.tsv'),
			rd('/tmp/mh7601-act/status'),
			rd('/tmp/dhcp.leases')
		]);
	},

	names: function(leases) {
		var n = {};
		tsv((leases || '').replace(/ /g, '\t'), 4).forEach(function(r) { if (r[3] && r[3] != '*') n[r[2]] = r[3]; });
		return n;
	},

	renderData: function() {
		var g = function(id) { return document.getElementById(id); };
		var cl = g('ac-client').value, q = g('ac-q').value.trim().toLowerCase(), names = this.nameMap;
		var who = function(ip) { return names[ip] ? names[ip] + ' (' + ip + ')' : ip; };
		var match = function(r, cols) { return !q || cols.some(function(i) { return (r[i] || '').toLowerCase().indexOf(q) >= 0; }); };

		var dom = this.domains.filter(function(r) { return (cl == 'all' || r[0] == cl) && match(r, [ 1 ]); })
			.sort(function(a, b) { return b[4] - a[4] || b[2] - a[2]; });
		var ips = this.ips.filter(function(r) { return (cl == 'all' || r[0] == cl) && match(r, [ 1, 2, 3 ]); })
			.sort(function(a, b) { return b[5] - a[5]; });

		var all = cl == 'all';
		var dh = (all ? [ _('Device') ] : []).concat([ _('Domain'), _('Queries'), _('First'), _('Last') ]);
		var ih = (all ? [ _('Device') ] : []).concat([ 'IP', _('Protocol/port'), _('Domain (from DNS)'), _('First'), _('Last') ]);

		var box = g('ac-data');
		box.innerHTML = '';
		box.appendChild(E('h3', _('Domains') + ' (' + dom.length + (dom.length > LIMIT ? ', ' + _('showing %d').format(LIMIT) : '') + ')'));
		box.appendChild(table(dh, dom.slice(0, LIMIT).map(function(r) {
			return (all ? [ who(r[0]) ] : []).concat([ r[1], r[2], when(r[3]), when(r[4]) ]);
		})));
		box.appendChild(E('h3', _('IP addresses') + ' (' + ips.length + (ips.length > LIMIT ? ', ' + _('showing %d').format(LIMIT) : '') + ')'));
		box.appendChild(table(ih, ips.slice(0, LIMIT).map(function(r) {
			return (all ? [ who(r[0]) ] : []).concat([ r[1], r[2], r[3] == '-' ? '—' : r[3], when(r[4]), when(r[5]) ]);
		})));
		this.lastText = [ '# ' + _('MH7601 activity: %s').format(all ? _('all devices') : who(cl)) + (q ? ', ' + _('filter "%s"').format(q) : '') ]
			.concat([ '## ' + _('Domains') ], dom.map(function(r) { return (all ? who(r[0]) + '\t' : '') + r[1] + '\t' + r[2] + '\t' + when(r[3]) + '\t' + when(r[4]); }))
			.concat([ '## IP' ], ips.map(function(r) { return (all ? who(r[0]) + '\t' : '') + r[1] + '\t' + r[2] + '\t' + r[3] + '\t' + when(r[4]) + '\t' + when(r[5]); }))
			.join('\n');
	},

	handleCopy: function() {
		var t = this.lastText || '';
		var done = function() { ui.addNotification(null, E('p', _('Copied to clipboard.')), 'info'); };
		if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t).then(done);
		var ta = E('textarea', {}, t); document.body.appendChild(ta); ta.select(); document.execCommand('copy');
		document.body.removeChild(ta); done();
	},

	handleClear: function() {
		if (!confirm(_('Delete all collected activity data?'))) return;
		return callActivityClear().then(function() { window.location.reload(); });
	},

	render: function(data) {
		var m, s, o, self = this;
		this.domains = tsv(data[1], 5);
		this.ips = tsv(data[2], 6);
		this.nameMap = this.names(data[4]);
		var stat = (data[3] || '').trim().split(' ');
		var enabled = uci.get('mh7601', 'activity', 'enabled') == '1';

		m = new form.Map('mh7601', _('Activity'),
			_('Which domains devices of the home network query and which IP addresses they connect to. The data is kept ' +
			'only in router memory (lost after a reboot) and no longer than the set time. Note: this tracks the ' +
			'activity of all users of the network. Devices with encrypted DNS (DoH, Private DNS) do not appear in the domain ' +
			'list, but their connections are visible in the IP list.'));
		s = m.section(form.NamedSection, 'activity', 'activity', _('Settings'));
		s.addremove = false;
		o = s.option(form.Flag, 'enabled', _('Collect activity data'));
		o.rmempty = false;
		o = s.option(form.ListValue, 'retention_h', _('Keep for'));
		[ [ '1', _('1 hour') ], [ '6', _('6 hours') ], [ '24', _('24 hours') ], [ '72', _('3 days') ] ].forEach(function(x) { o.value(x[0], x[1]); });
		o.default = '24';

		var clients = {};
		this.domains.concat(this.ips).forEach(function(r) { clients[r[0]] = 1; });
		var copts = [ E('option', { 'value': 'all' }, _('All devices')) ].concat(Object.keys(clients).sort().map(function(ip) {
			return E('option', { 'value': ip }, (self.nameMap[ip] || _('no name')) + ' (' + ip + ')');
		}));

		var viewer = E('div', { 'class': 'cbi-section' }, [
			E('h3', _('Data')),
			E('p', enabled ? (stat[0] ? _('Last processed: %s. Records: domains %s, IP %s. Updated once a minute.').format(when(stat[0]), stat[1], stat[2])
				: _('Collection is enabled, the first data will appear within a minute.'))
				: E('strong', _('Collection is disabled.'))),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Device')),
				E('div', { 'class': 'cbi-value-field' }, E('select', { 'id': 'ac-client', 'class': 'cbi-input-select',
					'change': function() { self.renderData(); } }, copts))
			]),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('Search')),
				E('div', { 'class': 'cbi-value-field' }, E('input', { 'id': 'ac-q', 'type': 'text', 'class': 'cbi-input-text',
					'placeholder': _('domain, IP or port'), 'keyup': function() { self.renderData(); } }))
			]),
			E('div', { 'style': 'margin:.5em 0' }, [
				E('button', { 'class': 'btn cbi-button', 'click': function() { window.location.reload(); } }, _('Refresh')), ' ',
				E('button', { 'class': 'btn cbi-button', 'click': ui.createHandlerFn(this, 'handleCopy') }, _('Copy')), ' ',
				E('button', { 'class': 'btn cbi-button-negative', 'click': ui.createHandlerFn(this, 'handleClear') }, _('Clear data'))
			]),
			E('div', { 'id': 'ac-data' })
		]);

		return m.render().then(function(node) {
			window.setTimeout(function() { self.renderData(); }, 0);
			return E([], [ node, viewer ]);
		});
	}
});
