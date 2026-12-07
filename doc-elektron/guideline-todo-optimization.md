# Elektron Net - `elektron-net-ppool` Optimization To-Do

- **Version:** 0.1
- **Date:** December 7, 2026
- **Audience:** `elektron-net-ppool` developers, pool operators
- **Status:** open list for the next updates, not scheduled. Pool optimization is second priority for now.
- **Evidence:** `elektron-net` `doc-elektron/benchmark-results-pq-pool-load.md`, section "Complete re-run against the validated node" (hungry miners, payout ledger). Test: `test/functional/mining_pool_pq_mixed_load.py` (`MIX`, `MINERS`, `PROBE_MS`, `BLOCKS`), simulated miners `test/load/stratum-sim.js` (`probe` command).
- **See also:** `guideline-shared-block-template.md`, `guideline-payout-weight-limit.md`

---

## Where the pool stands

Up to 300 miners at about 3,700 shares per second the pool is fine (0.16 to 0.37 % stale work, no duplicate share). With 1,000 hungry miners at about 3,900 shares per second the new job needs 49 s to reach all miners, stale work is 4.0 % and the process uses 160 s of CPU for 5 blocks. With 100 miners at about 8,000 shares per second the new job of the first block needs 80 s. `photonpool` (Rust) takes 8,500 shares per second with 1,000 miners at 0.85 s.

Real ASICs send far fewer shares, because vardiff raises the share difficulty until a miner sends one share every few seconds. The list below is about the margin: a fleet of fast machines, or a restart in which all miners reconnect, must not delay the new job of a block.

## 1. Job before shares (high)

- **Why:** Share handling and job distribution run on the one thread of the Node.js process. Under load the `mining.notify` of a new block waits behind the shares of the old job: 49 s at 1,000 hungry miners. Every second of delay is stale work for every miner.
- **How:** Dispatch the job of a new block first. Keep shares in a queue that is worked off in slices (a time budget per event loop turn, then `setImmediate`), and write the new job to all sockets before the next slice. Measure the time from the block in the node to the last `mining.notify` as the main number.
- **Target:** at most 1 s until all 1,000 miners hold the job at 4,000 shares per second, stale work below 0.5 %.

## 2. Share validation in worker threads (high)

- **Why:** Building the header, hashing and the difficulty check are CPU work on the main thread: 160 s of CPU for 5 blocks at 1,000 miners.
- **How:** A pool of `worker_threads` (one per core minus one) that takes a share (job id, extranonce, ntime, nonce, version) and returns hash and difficulty. The main thread keeps the job table, the duplicate check and the socket writes. Pass the job data once per job, not once per share.
- **Target:** at least 8,000 shares per second with 1,000 miners without delaying a job by more than 1 s (the level `photonpool` reaches).

## 3. Cheap rejection first (medium)

- **Why:** Most shares of a fast miner are rejected (stale or low difficulty) and cost the same as a valid one.
- **How:** Check job id and age, the duplicate hash and the submitted difficulty before the full hash; no per-share log line and no per-share database write for rejected shares; count them in memory and flush every few seconds.
- **Target:** rejected shares cost under 20 % of a valid one.

## 4. Fresh work for fast miners without the node (medium)

- **Why:** The coinbase cannot carry an extranonce: the UTXO attestation commits to the coinbase output (this has to be confirmed in the code before a design is chosen). A miner at 100 TH/s uses up the nonce space of a job in microseconds; fresh work then comes only from version rolling and ntime.
- **How:** Check that version rolling (`mining.configure`) is offered with the full mask and that a new `mining.notify` with a rolled `ntime` (and `clean_jobs` false) can be sent every second without a call to the node. Keep the rolled jobs in the job table for the share check. The existing counter "jobs that repeat earlier work of the same miner" of `stratum-sim.js` must stay at 0.
- **Target:** no idle time of a fast miner, no duplicate share, no repeated work.

## 5. Payout ledger throughput (medium)

- **Why:** Every block credits every miner of the PPLNS window as one ledger row. With 1,000 miners each finding a block that is 500,500 rows; the ledger confirmed about 19,000 rows per minute and the test needed more than 25 minutes. In operation it is one block per minute and up to 1,000 rows per block, so this is not acute, but it grows with the window and the miners.
- **How:** Insert the rows of a block in one transaction with prepared statements; confirm in ranges (`UPDATE ... WHERE id BETWEEN`) instead of per row; check the indexes of the ledger table; consider one row per miner and payout cycle with the block range stored beside it.
- **Target:** at least 200,000 rows per minute.

## 6. Memory without sharing (low)

- **Why:** With `TEMPLATE_SHARE_MS=0` (no sharing, one template per miner) the process of the sister pool `elektron-net-pool` reached 9.6 GB at 300 miners and a full PQ block (7.5 MB of JSON per template) and the run was killed by the out-of-memory killer. `ppool` does not do this in the production path, but the setting exists.
- **How:** Refuse `TEMPLATE_SHARE_MS` below a minimum at start (or log a warning), and drop the decoded template of a job as soon as the next one is built.
- **Target:** memory below 1 GB at 1,000 miners in every setting.

## 7. Pause of new connections (low)

- **Why:** At high load the pool stops accepting connections ("Pausing Stratum accepts", event loop delay and memory above a limit). A restart with 1,000 miners reconnecting at once then looks like an outage.
- **How:** Measure the time until all 1,000 miners are connected after a restart under hungry load; tune the thresholds; accept and park connections instead of refusing them.
- **Target:** all miners connected within 30 s after a restart.

## How to check each point

Run the hungry scenario of the benchmark file before and after: `MIX=mixed MINERS=1000 PQ_TXS=1000 PROBE_MS=250 ROUNDS=5 SKIP_PAYOUT=1 POOL=ppool` and the 8,000 shares per second case `MINERS=100 PROBE_MS=10`. Record the new numbers in the same table of `benchmark-results-pq-pool-load.md`. Nothing here changes a consensus rule; the node validates every block of the pool as before.
