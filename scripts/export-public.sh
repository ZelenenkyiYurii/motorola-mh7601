#!/bin/bash
# Build a clean public copy of this repository in a separate directory (a whitelist of files, a fresh git
# repository, files staged but NOT committed: the first commit is made by its owner, with the identity they choose).
#   scripts/export-public.sh DIR          DIR must not exist or be empty
# The working repository keeps its history, private notes and router copies; none of them are exported.
# After copying, an audit looks for personal data and secrets; any finding stops the export with code 1
# (the directory is left in place for inspection).
set -euo pipefail

SRC=$(cd "$(dirname "$0")/.." && pwd)
DST=${1:-}
[ -n "$DST" ] || { echo "usage: $0 DIR" >&2; exit 2; }
if [ -e "$DST" ] && [ -n "$(ls -A "$DST" 2>/dev/null)" ]; then
	echo "ERROR: $DST exists and is not empty" >&2; exit 2
fi
mkdir -p "$DST"
DST=$(cd "$DST" && pwd)
case "$DST/" in "$SRC"/*) echo "ERROR: DIR must be outside the repository" >&2; exit 2 ;; esac

# Whitelist: tracked files only (git ls-files), so ignored local files (logs/, deploy.local, dumps) never leak.
INCLUDE=(
	README.md CHANGELOG.md LICENSE AGENTS.md .gitignore .gitattributes deploy.sh mh7601-install.py .github
	luci-app
	scripts/deploy-remote.sh scripts/mh7601-bootstrap.py scripts/mh7601-icons.py scripts/export-public.sh
	scripts/i18n/mh7601-i18n.py scripts/i18n/render-test.js scripts/i18n/render-data.js
	docs/en docs/uk
)
cd "$SRC"
files=$(git ls-files -- "${INCLUDE[@]}")
[ -n "$files" ] || { echo "ERROR: nothing to export" >&2; exit 1; }
# Every whitelisted path must be tracked (an untracked README would silently be missing).
for p in "${INCLUDE[@]}"; do
	git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || { echo "ERROR: not tracked in git: $p" >&2; exit 1; }
done
# Uncommitted changes would be exported as they are on disk: warn (the export is still made).
git diff --quiet HEAD -- "${INCLUDE[@]}" || echo "warning: uncommitted changes in exported files" >&2

echo "$files" | tar -cf - -T - | tar -xf - -C "$DST"
n=$(echo "$files" | wc -l)
echo "== copied $n files to $DST"

# --- audit ---
# Patterns of personal data of the original setup and of secrets in general. Values are built from parts so that this
# script does not match itself.
audit() {
	local fail=0 out
	cd "$DST"
	check() {	# $1 description, $2 extended regex, $3 optional filter of allowed matches (both case-insensitive)
		out=$(grep -rnIiE --exclude-dir=.git -e "$2" . || true)
		[ -n "${3:-}" ] && out=$(printf '%s\n' "$out" | grep -viE -- "$3" || true)
		out=$(printf '%s\n' "$out" | sed '/^$/d')
		if [ -n "$out" ]; then
			echo "!! $1:"; printf '%s\n' "$out" | cut -c1-200 | sed 's/^/   /'; fail=1
		fi
	}
	# MAC addresses: only made-up test MACs (aa:bb:cc:…) and all-zero placeholders are allowed
	check "MAC address" '([0-9a-f]{2}:){5}[0-9a-f]{2}' 'aa:bb:cc:|00:00:00:00:00:00'
	# The maintainer's own LAN /24 (allowed only in the migration of old configs)
	check "original LAN" '192\.168\.77' '^\./scripts/deploy-remote\.sh:'
	check "e-mail addresses" '[a-z0-9._%+-]+@(gmail|yahoo|outlook|hotmail|ukr|i\.ua|proton)\.[a-z.]+'
	# Personal patterns (your SSIDs, MAC fragments, names, user names): one extended regex per line in
	# scripts/export-public.local, which is not tracked by git, so the patterns themselves never get published
	if [ -f "$SRC/scripts/export-public.local" ]; then
		while IFS= read -r re; do
			case "$re" in ''|'#'*) continue ;; esac
			check "personal pattern from export-public.local" "$re"
		done < "$SRC/scripts/export-public.local"
	else
		echo "note: no scripts/export-public.local: only generic checks (add your SSIDs, MAC fragments, names there)" >&2
	fi
	check "private keys" '-----BEGIN [A-Z ]*PRIVATE KEY-----'
	check "ssh public keys" 'ssh-(rsa|ed25519) AAAA'
	# Secrets in config defaults: key/password options with a value (empty values are fine)
	check "secrets in configs" "option[[:space:]]+(key|password|psk|wpa_psk)[[:space:]]+'[^']+'"
	# Files that must never be exported
	out=$(find . -path ./.git -prune -o \( -name '*.orig' -o -name 'deploy.local' -o -name '*.tar.gz' -o -name '*.bin' \
		-o -name '*.key' -o -name '*.pem' -o -path './firmware-dump*' -o -path './router-files*' -o -path './logs*' \
		-o -name 'notes.md' -o -name 'STATUS.md' -o -name 'plan.md' -o -name 'CLAUDE.md' \) -print)
	[ -z "$out" ] || { echo "!! private files:"; echo "$out" | sed 's/^/   /'; fail=1; }
	return $fail
}
if ! audit; then
	echo "ERROR: audit failed, nothing staged (see above); $DST left for inspection" >&2
	exit 1
fi
echo "== audit: no personal data or secrets found"

cd "$DST"
git init -q
git add -A
echo "== git repository created, $(git diff --cached --name-only | wc -l) files staged, no commit made."
echo "   Check the copy, then commit with the identity you want to publish under, for example:"
echo "   cd $DST && git -c user.name=NAME -c user.email=EMAIL commit -m 'Initial public release (v1.0.0)' && git tag -a v1.0.0 -m v1.0.0"
