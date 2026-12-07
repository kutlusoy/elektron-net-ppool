import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PayoutLedgerService } from '../ORM/payout-ledger/payout-ledger.service';
import { MinerAccountSettingsService } from '../ORM/miner-account-settings/miner-account-settings.service';
import { BitcoinRpcService } from '../services/bitcoin-rpc.service';
import { NotificationService } from '../services/notification.service';
import { WalletRpcService } from '../services/wallet-rpc.service';
import { isMaxWeightError, splitByAmount } from './payout-split';

interface IPayoutCandidate {
    minerAddress: string;
    totalPendingSats: number;
    maxRowId: number;
}

const DEFAULT_MIN_PAYOUT_THRESHOLD_SATS = 100000;
const DEFAULT_PAYOUT_INTERVAL_MINUTES = 60;
const DEFAULT_CONFIRMATIONS_REQUIRED = 1;
// Elektron Net's consensus rule (consensus.h: COINBASE_MATURITY = 100,
// unchanged from Bitcoin) -- a block's reward simply cannot be spent by
// anyone, pool included, before this many confirmations, regardless of any
// pool-side config. Kept overridable only in case a future fork changes it.
const DEFAULT_COINBASE_MATURITY = 100;
// §9.3.2: alert rather than auto-correct on a pool-DB vs wallet mismatch.
// Allow a small tolerance for lep already earmarked as fee/dust that never
// hit the ledger as a miner credit.
const RECONCILIATION_TOLERANCE_SATS = 100000;

// Concept doc §5.4: accumulate balances per miner (via PayoutLedgerService)
// and pay out via a batch transaction once the threshold is reached.
// Idempotency: a payout cycle only claims the PENDING rows that existed when
// it started (see PayoutLedgerService.getPendingTotalsAboveThreshold), and a
// failed/timed-out sendmany call leaves those rows PENDING for the next
// cycle instead of guessing whether the transaction actually went out.
@Injectable()
export class PayoutSchedulerService implements OnModuleInit {

    constructor(
        private readonly payoutLedger: PayoutLedgerService,
        private readonly walletRpc: WalletRpcService,
        private readonly configService: ConfigService,
        private readonly minerAccountSettings: MinerAccountSettingsService,
        private readonly notificationService: NotificationService,
        private readonly bitcoinRpc: BitcoinRpcService,
    ) {
    }

    onModuleInit() {
        // Single-runner guard, consistent with LogRotationService/PplnsShareLogService.
        if (process.env.NODE_APP_INSTANCE != null && process.env.NODE_APP_INSTANCE !== '0') {
            return;
        }

        const intervalMs = this.getIntervalMinutes() * 60 * 1000;
        setInterval(() => {
            this.runPayoutCycle()
                .catch(e => console.error(`PPLNS payout cycle failed: ${e?.message ?? e}`))
                .then(() => this.consolidateCoins())
                .catch(e => console.warn(`PPLNS coin consolidation failed: ${e?.message ?? e}`));
            this.reconcileSentPayouts().catch(e => console.error(`PPLNS payout reconciliation failed: ${e?.message ?? e}`));
            this.checkPoolWalletReconciliation().catch(e => console.error(`PPLNS wallet balance check failed: ${e?.message ?? e}`));
        }, intervalMs);
    }

    public async runPayoutCycle(): Promise<void> {
        const poolThresholdSats = this.getMinPayoutThresholdSats();

        // Only request payout for credits whose *own* block has matured.
        // Checking against the miner's *entire* pending total here (as this
        // used to) meant a miner who kept finding new blocks would never get
        // paid at all: every fresh, still-immature credit raised the total
        // the wallet needed to cover before anything could go out, even
        // funds that had long since matured and were sitting spendable in
        // the wallet the whole time. Immature rows are simply left PENDING
        // and picked up by a later cycle once they mature.
        const currentHeight = (await this.bitcoinRpc.getMiningInfo())?.blocks;
        if (!Number.isFinite(currentHeight)) {
            console.warn('PPLNS payout cycle skipped: could not read the current block height.');
            return;
        }
        const matureUpToHeight = currentHeight - this.getCoinbaseMaturity() + 1;

        const allPending = await this.payoutLedger.getMaturePendingTotals(matureUpToHeight);
        if (allPending.length === 0) {
            return;
        }

        // Concept doc §11: a miner's own payoutThresholdSatsOverride wins over
        // the pool-wide default when set (e.g. someone who wants to be paid
        // out sooner/later than everyone else).
        const overrides = await this.minerAccountSettings.getOverridesByAddress(allPending.map(c => c.minerAddress));
        const candidates = allPending.filter(c => c.totalPendingSats >= (overrides.get(c.minerAddress) ?? poolThresholdSats));
        if (candidates.length === 0) {
            return;
        }

        if (this.isDryRun()) {
            console.log(`PPLNS payout DRY_RUN: would pay out ${candidates.length} miner(s): ${JSON.stringify(candidates)}`);
            return;
        }

        // At this point every candidate lep is already backed by a matured
        // block, so this should normally already hold -- this remains only
        // as a safety net (e.g. funds moved out of the wallet some other
        // way) rather than the routine gate it used to be. sendmany would
        // fail safely either way (no partial/incorrect payment, see the
        // catch below), but checking first avoids a doomed RPC call and
        // gives a clear, specific log line instead of a generic wallet error.
        const totalRequestedSats = candidates.reduce((sum, c) => sum + c.totalPendingSats, 0);
        const spendableSats = await this.walletRpc.getWalletBalanceSats();
        if (spendableSats < totalRequestedSats) {
            console.log(
                `PPLNS payout deferred: ${totalRequestedSats} lep owed (from already-matured blocks) but only `
                + `${spendableSats} lep spendable in the wallet -- check for unexpected outgoing wallet activity.`,
            );
            return;
        }

        const { sent, stuck, error } = await this.sendInBatches(candidates);

        for (const { batch, txid } of sent) {
            for (const candidate of batch) {
                await this.payoutLedger.markSentUpTo(candidate.minerAddress, candidate.maxRowId, txid);
            }

            console.log(`PPLNS payout batch sent: txid=${txid}, miners=${batch.length}, totalLep=${batch.reduce((sum, c) => sum + c.totalPendingSats, 0)}`);

            const notifyAddresses = await this.minerAccountSettings.getNotifyOnPayoutAddresses(batch.map(c => c.minerAddress));
            await Promise.all(batch
                .filter(c => notifyAddresses.has(c.minerAddress))
                .map(c => this.notificationService.notifyPayoutSent(c.minerAddress, c.totalPendingSats, txid)
                    .catch(e => console.warn(`Payout notification failed for ${c.minerAddress}: ${e?.message ?? e}`))));
        }

        if (error) {
            // Never resend on failure/timeout without confirming what happened
            // on the wallet side first (§9.3.3) — the safest default is to
            // leave the ledger rows PENDING and retry next cycle, and require
            // an operator to check the wallet log/mempool if this repeats.
            // RPC code -13 specifically means the wallet is encrypted and
            // WALLET_PASSPHRASE isn't set (or is wrong) — call that out
            // explicitly since it's the most common first-deployment mistake.
            const hint = error?.code === -13 ? ' (wallet is encrypted — set WALLET_PASSPHRASE in .env)' : '';
            console.error(`PPLNS payout batch failed (will retry next cycle)${hint}: ${error?.message ?? error}`);
        }
        if (stuck.length > 0) {
            console.warn(`PPLNS payout: ${stuck.length} miner(s) need more coins than fit into one transaction (${stuck.map(c => c.minerAddress).join(', ')}); they stay pending and the wallet coins are consolidated.`);
        }
        if (stuck.length > 0) {
            await this.consolidateCoins(true).catch(e => console.warn(`PPLNS coin consolidation failed: ${e?.message ?? e}`));
        }
    }

    // Pays the candidates in as few transactions as the wallet allows. The wallet refuses a transaction above
    // the standard weight; the group is then split into two groups of about the same total and each is sent
    // on its own, again and again. A miner who alone needs more coins than fit into one transaction is
    // `stuck` (the wallet has to consolidate its coins first). An error that is not about the weight stops
    // the run: what was sent stays sent, the rest stays pending for the next cycle.
    private async sendInBatches(candidates: IPayoutCandidate[]): Promise<{ sent: { batch: IPayoutCandidate[]; txid: string }[]; stuck: IPayoutCandidate[]; error?: any }> {
        const sent: { batch: IPayoutCandidate[]; txid: string }[] = [];
        const stuck: IPayoutCandidate[] = [];
        const queue: IPayoutCandidate[][] = [candidates];
        while (queue.length > 0) {
            const batch = queue.shift();
            try {
                const txid = await this.walletRpc.sendManySats(batch.map(c => ({ address: c.minerAddress, amountSats: c.totalPendingSats })));
                sent.push({ batch, txid });
            } catch (e) {
                if (isMaxWeightError(e)) {
                    if (batch.length > 1) {
                        const [first, second] = splitByAmount(batch.map(c => ({ ...c, amountSats: c.totalPendingSats })));
                        queue.unshift(first, second);
                    } else {
                        stuck.push(...batch);
                    }
                    continue;
                }
                return { sent, stuck, error: e };
            }
        }
        return { sent, stuck };
    }

    // Many small coins make every payout expensive and, with post-quantum signatures, too big for one
    // transaction. Above `PAYOUT_CONSOLIDATE_ABOVE_COINS` coins (default 200, 0 turns it off) the smallest
    // coins are merged into one coin of the wallet, up to `PAYOUT_CONSOLIDATE_BATCH` (default 100) at a time
    // and `PAYOUT_CONSOLIDATE_MAX_TXS` (default 3) transactions per cycle. The batch is halved while the wallet
    // says it is too big. With `force` (a payout did not fit) it runs although the wallet is below the limit.
    public async consolidateCoins(force = false): Promise<number> {
        if (this.isDryRun()) {
            return 0;
        }
        const above = this.getNumber('PAYOUT_CONSOLIDATE_ABOVE_COINS', 200, 0);
        if (above === 0 && !force) {
            return 0;
        }
        const batchSize = this.getNumber('PAYOUT_CONSOLIDATE_BATCH', 100, 2);
        const maxTxs = this.getNumber('PAYOUT_CONSOLIDATE_MAX_TXS', 3, 1);
        const coins = (await this.walletRpc.listUnspentCoins()).sort((a, b) => a.amountSats - b.amountSats);
        const limit = force ? 1 : above;
        let txs = 0;
        while (coins.length > limit && coins.length > 1 && txs < maxTxs) {
            let k = Math.min(batchSize, coins.length);
            for (; k >= 2; k = Math.floor(k / 2)) {
                try {
                    const txid = await this.walletRpc.sweepCoins(coins.slice(0, k));
                    console.log(`PPLNS consolidation: ${k} coins merged, txid=${txid}`);
                    coins.splice(0, k);
                    txs++;
                    break;
                } catch (e) {
                    if (!isMaxWeightError(e)) {
                        throw e;
                    }
                }
            }
            if (k < 2) {
                break;
            }
        }
        return txs;
    }

    private getNumber(key: string, fallback: number, min: number): number {
        const configured = parseInt(this.configService.get<string>(key), 10);
        return Number.isFinite(configured) && configured >= min ? configured : fallback;
    }

    public async reconcileSentPayouts(): Promise<void> {
        const requiredConfirmations = this.getConfirmationsRequired();
        const txids = await this.payoutLedger.getDistinctSentTxids();
        for (const txid of txids) {
            try {
                const confirmations = await this.walletRpc.getConfirmations(txid);
                if (confirmations >= requiredConfirmations) {
                    await this.payoutLedger.markConfirmed(txid);
                }
            } catch (e) {
                console.warn(`Could not check confirmations for payout txid ${txid}: ${e?.message ?? e}`);
            }
        }
    }

    public async checkPoolWalletReconciliation(): Promise<void> {
        try {
            // Total holdings (spendable + still-immature), not just spendable
            // -- compared against *all* pending (mature + immature) below, so
            // a pool that's actively finding blocks doesn't trip this every
            // cycle just because some of what it holds isn't spendable yet.
            const [walletBalanceSats, totalPendingSats] = await Promise.all([
                this.walletRpc.getWalletTotalBalanceSats(),
                this.payoutLedger.getTotalPendingAcrossAllMiners(),
            ]);

            if (walletBalanceSats + RECONCILIATION_TOLERANCE_SATS < totalPendingSats) {
                console.error(
                    `PPLNS RECONCILIATION MISMATCH: pool wallet balance (${walletBalanceSats} lep, `
                    + `spendable + immature) is below total miner balances owed (${totalPendingSats} lep). `
                    + `Manual investigation required — this alert does not auto-correct anything.`,
                );
            }
        } catch (e) {
            console.warn(`PPLNS wallet reconciliation check could not run: ${e?.message ?? e}`);
        }
    }

    private isDryRun(): boolean {
        return this.configService.get<string>('PAYOUT_DRY_RUN')?.toLowerCase() === 'true';
    }

    private getMinPayoutThresholdSats(): number {
        const configured = parseInt(this.configService.get<string>('MIN_PAYOUT_THRESHOLD_SATS'), 10);
        return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MIN_PAYOUT_THRESHOLD_SATS;
    }

    private getCoinbaseMaturity(): number {
        const configured = parseInt(this.configService.get<string>('COINBASE_MATURITY'), 10);
        return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_COINBASE_MATURITY;
    }

    private getIntervalMinutes(): number {
        const configured = parseInt(this.configService.get<string>('PAYOUT_INTERVAL_MINUTES'), 10);
        return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PAYOUT_INTERVAL_MINUTES;
    }

    private getConfirmationsRequired(): number {
        const configured = parseInt(this.configService.get<string>('PAYOUT_CONFIRMATIONS_REQUIRED'), 10);
        return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CONFIRMATIONS_REQUIRED;
    }
}
