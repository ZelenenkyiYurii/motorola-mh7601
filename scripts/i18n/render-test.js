// Renders MH7601 views in node without a browser (stage 10.1): page text to compare "uk after translation = as before".
//   node render-test.js <router's cbi.js> <view.js> <common.js> <tr.json | -> <lang> <scenario name>
// _() and String.format come from the router's cbi.js (the same code as in the browser), translation: TR from our .lmo.
// LuCI stubs record everything visible: the E() tree, form (Map/section/option/value/description, results of
// cfgvalue and validate on samples), ui.showModal/addNotification. Page data: render-data.js.
'use strict';
const fs = require('fs'), path = require('path');
const [cbi, viewFile, commonFile, trFile, lang, scen] = process.argv.slice(2);
const DATA = require(path.join(__dirname, 'render-data.js'))[scen];
if (!DATA) { console.error('no scenario ' + scen + ' in render-data.js'); process.exit(2); }

const out = [];
const log = s => out.push(s);

// --- browser environment ---
global.window = global;
global.document = {
	documentElement: { getAttribute: () => lang },
	getElementById: id => BYID[id] || null,
	querySelector(sel) {	// only 'input[name="x"]:checked' (radio buttons)
		const m = /^input\[name="([^"]+)"\]:checked$/.exec(sel);
		return m ? ALL.find(e => e.tag == 'input' && e.a.name == m[1] && e.checked) || null : null;
	},
	querySelectorAll: () => [],
	head: { appendChild() {} }, body: { appendChild() {}, removeChild() {} }, hidden: false, addEventListener() {},
	execCommand() {}
};
window.location = { reload: () => log('location.reload()') };
const BYID = {}, ALL = [];
global.TR = trFile == '-' ? undefined : JSON.parse(fs.readFileSync(trFile, 'utf8'));

// --- _() and format from the router's cbi.js ---
const src = fs.readFileSync(cbi, 'utf8');
function grab(start) {
	let i = src.indexOf('{', start), d = 0;
	for (let j = i; j < src.length; j++) {
		d += src[j] == '{' ? 1 : src[j] == '}' ? -1 : 0;
		if (!d) return src.slice(start, j + 1);
	}
}
for (const n of ['u16', 's8', 'sfh', 'trimws', '_'])
	(0, eval)(grab(src.indexOf('function ' + n + '(')));
(0, eval)(grab(src.indexOf('String.prototype.format')));

// --- E(): tree -> text ---
function E(tag, a, c) {
	if (Array.isArray(a) || typeof a != 'object' || a == null || a.__el) { c = a; a = {}; }
	const el = { __el: 1, tag: Array.isArray(tag) ? 'frag' : tag, a, c: [] };
	if (Array.isArray(tag) && tag.length && c == null) c = tag;
	// as LuCI dom.append: flattens one level only; a nested array becomes text ("[object HTMLSpanElement],…")
	el.c = (c == null ? [] : [].concat(c)).map(x => Array.isArray(x) ? '!!NESTED-ARRAY ' + x.map(y => y && y.__el ? '[object ' + y.tag + ']' : String(y)).join(',') : x);
	el.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
	el.querySelectorAll = () => []; el.querySelector = () => null; el.appendChild = x => el.c.push(x);
	el.setAttribute = (k, v) => { el.a[k] = v; if (k == 'id') BYID[v] = el; }; el.addEventListener = () => {};
	el.select = () => {};
	// minimal DOM: value/checked/textContent/innerHTML (pages draw data after render)
	Object.defineProperty(el, 'value', {
		get() {
			if (el._value !== undefined) return el._value;
			if (el.a.value != null) return String(el.a.value);
			if (el.tag == 'select') { const o = el.c.find(x => x && x.__el && x.tag == 'option'); return o ? String(o.a.value) : ''; }
			return '';
		},
		set(v) { el._value = String(v); }
	});
	Object.defineProperty(el, 'checked', { get: () => el.a.checked != null && el.a.checked !== false, set(v) { el.a.checked = v ? '' : null; } });
	Object.defineProperty(el, 'textContent', { get: () => txt(el).map(l => l.trim()).join(' '), set(v) { el.c = [String(v)]; } });
	Object.defineProperty(el, 'innerHTML', { get: () => '', set(v) { el.c = v ? [String(v)] : []; } });
	if (a.id) BYID[a.id] = el;
	ALL.push(el);
	return el;
}
global.E = E;
const SHOW_ATTR = ['title', 'placeholder', 'value', 'data-title', 'alt', 'selected', 'disabled', 'href'];
function txt(n, ind) {
	ind = ind || '';
	if (n == null || n === '' || n === false) return [];
	if (typeof n == 'function') return [];
	if (Array.isArray(n)) return [].concat(...n.map(x => txt(x, ind)));
	if (typeof n != 'object') return [ind + String(n)];
	if (n.__form) return [ind + '[form.render]'];
	if (!n.__el) return [ind + JSON.stringify(n)];
	const attrs = SHOW_ATTR.filter(k => n.a[k] != null && typeof n.a[k] != 'function').map(k => k + '=' + n.a[k]);
	const head = n.tag == 'frag' ? [] : [ind + '<' + n.tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>'];
	return head.concat(...n.c.map(x => txt(x, n.tag == 'frag' ? ind : ind + '  ')));
}

// --- form: records the structure; after render calls cfgvalue/validate ---
const options = [];
const recorder = (kind, fields) => new Proxy(fields, {
	set(t, p, v) {
		t[p] = v;
		if (typeof v != 'function' && !['rmempty', 'optional', 'default', 'datatype', 'forcewrite', 'addremove', 'anonymous', 'password'].includes(p))
			log(kind + '.' + p + ' = ' + JSON.stringify(v));
		return true;
	}
});
// API as in LuCI 22.03 (the router's form.js): a section has no formvalue(sid, option), only map.lookupOption
function Section(stype, args, map) {
	const sid = stype == 'NamedSection' ? args[0] : null;
	log('section ' + stype + ' ' + args.map(x => JSON.stringify(x)).join(' '));
	const s = recorder('section', {
		option(type, name, title, desc) { return mkOption(type, name, title, desc, null, s, map); },
		__sid: sid,
		taboption(tab, type, name, title, desc) { return mkOption(type, name, title, desc, tab, s, map); },
		tab(name, title, desc) { log('tab ' + name + ' ' + JSON.stringify(title) + (desc ? ' ' + JSON.stringify(desc) : '')); },
		filter: null
	});
	return s;
}
function mkOption(type, name, title, desc, tab, section, map) {
	log('option ' + (type && type.__t) + ' ' + name + (tab ? ' @' + tab : '') + ' ' + JSON.stringify(title) + (desc ? ' ' + JSON.stringify(desc) : ''));
	const o = recorder('  ' + name, Object.assign({
		__name: name,
		value(k, l) { log('  ' + name + ' value ' + k + (l != null ? ' = ' + JSON.stringify(l) : '')); },
		depends() { Object.defineProperty(this, '__dep', { value: 1, configurable: true }); }, cfgvalue: null, validate: null, cbid: sid => 'cbid.x.' + sid + '.' + name,
		formvalue() { const f = DATA.formvalue || {}; return name in f ? f[name] : this.default; }
	}, (type && type.__proto_fields) || {}));
	Object.defineProperty(o, 'section', { value: section }); Object.defineProperty(o, 'map', { value: map });
	Object.defineProperty(o, '__type', { value: type && type.__t });
	options.push(o);
	return o;
}
function FormMap(config, title, desc) {
	log('Map ' + config + ' ' + JSON.stringify(title) + (desc ? ' ' + JSON.stringify(desc) : ''));
	const m = recorder('map', {
		__config: config,
		section(type, ...args) { return Section(type && type.__t, args, m); },
		lookupOption(name) { const o = options.find(x => x.__name == name); return o ? [ o, 'x' ] : null; },
		render() { return Promise.resolve({ __form: 1 }); }
	});
	return m;
}
const formType = t => ({ __t: t, extend: proto => Object.assign(formType(t + '+'), { __proto_fields: proto }) });
const form = new Proxy({}, { get: (t, p) => p == 'Map' || p == 'JSONMap' ? FormMap : formType(p) });

// --- uci, ui, rpc, poll, L ---
const U = DATA.uci || {};
const uci = {
	load: () => Promise.resolve(), get(c, s, o) { const x = (U[c] || {})[s]; return x == null ? null : o == null ? x : x[o] == null ? null : x[o]; },
	set(c, s, o, v) { log('uci.set ' + [c, s, o, v].join(' ')); }, unset(c, s, o) { log('uci.unset ' + [c, s, o].join(' ')); },
	sections(c, type) { return Object.entries(U[c] || {}).filter(([k, v]) => !type || v['.type'] == type).map(([k, v]) => Object.assign({ '.name': k }, v)); },
	save: () => Promise.resolve(), apply: () => Promise.resolve(), add: () => 'new'
};
function anyProxy(name) {
	const f = function() {};
	return new Proxy(f, {
		get(t, p) {
			if (p == 'then') return undefined;
			if (p == Symbol.toPrimitive) return () => name;
			return anyProxy(name + '.' + String(p));
		},
		apply(t, self, args) {
			const vis = args.filter(a => a != null && typeof a != 'function');
			log(name + '(' + ')');
			vis.forEach(a => txt(a, '  ').forEach(l => log(l)));
			return anyProxy(name + '()');
		}
	});
}
const ui = anyProxy('ui');
const rpc = { declare: o => () => Promise.resolve(JSON.parse(JSON.stringify((DATA.rpc || {})[o.method] || {}))) };
global.confirm = m => { log('confirm:'); String(m).split('\n').forEach(l => log('  ' + l)); return true; };
global.alert = m => log('alert: ' + m);
const poll = { add() {}, start() {}, stop() {} };
global.L = {
	resolveDefault: (p, d) => Promise.resolve(p).catch(() => d), url: (...p) => '/' + p.join('/'), resource: p => p, env: {}, bind: (f, s) => f.bind(s),
	ui, uci, isObject: x => x && typeof x == 'object', toArray: x => x == null ? [] : [].concat(x)
};
const view = { extend: o => Object.assign({ handleSave: () => Promise.resolve() }, o) };

// --- loading modules ---
function load(file, deps) {
	const code = fs.readFileSync(file, 'utf8');
	const names = [], vals = [];
	for (const m of code.matchAll(/^'require ([\w.]+)(?: as (\w+))?';/gm)) {
		const mod = m[1], as = m[2] || mod.split('.').pop();
		names.push(as);
		vals.push(deps[mod] !== undefined ? deps[mod] : anyProxy(as));
	}
	return new Function(...names, code)(...vals);
}
const base = { baseclass: { extend: o => o } };
const mh = load(commonFile, base);
const fsStub = { read: p => (DATA.fs || {})[p] != null ? Promise.resolve(DATA.fs[p]) : Promise.reject(new Error('ENOENT ' + p)) };
const deps = { view, form, uci, rpc, poll, ui, fs: fsStub, baseclass: base.baseclass, 'view.mh7601.common': mh };
const settle = () => new Promise(r => setTimeout(r, 30));	// let setTimeout/then run after render
function dumpIds(title) {
	for (const id of DATA.dump || []) {
		const el = BYID[id];
		log('-- #' + id + (title ? ' (' + title + ')' : '') + ':');
		if (!el) { log('  (none)'); continue; }
		if (el._value !== undefined) el._value.split('\n').forEach(l => log('  ' + l));
		else txt(el, '  ').forEach(l => log(l));
	}
}

(async () => {
	const v = load(viewFile, deps);
	const page = await v.render(DATA.render);
	txt(page).forEach(l => log(l));
	await settle();
	dumpIds();
	for (const o of options) {
		// LuCI 22.03 (form.js): widget optional = optional || rmempty; a required field that is empty in uci (and not
		// hidden by depends) makes "Save" of the whole page fail with "contains an invalid input value"
		if (/^(Value|ListValue)$/.test(o.__type) && o.rmempty === false && !o.optional && !o.__dep && o.cfgvalue == null && o.default == null &&
		    o.section && o.section.__sid && o.map && o.map.__config) {
			const cur = uci.get(o.map.__config, o.section.__sid, o.__name);
			if (cur == null || cur === '') log('!!REQUIRED-EMPTY ' + o.map.__config + '.' + o.section.__sid + '.' + o.__name);
		}
		if (typeof o.cfgvalue == 'function') log('cfgvalue ' + o.__name + ' -> ' + JSON.stringify(o.cfgvalue(DATA.sid || 'x')));
		if (typeof o.description == 'function') log('description ' + o.__name + ' -> ' + JSON.stringify(o.description()));
		if (typeof o.renderWidget == 'function') { log('widget ' + o.__name + ':'); txt(o.renderWidget(DATA.sid || 'x', 0), '  ').forEach(l => log(l)); }
		if (typeof o.validate == 'function')
			for (const s of (DATA.validate || {})[o.__name] || [])
				log('validate ' + o.__name + ' ' + JSON.stringify(s) + ' -> ' + JSON.stringify(o.validate(DATA.sid || 'x', s)));
	}
	for (const h of DATA.handlers || []) {	// 'name' or ['name', arguments…]
		const [name, ...args] = [].concat(h);
		if (name == '__set') { BYID[args[0]].value = args[1]; continue; }	// change a field before the next handler
		if (name == '__check') { BYID[args[0]].checked = args[1]; continue; }
		log('== ' + name);
		await v[name].apply(v, args.length ? args : [{}]);
		await settle();
		dumpIds(name);
	}
	console.log(out.join('\n'));
})().catch(e => { console.error(e); process.exit(1); });
