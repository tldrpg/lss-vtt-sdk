import { describe, expect, it, vi } from 'vitest';
import { createDemoDiceExecutor } from './external-dice';

describe('demo dice executor', () => {
    it('answers reconnects and retries with the same face and request ID', async () => {
        const face = vi.fn().mockReturnValueOnce(14).mockReturnValueOnce(4);
        const send = vi.fn().mockRejectedValueOnce(new Error('response lost')).mockResolvedValue(undefined);
        const respond = createDemoDiceExecutor(face);
        const request = { requestId: 'example-1', characterId: 'hero', formula: '1d20+3' };
        await expect(respond(request, send)).rejects.toThrow('response lost');
        await respond(request, send);
        expect(face).toHaveBeenCalledTimes(1);
        expect(send.mock.calls).toEqual([
            ['hero', 'example-1', { type: 'dice.result.record', rollRequestId: 'example-1', faces: [14] }],
            ['hero', 'example-1', { type: 'dice.result.record', rollRequestId: 'example-1', faces: [14] }],
        ]);
        await respond(request, send);
        expect(send).toHaveBeenCalledTimes(2);
    });
});

it('retries a complex roll with the same digital seed rather than pretending it is a d20', async () => {
    const face = vi.fn().mockReturnValue(14);
    const seed = vi.fn().mockReturnValueOnce(42).mockReturnValueOnce(99);
    const send = vi.fn().mockRejectedValueOnce(new Error('response lost')).mockResolvedValue(undefined);
    const respond = createDemoDiceExecutor(face, undefined, seed);
    const request = { requestId: 'complex-roll', characterId: 'hero', formula: '2d6+1d8-2' };
    await expect(respond(request, send)).rejects.toThrow('response lost');
    await respond(request, send);
    expect(face).not.toHaveBeenCalled();
    expect(seed).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual([0, 1].map(() => [
        'hero', 'complex-roll', { type: 'dice.result.record', rollRequestId: 'complex-roll', seed: 42 },
    ]));
});
