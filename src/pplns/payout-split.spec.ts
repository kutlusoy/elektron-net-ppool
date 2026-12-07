import { isMaxWeightError, splitByAmount } from './payout-split';

describe('payout split', () => {
    it('knows the weight errors of the wallet', () => {
        expect(isMaxWeightError(new Error('The inputs size exceeds the maximum weight. Please try sending a smaller amount or manually consolidating your wallet\'s UTXOs'))).toBe(true);
        expect(isMaxWeightError({ code: -4, message: 'Transaction too large.' })).toBe(true);
        expect(isMaxWeightError({ code: -6, message: 'Insufficient funds' })).toBe(false);
        expect(isMaxWeightError(undefined)).toBe(false);
    });

    it('splits into two groups of about the same total', () => {
        const items = [900, 800, 700, 600, 500, 400, 300, 200, 100].map((amountSats, i) => ({ amountSats, id: i }));
        const [a, b] = splitByAmount(items);
        const sum = (g: { amountSats: number }[]) => g.reduce((s, x) => s + x.amountSats, 0);

        expect(a.length + b.length).toBe(items.length);
        expect(Math.abs(sum(a) - sum(b))).toBeLessThanOrEqual(100);
        expect(new Set([...a, ...b].map(x => x.id)).size).toBe(items.length);
    });

    it('splits two miners into one group each and does not lose a miner', () => {
        const [a, b] = splitByAmount([{ amountSats: 5 }, { amountSats: 7 }]);
        expect([a.length, b.length]).toEqual([1, 1]);
    });
});
