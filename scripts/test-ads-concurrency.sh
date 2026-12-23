#!/usr/bin/env bash
# Gelijktijdigheidstest voor de goedkeurings-RPC's op een GEÏSOLEERDE LOKALE PostgreSQL-database.
# Drie werkers draaien tegelijk op dezelfde campagne: aanvragen, goedkeuren en afwijzen.
# Een deadlock (SQLSTATE 40P01) of lock-timeout (55P03) telt als fout.
#
# Gebruik: scripts/test-ads-concurrency.sh [pad-naar-approval-migratie]
# Zonder argument wordt de huidige migratie gebruikt. Het argument is voor de gevoeligheidscontrole
# (een oudere lockvolgorde moet hier wél deadlocks geven).
set -euo pipefail

PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-55432}"
PG_USER="${PG_USER:-postgres}"
BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
ITERATIES="${ITERATIES:-25}"
DB_NAME="conc_test_$(date +%s)"

if [[ "$PG_HOST" != "127.0.0.1" && "$PG_HOST" != "localhost" ]]; then
  echo "WEIGERD: PG_HOST moet localhost zijn, nu '$PG_HOST'."
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPROVAL_MIG="${1:-$ROOT/supabase/migrations/20261223170000_ads_atomic_approval.sql}"
WERKDIR="$(mktemp -d)"
PSQL_BASE=("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -q -X)
# Kortere deadlock-detectie: deadlocks worden snel zichtbaar. Verandert de semantiek niet.
export PGOPTIONS="-c deadlock_timeout=50ms -c lock_timeout=5s"

cleanup() {
  "$BIN/dropdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" --if-exists "$DB_NAME" >/dev/null 2>&1 || true
  rm -rf "$WERKDIR"
}
trap cleanup EXIT

"$BIN/createdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" "$DB_NAME"
PSQL=("${PSQL_BASE[@]}" -d "$DB_NAME" -v ON_ERROR_STOP=1)
"${PSQL[@]}" -f "$ROOT/scripts/sql/ads-test-setup.sql" >/dev/null
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261222090000_create_ads_tables.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261222100000_ads_killswitch.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261223160000_edit_ad_proposals.sql" >/dev/null 2>&1
"${PSQL[@]}" -f "$APPROVAL_MIG" >/dev/null
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261223180000_meta_object_verwijdering.sql" >/dev/null
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261223190000_meta_verwijdering_gestart.sql" >/dev/null

U='00000000-0000-0000-0000-0000000000cc'
C='20000000-0000-0000-0000-0000000000cc'
"${PSQL[@]}" -c "insert into auth.users (id) values ('$U') on conflict do nothing;
  insert into public.channels (id, user_id) values ('10000000-0000-0000-0000-0000000000cc', '$U') on conflict do nothing;
  insert into public.ads_killswitch (user_id, active) values ('$U', false) on conflict (user_id) do update set active = false;
  insert into public.ads_campaigns (id, user_id, channel_id, name, objective, status, lifetime_budget, daily_budget, targeting_json)
    values ('$C', '$U', '10000000-0000-0000-0000-0000000000cc', 'conc', 'bereik', 'voorstel', 100, 10,
      '{\"locatie\":\"Utrecht\",\"leeftijd_min\":25,\"leeftijd_max\":45,\"interesses\":[]}') on conflict (id) do update set status = 'voorstel';"

# Werker: herhaalt één soort aanroep. Elke aanroep is een eigen transactie (autocommit).
werker() {
  local naam="$1" sql_template="$2" log="$WERKDIR/$1.log"
  : > "$log"
  for ((i = 0; i < ITERATIES; i++)); do
    "${PSQL[@]}" -tA -c "$sql_template" >/dev/null 2>>"$log" || true
  done
}

REQ="select public.ads_request_approval('$U', '$C', gen_random_uuid(), now() + interval '15 minutes');"
# Goedkeuren/afwijzen op het laatst aangevraagde token; leeg token = niets te doen (telt niet als fout).
TOKEN_SQL="(select approval_token from public.ads_audit_log where ads_campaign_id = '$C' and action = 'goedkeuring_aangevraagd' order by created_at desc limit 1)"
APPROVE="do \$\$ declare t uuid; begin select $TOKEN_SQL into t; if t is not null then perform public.ads_approve_campaign('$U', '$C', t, public.ads_proposal_snapshot((select c from public.ads_campaigns c where id = '$C'))); end if; end \$\$;"
REJECT="do \$\$ declare t uuid; begin select $TOKEN_SQL into t; if t is not null then perform public.ads_reject_approval('$U', '$C', t); end if; end \$\$;"

werker aanvragen "$REQ" &
werker goedkeuren "$APPROVE" &
werker afwijzen "$REJECT" &
wait

DEADLOCKS=$(cat "$WERKDIR"/*.log | grep -c "deadlock detected" || true)
TIMEOUTS=$(cat "$WERKDIR"/*.log | grep -c "canceling statement due to lock timeout" || true)
FOUTEN=$((DEADLOCKS + TIMEOUTS))
echo "   werkers: $ITERATIES aanroepen per werker, gelijktijdig"
echo "   deadlocks: $DEADLOCKS, lock-timeouts: $TIMEOUTS"
STATUS=$("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -tAc "select status from public.ads_campaigns where id = '$C';")
GOEDGEKEURD=$("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -tAc "select count(*) from public.ads_audit_log where ads_campaign_id = '$C' and action = 'goedgekeurd';")
TOKENS_GEBRUIKT=$("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -tAc "select count(*) from public.ads_audit_log where ads_campaign_id = '$C' and approval_token_used_at is not null;")
echo "   eindstatus: $STATUS (goedkeuringen: $GOEDGEKEURD, verbruikte tokens: $TOKENS_GEBRUIKT)"

if [[ "$FOUTEN" -ne 0 ]]; then
  echo "FAIL: $DEADLOCKS deadlock(s) en $TIMEOUTS lock-timeout(s) bij gelijktijdige aanvragen/bevestigingen"
  exit 1
fi
case "$STATUS" in
  voorstel|wacht_op_goedkeuring|goedgekeurd) ;;
  *) echo "FAIL: onverwachte eindstatus '$STATUS'"; exit 1 ;;
esac
if (( GOEDGEKEURD > TOKENS_GEBRUIKT )); then
  echo "FAIL: meer goedkeuringen ($GOEDGEKEURD) dan verbruikte tokens ($TOKENS_GEBRUIKT)"
  exit 1
fi
# ---- Race: pauzeerpoging (voorwaardelijke update) tegen verwijderbevestiging, echte gelijktijdige sessies ----
# De pauzeerpoging mag alleen rijen raken die nog niet verwijderd zijn. De verwijderbevestiging moet altijd slagen.
M="M-RACE"
"${PSQL[@]}" -c "insert into public.ads_meta_objecten (meta_campaign_id, user_id, campaign_id) values ('$M', '$U', '$C') on conflict do nothing;"
RACE_LOG="$WERKDIR/race.log"
: > "$RACE_LOG"
pauze_werker() {
  for ((i = 0; i < ITERATIES; i++)); do
    "${PSQL[@]}" -tA -c "update public.ads_meta_objecten set laatste_poging_at = now() where meta_campaign_id = '$M' and user_id = '$U' and verwijderd_bevestigd_at is null;" >/dev/null 2>>"$RACE_LOG" || true
  done
}
verwijder_werker() {
  for ((i = 0; i < ITERATIES; i++)); do
    "${PSQL[@]}" -tA -c "select public.ads_record_meta_deletion('$U', '$M', true, '[{\"id\":\"$M\",\"label\":\"campagne\",\"bevestigd\":true}]'::jsonb);" >/dev/null 2>>"$RACE_LOG" || true
  done
}
pauze_werker &
verwijder_werker &
wait
RACE_DEADLOCKS=$(grep -c "deadlock detected" "$RACE_LOG" || true)
RACE_FOUTEN=$(grep -c "ERROR" "$RACE_LOG" || true)
VERWIJDERD=$("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -tAc "select verwijderd_bevestigd_at is not null from public.ads_meta_objecten where meta_campaign_id = '$M';")
echo "   race pauze/verwijderen: deadlocks $RACE_DEADLOCKS, fouten $RACE_FOUTEN, verwijderd: $VERWIJDERD"
if [[ "$RACE_DEADLOCKS" -ne 0 || "$RACE_FOUTEN" -ne 0 ]]; then
  echo "FAIL: fouten in de race tussen pauzeren en verwijderen"; exit 1
fi
if [[ "$VERWIJDERD" != "t" ]]; then
  echo "FAIL: verwijderbevestiging niet vastgelegd na de race"; exit 1
fi

echo "== Gelijktijdigheid: geen deadlocks, consistente eindstaat"
