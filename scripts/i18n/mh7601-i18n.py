#!/usr/bin/env python3
"""MH7601 panel translations (stage 10.1): string extraction, checking, compiling .po -> .lmo.

  mh7601-i18n.py extract   _('…') from view/mh7601/*.js + menu.d titles -> po/templates/mh7601.pot,
                           updates po/uk/mh7601.po (existing translations are kept, obsolete ones are reported)
  mh7601-i18n.py check     all strings translated, %… placeholders match, .lmo up to date
  mh7601-i18n.py compile   po/uk/mh7601.po -> luci-app/root/usr/lib/lua/luci/i18n/mh7601.uk.lmo
  mh7601-i18n.py fill LANG TSV   translations from a "msgid<TAB>msgstr" file (existing msgids only; \t \n escaped)
  mh7601-i18n.py dump F    .lmo content (hash -> string), for checking
  mh7601-i18n.py renderdiff CBI_JS REV SCENARIO…  view render (render-test.js): REV without translation = current with uk?
                           + English render into --en-out (a directory); needs node
  mh7601-i18n.py selftest CBI_JS   Python hash == sfh() from the router's cbi.js (needs node)

LMO format and hash as in LuCI 22.03 (modules/luci-base/src/po2lmo.c, template_lmo.c):
values (aligned to 4 bytes), record index {key_id, val_id, offset, length} (u32 BE, sorted by key_id),
at the end a u32 BE index offset. key_id = sfh(canonical key), key = [ctxt \\1] msgid, whitespace collapsed
(the router looks it up via lmo_canon_hash). Records where translation = original are skipped (as in po2lmo).
Plurals (N_) are deliberately not supported: panel texts are written with units ("%d min ago").
"""
import json
import os
import re
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
APP = os.path.join(ROOT, 'luci-app')
VIEWS = os.path.join(APP, 'root/www/luci-static/resources/view/mh7601')
RES = os.path.join(APP, 'root/www/luci-static/resources/mh7601')	# theme menu.js: _(menu title) are non-literals, no warnings
MENU = os.path.join(APP, 'root/usr/share/luci/menu.d/luci-app-mh7601.json')
POT = os.path.join(APP, 'po/templates/mh7601.pot')
LANGS = ['uk']
PO = lambda lang: os.path.join(APP, 'po', lang, 'mh7601.po')
LMO = lambda lang: os.path.join(APP, 'root/usr/lib/lua/luci/i18n', 'mh7601.%s.lmo' % lang)

HEADER = {
    'uk': 'Language: uk\\n"\n"MIME-Version: 1.0\\n"\n"Content-Type: text/plain; charset=UTF-8\\n"\n'
          '"Content-Transfer-Encoding: 8bit\\n"\n'
          '"Plural-Forms: nplurals=3; plural=(n%10==1 && n%100!=11 ? 0 : n%10>=2 && n%10<=4 && '
          '(n%100<10 || n%100>=20) ? 1 : 2);\\n',
}


# ---------- hash (SuperFastHash, as sfh_hash in template_lmo.c) ----------

def sfh(data):
    if isinstance(data, str):
        data = data.encode('utf-8')
    n = len(data)
    if n == 0:
        return 0
    M = 0xffffffff
    h = n
    rem = n & 3
    off = 0
    for _ in range(n >> 2):
        h = (h + (data[off] | data[off + 1] << 8)) & M
        tmp = ((data[off + 2] | data[off + 3] << 8) << 11 ^ h) & M
        h = ((h << 16) & M) ^ tmp
        off += 4
        h = (h + (h >> 11)) & M
    s8 = lambda b: b - 256 if b > 127 else b
    if rem == 3:
        h = (h + (data[off] | data[off + 1] << 8)) & M
        h ^= (h << 16) & M
        h ^= (s8(data[off + 2]) << 18) & M
        h = (h + (h >> 11)) & M
    elif rem == 2:
        h = (h + (data[off] | data[off + 1] << 8)) & M
        h ^= (h << 11) & M
        h = (h + (h >> 17)) & M
    elif rem == 1:
        h = (h + s8(data[off])) & M
        h ^= (h << 10) & M
        h = (h + (h >> 1)) & M
    h ^= (h << 3) & M
    h = (h + (h >> 5)) & M
    h ^= (h << 4) & M
    h = (h + (h >> 17)) & M
    h ^= (h << 25) & M
    h = (h + (h >> 6)) & M
    return h


def canon(s):
    """Whitespace collapsed and trimmed, as trimws() in cbi.js and lmo_canon_hash()."""
    return re.sub(r'[ \t\n\r\f\v]+', ' ', s).strip()


def key_of(msgid, ctxt=None):
    return (canon(ctxt) + '\x01' if ctxt else '') + canon(msgid)


# ---------- extraction from JS and menus ----------

JS_STR = r"""('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")"""
JS_CAT = JS_STR.replace('(', '(?:', 1)  # the same literal without a group
JS_LIT = r'(' + JS_CAT + r'(?:\s*\+\s*' + JS_CAT + r')*)'  # 'a' + 'b' (concatenated literals, as in LuCI i18n-scan)
JS_CALL = re.compile(r'(?<![\w$.])_\(\s*' + JS_LIT + r'\s*(?:,\s*' + JS_LIT + r'\s*)?\)')
JS_ESC = {'n': '\n', 't': '\t', 'r': '\r', "'": "'", '"': '"', '\\': '\\', '0': '\0'}


def js_unquote(lit):
    body = lit[1:-1]
    out, i = [], 0
    while i < len(body):
        c = body[i]
        if c == '\\' and i + 1 < len(body):
            n = body[i + 1]
            if n == 'u':
                out.append(chr(int(body[i + 2:i + 6], 16)))
                i += 6
                continue
            out.append(JS_ESC.get(n, n))
            i += 2
            continue
        out.append(c)
        i += 1
    return ''.join(out)


def js_concat(expr):
    return ''.join(js_unquote(m.group(0)) for m in re.finditer(JS_CAT, expr))


def extract_all():
    """-> ordered dict {(ctxt, msgid): [references]}"""
    found = {}

    def add(ctxt, msgid, ref):
        msgid = canon(msgid)
        if msgid:
            found.setdefault((ctxt, msgid), []).append(ref)

    srcs = [(VIEWS, 'view/mh7601', n) for n in sorted(os.listdir(VIEWS))] + \
        [(RES, 'mh7601', n) for n in sorted(os.listdir(RES))]
    for d, rel, name in srcs:
        if not name.endswith('.js'):
            continue
        path = os.path.join(d, name)
        text = open(path, encoding='utf-8').read()
        for m in JS_CALL.finditer(text):
            line = text.count('\n', 0, m.start()) + 1
            ctxt = js_concat(m.group(2)) if m.group(2) else None
            add(ctxt, js_concat(m.group(1)), '%s/%s:%d' % (rel, name, line))
        if d == RES:
            continue
        # _() with a non-literal (variable, expression) will not get into the translation: warn
        ok = {m.start() for m in JS_CALL.finditer(text)}
        for m in re.finditer(r'(?<![\w$.])_\(', text):
            if m.start() not in ok:
                line = text.count('\n', 0, m.start()) + 1
                print('WARNING: _() not from string literals: %s:%d' % (name, line), file=sys.stderr)
    menu = json.load(open(MENU, encoding='utf-8'))
    for node, d in menu.items():
        if d.get('title'):
            add(None, d['title'], 'menu.d/luci-app-mh7601.json:%s' % node)
    return found


# ---------- .po ----------

def po_quote(s):
    s = s.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n').replace('\t', '\\t')
    return '"%s"' % s


def po_unquote(s):
    return js_unquote(s)  # the same escapes: \\ \" \n \t


def parse_po(path):
    """-> (header_msgstr, {(ctxt, msgid): msgstr}) in file order"""
    entries, header = {}, ''
    if not os.path.exists(path):
        return header, entries
    cur, field = {}, None

    def flush():
        if 'msgid' in cur:
            if cur['msgid'] == '':
                nonlocal header
                header = cur.get('msgstr', '')
            else:
                entries[(cur.get('msgctxt'), cur['msgid'])] = cur.get('msgstr', '')
        cur.clear()

    for raw in open(path, encoding='utf-8'):
        line = raw.strip()
        if not line or line.startswith('#'):
            if not line and 'msgid' in cur and 'msgstr' in cur:
                flush()
            continue
        m = re.match(r'^(msgctxt|msgid|msgstr|msgid_plural|msgstr\[\d+\])\s+(".*")$', line)
        if m:
            field = m.group(1)
            if field in ('msgctxt', 'msgid') and 'msgstr' in cur:
                flush()
            if field.startswith('msgstr[') or field == 'msgid_plural':
                sys.exit('%s: plurals (msgid_plural) are not supported' % path)
            cur[field] = po_unquote(m.group(2))
        elif line.startswith('"') and field:
            cur[field] += po_unquote(line)
        else:
            sys.exit('%s: unrecognized line: %s' % (path, line))
    flush()
    return header, entries


def write_po(path, header, entries, refs):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write('msgid ""\nmsgstr ""\n"%s"\n' % header)
        for (ctxt, msgid), msgstr in entries.items():
            f.write('\n')
            for r in refs.get((ctxt, msgid), []):
                f.write('#: %s\n' % r)
            if ctxt:
                f.write('msgctxt %s\n' % po_quote(ctxt))
            f.write('msgid %s\nmsgstr %s\n' % (po_quote(msgid), po_quote(msgstr)))


def cmd_extract():
    found = extract_all()
    write_po(POT, 'Content-Type: text/plain; charset=UTF-8\\n', {k: '' for k in found}, found)
    print('%s: %d strings' % (os.path.relpath(POT, ROOT), len(found)))
    for lang in LANGS:
        _, old = parse_po(PO(lang))
        new = {k: old.get(k, '') for k in found}
        gone = [k for k in old if k not in found]
        write_po(PO(lang), HEADER[lang], new, found)
        empty = sum(1 for v in new.values() if not v)
        print('%s: %d strings, untranslated %d, obsolete removed %d'
              % (os.path.relpath(PO(lang), ROOT), len(new), empty, len(gone)))
        for ctxt, msgid in gone:
            print('  - obsolete: %r' % msgid)


def cmd_fill(lang, tsv):
    header, po = parse_po(PO(lang))
    found = extract_all()
    n = 0
    for raw in open(tsv, encoding='utf-8'):
        raw = raw.rstrip('\n')
        if not raw.strip() or raw.startswith('#'):
            continue
        if '\t' not in raw:
            sys.exit('%s: no tab: %r' % (tsv, raw))
        msgid, msgstr = [x.replace('\\t', '\t').replace('\\n', '\n') for x in raw.split('\t', 1)]
        k = (None, canon(msgid))
        if k not in po:
            sys.exit('%s: msgid not in .po (run extract first): %r' % (tsv, msgid))
        po[k] = msgstr
        n += 1
    write_po(PO(lang), HEADER[lang], po, found)
    print('%s: filled %d' % (os.path.relpath(PO(lang), ROOT), n))


# ---------- check ----------

FMT = re.compile(r'%(?:%|[-+ 0#]*\d*(?:\.\d+)?[sdifxXoeEgGhqtm])')


def placeholders(s):
    return [p for p in FMT.findall(s) if p != '%%']


def cmd_check():
    found = extract_all()
    bad = 0
    for lang in LANGS:
        header, po = parse_po(PO(lang))
        for k in found:
            if k not in po:
                print('%s: not in .po (run extract): %r' % (lang, k[1])); bad += 1
            elif not po[k]:
                print('%s: untranslated: %r' % (lang, k[1])); bad += 1
            elif placeholders(po[k]) != placeholders(k[1]):
                print('%s: placeholders do not match: %r -> %r' % (lang, k[1], po[k])); bad += 1
        for k in po:
            if k not in found:
                print('%s: obsolete in .po (run extract): %r' % (lang, k[1])); bad += 1
        lmo = LMO(lang)
        if not os.path.exists(lmo) or open(lmo, 'rb').read() != build_lmo(po, plural_of(header)):
            print('%s: %s does not match .po (run compile)' % (lang, os.path.relpath(lmo, ROOT))); bad += 1
        # identical canonical keys = hash collision or duplicate
        ids = {}
        for k in po:
            h = sfh(key_of(k[1], k[0]))
            if h in ids and ids[h] != k:
                print('%s: hash collision %08x: %r and %r' % (lang, h, ids[h][1], k[1])); bad += 1
            ids[h] = k
    print('OK' if not bad else 'problems: %d' % bad)
    return 1 if bad else 0


# ---------- .lmo ----------

def build_lmo(po, plural_forms=None):
    vals, index, offset = b'', [], 0

    def put(key_id, val_id, data):
        nonlocal vals, offset
        index.append((key_id, val_id, offset, len(data)))
        pad = (4 - len(data) % 4) % 4
        vals += data + b'\0' * pad
        offset += len(data) + pad

    for (ctxt, msgid), msgstr in po.items():
        if not msgstr:
            continue
        key = key_of(msgid, ctxt).encode('utf-8')
        val = msgstr.encode('utf-8')
        kid = sfh(key)
        if kid == sfh(val):  # translation = original: po2lmo does not write it
            continue
        put(kid, 1, val)
    if plural_forms:
        put(0, 0, plural_forms.encode('utf-8'))
    index.sort(key=lambda e: e[0])
    return vals + b''.join(struct.pack('>IIII', *e) for e in index) + struct.pack('>I', offset)


def plural_of(header):
    m = re.search(r'Plural-Forms:\s*([^\n]*)', header)
    return m.group(1).strip() if m else None


def cmd_compile():
    for lang in LANGS:
        header, po = parse_po(PO(lang))
        data = build_lmo(po, plural_of(header))
        os.makedirs(os.path.dirname(LMO(lang)), exist_ok=True)
        open(LMO(lang), 'wb').write(data)
        n = len(read_lmo(LMO(lang)))
        print('%s: %d entries, %d bytes' % (os.path.relpath(LMO(lang), ROOT), n, len(data)))


def read_lmo(path):
    data = open(path, 'rb').read()
    idx = struct.unpack('>I', data[-4:])[0]
    out = {}
    for i in range(idx, len(data) - 4, 16):
        kid, vid, off, ln = struct.unpack('>IIII', data[i:i + 16])
        out[kid] = data[off:off + ln].decode('utf-8')
    return out


def cmd_dump(path):
    for kid, val in read_lmo(path).items():
        print('%08x\t%s' % (kid, val.replace('\n', '\\n')))


# ---------- hash self-test against cbi.js ----------

def cmd_selftest(cbi_js):
    src = open(cbi_js, encoding='utf-8').read()
    fns = []
    for name in ('u16', 's8', 'sfh'):
        m = re.search(r'function %s\(' % name, src)
        if not m:
            sys.exit('%s has no function %s' % (cbi_js, name))
        # function body up to the balanced brace
        depth, i = 0, src.index('{', m.end())
        for j in range(i, len(src)):
            depth += {'{': 1, '}': -1}.get(src[j], 0)
            if depth == 0:
                fns.append(src[m.start():j + 1]); break
    samples = ['a', 'ab', 'abc', 'abcd', 'Overview', 'Огляд', 'ї', 'є1', 'ґ12', '%d min ago', 'ctx\x01Wi-Fi',
               'Українська мова — тест «лапок» і emoji ✓', 'x' * 1000]
    samples += [k[1] for k in extract_all()]
    import random
    rnd = random.Random(10)
    abc = 'abcXYZ019 %./«»—абвгґдеєжзиіїйклмнопрстуфхцчшщьюяАБВҐЄІЇ✓'
    samples += [''.join(rnd.choice(abc) for _ in range(rnd.randint(1, 120))) for _ in range(3000)]
    js = '\n'.join(fns) + '\nvar a=JSON.parse(require("fs").readFileSync(0,"utf8"));' \
        'console.log(JSON.stringify(a.map(sfh)));'
    r = subprocess.run(['node', '-e', js], input=json.dumps(samples), capture_output=True, text=True)
    if r.returncode:
        sys.exit(r.stderr)
    bad = 0
    for s, jh in zip(samples, json.loads(r.stdout)):
        ph = '%08x' % sfh(s)
        if ph != jh:
            print('DIFFERENCE: %r py=%s js=%s' % (s[:40], ph, jh)); bad += 1
    print('sfh: %d samples, %d mismatches' % (len(samples), bad))
    return 1 if bad else 0


def cmd_renderdiff(cbi_js, rev, scenarios, en_dir=None):
    import difflib
    import tempfile
    here = os.path.dirname(os.path.abspath(__file__))
    names = subprocess.run(['node', '-e', 'console.log(JSON.stringify(Object.fromEntries(Object.entries('
                            'require(process.argv[1])).map(([k, v]) => [k, v.view]))))',
                            os.path.join(here, 'render-data.js')], capture_output=True, text=True, check=True)
    views = json.loads(names.stdout)
    common = os.path.join(VIEWS, 'common.js')
    bad = 0
    with tempfile.TemporaryDirectory() as tmp:
        tr = {}
        for lang in LANGS:
            tr[lang] = os.path.join(tmp, 'tr-%s.json' % lang)
            json.dump({'%08x' % k: v for k, v in read_lmo(LMO(lang)).items()}, open(tr[lang], 'w'), ensure_ascii=False)

        def render(view_file, common_file, trf, lang, scen):
            r = subprocess.run(['node', os.path.join(here, 'render-test.js'), cbi_js, view_file, common_file, trf, lang, scen],
                               capture_output=True, text=True)
            if r.returncode:
                sys.exit('%s (%s): %s' % (scen, view_file, r.stderr))
            return r.stdout.splitlines()

        def at_rev(rel):
            f = os.path.join(tmp, rev.replace('/', '_') + '-' + os.path.basename(rel))
            r = subprocess.run(['git', '-C', ROOT, 'show', '%s:%s' % (rev, rel)], capture_output=True)
            if r.returncode:
                sys.exit(r.stderr.decode())
            open(f, 'wb').write(r.stdout)
            return f

        old_common = at_rev(os.path.relpath(common, ROOT))
        for scen in scenarios:
            if scen not in views:
                sys.exit('no scenario %s' % scen)
            vf = os.path.join(VIEWS, views[scen] + '.js')
            old = render(at_rev(os.path.relpath(vf, ROOT)), old_common, '-', 'uk', scen)
            new = render(vf, common, tr['uk'], 'uk', scen)
            diff = list(difflib.unified_diff(old, new, '%s@%s' % (scen, rev), '%s uk' % scen, lineterm='', n=1))
            print('%s: %d lines, %s' % (scen, len(new), 'uk = as before' if not diff else 'DIFFERENCE:'))
            for l in diff:
                print('  ' + l)
            bad += bool(diff)
            if en_dir:
                os.makedirs(en_dir, exist_ok=True)
                open(os.path.join(en_dir, scen + '.en.txt'), 'w').write('\n'.join(render(vf, common, '-', 'en', scen)) + '\n')
    return 1 if bad else 0


if __name__ == '__main__':
    a = sys.argv[1:]
    if a[:1] == ['extract']:
        cmd_extract()
    elif a[:1] == ['check']:
        sys.exit(cmd_check())
    elif a[:1] == ['compile']:
        cmd_compile()
    elif a[:1] == ['fill'] and len(a) == 3:
        cmd_fill(a[1], a[2])
    elif a[:1] == ['dump'] and len(a) == 2:
        cmd_dump(a[1])
    elif a[:1] == ['renderdiff'] and len(a) >= 4:
        en = None
        if '--en-out' in a:
            i = a.index('--en-out'); en = a[i + 1]; del a[i:i + 2]
        sys.exit(cmd_renderdiff(a[1], a[2], a[3:], en))
    elif a[:1] == ['selftest'] and len(a) == 2:
        sys.exit(cmd_selftest(a[1]))
    else:
        sys.exit(__doc__)
