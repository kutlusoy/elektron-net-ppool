# Elektron Net - `elektron-net-ppool` Shared Block Template Guideline

- **Version:** 0.1
- **Date:** December 6, 2026
- **Audience:** `elektron-net-ppool` developers, pool operators
- **Reference implementation:** `src/services/stratum-v1-jobs.service.ts` (`buildTemplateFor`), `src/models/StratumV1Client.ts` (`refreshMiningJob`)
- **See also:** `elektron-net` `doc-elektron/guideline-pq-benchmarks.md` (measurements), `elektron-net` `doc-elektron/guideline-attestation-batch-rpc.md`

---

## Problem

Every connected miner called `getblocktemplate` on each new block and on its own refresh
timer, although all miners of this pool have the same coinbase (one payout wallet, no
extranonce) and therefore get the same template and the same UTXO attestation. With 100
connected miners one new block meant 100 identical calls at the same moment.

A template of a full block of EIP-0002 (post-quantum) payments is about 7.7 MB of JSON
and takes the node 70 to 80 ms. 100 calls are about 770 MB of JSON, 7 to 8 s of node
time and 100 parses of 7.7 MB in the single event loop of this process. Pool and node
usually run on the same machine, so the cost is CPU and memory, not bandwidth.

## Behavior

- One `getblocktemplate` call per coinbase address is shared by all miners that ask within
  `TEMPLATE_SHARE_MS` (default 1000 ms), and by all that ask while the call is in flight.
- A new block from the node clears the shared templates at once, so no miner gets a template
  of the old tip.
- A failed call is not kept; the next miner asks again.
- Whether a miner drops its jobs (`clearJobs`) depends on the height it worked on, not on
  who fetched the template.
- `getattestationbatch` (as used by `elektron-net-photonpool`) is not needed here: it
  serves many different coinbases from one template. This pool has one coinbase. If a
  per-miner coinbase or extranonce is introduced later, use the batch call.

## Tests

`src/services/stratum-v1-jobs.service.spec.ts` (sharing, new block, expiry, failed call),
`src/models/StratumV1Client.spec.ts`.
