#!/usr/bin/env bash
# ops-contract-probe.sh — probes reales del contrato operacional (Etapa C).
#
# Levanta la conversación contra UNA imagen ya corriendo y captura evidencia
# literal de: /api/health (coherencia status↔checks), CSP, CORS (positivo y
# negativo), deep links SPA, /.well-known/* y /assets/force-graph-layout-*.wasm.
# Cada check queda en un log auditable y en un JSON de evidencia. Sale ≠ 0 si
# algún check falla.
#
# Uso:
#   scripts/ops-contract-probe.sh <api|frontend> <base-url> <sha256-esperado>
#
# Notas de honestidad:
#   - `api` espera que /api/health sea COHERENTE con su dependencia Firestore:
#     sin credenciales GCP el caso observado es 503 + {"status":"degraded",
#     "checks":{"firestore":"fail"}}. Se acepta 200 solo con firestore=ok
#     (coherencia estricta: un health que miente, falla).
#   - CORS negativo: el servidor NO debe emitir Access-Control-Allow-Origin
#     (fail-closed: el browser bloquea; el probe lo exige igual).
set -u

MODE="${1:?modo requerido: api|frontend}"
BASE_URL="${2:?base url requerida}"
EXPECTED_FP="${3:?fingerprint sha-256 esperado requerido}"

TSV_DIR=".ops-probe-tmp-$$"
mkdir -p "$TSV_DIR"
trap 'rm -rf "$TSV_DIR"' EXIT
TSV="$TSV_DIR/checks.tsv"
BODY="$TSV_DIR/body"
HEAD="$TSV_DIR/headers"
PASS=0
SKIP=0
FAIL=0

record() { # name result observed
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$TSV"
  echo "[$2] $1 — $3"
  if [ "$2" = "PASS" ]; then
    PASS=$((PASS + 1))
  elif [ "$2" = "SKIP" ]; then
    SKIP=$((SKIP + 1))
  else
    FAIL=$((FAIL + 1))
  fi
}

fetch() { # url [curl extra args...] → $HEAD headers, $BODY body, $CODE status
  : > "$BODY"; : > "$HEAD"
  CODE=$(curl -sS -D "$HEAD.raw" -o "$BODY" -w '%{http_code}' --max-time 90 "$@") || CODE="000"
  # Los headers HTTP llegan con CRLF; normalizar para grep -x determinista.
  tr -d '\r' < "$HEAD.raw" > "$HEAD"
}

wait_ready() { # url → espera hasta 120s a que responda 200
  for _ in $(seq 1 60); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$1")" = "200" ] && return 0
    sleep 2
  done
  return 1
}

probe_graph_layout_wasm() {
  # El nombre del asset NO es un literal en el bundle: forceGraphOptIn.ts arma
  # `/assets/force-graph-layout-${digest}.wasm` con el digest inyectado como
  # literal de 64-hex en el chunk lazy (RiskNetwork-*.js). Recorremos el grafo
  # de chunks (entry -> imports, profundidad acotada) buscando el marcador
  # 'force-graph-layout-' y extrayendo el 64-hex de ese mismo chunk.
  local depth=0 max_depth=3 visited="" frontier=" "
  local max_visited=200 visited_count=0 found=""

  fetch "$BASE_URL/"
  frontier=" $(grep -oE '/assets/[^"'"'"' ]+\.js' "$BODY" | sort -u | tr '\n' ' ') "

  while [ "$depth" -le "$max_depth" ] && [ -n "$(printf '%s' "$frontier" | tr -d ' ')" ] && [ -z "$found" ]; do
    local next=" "
    for js_path in $frontier; do
      [ "$visited_count" -lt "$max_visited" ] || break
      case "$visited" in *" $js_path "*) continue;; esac
      visited="$visited$js_path "
      visited_count=$((visited_count + 1))
      fetch "$BASE_URL$js_path"
      [ "$CODE" = "200" ] || continue
      if grep -q 'force-graph-layout-' "$BODY"; then
        local hex
        for hex in $(grep -oE '[a-f0-9]{64}' "$BODY" | sort -u || true); do
          found="$found $hex"
        done
        continue
      fi
      local ref
      # Seguir solo chunks que pueden contener el consumidor (AppRoutes es el
      # que registra el lazy import de RiskNetwork; RiskNetwork/forceGraph son
      # el consumidor). Un BFS sobre los ~580 chunks desborda el presupuesto.
      for ref in $(grep -oE '(AppRoutes|RiskNetwork|forceGraph|KnowledgeGraph)[A-Za-z0-9_.-]*\.js' "$BODY" | sort -u || true); do
        next="$next /assets/$ref "
      done
    done
    frontier="$next"
    depth=$((depth + 1))
  done

  if [ -z "$found" ]; then
    record "graph-layout-wasm" "SKIP" "sin marca force-graph-layout en los chunks JS (build sin VITE_GRAPH_LAYOUT_WASM_SHA256)"
    return 0
  fi

  local candidate sha
  for sha in $(printf '%s\n' $found | sort -u | head -5); do
    fetch "$BASE_URL/assets/force-graph-layout-$sha.wasm"
    local bytes actual
    bytes=$(wc -c < "$BODY" | tr -d ' ')
    actual=$(sha256sum "$BODY" | awk '{print $1}')
    if [ "$CODE" = "200" ] \
       && grep -qi '^content-type:.*application/wasm' "$HEAD" \
       && [ "$bytes" -gt 0 ] \
       && [ "$actual" = "$sha" ]; then
      record "graph-layout-wasm" "PASS" "200 application/wasm, ${bytes} bytes, sha256 coincide con /assets/force-graph-layout-${sha}.wasm"
      return 0
    fi
    candidate="code=$CODE bytes=$bytes sha256=$actual expected=$sha type=$(grep -i '^content-type' "$HEAD" | tr -d '\r')"
  done

  record "graph-layout-wasm" "FAIL" "$candidate"
}

echo "=== ops-contract-probe mode=$MODE base=$BASE_URL ==="

if [ "$MODE" = "api" ]; then
  READY_URL="$BASE_URL/robots.txt"
elif [ "$MODE" = "frontend" ]; then
  READY_URL="$BASE_URL/healthz"
else
  echo "modo desconocido: $MODE"; exit 2
fi

if wait_ready "$READY_URL"; then
  record "ready" "PASS" "$READY_URL responde 200"
else
  record "ready" "FAIL" "$READY_URL nunca respondió 200 (contenedor no levantó)"
  echo "=== resumen: pass=$PASS skip=$SKIP fail=$FAIL ==="
  exit 1
fi

if [ "$MODE" = "api" ]; then
  # ── 1. /api/health: coherencia status ↔ checks.firestore ↔ código HTTP ──
  fetch "$BASE_URL/api/health"
  HP_BODY=$(cat "$BODY")
  if echo "$HP_BODY" | grep -q '"status"' && echo "$HP_BODY" | grep -q '"firestore"'; then
    if echo "$HP_BODY" | grep -q '"firestore":"ok"' && [ "$CODE" = "200" ] && echo "$HP_BODY" | grep -q '"status":"ok"'; then
      record "api-health" "PASS" "code=$CODE firestore=ok (dependencia real alcanzable)"
    elif echo "$HP_BODY" | grep -q '"firestore":"fail"' && [ "$CODE" = "503" ] && echo "$HP_BODY" | grep -q '"status":"degraded"'; then
      record "api-health" "PASS" "code=$CODE firestore=fail (sin creds GCP: fail-closed honesto)"
    else
      record "api-health" "FAIL" "code=$CODE body=$HP_BODY (coherencia status/checks/HTTP rota)"
    fi
  else
    record "api-health" "FAIL" "code=$CODE body=$HP_BODY (shape inesperado)"
  fi

  # ── 2. CSP en la respuesta ──
  if grep -qi '^content-security-policy:' "$HEAD" \
     && grep -qi "frame-ancestors 'none'" "$HEAD" \
     && grep -qi 'wasm-unsafe-eval' "$HEAD"; then
    record "csp" "PASS" "Content-Security-Policy con frame-ancestors 'none' + wasm-unsafe-eval"
  else
    record "csp" "FAIL" "CSP ausente o incompleta en headers de /api/health"
  fi

  # ── 3. CORS preflight positivo (origin autorizado) ──
  fetch "$BASE_URL/api/health" -X OPTIONS \
    -H "Origin: https://app.praeventio.net" \
    -H "Access-Control-Request-Method: GET"
  if [ "$CODE" = "204" ] \
     && grep -qix 'access-control-allow-origin: https://app.praeventio.net' "$HEAD" \
     && grep -qix 'access-control-allow-credentials: true' "$HEAD"; then
    record "cors-allow" "PASS" "204 + ACAO app.praeventio.net + credentials=true"
  else
    record "cors-allow" "FAIL" "code=$CODE headers=$(tr -d '\r' < "$HEAD" | grep -i 'access-control' | tr '\n' ';')"
  fi

  # ── 4. CORS negativo (origin NO autorizado → sin ACAO, fail-closed) ──
  fetch "$BASE_URL/api/health" -X OPTIONS \
    -H "Origin: https://evil.example.com" \
    -H "Access-Control-Request-Method: GET"
  if grep -qix 'access-control-allow-origin:.*' "$HEAD"; then
    record "cors-deny" "FAIL" "origen malicioso recibió Access-Control-Allow-Origin"
  else
    record "cors-deny" "PASS" "sin Access-Control-Allow-Origin para evil.example.com (fail-closed)"
  fi

  # ── 5. Deep link SPA (fallback del router) ──
  fetch "$BASE_URL/panel/incidentes/abc-123"
  if [ "$CODE" = "200" ] && grep -qi '^content-type:.*text/html' "$HEAD"; then
    record "spa-deep-link" "PASS" "200 text/html para ruta profunda"
  else
    record "spa-deep-link" "FAIL" "code=$CODE type=$(grep -i '^content-type' "$HEAD" | tr -d '\r')"
  fi

  # ── 6. /.well-known/assetlinks.json (deep links Android, nunca vacío) ──
  fetch "$BASE_URL/.well-known/assetlinks.json"
  AL_BODY=$(cat "$BODY")
  if [ "$CODE" = "200" ] && [ -s "$BODY" ] \
     && echo "$AL_BODY" | grep -q 'com.praeventio.guard' \
     && echo "$AL_BODY" | grep -q "$EXPECTED_FP"; then
    record "assetlinks" "PASS" "200, $(wc -c < "$BODY") bytes, contiene paquete + fingerprint esperado"
  else
    record "assetlinks" "FAIL" "code=$CODE bytes=$(wc -c < "$BODY") body=$AL_BODY"
  fi

  # ── 7. apple-app-site-association ──
  fetch "$BASE_URL/.well-known/apple-app-site-association"
  if [ "$CODE" = "200" ] && [ -s "$BODY" ] && grep -q 'applinks' "$BODY"; then
    record "aasa" "PASS" "200 con bloque applinks"
  else
    record "aasa" "FAIL" "code=$CODE bytes=$(wc -c < "$BODY")"
  fi

  # ── 8. force-graph-layout WASM asset (si el build configuró VITE_GRAPH_LAYOUT_WASM_SHA256) ──
  probe_graph_layout_wasm
else
  # ── frontend (nginx estático) ──
  fetch "$BASE_URL/healthz"
  if [ "$CODE" = "200" ]; then
    record "healthz" "PASS" "200 ok"
  else
    record "healthz" "FAIL" "code=$CODE"
  fi

  fetch "$BASE_URL/"
  if grep -qi '^content-security-policy:.*frame-ancestors' "$HEAD" \
     && grep -qi "frame-ancestors 'none'" "$HEAD" \
     && grep -qix 'x-frame-options: DENY' "$HEAD" \
     && grep -qix 'x-content-type-options: nosniff' "$HEAD"; then
    record "static-headers" "PASS" "CSP frame-ancestors + X-Frame-Options DENY + nosniff"
  else
    record "static-headers" "FAIL" "headers=$(tr -d '\r' < "$HEAD" | grep -iE 'content-security|x-frame|x-content' | tr '\n' ';')"
  fi

  fetch "$BASE_URL/panel/incidentes/abc-123"
  if [ "$CODE" = "200" ] && grep -qi '^content-type:.*text/html' "$HEAD"; then
    record "spa-deep-link" "PASS" "200 text/html vía try_files fallback"
  else
    record "spa-deep-link" "FAIL" "code=$CODE"
  fi

  fetch "$BASE_URL/.well-known/assetlinks.json"
  AL_BODY=$(cat "$BODY")
  if [ "$CODE" = "200" ] && [ -s "$BODY" ] \
     && echo "$AL_BODY" | grep -q 'com.praeventio.guard' \
     && echo "$AL_BODY" | grep -q "$EXPECTED_FP"; then
    record "assetlinks" "PASS" "200, $(wc -c < "$BODY") bytes, contiene paquete + fingerprint esperado"
  else
    record "assetlinks" "FAIL" "code=$CODE bytes=$(wc -c < "$BODY") body=$AL_BODY"
  fi

  fetch "$BASE_URL/.well-known/apple-app-site-association"
  if [ "$CODE" = "200" ] && [ -s "$BODY" ] && grep -q 'applinks' "$BODY"; then
    record "aasa" "PASS" "200 con bloque applinks"
  else
    record "aasa" "FAIL" "code=$CODE bytes=$(wc -c < "$BODY")"
  fi

  # ── force-graph-layout WASM asset (nginx application/wasm + sha256) ──
  probe_graph_layout_wasm
fi

echo "=== resumen: pass=$PASS skip=$SKIP fail=$FAIL ==="

# JSON de evidencia (best-effort; el log literal es la autoridad)
EVIDENCE_JSON="${EVIDENCE_JSON:-ops-contract-evidence-$MODE.json}"
if command -v python3 >/dev/null 2>&1; then
  python3 - "$TSV" "$EVIDENCE_JSON" "$MODE" "$BASE_URL" "$PASS" "$SKIP" "$FAIL" <<'PY'
import csv, json, sys
tsv, out, mode, base, p, s, f = sys.argv[1:8]
checks = []
with open(tsv, encoding='utf-8') as fh:
    for row in csv.reader(fh, delimiter='\t'):
        if len(row) == 3:
            checks.append({'check': row[0], 'result': row[1], 'observed': row[2]})
json.dump({'mode': mode, 'base_url': base, 'pass': int(p), 'skip': int(s), 'fail': int(f), 'checks': checks},
          open(out, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print(f'evidence json → {out}')
PY
fi

rm -f "$TSV" "$BODY" "$HEAD"
[ "$FAIL" -eq 0 ] || exit 1
exit 0
