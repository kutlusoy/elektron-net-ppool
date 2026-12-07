// A payout is one transaction with the coins of the pool wallet as inputs. The node's wallet refuses a
// transaction above the standard weight of 400,000 WU: "The inputs size exceeds the maximum weight" (sendmany)
// or "Transaction too large" (sendall). With the coinbase outputs of 5 coins as inputs and, once the
// post-quantum signatures are active, about 8 KB of witness per input, 48 inputs are the most that fit.
// The pool does not model the weight; it takes the answer of the wallet, which counts the real inputs.

export function isMaxWeightError(e: unknown): boolean {
    const message = String((e as any)?.message ?? e ?? '');
    return /exceeds the maximum weight|transaction too large/i.test(message);
}

export interface IAmount {
    amountSats: number;
}

// Two groups with about the same total, so that both need about half of the inputs: the amounts in
// descending order, each into the group that has less so far.
export function splitByAmount<T extends IAmount>(items: T[]): [T[], T[]] {
    const sorted = [...items].sort((a, b) => b.amountSats - a.amountSats);
    const groups: [T[], T[]] = [[], []];
    const totals = [0, 0];
    for (const item of sorted) {
        const g = totals[0] <= totals[1] ? 0 : 1;
        groups[g].push(item);
        totals[g] += item.amountSats;
    }
    return groups;
}
