import { ConfigService } from '@nestjs/config';

import { BitcoinRpcService } from './bitcoin-rpc.service';

function service(post: jest.Mock) {
    const svc = new BitcoinRpcService(new ConfigService({}), null);
    (svc as any).client = { post };
    return svc;
}

describe('BitcoinRpcService', () => {
    let errorSpy: jest.SpyInstance;
    beforeEach(() => { errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined); });
    afterEach(() => errorSpy.mockRestore());

    it('does not ask again and again when the node answers without a JSON-RPC result', async () => {
        const post = jest.fn().mockResolvedValue({ status: 401, data: '' });

        await expect(service(post).getBlockTemplate('rbe1qaddress')).rejects.toThrow('Error getblocktemplate');
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('does not take an empty template for a template', async () => {
        const post = jest.fn().mockResolvedValue({ status: 200, data: { result: null, error: null } });

        await expect(service(post).getBlockTemplate('rbe1qaddress')).rejects.toThrow('Error getblocktemplate');
        expect(post).toHaveBeenCalledTimes(1);
    });

    it('returns the template of the node', async () => {
        const template = { height: 5 };
        const post = jest.fn().mockResolvedValue({ status: 200, data: { result: template, error: null } });

        await expect(service(post).getBlockTemplate('rbe1qaddress')).resolves.toBe(template);
        expect(post.mock.calls[0][1].params[0].coinbaseaddress).toBe('rbe1qaddress');
    });

    it('keeps at most TEMPLATE_RPC_CONCURRENCY calls in flight', async () => {
        let inFlight = 0;
        let peak = 0;
        const post = jest.fn().mockImplementation(async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise(resolve => setTimeout(resolve, 5));
            inFlight--;
            return { status: 200, data: { result: { height: 1, transactions: [] }, error: null } };
        });
        const svc = service(post);
        await Promise.all(Array.from({ length: 40 }, () => svc.getBlockTemplate('rbe1qaddress')));
        expect(post).toHaveBeenCalledTimes(40);
        expect(peak).toBeLessThanOrEqual(8);
        expect(peak).toBeGreaterThan(1);
    });

    it('asks again when the node refuses the call with HTTP 503', async () => {
        const post = jest.fn()
            .mockRejectedValueOnce(new Error('Request failed with status code 503'))
            .mockResolvedValue({ status: 200, data: { result: { height: 1, transactions: [] }, error: null } });
        const template = await service(post).getBlockTemplate('rbe1qaddress');
        expect(template.height).toBe(1);
        expect(post).toHaveBeenCalledTimes(2);
    });
});
