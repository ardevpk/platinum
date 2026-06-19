#!/usr/bin/env bash
# Postgres diagnostics for Platinum CP.
#
# Run from the CP box. Reads DATABASE_URL from /etc/platinum.env if present,
# else uses local defaults. Outputs concise sections — pipe to `less -R`
# for paging.
#
# Sections:
#   1. active backends + state
#   2. long-running queries (>5s)
#   3. waiting locks (blocked vs blocker)
#   4. connection breakdown by application_name
#   5. top-10 slowest queries (needs pg_stat_statements)
#   6. table sizes + bloat hints
#   7. host_commands queue depth + age
#
# Usage:
#   sudo ./pg-diag.sh                # all sections
#   sudo ./pg-diag.sh queue          # just the host_commands queue section
#   sudo ./pg-diag.sh slow           # just top slow queries

set -euo pipefail

if [ -f /etc/platinum.env ]; then
  # shellcheck disable=SC1091
  set -a; . /etc/platinum.env; set +a
fi
: "${DATABASE_URL:?DATABASE_URL not set (try sourcing /etc/platinum.env first)}"

PSQL=(psql "$DATABASE_URL" -P pager=off -c)

section() {
  echo
  echo "═══ $1 ═══"
}

show_backends() {
  section "1. active backends + state"
  "${PSQL[@]}" "
    select state, count(*) as n
      from pg_stat_activity
     where backend_type = 'client backend'
     group by state order by n desc;
  "
}

show_long_queries() {
  section "2. long-running queries (>5s)"
  "${PSQL[@]}" "
    select pid, application_name,
           now() - query_start as duration,
           state, substring(query for 100) as query
      from pg_stat_activity
     where state != 'idle'
       and backend_type = 'client backend'
       and query_start < now() - interval '5 seconds'
     order by duration desc
     limit 20;
  "
}

show_waiting_locks() {
  section "3. waiting locks (blocked vs blocker)"
  "${PSQL[@]}" "
    select bl.pid           as blocked_pid,
           a.usename         as blocked_user,
           kl.pid           as blocking_pid,
           ka.usename       as blocking_user,
           substring(a.query  for 60) as blocked_query,
           substring(ka.query for 60) as blocking_query
      from pg_catalog.pg_locks bl
      join pg_catalog.pg_stat_activity a on a.pid = bl.pid
      join pg_catalog.pg_locks kl on kl.transactionid = bl.transactionid and kl.pid != bl.pid
      join pg_catalog.pg_stat_activity ka on ka.pid = kl.pid
     where not bl.granted;
  "
}

show_app_breakdown() {
  section "4. connection breakdown by application_name"
  "${PSQL[@]}" "
    select coalesce(application_name, '(null)') as app, state, count(*) as n
      from pg_stat_activity
     where backend_type = 'client backend'
     group by 1, 2
     order by 1, 2;
  "
}

show_slow_queries() {
  section "5. top-10 slowest queries (pg_stat_statements)"
  if ! "${PSQL[@]}" "select 1 from pg_extension where extname = 'pg_stat_statements'" >/dev/null 2>&1; then
    echo "  pg_stat_statements not installed — enable via:"
    echo "    create extension pg_stat_statements;"
    echo "  and add 'pg_stat_statements' to shared_preload_libraries in postgresql.conf"
    return
  fi
  "${PSQL[@]}" "
    select substring(query for 80) as query,
           calls,
           round(total_exec_time::numeric, 1)   as total_ms,
           round(mean_exec_time::numeric, 2)    as mean_ms,
           rows
      from pg_stat_statements
     where query !~* '^(select pg_|select 1|insert into audit_events)'
     order by total_exec_time desc
     limit 10;
  "
}

show_tables() {
  section "6. table sizes (top 15 by total bytes)"
  "${PSQL[@]}" "
    select relname,
           pg_size_pretty(pg_total_relation_size(c.oid)) as total,
           pg_size_pretty(pg_relation_size(c.oid))       as heap,
           pg_size_pretty(pg_indexes_size(c.oid))        as indexes,
           reltuples::bigint as approx_rows
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
     order by pg_total_relation_size(c.oid) desc
     limit 15;
  "
}

show_queue() {
  section "7. host_commands queue depth + age"
  "${PSQL[@]}" "
    select status,
           count(*) as n,
           max(now() - created_at)::text as oldest_age,
           min(now() - created_at)::text as newest_age
      from host_commands
     group by status
     order by status;
  "
  echo
  echo "  ─ in_progress commands by host_id (look for skewed distribution):"
  "${PSQL[@]}" "
    select host_id, op, count(*) as n,
           max(now() - picked_at)::text as oldest_picked
      from host_commands
     where status = 'in_progress'
     group by host_id, op
     order by n desc
     limit 10;
  "
}

case "${1:-all}" in
  backends|conn)   show_backends ;;
  long|slow-now)   show_long_queries ;;
  locks)           show_waiting_locks ;;
  apps)            show_app_breakdown ;;
  slow|stat)       show_slow_queries ;;
  tables|sizes)    show_tables ;;
  queue|cmds)      show_queue ;;
  all)
    show_backends
    show_long_queries
    show_waiting_locks
    show_app_breakdown
    show_slow_queries
    show_tables
    show_queue
    ;;
  *)
    echo "usage: $0 [all|backends|long|locks|apps|slow|tables|queue]"
    exit 1
    ;;
esac
