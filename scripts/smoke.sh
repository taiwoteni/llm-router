#!/usr/bin/env bash
# Builds the image and runs the CLI in it the way a user would: the offline demo bench, then every
# trace command against it, the cost estimate for the real suite, and the error paths. Nothing here
# needs an API key or, once the image is built, the network.
set -euo pipefail

image="llm-router-smoke"
out="$(mktemp -d)"
chmod a+rwx "$out"
trap 'rm -rf "$out"' EXIT

docker build -q -t "$image" . >/dev/null
run() { docker run --rm -v "$out:/app/work" "$image" "$@"; }
demo=(--config examples/demo/router.json --pricing examples/demo/pricing.json --db work/demo.db)
# Output is captured before it is checked: `cmd | grep -q` can fail under pipefail when grep stops
# reading early.
expect() { grep -q -- "$1" <<<"$2" || { echo "expected \"$1\" in:"; echo "$2"; exit 1; }; }

expect 'Routing vs always large, on 7 cases' "$(run bench "${demo[@]}" --suite examples/demo/suite.json 2>&1)"
runs="$(run runs "${demo[@]}")"
expect '(routed)' "$runs"
routed="$(grep '(routed)' <<<"$runs" | cut -c1-8)"
shown="$(run show "$routed" "${demo[@]}")"
expect 'weekdays-march' "$shown"
span="$(grep 'weekdays-march' <<<"$shown" | awk '{print $1}')"
expect '+ 23' "$(run replay "$span" --model large "${demo[@]}")"
expect 'work/trace.html' "$(run view "$routed" "${demo[@]}" --out work/trace.html)"
grep -q '<details class="row' "$out/trace.html"
! grep -Eq '<script|(src|href)="(https?:)?//' "$out/trace.html"
expect 'Estimated: routed' "$(run estimate --suite examples/suite.json)"

# Real models with no credentials fail cleanly, saying how to sign in. Usage mistakes exit 2.
set +e
nokey="$(run run --no-trace 'Say hi' 2>&1)"; nokey_code=$?
run eval --nope >/dev/null 2>&1; usage=$?
set -e
expect 'ant auth login' "$nokey"
[ "$nokey_code" = 1 ] && [ "$usage" = 2 ]

docker image rm "$image" >/dev/null
echo "smoke test passed: demo bench, runs, show, replay, view, estimate and exit codes all behave"
