#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
tmp=$(mktemp -d /tmp/psstats-connect-tests.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
cc -std=c11 -Wall -Wextra -Werror tests/collector_test.c profile.c vendor/cjson/cJSON.c -lm -o "$tmp/collect"
"$tmp/collect" > "$tmp/profile.json"
cc -D_DEFAULT_SOURCE "-DPSSTATS_BINDINGS_DIR=\"$tmp/bindings\"" -std=c11 -Wall -Wextra -Werror -c binding.c -o "$tmp/binding.o"
cc tests/binding_test.c "$tmp/binding.o" -o "$tmp/bind"
"$tmp/bind"
cc -D_DEFAULT_SOURCE -Dsleep=psstats_test_sleep -std=c11 -Wall -Wextra -Werror -c companion.c -o "$tmp/companion.o"
cc -D_DEFAULT_SOURCE -Dsleep=psstats_test_sleep -std=c11 -Wall -Wextra -Werror -c device_link.c -o "$tmp/device_link.o"
cc tests/protocol_test.c "$tmp/companion.o" "$tmp/device_link.o" vendor/cjson/cJSON.c -lm -o "$tmp/protocol"
"$tmp/protocol"
if [ "$#" -gt 0 ]; then cp "$tmp/profile.json" "$1"; fi
echo "Collector, protocol and per-player binding checks passed."
