#!/usr/bin/env bash
# All SQL is run in a disposable cluster. No .env files, remote hosts, or worker.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C
umask 077
bindir="$(pg_config --bindir)"
tmp="$(mktemp -d /tmp/postcard-pg.XXXXXXXX)"
cleanup() {
  if [ -s "$tmp/data/postmaster.pid" ]; then
    "$bindir/pg_ctl" -D "$tmp/data" -m immediate -w stop >/dev/null || return 1
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGPASSFILE PGPASSWORD PGOPTIONS PGDATABASE PGUSER PGHOST PGPORT
"$bindir/initdb" -D "$tmp/data" -U postgres -E UTF8 --locale=C -A trust --no-sync >/dev/null
"$bindir/pg_ctl" -D "$tmp/data" -l "$tmp/pg.log" -o "-k $tmp -c listen_addresses='' -c timezone=UTC -c plpgsql.check_asserts=on" -w start >/dev/null
sql() {
  "$bindir/psql" -X -v ON_ERROR_STOP=1 -h "$tmp" -U postgres -d postgres -q "$@"
}
# Only store job specifications. pg_cron must never dispatch real work in this test.
sql <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema extensions;
grant usage on schema extensions to anon,authenticated,service_role;
create schema cron;
create table cron.job(jobid bigint generated always as identity primary key,
  jobname text unique, username text default current_user, schedule text, command text);
create function cron.schedule(text,text,text) returns bigint language sql as $$
  insert into cron.job(jobname,schedule,command) values ($1,$2,$3)
  on conflict(jobname) do update set schedule=$2,command=$3 returning jobid
$$;
create function cron.unschedule(text) returns boolean language sql as $$
  delete from cron.job where jobname=$1 returning true
$$;
SQL
for f in supabase/migrations/*.sql; do
  echo "Apply $f"
  sed '/^create extension if not exists pg_cron;$/d' "$f" > "$tmp/apply.sql"
  sql -1 -f "$tmp/apply.sql"
done
for f in supabase/tests/*.sql; do
  echo "Check $f"
  sql -f "$f"
done
sql <<'SQL'
do $$
begin
  assert not has_schema_privilege('anon','postcard','USAGE'), 'Private schema accessible by web role';
  assert not has_schema_privilege('authenticated','postcard','USAGE'), 'Customer data directly accessible';
  assert not exists (select from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='postcard' and c.relkind='r' and not c.relrowsecurity), 'Private table without RLS';
end $$;
SQL
PATH="$bindir:$PATH" node scripts/bridge-postgres.mjs "$tmp"
echo 'PostgreSQL migrations and RPC fixtures passed (local socket, no live cron).'
