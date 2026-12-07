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
});
