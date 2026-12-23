#!/usr/bin/env bash
# This test owns a new cluster and a private Unix socket. Never use an application URL.
set -euo pipefail
umask 077
export PATH="$(pg_config --bindir):$PATH"
work=$(mktemp -d /tmp/getmatch-pg.XXXXXXXX)
initdb -D "$work/db" --no-locale -E UTF8 --auth-local=trust --auth-host=reject -U tester >/dev/null
pg_ctl -D "$work/db" -l "$work/postgres.log" -o "-c listen_addresses='' -k $work" -w start
finish_test_cluster() {
  pg_ctl -D "$work/db" -m fast -w stop || return 1
  if [[ "${GETMATCH_CLEAN_TEST_CLUSTER:-0}" == 1 && "$work" == /tmp/getmatch-pg.???????? ]]; then
    # Only this invocation's private mktemp directory after a confirmed stop.
    rm -rf -- "$work"
  else
    printf 'Retained synthetic test cluster in %s\n' "$work"
  fi
}
trap finish_test_cluster EXIT
GETMATCH_TEST_SOCKET="$work" node --test tests/postgres.test.ts
