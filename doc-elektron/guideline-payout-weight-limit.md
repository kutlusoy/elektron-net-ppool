# Elektron Net - `elektron-net-ppool` Payout Weight Limit Guideline

- **Version:** 0.1
- **Date:** December 7, 2026
- **Audience:** `elektron-net-ppool` developers, pool operators
- **Reference implementation:** `src/pplns/payout-scheduler.service.ts` (`sendInBatches`, `consolidateCoins`), `src/pplns/payout-split.ts`, `src/services/wallet-rpc.service.ts` (`listUnspentCoins`, `sweepCoins`)
- **See also:** `elektron-net` `doc-elektron/guideline-pq-benchmarks.md` (payout case), `doc-elektron/benchmark-results-pq-pool-load.md`, `test/functional/mining_pool_payout_weight.py`

---

## Problem

A payout is one `sendmany` of the pool wallet. The coins of the wallet are its inputs, and the node refuses a transaction above the standard weight of 400,000 WU. The wallet counts the real inputs, so the limit follows the signature type:

| Input | Weight | Inputs per transaction |
| --- | --- | --- |
| normal signature (P2WPKH) | about 272 WU | about 1,470 |
| post-quantum signature (EIP-0002, SLH-DSA, 7,893 byte witness) | about 8,060 WU | 48 |

A pool wallet that holds the 5 coin coinbase outputs of its blocks needs 100 inputs for a payout of 500 coins. With post-quantum signatures one transaction cannot pay that. Before this change the pool sent every payout in one transaction, so the node refused it, the pool kept all rows pending and tried the same payout again in every cycle, for ever.

## Behavior

The pool does not model the weight. It takes the answer of the wallet (`The inputs size exceeds the maximum weight` from `sendmany`, `Transaction too large` from `sendall`).

- **Split.** A payout the wallet refuses for its weight is split into two groups of about the same total (the amounts in descending order, each into the group that has less so far) and each group is sent on its own, recursively. Every miner is paid exactly once; what was sent stays sent. A miner who alone needs more coins than fit into one transaction stays pending, and the wallet coins are merged at once.
- **Merge.** Above `PAYOUT_CONSOLIDATE_ABOVE_COINS` spendable coins (default 200, 0 = never) the smallest coins are merged into one coin of the wallet with `sendall` and exactly these inputs, `PAYOUT_CONSOLIDATE_BATCH` at a time (default 100, halved while the node says the transaction is too big), at most `PAYOUT_CONSOLIDATE_MAX_TXS` transactions per payout cycle (default 3). The merge costs the same weight as the payout would, but at a quiet time and in transactions of any size; later payouts need few inputs. It does not run in a dry run.
- A failure that is not about the weight stops the run: what was sent is booked, the rest stays pending for the next cycle.

## Tested

`src/pplns/payout-scheduler.service.spec.ts`, `src/pplns/payout-split.spec.ts`, and against a real node `test/functional/mining_pool_payout_weight.py` in `elektron-net` (3,360 coins of 0.01 in the pool wallet, 40 miners owed 24 coins, about 2,400 inputs): two transactions of 1,202 inputs (328,000 WU) pay the 40 miners exactly once; afterwards 800 coins are merged into one. The signatures of this chain are still normal ones, so the test shows the mechanism at the normal limit of about 1,470 inputs; with post-quantum signatures the same limit is 48 inputs and the same code splits at that size.
