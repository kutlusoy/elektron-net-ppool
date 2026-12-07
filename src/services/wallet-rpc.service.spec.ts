import { ConfigService } from '@nestjs/config';

import { WalletRpcService } from './wallet-rpc.service';

const TXID = 'ab'.repeat(32);

function service(responses: { status: number; data: any }[]) {
    const post = jest.fn();
    responses.forEach(r => post.mockResolvedValueOnce(r));
    const svc = new WalletRpcService(new ConfigService({ ELEKTRON_RPC_URL: 'http://127.0.0.1', ELEKTRON_RPC_PORT: '1', WALLET_RPC_WALLET_NAME: 'pool' }));
    svc.onModuleInit();
    (svc as any).client = { post };
    return { svc, post };
}

describe('WalletRpcService', () => {
    it('returns the transaction id of sendmany', async () => {
        const { svc, post } = service([{ status: 200, data: { result: TXID, error: null, id: 1 } }]);
        await expect(svc.sendManySats([{ address: 'a', amountSats: 150000000 }])).resolves.toBe(TXID);
        expect(post.mock.calls[0][1].params[1]).toEqual({ a: '1.50000000' });
    });

    it('does not turn a failed call without a JSON-RPC answer into a payout', async () => {
        const { svc } = service([{ status: 401, data: '' }]);
        await expect(svc.sendManySats([{ address: 'a', amountSats: 1 }])).rejects.toThrow('HTTP 401');
    });

    it('rejects a result that is not a transaction id', async () => {
        const { svc } = service([{ status: 200, data: { result: null, error: null, id: 1 } }]);
        await expect(svc.sendManySats([{ address: 'a', amountSats: 1 }])).rejects.toThrow('did not return a transaction id');
    });

    it('passes on the error of the node', async () => {
        const { svc } = service([{ status: 500, data: { result: null, error: { code: -6, message: 'Insufficient funds' } } }]);
        await expect(svc.sendManySats([{ address: 'a', amountSats: 1 }])).rejects.toEqual({ code: -6, message: 'Insufficient funds' });
    });

    it('counts spendable, pending and immature coins as the wallet total', async () => {
        const { svc } = service([{ status: 200, data: { result: { mine: { trusted: 1, untrusted_pending: 0.5, immature: 2.25 } }, error: null } }]);
        await expect(svc.getWalletTotalBalanceSats()).resolves.toBe(375000000);
    });
});
