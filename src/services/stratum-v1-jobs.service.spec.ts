import { BehaviorSubject } from 'rxjs';

import { MockRecording1 } from '../../test/models/MockRecording1';
import { IMiningInfo } from '../models/bitcoin-rpc/IMiningInfo';
import { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import { StratumV1JobsService } from './stratum-v1-jobs.service';

describe('StratumV1JobsService', () => {
    const address = 'tb1qumezefzdeqqwn5zfvgdrhxjzc5ylr39uhuxcz4';
    let miningInfo$: BehaviorSubject<IMiningInfo>;
    let bitcoinRpcService: { newBlock$: any, getBlockTemplate: jest.Mock };
    let service: StratumV1JobsService;
    let consoleLogSpy: jest.SpyInstance;
    let height: number;

    const createTemplate = (h: number): IBlockTemplate => ({
        ...MockRecording1.BLOCK_TEMPLATE,
        transactions: MockRecording1.BLOCK_TEMPLATE.transactions.map(tx => ({ ...tx })),
        height: h
    });
    const newBlock = () => {
        height++;
        miningInfo$.next({ blocks: height } as IMiningInfo);
    };

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(parseInt(MockRecording1.TIME, 16) * 1000));
        consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

        height = MockRecording1.BLOCK_TEMPLATE.height;
        miningInfo$ = new BehaviorSubject({ blocks: height } as IMiningInfo);
        bitcoinRpcService = {
            newBlock$: miningInfo$.asObservable(),
            getBlockTemplate: jest.fn(() => Promise.resolve(createTemplate(height)))
        };
        service = new StratumV1JobsService(bitcoinRpcService as any);
    });

    afterEach(() => {
        consoleLogSpy.mockRestore();
        jest.useRealTimers();
    });

    it('should create job templates from block templates', async () => {
        const jobTemplate = await service.buildTemplateFor(address);

        expect(jobTemplate.blockData).toEqual(expect.objectContaining({
            id: '1',
            height: MockRecording1.BLOCK_TEMPLATE.height,
            clearJobs: true,
            coinbasevalue: MockRecording1.BLOCK_TEMPLATE.coinbasevalue
        }));
        expect(jobTemplate.merkle_branch.length).toBeGreaterThan(0);
        expect(jobTemplate.block.transactions[0].ins[0].witness[0]).toHaveLength(32);
        expect(service.getJobTemplateById('1')).toBe(jobTemplate);
        expect(bitcoinRpcService.getBlockTemplate).toHaveBeenCalledWith(address);
    });

    it('should clear jobs when the block height changes', async () => {
        const firstTemplate = await service.buildTemplateFor(address);
        service.addJob({ jobId: 'old-job', creation: Date.now() } as any);

        newBlock();
        const jobTemplate = await service.buildTemplateFor(address);

        expect(jobTemplate.blockData.clearJobs).toBe(true);
        expect(service.getJobById('old-job')).toBeUndefined();
        expect(service.getJobTemplateById(firstTemplate.blockData.id)).toBeUndefined();
        expect(service.getJobTemplateById(jobTemplate.blockData.id)).toBe(jobTemplate);
    });

    it('should keep jobs for a refresh at the same height', async () => {
        await service.buildTemplateFor(address);
        service.addJob({ jobId: 'job', creation: Date.now() } as any);

        jest.setSystemTime(Date.now() + 5000);
        const jobTemplate = await service.buildTemplateFor(address);

        expect(jobTemplate.blockData.clearJobs).toBe(false);
        expect(jobTemplate.blockData.id).toBe('2');
        expect(service.getJobById('job')).toBeDefined();
    });

    it('should age old jobs and templates after five minutes', async () => {
        await service.buildTemplateFor(address);
        const oldCreation = Date.now() - (1000 * 60 * 11);
        service.jobs['old-job'] = { jobId: 'old-job', creation: oldCreation } as any;
        service.blocks['old-template'] = { blockData: { creation: oldCreation } } as any;

        jest.setSystemTime(Date.now() + (1000 * 60 * 11));
        const jobTemplate = await service.buildTemplateFor(address);

        expect(jobTemplate.blockData.clearJobs).toBe(false);
        expect(service.getJobById('old-job')).toBeUndefined();
        expect(service.getJobTemplateById('old-template')).toBeUndefined();
        expect(service.getJobTemplateById(jobTemplate.blockData.id)).toBe(jobTemplate);
    });

    it('should increment job ids when jobs are added', () => {
        expect(service.getNextId()).toBe('1');

        service.addJob({ jobId: '1', creation: Date.now() } as any);

        expect(service.getNextId()).toBe('2');
        expect(service.getJobById('1')).toEqual(expect.objectContaining({ jobId: '1' }));
    });

    describe('sharing between miners', () => {
        it('serves many miners from one getblocktemplate call', async () => {
            const templates = await Promise.all(Array.from({ length: 100 }, () => service.buildTemplateFor(address)));

            expect(bitcoinRpcService.getBlockTemplate).toHaveBeenCalledTimes(1);
            expect(new Set(templates.map(t => t.blockData.id)).size).toBe(1);
        });

        it('asks again for another address', async () => {
            await service.buildTemplateFor(address);
            await service.buildTemplateFor('tb1qother');

            expect(bitcoinRpcService.getBlockTemplate).toHaveBeenCalledTimes(2);
        });

        it('asks again after a new block, within the sharing time', async () => {
            await service.buildTemplateFor(address);
            newBlock();
            const jobTemplate = await service.buildTemplateFor(address);

            expect(bitcoinRpcService.getBlockTemplate).toHaveBeenCalledTimes(2);
            expect(jobTemplate.blockData.height).toBe(height);
        });

        it('asks again once the sharing time has passed', async () => {
            await service.buildTemplateFor(address);
            jest.setSystemTime(Date.now() + 1500);
            await service.buildTemplateFor(address);

            expect(bitcoinRpcService.getBlockTemplate).toHaveBeenCalledTimes(2);
        });

        it('does not keep a failed call', async () => {
            bitcoinRpcService.getBlockTemplate.mockRejectedValueOnce(new Error('node down'));

            await expect(service.buildTemplateFor(address)).rejects.toThrow('node down');
            await service.buildTemplateFor(address);

            expect(bitcoinRpcService.getBlockTemplate).toHaveBeenCalledTimes(2);
        });
    });
});
