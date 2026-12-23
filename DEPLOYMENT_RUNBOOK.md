# Horizontal-Scaling Design Doc: Moving Off SQLite-on-One-Fly-Volume

> Status: design / "what would it take" — **not** a migration plan. No repository or schema changes are made by this document.

## Motivation

All five `*.repository.ts` files call `better-sqlite3` synchronously against a single SQLite file on one attached Fly volume. That is a hard ceiling on running more than one backend instance:

- **Single writer, single host.** `better-sqlite3` is an in-process, synchronous driver. Only the machine that has the volume mounted can open the DB, so a second Fly machine cannot serve writes (or reads, without a shared volume).
- **No shared volume across machines.** A Fly volume is pinned to one machine/region. Scaling out means either replicating the file (unsafe for concurrent writers) or moving state to a networked DB.
- **Synchronous calls block the event loop.** Every query is a blocking call on the Node event loop; under load this caps throughput per instance regardless of instance count.
- **No multi-writer concurrency.** SQLite serializes writes via file locks; two processes writing the same file on a shared mount corrupt or block each other.

## What actually breaks when scaling past one instance

| Concern | Current behavior | Breaks when |
| --- | --- | --- |
| Writes from >1 instance | Single file, single writer | Any second instance tries to write |
| Read-after-write consistency | Same process/file | Instances on different volumes diverge |
| `MarketFactoryService` races | Relies on in-process serialization | Two instances race to create/update the same market/perpetual |
| Event-loop throughput | Sync `better-sqlite3` calls | Concurrency grows; one slow query stalls all requests |
| Backups / failover | Volume-bound | Machine loss takes the DB with it |

## Tables that must move to a real multi-writer DB (Postgres) first

These are the tables that require cross-instance coordination and are the ones `MarketFactoryService` races against. They need transactional guarantees, unique constraints, and row-level locking that SQLite-on-one-volume cannot provide across instances:

1. **`markets`** — created/updated by `MarketFactoryService`; concurrent instances must not create duplicate or conflicting market rows. Needs unique constraints + `INSERT ... ON CONFLICT` / transactions.
2. **`perpetuals`** — same race surface as `markets`; lifecycle state transitions must be atomic across instances.

These two are the **first** to migrate because they are the write-contended, correctness-critical tables where a race produces duplicate or inconsistent state.

## Tables that can stay file-local longer

These are append-only or low-contention and tolerate being per-instance or replicated lazily:

- **`odds_snapshots`** — append-only time-series data. No cross-instance coordination required; can remain file-local (or move to object storage / a time-series store) well after `markets`/`perpetuals` migrate.
- Other append-only / read-mostly tables can follow the same pattern: keep on the local volume until a concrete need (shared reads, retention, analytics) forces a move.

## Suggested migration shape (for a future issue)

1. Introduce a Postgres connection + migration for `markets` and `perpetuals` only.
2. Route `MarketFactoryService` (and the repositories backing those two tables) to Postgres; keep the remaining repositories on SQLite.
3. Run a one-time backfill from the SQLite file into Postgres for those tables.
4. Only after that, evaluate moving `odds_snapshots` and other append-only tables.

## Explicitly out of scope

- Actually migrating any repository or the database.
- Changing the schema, drivers, or deployment topology.
- This document is the "what would it take" reference for a later, dedicated migration issue.
