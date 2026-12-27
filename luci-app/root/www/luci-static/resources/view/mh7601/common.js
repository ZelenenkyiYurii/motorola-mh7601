'use strict';
'require baseclass';
'require poll';

// Shared code for MH7601 pages (not a menu page): panel CSS and "card" tables on narrow screens.
// Lives in view/mh7601/ so that the cache version (mtime of this folder's files in header.htm) also refreshes it.

return baseclass.extend({
	__init__: function() {
		if (document.getElementById('mh7601-css')) return;
		var v = L.env.resource_version ? '?v=' + L.env.resource_version : '';
		document.head.appendChild(E('link', { 'id': 'mh7601-css', 'rel': 'stylesheet',
			'href': L.resource('view/mh7601/mh7601.css') + v }));
		// PWA (stage 9.3): "Add to Home screen" shortcut with icon; inserted here, not in header.htm (vendor file)
		document.head.appendChild(E('link', { 'rel': 'manifest', 'href': L.resource('mh7601/manifest.json') + v }));
		document.head.appendChild(E('link', { 'rel': 'apple-touch-icon', 'href': L.resource('mh7601/icon-192.png') }));
		document.head.appendChild(E('meta', { 'name': 'theme-color', 'content': '#222222' }));
	},

	// Table with a header row -> on a phone each row becomes a card: first cell = card title,
	// the rest are labelled with the column name (data-title), empty "—" cells are hidden on a phone.
	cards: function(table) {
		var th = table.querySelectorAll('.tr.table-titles .th');
		table.classList.add('mh-table');
		table.querySelectorAll('.tr').forEach(function(tr) {
			if (tr.classList.contains('table-titles')) return;
			Array.prototype.forEach.call(tr.children, function(td, i) {
				var t = th[i] ? th[i].textContent.trim() : '';
				if (i > 0 && t) td.setAttribute('data-title', t);
				if (i > 0 && td.textContent.trim() == '—') td.classList.add('mh-na');
			});
		});
		return table;
	},

	// "Name: value" table (2 columns, no header), e.g. Overview.
	kv: function(table) {
		table.classList.add('mh-kv');
		return table;
	},

	// --- Language and formats (stage 10.1). Strings are English, translation: po/uk/mh7601.po -> mh7601.uk.lmo.
	// The page language is set by LuCI (<html lang>, from luci.main.lang).
	lang: function() {
		return (document.documentElement.getAttribute('lang') || 'en').toLowerCase().split('-')[0];
	},

	locale: function() {
		return this.lang() == 'uk' ? 'uk-UA' : 'en-GB';
	},

	// epoch (s) -> date and time in the browser's time zone
	dateTime: function(t) {
		return new Date(t * 1000).toLocaleString(this.locale());
	},

	date: function(d) {
		return d.toLocaleDateString(this.locale());
	},

	// duration: "45 s", "12 min", "3 h 5 min", "2 d 0 h 7 min"
	dur: function(s) {
		s = +s || 0;
		var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
		if (!d && !h && !m) return _('%d s').format(s);
		return (d ? _('%d d').format(d) + ' ' : '') + (d || h ? _('%d h').format(h) + ' ' : '') + _('%d min').format(m);
	},

	// time elapsed (s): "20 s ago", "5 min ago", "3 h ago"
	ago: function(s) {
		s = Math.max(0, +s || 0);
		return s < 60 ? _('%d s ago').format(s) : s < 3600 ? _('%d min ago').format(Math.floor(s / 60))
			: _('%d h ago').format(Math.floor(s / 3600));
	},

	// bytes: "512 B", "12 KB", "3.4 MB", "1.25 GB"
	bytes: function(b) {
		b = +b || 0;
		return b >= 1073741824 ? _('%s GB').format((b / 1073741824).toFixed(2))
			: b >= 1048576 ? _('%s MB').format((b / 1048576).toFixed(1))
			: b >= 1024 ? _('%s KB').format((b / 1024).toFixed(0)) : _('%s B').format(b);
	},

	// rate in kbit/s: "850 kbit/s", "12.5 Mbit/s", "300 Mbit/s"
	rate: function(kbps) {
		kbps = +kbps || 0;
		return kbps >= 1000 ? _('%s Mbit/s').format((kbps / 1000).toFixed(kbps >= 100000 ? 0 : 1))
			: _('%s kbit/s').format(Math.round(kbps));
	},

	FRESH: 120,	/* satellite report older than this (s) = satellite unreachable */

	isWired: function(c) { return c.link == 'wired' || c.link == 'кабель'; },	/* 'кабель': rpcd before stage 10.1 */

	/* one list: this router's Wi-Fi + satellites' Wi-Fi + wired (without satellite clients and the satellites themselves) */
	merge: function(own, mesh) {
		var self = this;
		var list = ((own && own.clients) || []).slice(), now = (mesh && mesh.now) || 0;
		var byMac = {}, sats = [];
		list.forEach(function(c) { c.ap = self.isWired(c) ? '' : _('this router'); byMac[c.mac] = c; });
		((mesh && mesh.nodes) || []).forEach(function(n) {
			var fresh = now - (n.seen || 0) < self.FRESH;
			sats.push({ ip: n.ip, name: n.name, fresh: fresh });
			if (!fresh) return;
			(((n.data || {}).clients || {}).clients || []).forEach(function(c) {
				if (self.isWired(c)) return;
				var w = byMac[c.mac];
				if (w && self.isWired(w)) {	/* the same device, seen here through the bridge */
					c.name = c.name || w.name; c.ip = c.ip || w.ip;
					list.splice(list.indexOf(w), 1);
				}
				c.ap = n.name || n.ip;
				list.push(c);
			});
		});
		list.forEach(function(c) {
			/* mesh routers: role from rpcd (main router's pseudo-leases, mesh-hosts.sh) or IP match with satellite reports */
			sats.forEach(function(s) { if (self.isWired(c) && c.ip && c.ip == s.ip) { c.mesh = 'sat'; c.name = c.name || s.name; } });
			if (c.mesh == 'sat') { c.name = _('%s (mesh satellite)').format(c.name || _('satellite')); c.sat = true; }
			else if (c.mesh == 'main') { c.name = _('%s (main router)').format(c.name || 'MH7601'); c.sat = true; }
		});
		return { list: list, sats: sats };
	},

	/* LuCI bar (cbi-progressbar): text in title, fill = pct (0–100) */
	bar: function(pct, text) {
		pct = Math.max(0, Math.min(100, Math.round(+pct || 0)));
		return E('div', { 'class': 'cbi-progressbar', 'title': text }, E('div', { 'style': 'width:' + pct + '%' }));
	},

	/* polling (poll) only while the tab is visible: less load on the router */
	pauseHidden: function() {
		if (this._paused) return;
		this._paused = true;
		document.addEventListener('visibilitychange', function() {
			if (document.hidden) poll.stop(); else poll.start();
		});
	},

	/* IPv4 -> number (null if not IPv4) */
	ip2n: function(ip) {
		var p = String(ip || '').split('.');
		if (p.length != 4) return null;
		for (var i = 0; i < 4; i++) if (!/^\d{1,3}$/.test(p[i]) || +p[i] > 255) return null;
		return ((+p[0] << 24) | (+p[1] << 16) | (+p[2] << 8) | +p[3]) >>> 0;
	},

	/* device address in the router's network (lanip/mask), not the router/network/broadcast address: true or error text */
	lanCheck: function(ip, lanip, mask) {
		var n = this.ip2n(ip), r = this.ip2n(lanip), m = this.ip2n(mask || '255.255.255.0');
		if (n == null) return _('Enter an IPv4 address, for example 192.168.1.50.');
		if (r == null || m == null) return true;
		if ((n & m) >>> 0 != (r & m) >>> 0 || n == r || (n & ~m) == 0 || ((n | m) >>> 0) == 0xffffffff)
			return _('The address must be in the router network (%s), not the address of the router itself.')
				.format(lanip + '/' + (mask || '255.255.255.0'));
		return true;
	}
});
