#!/usr/bin/env bash
# Parallel load test: N blaster containers, each CONN connections, all different customers.
#   scripts/loadtest.sh <target-url-inside-compose-network> <containers> <connections-each> <seconds>
# Example (through the edge gate, 8 x 1000 = 8000 simultaneous connections):
#   RATE_LIMIT_PER_IP=1000000000 EDGE_LIMITS=./edge/limits.loadtest.conf docker compose up -d --scale api=3
#   scripts/loadtest.sh http://edge:80 8 1000 20
set -u
TARGET=${1:-http://edge:80}; N=${2:-6}; CONN=${3:-1000}; SECS=${4:-20}
NET=${NET:-flash_sale_default}
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
for i in $(seq 1 "$N"); do
  MSYS_NO_PATHCONV=1 docker run --rm --network "$NET" -e TARGET="$TARGET" -e CONNECTIONS="$CONN" -e DURATION="$SECS" \
    flashsale-blaster > "$TMP/$i.json" 2>"$TMP/$i.err" &
done
wait
node -e '
const fs=require("fs"),d=process.argv[1];let tot=0,w=0,non=0,err=0,to=0,secs=0,p50=[],p99=[],max=0,ok=0;
for(const f of fs.readdirSync(d).filter(x=>x.endsWith(".json"))){try{const r=JSON.parse(fs.readFileSync(d+"/"+f));
 tot+=r.totalRequests;ok+=r.got2xx;non+=r.non2xx;err+=r.errors;to+=r.timeouts;secs=Math.max(secs,r.testSeconds);
 p50.push(r.latencyMs.p50);p99.push(r.latencyMs.p99);max=Math.max(max,r.latencyMs.max);w++}catch(e){}}
const avg=a=>a.length?Math.round(a.reduce((x,y)=>x+y,0)/a.length):0;
console.log(JSON.stringify({generators:w,connections:w*'"$CONN"',testSeconds:secs,totalRequests:tot,
 reqPerSec:Math.round(tot/Math.max(secs,1)),p50_ms:avg(p50),p99_ms:avg(p99),max_ms:max,
 got2xx:ok,non2xx:non,errors:err,timeouts:to},null,1));' "$TMP"
