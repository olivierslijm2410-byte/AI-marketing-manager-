#!/usr/bin/env bash
# Test de ads/killswitch-migraties op een GEÏSOLEERDE LOKALE database.
# Weigert te draaien tegen alles wat geen localhost is, zodat productie nooit geraakt wordt.
#
# Gebruik: scripts/test-ads-migrations.sh
set -euo pipefail

PG_HOST="${PG_HOST:-127.0.0.1}"
PG_PORT="${PG_PORT:-55432}"
PG_USER="${PG_USER:-postgres}"
DB_NAME="ks_test_$(date +%s)"
BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"

if [[ "$PG_HOST" != "127.0.0.1" && "$PG_HOST" != "localhost" ]]; then
  echo "WEIGERD: PG_HOST moet localhost zijn, nu '$PG_HOST'. Dit script draait nooit tegen een externe database."
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PSQL=("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -v ON_ERROR_STOP=1 -q)

cleanup() { "$BIN/dropdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" --if-exists "$DB_NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

"$BIN/createdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" "$DB_NAME"
echo "== Testdatabase $DB_NAME aangemaakt"

echo "== Supabase-stubs"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-test-setup.sql"

MIGRATIONS=(
  "$ROOT/supabase/migrations/20261222090000_create_ads_tables.sql"
  "$ROOT/supabase/migrations/20261222100000_ads_killswitch.sql"
  "$ROOT/supabase/migrations/20261223160000_edit_ad_proposals.sql"
  "$ROOT/supabase/migrations/20261223170000_ads_atomic_approval.sql"
  "$ROOT/supabase/migrations/20261223180000_meta_object_verwijdering.sql"
  "$ROOT/supabase/migrations/20261223190000_meta_verwijdering_gestart.sql"
  "$ROOT/supabase/migrations/20261225120000_ads_campaign_updated_at.sql"
)

echo "== Migraties (eerste keer)"
for f in "${MIGRATIONS[@]}"; do
  "${PSQL[@]}" -d "$DB_NAME" -f "$f"
  echo "   ok: $(basename "$f")"
done

echo "== Migraties (tweede keer, moeten idempotent zijn)"
for f in "${MIGRATIONS[@]}"; do
  "${PSQL[@]}" -d "$DB_NAME" -f "$f"
  echo "   ok: $(basename "$f")"
done

echo "== Regressietests (database)"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-killswitch-regression.sql"

echo "== Regressietests voorstel bewerken (E1-E7)"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-edit-proposal-regression.sql"

echo "== Regressietests atomische goedkeuring (A1-A10)"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-atomic-approval-regression.sql"

echo "== Regressietests verwijderstatus (R1-R7)"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-meta-deletion-regression.sql"
echo "== Regressietests updated_at (U1-U4)"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-updated-at-regression.sql"

echo "== Regressietest cleanup-markering (G1)"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/scripts/sql/ads-verwijdering-gestart-regression.sql"

echo "== Gelijktijdigheid goedkeuring (deadlocks)"
bash "$ROOT/scripts/test-ads-concurrency.sh"

echo "== Concurrency: activatie en killswitch tegelijk"
# Sessie A houdt de claim vast (vlag uit, FOR SHARE) gedurende 3 seconden.
# Sessie B zet de killswitch aan en moet WACHTEN tot A committed is.
"${PSQL[@]}" -d "$DB_NAME" -c "insert into auth.users (id) values ('00000000-0000-0000-0000-00000000000c') on conflict do nothing;
  insert into public.channels (id, user_id) values ('10000000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-00000000000c') on conflict do nothing;
  insert into public.ads_killswitch (user_id, active) values ('00000000-0000-0000-0000-00000000000c', false) on conflict (user_id) do update set active = false;
  insert into public.ads_campaigns (id, user_id, channel_id, name, status, lifetime_budget, daily_budget) values
    ('20000000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-00000000000c', '10000000-0000-0000-0000-00000000000c', 'race', 'voorstel', 100, 10) on conflict (id) do update set status = 'voorstel';"

(
  "$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -q -v ON_ERROR_STOP=0 -c "
    begin;
    select public.ads_claim_activation('00000000-0000-0000-0000-00000000000c', '20000000-0000-0000-0000-00000000000c', 'voorstel', 'wacht_op_goedkeuring');
    select pg_sleep(3);
    commit;" >/dev/null 2>&1
) &
A_PID=$!
sleep 1

START=$(date +%s)
"${PSQL[@]}" -d "$DB_NAME" -c "select public.ads_set_killswitch('00000000-0000-0000-0000-00000000000c', true);" >/dev/null
END=$(date +%s)
wait "$A_PID"

WAITED=$((END - START))
if (( WAITED < 1 )); then
  echo "FAIL: killswitch-update wachtte niet op de lopende activatie (${WAITED}s)"
  exit 1
fi
echo "   ok: killswitch wachtte ${WAITED}s op de lopende activatie"

STATUS=$("$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -tAc "select status from public.ads_campaigns where id = '20000000-0000-0000-0000-00000000000c';")
if [[ "$STATUS" != "wacht_op_goedkeuring" ]]; then
  echo "FAIL: activatie vóór de killswitch had status moeten geven, nu '$STATUS'"
  exit 1
fi
echo "   ok: activatie die vóór de killswitch commit, bleef staan"

if "$BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$DB_NAME" -q -c "select public.ads_claim_activation('00000000-0000-0000-0000-00000000000c', '20000000-0000-0000-0000-00000000000c', 'wacht_op_goedkeuring', 'goedgekeurd');" >/dev/null 2>&1; then
  echo "FAIL: activatie na killswitch is toegestaan"
  exit 1
fi
echo "   ok: activatie na killswitch geweigerd"

echo "== Alle migratietests geslaagd (database $DB_NAME wordt opgeruimd)"
