#!/usr/bin/env bash
# Fetch a job_diagnose envelope for a failed step from the running container.
# usage: resolve/envelope.sh <job_id> [out.json]
set -euo pipefail
id="${1:?job id}"
out="${2:-.local/resolve/envelope-$id.json}"

token="$(sed -n 's/^AINELLA_ACCESS_TOKEN=//p' /root/orca/projects/ainella/.env | head -n1)"
[ -n "$token" ] || { echo "AINELLA_ACCESS_TOKEN missing in .env" >&2; exit 1; }

curl -fsS http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer $token" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d "$(printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"job_diagnose","arguments":{"id":"%s"}}}' "$id")" \
| node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const line=s.split("\n").find(l=>l.startsWith("data: ")||l.startsWith("{"))||s;
  const json=JSON.parse(line.replace(/^data: /,""));
  const text=json.result?.content?.[0]?.text ?? JSON.stringify(json);
  process.stdout.write(text);
});' > "$out"

echo "$out"
