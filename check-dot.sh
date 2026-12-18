#!/bin/sh
set -eu
image=${1:-dot-bridge-check}
export PUBLIC_URL=https://dot.example.org
export ADMIN_TOKEN="$(openssl rand -hex 32)"
export OWNER_LID=""
docker compose config --quiet
docker build -t "$image" .
network=$(docker network create --internal "check-dot-$$")
volume=$(docker volume create)
id=''
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
start() {
  id=$(docker run --network "$network" --network-alias bridge --cap-drop ALL --security-opt no-new-privileges:true --init -d -e TRUSTED_PROXY=localhost -e PUBLIC_URL -e ADMIN_TOKEN -e OWNER_LID -v "$volume:/data" "$image")
  docker run --rm --network "$network" "$image" node --input-type=module -e '
    import assert from "node:assert/strict"
    import {setTimeout as delay} from "node:timers/promises"
    const base="http://bridge:4391"
    for(let i=0;i<30;i++){
      try { await fetch(base+"/healthz"); break } catch {await delay(500)}
    }
    assert.equal((await (await fetch(base+"/healthz")).json()).ok,true)
    const metadata = await (await fetch(base+"/.well-known/oauth-authorization-server")).json()
    assert.equal(metadata.issuer,"https://dot.example.org")
    assert.equal(metadata.scopes_supported.includes("whatsapp.read"),true)
    assert.equal(metadata.scopes_supported.some(scope=>/instagram|facebook/.test(scope)),false)
    assert.equal((await (await fetch(base+"/.well-known/oauth-protected-resource/mcp")).json()).resource,"https://dot.example.org/mcp")
    assert.equal((await fetch(base+"/mcp",{method:"POST"})).status,401)
    console.log("HTTP and OAuth metadata OK")
  '
}
start
docker exec "$id" touch /data/test-persistence
docker rm -f "$id" >/dev/null
id=''
export OWNER_LID=123456789@lid
start
docker exec "$id" node -e 'require("fs").accessSync("/data/test-persistence");require("assert").deepStrictEqual(require("/data/owner-identities.json").ownerIds,[process.env.OWNER_LID])'
echo 'Persistent data and owner configuration OK'
