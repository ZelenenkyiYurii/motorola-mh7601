'use strict';
'require view';
'require form';
'require uci';
'require rpc';
'require fs';
'require ui';
'require view.mh7601.common as mh';

/*
 * MH7601 panel: "Log" page.
 * Saved logs: /etc/mh7601/log/boot-NNNNN.log (mh7601-log service), not yet flushed to flash: /tmp/mh7601-log.buf.
 * Filtering in the browser. The PPPoE login is always masked, MACs and external IPs on request.
 */

var callLogs = rpc.declare({ object: 'mh7601', method: 'logs' });
var callStatus = rpc.declare({ object: 'mh7601', method: 'status' });
var callMeshList = rpc.declare({ object: 'mh7601', method: 'mesh_list' });
var callMeshLogList = rpc.declare({ object: 'mh7601', method: 'mesh_log_list', params: [ 'mac' ] });
var callMeshLog = rpc.declare({ object: 'mh7601', method: 'mesh_log', params: [ 'mac', 'seq' ] });

var MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

function pad(n) { return (n < 10 ? '0' : '') + n; }

/* "Sun Nov 29 14:54:33 2026 ..." -> 20261129145433 (naive router local time) */
function lineKey(l) {
	var m = /^\w{3} (\w{3}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4}) /.exec(l);
	if (!m || !MON[m[1]]) return null;
	return +(m[6] + pad(MON[m[1]]) + pad(+m[2]) + m[3] + m[4] + m[5]);
}

/* "2026-11-29T14:50" -> 20261129145000 */
function inputKey(v) {
	var m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(v || '');
	return m ? +(m[1] + m[2] + m[3] + m[4] + m[5] + '00') : null;
}

function toInput(epoch) {
	var d = new Date(epoch * 1000);
	return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function kb(b) { return b >= 1048576 ? _('%s MB').format((b / 1048576).toFixed(1)) : _('%s KB').format(Math.ceil(b / 1024)); }

/* boot header in the log text; lines with "===== " are not filtered */
function bootMark(seq) { return '===== ' + _('Boot #%s').format(seq) + ' ====='; }

function isPrivate(ip) {
	return /^(10\.|127\.|192\.168\.|169\.254\.|0\.|255\.)/.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function maskLine(l, secrets, maskNet) {
	secrets.forEach(function(s) { if (s) l = l.split(s).join(_('<hidden>')); });
	if (maskNet) {
		l = l.replace(/\b([0-9a-fA-F]{2}[:-]){5}([0-9a-fA-F]{2})\b/g, function(m) { return 'xx:xx:xx:xx:' + m.slice(-5); });
		l = l.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, function(m, a, b) {
			return isPrivate(m) ? m : a + '.' + b + '.x.x';
		});
	}
	return l;
}

var ERR_RE = /\.(err|crit|alert|emerg|warn)\b|error|fail/i;

return view.extend({
	load: function() {
		return Promise.all([
			L.resolveDefault(callLogs(), {}),
			L.resolveDefault(callStatus(), {}),
			uci.load('mh7601'),
			L.resolveDefault(uci.load('network'), null),
			L.resolveDefault(callMeshList(), {})
		]);
	},

	/* "Boot" list options for the current source (this router or a satellite) */
	bootOptions: function(info) {
		var boots = (info.boots || []).slice().sort(function(a, b) { return b.seq - a.seq; });
		var opts = [ E('option', { 'value': info.current }, _('Current boot (#%s)').format(info.current)) ];
		boots.forEach(function(b) {
			if (b.seq == info.current) return;
			opts.push(E('option', { 'value': b.seq }, '#' + b.seq + ': ' + b.first.slice(4, 16) + ' – ' + b.last.slice(4, 16) + ' (' + kb(b.size) + ')'));
		});
		opts.push(E('option', { 'value': 'all' }, _('All saved boots')));
		return opts;
	},

	/* router choice: this one or a satellite (a satellite's log is fetched from it on request, kept only in the main router's RAM) */
	handleSource: function(ev) {
		var self = this, v = ev.target.value, sel = document.getElementById('lg-boot');
		var done = function(info) {
			self.info = info;
			sel.innerHTML = '';
			self.bootOptions(info).forEach(function(o) { sel.appendChild(o); });
			return self.handleShow();
		};
		this.src = v;
		if (v == 'local') return done(this.localInfo);
		document.getElementById('lg-out').value = _('Getting the list of satellite logs…');
		return callMeshLogList(v).then(function(info) {
			if (!info || info.error || info.current == null) throw new Error((info && info.error) || _('no reply'));
			return done(info);
		}).catch(function(e) {
			document.getElementById('lg-out').value = _('Satellite log unavailable: %s').format(e.message);
		});
	},

	readText: function(path) {
		return L.resolveDefault(fs.read(path), '');
	},

	/* texts of the selected boots (in order), current = file + buffer */
	collect: function(sel) {
		if (this.src && this.src != 'local') return this.collectRemote(sel);
		var info = this.info, boots = (info.boots || []).slice().sort(function(a, b) { return a.seq - b.seq; });
		var self = this, parts = [];

		boots.forEach(function(b) {
			if (sel == 'all' || +sel == b.seq) parts.push({ seq: b.seq, path: b.path });
		});
		var wantCur = (sel == 'all' || +sel == info.current);

		return Promise.all(parts.map(function(p) { return self.readText(p.path); })).then(function(texts) {
			var out = [];
			parts.forEach(function(p, i) {
				if (sel == 'all') out.push(bootMark(p.seq));
				out = out.concat((texts[i] || '').split('\n').filter(function(l) { return l !== ''; }));
			});
			if (!wantCur) return out;
			return self.readText(info.buffer).then(function(buf) {
				if (sel == 'all' && !parts.some(function(p) { return p.seq == info.current; }))
					out.push(bootMark(info.current));
				return out.concat((buf || '').split('\n').filter(function(l) { return l !== ''; }));
			});
		});
	},

	/* satellite: each boot with a separate request (the current one already includes the unflushed buffer) */
	collectRemote: function(sel) {
		var self = this, info = this.info, mac = this.src;
		var seqs = (info.boots || []).map(function(b) { return b.seq; });
		if (seqs.indexOf(info.current) < 0) seqs.push(info.current);
		seqs = seqs.filter(function(q) { return sel == 'all' || +sel == q; }).sort(function(a, b) { return a - b; });
		return Promise.all(seqs.map(function(q) {
			return callMeshLog(mac, q).then(function(r) {
				if (!r || r.error || !r.path) throw new Error((r && r.error) || _('no reply'));
				return self.readText(r.path);
			});
		})).then(function(texts) {
			var out = [];
			seqs.forEach(function(q, i) {
				if (sel == 'all') out.push(bootMark(q));
				out = out.concat((texts[i] || '').split('\n').filter(function(l) { return l !== ''; }));
			});
			return out;
		});
	},

	handleShow: function() {
		var g = function(id) { return document.getElementById(id); };
		var sel = g('lg-boot').value, mode = document.querySelector('input[name="lg-mode"]:checked').value;
		var n = Math.max(1, +g('lg-lines').value || 200), from = inputKey(g('lg-from').value), to = inputKey(g('lg-to').value);
		var text = g('lg-text').value.trim().toLowerCase(), onlyErr = g('lg-err').checked, maskNet = g('lg-mask').checked;
		var secrets = [ uci.get('network', 'wan', 'username'), uci.get('network', 'wan', 'password') ].filter(function(s) {
			return s && String(s).length >= 3;
		});
		var self = this, out = g('lg-out');

		out.value = _('Loading…');
		return this.collect(sel).then(function(lines) {
			var res = lines.filter(function(l) {
				if (/^===== /.test(l)) return true;
				if (onlyErr && !ERR_RE.test(l)) return false;
				if (text && l.toLowerCase().indexOf(text) < 0) return false;
				if (mode == 'period') {
					var k = lineKey(l);
					if (k == null) return false;
					if (from && k < from) return false;
					if (to && k > to + 59) return false;
				}
				return true;
			});
			/* remove boot headers with nothing left after them */
			res = res.filter(function(l, i) { return !/^===== /.test(l) || (res[i + 1] && !/^===== /.test(res[i + 1])); });
			if (mode == 'last') res = res.slice(-n);
			res = res.map(function(l) { return maskLine(l, secrets, maskNet); });

			var st = self.status || {}, sat = self.src && self.src != 'local', descr = mode == 'last' ? _('last %d lines').format(n) :
				mode == 'period' ? _('period %s – %s').format((g('lg-from').value || '…').replace('T', ' '), (g('lg-to').value || '…').replace('T', ' ')) : _('all lines');
			var head = [
				'# ' + (sat ? _('MH7601 log of satellite %s').format(self.srcName[self.src] || self.src) : _('MH7601 log')) + ': ' +
					(sel == 'all' ? _('all boots') : _('boot #%s').format(sel)) + ', ' + descr +
					(text ? ', ' + _('filter "%s"').format(text) : '') + (onlyErr ? ', ' + _('errors/warnings only') : '') + ', ' +
					_('lines: %d').format(res.filter(function(l) { return !/^===== /.test(l); }).length),
				'# ' + (sat ? '' : _('firmware %s').format(st.firmware || '?') + ', ') + _('router time %s').format(mh.dateTime(self.info.now || 0)) +
					', ' + _('uptime %d min').format(Math.round((self.info.uptime || 0) / 60)) + ', ' +
					((st.sys && st.sys.ntp == 'synced') ? _('NTP OK') : _('NTP not synchronized (time may lag)'))
			];
			out.value = head.concat(res).join('\n');
			g('lg-count').textContent = _('Lines: %d, size %s').format(res.length, kb(out.value.length));
		}).catch(function(e) {
			out.value = _('Error reading the log: %s').format(e.message);
		});
	},

	handleCopy: function() {
		var out = document.getElementById('lg-out');
		if (!out.value) return;
		var done = function() { ui.addNotification(null, E('p', _('Copied to clipboard.')), 'info'); };
		if (navigator.clipboard && window.isSecureContext)
			return navigator.clipboard.writeText(out.value).then(done, function() { out.select(); document.execCommand('copy'); done(); });
		out.select();
		document.execCommand('copy');
		done();
	},

	handleDownload: function() {
		var out = document.getElementById('lg-out'), d = new Date();
		if (!out.value) return;
		var a = E('a', {
			'href': URL.createObjectURL(new Blob([ out.value + '\n' ], { type: 'text/plain;charset=utf-8' })),
			'download': 'mh7601-log-' + (this.src && this.src != 'local' ? (this.srcName[this.src] || 'sat') + '-' : '') + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.txt'
		});
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
	},

	render: function(data) {
		var info = data[0] || {}, m, s, o, self = this;
		this.info = this.localInfo = info;
		this.status = data[1] || {};
		this.src = 'local';
		this.srcName = {};
		var opts = this.bootOptions(info);

		/* mesh satellites (only those that are up) */
		var sats = ((data[4] || {}).nodes || []).filter(function(n) { return n.state == 'joined'; });
		var srcOpts = [ E('option', { 'value': 'local' }, _('This router')) ].concat(sats.map(function(n) {
			self.srcName[n.mac] = n.name || n.ip;
			return E('option', { 'value': n.mac }, _('Satellite %s (%s)').format(n.name || '', n.ip));
		}));

		var now = info.now || Math.floor(Date.now() / 1000);
		var radio = function(v, label, checked) {
			return E('label', { 'style': 'margin-right:1.5em' }, [
				E('input', { 'type': 'radio', 'name': 'lg-mode', 'value': v, 'checked': checked ? '' : null }), ' ', label
			]);
		};
		var field = function(title, widget, descr) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, title),
				E('div', { 'class': 'cbi-value-field' }, [ widget, descr ? E('div', { 'class': 'cbi-value-description' }, descr) : '' ])
			]);
		};

		var viewer = E('div', { 'class': 'cbi-section' }, [
			E('h3', _('View and copy')),
			sats.length ? field(_('Router'), E('select', { 'id': 'lg-src', 'class': 'cbi-input-select',
				'change': ui.createHandlerFn(this, 'handleSource') }, srcOpts),
				_('The satellite log is fetched from it on request (not stored in the flash of this router).')) : '',
			field(_('Boot'), E('select', { 'id': 'lg-boot', 'class': 'cbi-input-select' }, opts),
				_('Each router reboot = a separate log.')),
			field(_('What to show'), E('div', [
				radio('all', _('everything'), false), radio('last', _('last lines'), true), radio('period', _('for a period'), false)
			])),
			field(_('Number of lines'), E('input', { 'id': 'lg-lines', 'type': 'number', 'min': 1, 'value': 200, 'class': 'cbi-input-text', 'style': 'width:8em' })),
			field(_('Period'), E('div', [
				E('input', { 'id': 'lg-from', 'type': 'datetime-local', 'value': toInput(now - 3600) }), ' – ',
				E('input', { 'id': 'lg-to', 'type': 'datetime-local', 'value': toInput(now + 60) })
			]), _('By router time. After a reboot without internet the router clock may lag (up to the save interval ' +
				'+ reboot time) until NTP corrects it: look for the line “NTP: time corrected”.')),
			field(_('Filter'), E('input', { 'id': 'lg-text', 'type': 'text', 'class': 'cbi-input-text', 'placeholder': _('for example pppd, wifi, led-status') })),
			field('', E('div', [
				E('label', { 'style': 'margin-right:1.5em' }, [ E('input', { 'id': 'lg-err', 'type': 'checkbox' }), ' ' + _('errors and warnings only') ]),
				E('label', [ E('input', { 'id': 'lg-mask', 'type': 'checkbox', 'checked': '' }), ' ' + _('hide MAC addresses and external IPs') ])
			]), _('The PPPoE login and password are always hidden.')),
			E('div', { 'class': 'cbi-page-actions', 'style': 'text-align:left' }, [
				E('button', { 'class': 'btn cbi-button-action', 'click': ui.createHandlerFn(this, 'handleShow') }, _('Show')), ' ',
				E('button', { 'class': 'btn cbi-button', 'click': ui.createHandlerFn(this, 'handleCopy') }, _('Copy')), ' ',
				E('button', { 'class': 'btn cbi-button', 'click': ui.createHandlerFn(this, 'handleDownload') }, _('Download file')), ' ',
				E('span', { 'id': 'lg-count', 'style': 'margin-left:1em' })
			]),
			E('textarea', { 'id': 'lg-out', 'readonly': '', 'wrap': 'off', 'rows': 24,
				'style': 'width:100%;font-family:monospace;font-size:12px;white-space:pre' })
		]);

		/* storage settings (UCI mh7601.log) */
		m = new form.Map('mh7601', _('Log'),
			_('The router log is stored in flash and survives reboots. To send the log for diagnostics, ' +
			'choose what to show, press “Show” and “Copy”.'));
		s = m.section(form.NamedSection, 'log', 'log', _('Storage'));
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('Store the log in flash'));
		o.rmempty = false;
		o.default = '1';

		o = s.option(form.ListValue, 'interval', _('How often to save'),
			_('Also always on reboot. Less often = fewer flash writes, but more is lost on a sudden ' +
			'power loss.'));
		[ [ '60', _('every minute') ], [ '300', _('every %d min').format(5) ], [ '900', _('every %d min').format(15) ], [ '1800', _('every %d min').format(30) ] ].forEach(function(x) { o.value(x[0], x[1]); });
		o.default = '300';

		o = s.option(form.ListValue, 'max_kb', _('Maximum size of all logs'));
		[ [ '256', _('%s KB').format(256) ], [ '512', _('%s KB').format(512) ], [ '1024', _('%s MB').format(1) ], [ '2048', _('%s MB').format(2) ], [ '4096', _('%s MB').format(4) ] ].forEach(function(x) { o.value(x[0], x[1]); });
		o.default = '1024';

		o = s.option(form.ListValue, 'max_days', _('Keep no longer than'));
		[ [ '3', _('3 days') ], [ '7', _('7 days') ], [ '14', _('14 days') ], [ '30', _('30 days') ], [ '0', _('no time limit') ] ].forEach(function(x) { o.value(x[0], x[1]); });
		o.default = '14';

		var self = this;
		return m.render().then(function(node) {
			window.setTimeout(function() { self.handleShow(); }, 0);
			return E([], [ node, viewer ]);
		});
	}
});
