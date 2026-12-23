# Moving job feed state to shared-pg

This release adds an opt-in backend. Deploying the image with the current
settings keeps the file backend. The application never provisions a database
or imports on startup. The transfer commands are offline operations requiring
a separate, reviewed rollout.

In file mode the configured state directory must exist. Invalid event state
disables subscriptions and event delivery until repair and restart, preserving
the original file. Monitor
`/healthz` for `events.stateUnreadable: true` even when HTTP returns 200.
A failed write also freezes changes and deliveries. Repair storage, verify
the last durable state, restart and retry any unacknowledged requests.
Partial share inventories have no healthy startup count. Alert on
`shares.stateUnreadable` as well. An ambiguous mutation freezes shared
links until the volume is checked and the process restarted. Only one
writer may access the state tree. Use a stable read-only snapshot for
transfer, with no concurrent restores, mount changes or path rewrites.
The Linux runtime requires procfs for directory-relative I/O. Non-Linux
development requires a stable private directory without concurrent path
changes. Require file and directory sync support. If an interrupted removal leaves
a `.retiring` file, fence writers and reconcile the retained entry with the
last verified backup before restarting. Never discard it automatically. Do not use a staging directory
after a failed export, even if a ready subdirectory is present.

## State and access

One database per application, one direct session per process. Use
`labs-mctl-getmatch` on `shared-pg-rw.platform-db.svc.cluster.local:5432`.
Use sslmode=verify-full and configure the cluster CA for TCP connections. Restrict the role to this database
in pg_hba and test that it cannot connect to a neighboring database.
Use a migration role with CREATE on the target schema for import. Grant the
runtime login CONNECT, schema USAGE and SELECT, INSERT, UPDATE and DELETE on
`public.getmatch_state_v1`. It needs no DDL. Use a session connection, since
the advisory lock must survive between transactions. Keep one replica and
stop the old writer before starting another. A lost session or failed query
terminates the runtime so a replacement rebuilds all in-memory indexes.

Postgres startup deliberately fails if even one share or deletion marker
cannot be validated. Otherwise author quotas could be silently reset. A
catalog change can also invalidate older shares. Before rollout validate a
restored copy with the candidate release. If validation fails, keep the
previous compatible image and state together and plan a separate repair.
Open errors report the stage (connect, lock, schema, import or key/integrity)
without printing the database URL or record contents.

Saved times are read back only in the exact form the service writes. An event
subscription is valid when it expires at least one hour after its creation
time, less one minute for files saved by earlier releases, and at most
31 days ahead of the reader's clock: the longest lifetime plus one day of
slack. Validate, import and restore on a host whose clock is
within a day of the writer's. A larger gap makes valid subscriptions fail
validation, and events then stay off until the clock is corrected.

The table stores encrypted documents by a digest of the logical name.
This preserves the existing file formats, including the subscription list
and seen IDs together, without changing delivery semantics. Each write uses
AES-256-GCM with a fresh random nonce. The authenticated document contains
its name and the reader checks the row ID. The header detects a wrong key
even with no shares. Encryption does not detect a deleted row or an older
valid snapshot. Protect write access and verify backup inventories.

Inject DATABASE_URL and STATE_KEY_HEX (32 random bytes as 64 hex digits) via
scoped secret references. Keep the key in Vault independently of the database
and its backups. Retain access to each required key version through backup
expiry. Changing the key requires a fenced export and fresh import. Do not
print connection strings, subscription secrets, renewals or export contents.
The original worker seed remains a separate secret. Personal layouts, undo,
delivery retries and live connections retain their existing in-memory lifetime.

## Rehearsal and switch

1. Run `GETMATCH_CLEAN_TEST_CLUSTER=1 bash scripts/test-postgres.sh` as a non-root user with PostgreSQL
   server tools installed. It uses a new Unix-socket-only cluster with synthetic
   data. The flag cleans only that run after a confirmed stop. Omit it
   when retaining evidence or working under a no-deletion instruction.
   Rehearse separately with the production role grants and TLS. Verify
   a restored copy in isolation before scheduling a switch. Never restore
   over other databases in the shared cluster.
2. Keep the source PVC declared and protected from pruning. Check the bound
   PV reclaim policy. Removing the chart's persistence entry under automated
   prune could destroy the disk. Keep a separate recoverable source copy.
   Account for the source and destination during overlap.
3. Stop all writers, including pollers and token renewal. Confirm termination.
   Mount the source read-only. Check the expected volume and inventory with
   the owner. Before fencing writers, preflight the migration identity on a
   read-only rehearsal mount. On ext4, root-only `lost+found` can prevent
   enumeration. Import requires that directory to be absent or verifiably
   empty. If inaccessible, stop and arrange an authorized read-only inventory
   and verified staging copy. Never bypass checks or change source permissions.
   Investigate unexpected files, duplicate markers, invalid records
   or an empty source before continuing. Never discard unmatched files.
4. With the migration login and key, run
   `node dist/state/transfer.js import /data`. Creation, insertion and
   read-back verification run in one transaction. An existing table aborts
   the import. If the connection fails during commit, verify the destination
   before deciding whether to retry. Compare an offline export against the
   frozen source. Ensure the migration job has sufficient memory for both copies.
5. Set STATE_BACKEND=postgres, unset STATE_DIR, supply the runtime URL and
   the same key, and keep the old PVC unmodified. Verify readiness, the
   published layout, old links, author restrictions, rolling quotas,
   subscription deduplication and token expiry. Test a restart with synthetic
   writes. Confirm backup coverage and restore with the matching key.
   Retiring the PVC is a later, separately approved operation.

## Rollback

Before any destination writes, stop the new instance and restore the original
file configuration. After writes (including background renewals), fence all
writers and run `node dist/state/transfer.js export /protected-target` with
the current database credentials and key. Use an isolated encrypted volume.
The command creates a new private directory and prints the verified
`ready` path. It contains plaintext credentials. Never use a partial export.
Point STATE_DIR at that verified directory, unset STATE_KEY_HEX and the
database URL, select file mode and repeat the checks. If export fails, keep
writers stopped and recover the latest database state before switching.
