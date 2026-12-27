// Scenarios for render-test.js: view = file in view/mh7601/, render = render() argument, uci = configs,
// validate = samples for o.validate by option name, handlers = view methods after render ('name' or ['name', arguments…]),
// rpc = rpc replies by method name (the rest = {}).
// Made-up data (not from the routers): no MACs, SSIDs or addresses of this network.
'use strict';

const status = {
	mode: 'router', hostname: 'MH7601', led: 'online', firmware: '2.0.1.390', kernel: '4.19.183', uptime: 93784,
	wan: { carrier: 1, up: 1, proto: 'pppoe', ipaddr: '10.1.2.3', mask: 32, gateway: '10.0.0.1', dns: '1.1.1.1', uptime: 3725, mac: 'aa:bb:cc:00:00:20' },
	radios: [
		{ ifname: 'wl0', band: '2.4 GHz', up: 1, ssid: 'TestNet', chanspec: '6/20', clients: 3 },
		{ ifname: 'wl1', band: '5 GHz', up: 0, ssid: 'TestNet', clients: 0 },
		{ ifname: 'wl0.1', band: '2.4 GHz (гість)',	// rpcd before 10.1 ('гість' = guest); after the "backend" step: band '2.4 GHz', guest: 1
			 up: 1, ssid: 'Guest', chanspec: '6/20', clients: 1 }
	],
	sys: { load: '0.10 0.20 0.30', cpus: 2, mem_total: 249672, mem_avail: 53492, flash_total: 17203, flash_used: 1331,
		tmp_total: 124836, tmp_used: 964, conn: 120, conn_max: 7680, wan_rx: 123456789, wan_tx: 2345678,
		now: 1798030800, ntp: 'synced' }
};
const down = Object.assign({}, status, { wan: { carrier: 1, up: 0, proto: 'pppoe' } });

const wireless = {
	default_wl0: { '.type': 'wifi-iface', ssid: 'TestNet', key: 'secret123', encryption: 'sae-mixed' },
	default_wl1: { '.type': 'wifi-iface', ssid: 'TestNet5', key: 'secret123', encryption: 'sae-mixed', disabled: '1' }
};

const C = n => 'aa:bb:cc:00:00:' + n;	// made-up MACs
const own = { clients: [
	{ mac: C('01'), name: 'Phone', ip: '192.168.9.20', link: '5 GHz', rssi: -50, tx_rate: 866000, rx_rate: 6000, connected: 3700,
		tx_bytes: 123456789, rx_bytes: 2345678, auth: 'WPA3' },
	{ mac: C('02'), ip: '192.168.9.21', link: '2.4 GHz (гість)', rssi: -80, tx_rate: 500, rx_rate: 72000, connected: 30,
		tx_bytes: 500, rx_bytes: 2048, auth: 'WPA2' },
	{ mac: C('03'), name: 'PC', ip: '192.168.9.30', link: 'кабель', state: 'REACHABLE' },
	{ mac: C('04'), ip: '192.168.9.3', link: 'кабель', state: 'STALE' },
	{ mac: C('05'), name: 'Laptop', ip: '192.168.9.40', link: 'кабель', state: 'REACHABLE' }
] };
const meshClients = { now: 1000, nodes: [
	{ ip: '192.168.9.3', name: 'MH7601-AP2', seen: 990, data: { clients: { clients: [
		{ mac: C('05'), link: '5 GHz', rssi: -60, tx_rate: 400000, rx_rate: 200000, connected: 100, tx_bytes: 1, rx_bytes: 2048, auth: 'WPA2' },
		{ mac: C('06'), link: 'кабель' } ] } } },
	{ ip: '192.168.9.4', name: 'MH7601-AP3', seen: 100 }
] };

const joined = { mac: C('10'), name: 'MH7601-AP2', state: 'joined', mode: 'ap', ip: '192.168.9.2', seen: 990, clients: 4,
	bh: 'eth', backhaul: 'wifi', serial: 'S123' };
const meshList = { now: 1000, bh_experimental: 1, bh_state: 'ok', bh_role: 'off', nodes: [
	joined,
	{ mac: C('11'), state: 'candidate', addr: '192.168.9.150', seen: 900, host: 'MH7601' },
	{ mac: C('12'), name: 'AP3', state: 'approved', mode: 'ap', seen: 995, ip: '192.168.9.4' },
	{ mac: C('13'), name: 'AP4', state: 'joined', seen: 500, mode: 'ap', ip: '192.168.9.5', bh: 'wifi', bhrssi: -60, backhaul: 'eth' },
	{ mac: C('14'), name: 'AP5', state: 'joined', seen: 995, mode: 'ap', ip: '192.168.9.6', bh: 'wifi', bhrssi: -58, backhaul: 'eth' }
] };
const meshRep = { nodes: [ { mac: C('10'), seen: 990, data: { status: { uptime: 5000, led: 'online',
	sys: { load: '0.5 0.4 0.3', mem_total: 1000, mem_avail: 400 },
	radios: [ { band: '2.4 GHz', up: 1, chanspec: '1/20' }, { band: '5 GHz', up: 0 } ] } } } ] };

const T0 = 1790000000;	// September 2026: dates older than "today" (date format, not just time)
const actUci = on => ({ mh7601: { activity: { '.type': 'activity', enabled: on ? '1' : '0', retention_h: '24' } } });
const domains = [
	[ '192.168.9.20', 'example.com', 42, T0, T0 + 600 ], [ '192.168.9.20', 'cdn.example.net', 7, T0 + 60, T0 + 120 ],
	[ '192.168.9.21', 'example.org', 3, T0, T0 + 30 ] ].map(r => r.join('\t')).join('\n') + '\n';
const ips = [
	[ '192.168.9.20', '93.184.216.34', 'tcp/443', 'example.com', T0, T0 + 600 ],
	[ '192.168.9.21', '1.1.1.1', 'udp/53', '-', T0, T0 + 30 ] ].map(r => r.join('\t')).join('\n') + '\n';
const leases = '1800000000 aa:bb:cc:00:00:01 192.168.9.20 Phone *\n1800000000 aa:bb:cc:00:00:02 192.168.9.21 * *\n';
const actFs = d => ({ '/tmp/mh7601-act/domains.tsv': d ? domains : '', '/tmp/mh7601-act/ips.tsv': d ? ips : '',
	'/tmp/mh7601-act/status': d ? (T0 + 600) + ' 3 2\n' : '', '/tmp/dhcp.leases': leases });

const L1 = 'Sun Nov 29 14:54:33 2026 daemon.err pppd[123]: authentication failed for user secretlogin from aa:bb:cc:dd:ee:ff',
	L2 = 'Sun Nov 29 14:55:01 2026 daemon.notice netifd: wan up 8.8.8.8 via 192.168.9.1',
	L3 = 'Sun Nov 29 18:00:01 2026 user.notice mh7601-time: NTP: time corrected by 3 s (stratum 2)';
const logInfo = { current: 12, now: T0, uptime: 7200, buffer: '/tmp/mh7601-log.buf', boots: [
	{ seq: 11, path: '/etc/mh7601/log/boot-00011.log', first: 'Sun Nov 29 14:54:33 2026', last: 'Sun Nov 29 18:00:01 2026', size: 20480 },
	{ seq: 12, path: '/etc/mh7601/log/boot-00012.log', first: 'Sun Nov 29 18:05:00 2026', last: 'Sun Nov 29 19:00:00 2026', size: 2048000 } ] };
const logFs = { '/etc/mh7601/log/boot-00011.log': L1 + '\n' + L2 + '\n', '/etc/mh7601/log/boot-00012.log': L3 + '\n',
	'/tmp/mh7601-log.buf': L2 + '\n', '/tmp/mh7601-satlog/2.txt': L3 + '\n', '/tmp/mh7601-satlog/3.txt': L1 + '\n' };
const logUci = { mh7601: { log: { '.type': 'log', enabled: '1', interval: '300', max_kb: '1024', max_days: '14' } },
	network: { wan: { '.type': 'interface', username: 'secretlogin', password: 'pw12345' } } };
const sat = { state: 'joined', mac: 'aa:bb:cc:00:00:10', name: 'AP2', ip: '192.168.9.2' };

const sysUci = mode => ({
	led_status: { main: { '.type': 'led_status', brightness: 'standard', sync: '1' }, online: { '.type': 'state', color: 'white', mode: 'steady' },
		wan_down: { '.type': 'state', color: 'purple', mode: 'fast' } },
	system: { s1: { '.type': 'system', zonename: 'Europe/Kiev' }, ntp: { '.type': 'timeserver', enabled: '1', server: ['0.pool.ntp.org'] } },
	mh7601: { main: { '.type': 'mh7601', mode, ap_ipaddr: '192.168.9.2', ap_gateway: '192.168.9.1' } } });
const zones = ['UTC', 'Europe/Kiev', 'Europe/Warsaw', 'Europe/Isle_of_Man'];
const sysRpc = { mode_plan: { plan: 'network.lan.ipaddr=192.168.9.2\nnetwork.wan.disabled=1' }, set_lang: { ok: 1 }, led_preview: { ok: 1 } };

// rpcd format after 10.1: link 'wired', guest = guest:1 (compared by hand: old view + own/meshClients = new view + this)
const v2 = c => Object.assign({}, c, c.link == 'кабель' ? { link: 'wired' } : /\(гість\)/.test(c.link || '') ? { link: c.link.replace(' (гість)', ''), guest: 1 } : {});
const ownV2 = { clients: own.clients.map(v2) };
const meshClientsV2 = JSON.parse(JSON.stringify(meshClients));
meshClientsV2.nodes[0].data.clients.clients = meshClientsV2.nodes[0].data.clients.clients.map(v2);

module.exports = {
	overview: { view: 'overview', render: [status, { pending: 1, remaining: 250 }] },
	'overview-mesh': { view: 'overview', render: [ Object.assign({}, status, {
			sys: Object.assign({ cpu_busy: '1000', cpu_total: '50000', temp: 48380 }, status.sys),
			radios: status.radios.map((r, i) => i < 2 ? Object.assign({ temp: 37 + i }, r) : r) }), {},
		[ ownV2, { now: 1000, nodes: [
			Object.assign({}, meshClientsV2.nodes[0], { data: Object.assign({}, meshClientsV2.nodes[0].data, meshRep.nodes[0].data) }),
			meshClientsV2.nodes[1] ] } ] ] },
	'overview-ap': { view: 'overview', render: [ Object.assign({}, status, { mode: 'ap' }), {}, [ ownV2, { now: 1000, nodes: [] } ] ] },

	wan: {
		view: 'wan', render: status, sid: 'wan',
		uci: { mh7601: { main: { mode: 'router' } }, network: { wan: { '.type': 'interface', proto: 'pppoe', ifname: 'eth0.835' } } },
		validate: { username: ['', 'user'], password: ['', 'x'],
			macaddr: ['', 'aa:bb:cc:00:00:21', 'AA:BB:CC:00:00:21', 'ab:bb:cc:00:00:21', '00:00:00:00:00:00', 'aabbcc000021', 'aa:bb:cc:00:00'] }
	},
	'wan-down': { view: 'wan', render: down, sid: 'wan', uci: { mh7601: { main: { mode: 'router' } }, network: { wan: { ifname: 'eth0' } } } },
	'wan-ap': { view: 'wan', render: status, uci: { mh7601: { main: { mode: 'ap' } } } },

	wifi: {
		view: 'wifi', render: [status, null, { role: 'off' }], uci: { wireless },
		validate: {
			_ssid: ['', 'Net', 'Дуже довга назва мережі кирилицею'],
			_ssid5: [''],
			_key: ['', 'пароль12', 'short', 'abcdefghijklmnopqrstuvwxyz', 'goodpass1']
		},
		handlers: ['handleSaveApply']
	},
	'wifi-bh': { view: 'wifi', render: [status, null, { role: 'sat' }], uci: { wireless } },

	clients: { view: 'clients', render: [own, meshClients] },
	'clients-v2': { view: 'clients', render: [ownV2, meshClientsV2] },
	// 10.2c: reserved addresses (router mode): Phone has one, PC does not -> button; IP validation in the table
	'clients-res': { view: 'clients', sid: 'h2', render: [ownV2, {}],
		uci: { mh7601: { main: { '.type': 'mh7601', mode: 'router' } }, network: { lan: { '.type': 'interface', ipaddr: '192.168.9.1', netmask: '255.255.255.0' } },
			dhcp: { h1: { '.type': 'host', name: 'Phone', mac: C('01'), ip: '192.168.9.20' }, h2: { '.type': 'host', mac: C('05'), ip: '192.168.9.41' } } },
		validate: { ip: ['192.168.9.50', '192.168.9.20', '192.168.9.1', '10.0.0.5', '192.168.9.255', '192.168.9.0', ''] } },
	// block: Laptop (05) blocked, another blocked device not connected; Block action -> rpcd client_block
	'clients-blk': { view: 'clients', render: [ownV2, {}],
		uci: { mh7601: { main: { '.type': 'mh7601', mode: 'router' } }, network: { lan: { '.type': 'interface', ipaddr: '192.168.9.1' } },
			dhcp: { h1: { '.type': 'host', name: 'TV', mac: C('09'), ip: '192.168.9.60' } },
			firewall: { b1: { '.type': 'rule', name: 'mh7601-block', src_mac: C('05') }, b2: { '.type': 'rule', name: 'mh7601-block', src_mac: C('09') } } },
		rpc: { client_block: { ok: 1 } } },
	'clients-res-ap': { view: 'clients', render: [ownV2, {}], uci: { mh7601: { main: { '.type': 'mh7601', mode: 'ap' } } } },
	// satellite after 10.1: the main router and another satellite as "clients" with a role from rpcd (mesh-hosts.sh pseudo-leases)
	'clients-sat': { view: 'clients', render: [{ clients: [
		{ mac: C('20'), ip: '192.168.9.1', name: 'MH7601', mesh: 'main', link: 'wired', state: 'STALE' },
		{ mac: C('21'), ip: '192.168.9.3', name: 'MH7601-AP3', mesh: 'sat', link: 'wired', state: 'REACHABLE' },
		{ mac: C('22'), ip: '192.168.9.50', name: '', link: 'wired', state: 'REACHABLE' } ] }, {}] },
	'clients-empty': { view: 'clients', render: [{ clients: [] }, {}] },

	mesh: {
		view: 'mesh', render: [meshList, {}, meshRep],
		rpc: { mesh_approve: { ok: 1, ip: '192.168.9.7' }, mesh_backhaul: { ok: 1, main_restart: 1 } },
		handlers: [['handleApprove', C('11')], ['handleBackhaul', meshList.nodes[3], 'wifi'], ['handleBackhaul', joined, 'eth'],
			['handleForget', joined], ['handleForget', meshList.nodes[1]]]
	},
	// Wi-Fi backhaul toggle: off -> on (reload); on as EasyMesh controller, no satellite on Wi-Fi -> off (restore)
	'mesh-bh-off': { view: 'mesh', render: [Object.assign({}, meshList, { bh_experimental: 0, nodes: [meshList.nodes[4]] }), {}, {}],
		rpc: { set_ui: { ok: 1 } }, handlers: [['handleBhToggle', { bh_role: 'off' }, { target: { checked: true } }]] },
	'mesh-bh-main': { view: 'mesh', render: [Object.assign({}, meshList, { bh_role: 'main', nodes: [meshList.nodes[4]] }), {}, {}],
		rpc: { set_ui: { ok: 1, restore: 1 } }, handlers: [['handleBhToggle', { bh_role: 'main' }, { target: { checked: false } }]] },
	'mesh-fail': { view: 'mesh', render: [{ now: 1, nodes: [] }, {}, {}], handlers: [['handleApprove', C('11')]] },
	'mesh-ap': { view: 'mesh', render: [{}, { mode: 'ap', lan: '192.168.9.0' }, {}],
		rpc: { backhaul_status: { backhaul: 'wifi', bsta_rssi: -55, bsta_chanspec: '36/80', pending: 1 } } },
	'mesh-ap-eth': { view: 'mesh', render: [{}, { mode: 'ap' }, {}], rpc: { backhaul_status: { backhaul: 'eth' } } },

	activity: { view: 'activity', render: [null, domains, ips, (T0 + 600) + ' 3 2\n', leases], uci: actUci(1), fs: actFs(1),
		dump: ['ac-data'], rpc: { activity_clear: { ok: 1 } },
		handlers: ['handleCopy', 'handleClear', ['__set', 'ac-client', '192.168.9.20'], ['__set', 'ac-q', 'cdn'], 'renderData'] },
	'activity-off': { view: 'activity', render: [null, '', '', '', leases], uci: actUci(0), dump: ['ac-data'] },
	'activity-new': { view: 'activity', render: [null, '', '', '', ''], uci: actUci(1), dump: ['ac-data'] },

	log: { view: 'log', render: [logInfo, { firmware: '2.0.1.390', sys: { ntp: 'synced' } }, null, null, { nodes: [sat] }],
		uci: logUci, fs: logFs, dump: ['lg-out', 'lg-count', 'lg-boot'],
		rpc: { mesh_log_list: { current: 3, now: T0, uptime: 100, boots: [{ seq: 2, path: 'x', first: 'Sun Nov 29 10:00:00 2026',
			last: 'Sun Nov 29 11:00:00 2026', size: 900 }] }, mesh_log: { path: '/tmp/mh7601-satlog/3.txt' } },
		handlers: [['__set', 'lg-boot', 'all'], 'handleShow', ['__set', 'lg-text', 'pppd'], ['__check', 'lg-err', true], 'handleShow',
			['__check', 'lg-mask', false], ['__set', 'lg-text', ''], ['__check', 'lg-err', false], 'handleShow',
			['handleSource', { target: { value: 'aa:bb:cc:00:00:10' } }], 'handleCopy'] },
	'log-fail': { view: 'log', render: [{ current: 1, now: T0, uptime: 60, buffer: '/tmp/none', boots: [] }, {}, null, null, { nodes: [sat] }],
		uci: logUci, fs: {}, dump: ['lg-out', 'lg-count'],
		handlers: [['handleSource', { target: { value: 'aa:bb:cc:00:00:10' } }]] },

	system: { view: 'system', sid: 'online', uci: sysUci('router'), rpc: sysRpc,
		render: [{ led: 'online' }, zones, {}, T0, null, null, { mode: 'router', lan: '192.168.9.1' }, null],
		handlers: [['handleModeSwitch', 'ap'], ['handleModeSwitch', 'router'], 'handleReboot'] },
	// fresh install (10.5.B+): no ap_ipaddr/ap_gateway in uci (default .2/.1 of LAN) — the page must still save
	'system-fresh': { view: 'system', sid: 'online', uci: Object.assign(sysUci('router'), { mh7601: { main: { '.type': 'mh7601', mode: 'router' } } }), rpc: sysRpc,
		render: [{ led: 'online' }, zones, {}, T0, null, null, { mode: 'router', lan: '192.168.9.1' }, null] },
	// DHCP pool: end <= .254 (validate limit reads start via map.lookupOption)
	'system-lan': { view: 'system', sid: 'lan', uci: sysUci('router'), rpc: sysRpc, formvalue: { start: '100' },
		validate: { limit: [ '150', '160', 'x' ] },
		render: [{ led: 'online' }, zones, {}, T0, null, null, { mode: 'router', lan: '192.168.9.1' }, null] },
	'system-ap': { view: 'system', sid: 'wan_down', uci: sysUci('ap'), rpc: sysRpc,
		render: [{ led: 'wan_down' }, zones, {}, T0, null, null, { mode: 'ap', pending: 'ap', remaining: 200, lan: '192.168.9.2' }, null] },
	// new view only (there was no language switch before 10.1): node render-test.js … system-lang
	'system-lang': { view: 'system', sid: 'online', uci: sysUci('router'), rpc: sysRpc,
		render: [{ led: 'online' }, zones, {}, T0, null, null, { mode: 'router', lan: '192.168.9.1' }, null],
		handlers: [['handleLang', { target: { value: 'uk' } }], ['handleLang', { target: { value: 'en' } }]] },
	// 10.2: password (short, mismatched, good) and the standard menus switch
	'system-ui': { view: 'system', sid: 'online', uci: sysUci('router'), rpc: Object.assign({ setPassword: true, set_ui: { ok: 1 } }, sysRpc),
		render: [{ led: 'online' }, zones, {}, T0, null, null, { mode: 'router', lan: '192.168.9.1' }, null],
		handlers: [['__set', 'mh-pw1', 'short'], ['__set', 'mh-pw2', 'short'], 'handlePassword',
			['__set', 'mh-pw1', 'longpassword1'], ['__set', 'mh-pw2', 'longpassword2'], 'handlePassword',
			['__set', 'mh-pw2', 'longpassword1'], 'handlePassword',
			['handleAdvanced', { target: { checked: true } }]] }
};
