# Responder KV usage counters

## Objective and decision

Replace the per-write aggregate scan in the responder KV quota check with a **per-responder usage counters table**.

The table also makes storage usage cheap enough to show and sort on the responders list page.

Do this when KV write latency or database load shows up in profiles, or when a list-page storage column is requested.
Until then, the current implementation is correct for low volumes.

## Project context

Read these guides before implementation:

- `AGENTS.md`
- `dev/agent-guides/http-routes.md` (only for the list-page follow-up)
- `dev/agent-guides/pagination.md` (only for the list-page follow-up)

Primary files:

| File | Purpose |
| --- | --- |
| `src/js_runtime/op_responder_kv.rs` | `set_value` quota check and upsert, `delete_value` |
| `src/utils/webhooks/database_ext.rs` | `delete_expired_responder_kv` sweep, `get_responder_kv_usage`, `clear_responder_kv` |
| `src/scheduler/scheduler_jobs/webhooks_kv_sweep_job.rs` | Sweep job (every 5 minutes by default) |
| `migrations/20260530000000_responder_kv.sql` | Current KV table and expiry index |

## Problem

`set_value` runs two queries before each write:

1. The live size of the key being written.
2. `COUNT(*)` and `SUM(length(value))` over **all live rows** of the responder.

The second query reads every live row of the responder.
Quotas allow 100,000 entries per responder, so a busy webhook inspector scans up to 100,000 rows per captured request.
`length(bytea)` reads the TOAST header without detoasting, so the cost is row visits, not value bytes.

The check and the write are separate statements without a transaction or lock.
Concurrent writes can all pass the check and exceed the quota by a small margin.

`get_responder_kv_usage` (Web UI storage panel) uses the same aggregate.
That is acceptable for one responder on demand, but not as a correlated subquery for every row of the list page.

## Design

### 1. Counters table

```sql
CREATE TABLE user_data_webhooks_responders_kv_usage (
    responder_id UUID PRIMARY KEY REFERENCES user_data_webhooks_responders (id) ON DELETE CASCADE,
    entries      BIGINT NOT NULL DEFAULT 0,
    bytes        BIGINT NOT NULL DEFAULT 0
);
```

Backfill it in the same migration from the existing rows, counting **all** rows (expired rows included).
The counters track physical rows. See "Trade-off" below.

### 2. Write path

Run `set_value` in one transaction:

1. Upsert the counter row with zero values, then `SELECT ... FOR UPDATE` it.
   This serializes writers of the same responder and makes the quota check atomic.
2. Read the existing row for the key (`length(value)` and whether it exists, live or expired).
3. Compute the projected `entries` and `bytes` and enforce quotas against them.
4. Run the existing upsert.
   For `ifAbsent`, use `RETURNING` (or `rows_affected`) to learn whether the write happened.
5. Apply the delta to the counter row: `+1` entry only for a new physical row, `bytes += new_len - old_len`.

Keep the quota-violation error messages unchanged. Scripts and tools match on them.
For example, `dev/tools/md.html` maps any non-base64url write error to `507 storage-full`.

### 3. Delete paths

Every statement that removes KV rows must decrement the counters in the same transaction:

- `delete_value` (`secutils.kv.delete`): `DELETE ... RETURNING length(value)`.
- `delete_expired_responder_kv` (sweep): use a CTE so one statement deletes and decrements.

  ```sql
  WITH removed AS (
      DELETE FROM user_data_webhooks_responders_kv
      WHERE expires_at IS NOT NULL AND expires_at < now()
      RETURNING responder_id, length(value) AS len
  )
  UPDATE user_data_webhooks_responders_kv_usage u
  SET entries = u.entries - r.cnt, bytes = u.bytes - r.total
  FROM (SELECT responder_id, COUNT(*) AS cnt, SUM(len) AS total FROM removed GROUP BY responder_id) r
  WHERE u.responder_id = r.responder_id;
  ```

- `clear_responder_kv` (Web UI clear): use the same CTE pattern, scoped to the user and the responder.

Responder deletion cascades to both tables, so it needs no changes.

### 4. Reads

- `get_responder_kv_usage` keeps its aggregate for `oldestCreatedAt` and `nextExpiresAt`.
  Optionally read `entries` and `bytes` from the counters instead.
- The list page can add `storageBytes` and `storageEntries` from a join on the counters table.
  Add a sort key to `RESPONDERS_SORT_COLUMNS` and a column in `responders.tsx`.
  Keep the existing settings "Size" column and label the new one clearly ("Storage").

## Trade-off

Counters count physical rows, including rows that are expired but not yet swept.
For up to one sweep interval (5 minutes by default), the quota is slightly stricter than "live rows only".
The storage panel may also show slightly higher numbers than the live-only aggregate.
This is acceptable. Expired rows stop counting once the sweep removes them.

## Alternatives considered

- **Triggers** on the KV table that maintain the counters.
  They keep the application code smaller and catch every delete path automatically.
  They hide the cost of each write and make the quota lock order implicit.
  Prefer explicit updates unless a new delete path appears that is easy to forget.
- **Advisory lock per responder** around the current aggregate.
  This fixes the race but keeps the O(n) scan. Use it only if the race matters before the scan does.
- **Keep as is.** Correct for small stores. The scan cost grows linearly with the entries per responder.

## Tests

Add `sqlx::test` cases that fail if the counters drift:

- After a sequence of `set` (new key, overwrite larger, overwrite smaller, `ifAbsent` no-op), `delete`, sweep, and clear, the counters equal a fresh `COUNT(*)` / `SUM(length(value))` over the table.
- Two concurrent writes at the entry quota boundary: exactly one succeeds.
- The migration backfill produces correct counters for pre-existing rows.

Keep the existing quota tests in `op_responder_kv.rs` passing unchanged.

## Verification

```bash
cargo test
cargo clippy
cargo +nightly fmt --all -- --check
cargo sqlx prepare --check
```

Run `e2e/standalone/md_responder_script_smoke.spec.ts` and the webhook inspector tests in `e2e/tools/`.
Both tools depend on KV quota errors and TTL behaviour.
