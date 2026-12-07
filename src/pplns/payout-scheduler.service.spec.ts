import { ConfigService } from '@nestjs/config';

import { PayoutSchedulerService } from './payout-scheduler.service';

const candidate = (n: number, sats: number) => ({ minerAddress: `rbe1q${n}`, totalPendingSats: sats, maxRowId: n });

function make(sendMany: jest.Mock, wallet: Partial<Record<string, jest.Mock>> = {}, config: Record<string, string> = {}) {
    const ledger = { markSentUpTo: jest.fn(), getMaturePendingTotals: jest.fn() };
    const walletRpc = { sendManySats: sendMany, getWalletBalanceSats: jest.fn().mockResolvedValue(1e12), ...wallet };
    const settings = { getOverridesByAddress: jest.fn().mockResolvedValue(new Map()), getNotifyOnPayoutAddresses: jest.fn().mockResolvedValue(new Set()) };
    const rpc = { getMiningInfo: jest.fn().mockResolvedValue({ blocks: 1000 }) };
    const svc = new PayoutSchedulerService(ledger as any, walletRpc as any, new ConfigService({ PAYOUT_DRY_RUN: 'false', ...config }), settings as any, { notifyPayoutSent: jest.fn() } as any, rpc as any);
    return { svc, ledger, walletRpc };
}

const tooBig = () => new Error('The inputs size exceeds the maximum weight. Please try sending a smaller amount or manually consolidating your wallet\'s UTXOs');

describe('PayoutSchedulerService weight limit', () => {
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;
    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => { logSpy.mockRestore(); warnSpy.mockRestore(); errorSpy.mockRestore(); });

    // A wallet whose transaction may pay 1000 lep in total at most (stands for the inputs that fit).
    const wallet = (limit: number) => jest.fn(async (payouts: { amountSats: number }[]) => {
        if (payouts.reduce((s, p) => s + p.amountSats, 0) > limit) throw tooBig();
        return 'ab'.repeat(32);
    });

    it('sends everything in one transaction while it fits', async () => {
        const send = wallet(10_000);
        const { svc } = make(send);
        const result = await (svc as any).sendInBatches([candidate(1, 300), candidate(2, 400)]);

        expect(send).toHaveBeenCalledTimes(1);
        expect(result.sent).toHaveLength(1);
        expect(result.stuck).toEqual([]);
    });

    it('splits the miners over several transactions when one is too big and pays everybody once', async () => {
        const send = wallet(1000);
        const { svc } = make(send);
        const candidates = Array.from({ length: 10 }, (_, n) => candidate(n, 400)); // 4,000 lep: at least 4 transactions
        const result = await (svc as any).sendInBatches(candidates);

        expect(result.error).toBeUndefined();
        expect(result.stuck).toEqual([]);
        expect(result.sent.length).toBeGreaterThanOrEqual(4);
        const paid = result.sent.flatMap((s: any) => s.batch.map((c: any) => c.minerAddress));
        expect(paid.sort()).toEqual(candidates.map(c => c.minerAddress).sort());
        result.sent.forEach((s: any) => expect(s.batch.reduce((t: number, c: any) => t + c.totalPendingSats, 0)).toBeLessThanOrEqual(1000));
    });

    it('leaves a miner who alone needs more than one transaction can hold stuck and pays the others', async () => {
        const send = wallet(1000);
        const { svc } = make(send);
        const result = await (svc as any).sendInBatches([candidate(1, 5000), candidate(2, 300), candidate(3, 200)]);

        expect(result.stuck.map((c: any) => c.minerAddress)).toEqual(['rbe1q1']);
        expect(result.sent.flatMap((s: any) => s.batch.map((c: any) => c.minerAddress)).sort()).toEqual(['rbe1q2', 'rbe1q3']);
    });

    it('keeps what was sent and stops at an error that is not about the weight', async () => {
        const send = jest.fn()
            .mockRejectedValueOnce(tooBig())
            .mockResolvedValueOnce('cd'.repeat(32))
            .mockRejectedValueOnce({ code: -6, message: 'Insufficient funds' });
        const { svc } = make(send);
        const result = await (svc as any).sendInBatches([candidate(1, 600), candidate(2, 500)]);

        expect(result.sent).toHaveLength(1);
        expect(result.error).toEqual({ code: -6, message: 'Insufficient funds' });
    });

    describe('consolidation', () => {
        const coins = (n: number) => Array.from({ length: n }, (_, i) => ({ txid: String(i).padStart(64, '0'), vout: 0, amountSats: 100 + i }));

        it('does nothing below the limit', async () => {
            const sweep = jest.fn();
            const { svc } = make(jest.fn(), { listUnspentCoins: jest.fn().mockResolvedValue(coins(150)), sweepCoins: sweep });
            expect(await svc.consolidateCoins()).toBe(0);
            expect(sweep).not.toHaveBeenCalled();
        });

        it('merges the smallest coins above the limit, a batch at a time, a few transactions per cycle', async () => {
            const sweep = jest.fn().mockResolvedValue('ef'.repeat(32));
            const { svc } = make(jest.fn(), { listUnspentCoins: jest.fn().mockResolvedValue(coins(1000)), sweepCoins: sweep });

            expect(await svc.consolidateCoins()).toBe(3);
            expect(sweep).toHaveBeenCalledTimes(3);
            expect(sweep.mock.calls[0][0]).toHaveLength(100);
            expect(sweep.mock.calls[0][0][0].amountSats).toBe(100); // the smallest first
        });

        it('halves the batch while the wallet says it is too big', async () => {
            const sweep = jest.fn(async (c: unknown[]) => { if (c.length > 40) throw new Error('Transaction too large.'); return 'ef'.repeat(32); });
            const { svc } = make(jest.fn(), { listUnspentCoins: jest.fn().mockResolvedValue(coins(500)), sweepCoins: sweep }, { PAYOUT_CONSOLIDATE_MAX_TXS: '1' });

            expect(await svc.consolidateCoins()).toBe(1);
            expect(sweep.mock.calls.map(c => c[0].length)).toEqual([100, 50, 25]);
        });

        it('runs below the limit when a payout did not fit', async () => {
            const sweep = jest.fn().mockResolvedValue('ef'.repeat(32));
            const { svc } = make(jest.fn(), { listUnspentCoins: jest.fn().mockResolvedValue(coins(30)), sweepCoins: sweep });

            expect(await svc.consolidateCoins(true)).toBe(1);
            expect(sweep.mock.calls[0][0]).toHaveLength(30);
        });

        it('does not run in a dry run', async () => {
            const sweep = jest.fn();
            const { svc } = make(jest.fn(), { listUnspentCoins: jest.fn().mockResolvedValue(coins(500)), sweepCoins: sweep }, { PAYOUT_DRY_RUN: 'true' });
            expect(await svc.consolidateCoins(true)).toBe(0);
        });
    });
});
