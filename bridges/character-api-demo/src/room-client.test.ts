import { webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { actionSchemaRequest, authorize, takeOAuthCallback, mergeReceipt, readEvents, roomRequest, watchRoomEvents } from './room-client';

afterEach(() => vi.unstubAllGlobals());

it('accepts only a callback for this tab and consumes its verifier before exchanging the code', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const values = new Map<string, string>();
    const assign = vi.fn();
    const replaceState = vi.fn();
    vi.stubGlobal('history', { replaceState });
    vi.stubGlobal('location', { origin: 'https://table.example', pathname: '/demo/', assign });
    vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => values.get(key),
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    });
    await authorize('https://sheet.example', 'demo');
    expect(new URL(assign.mock.lastCall![0]).searchParams.get('room_name')).toBe('Демо-комната');
    expect(() => takeOAuthCallback(new URLSearchParams({ state: 'foreign-tab', code: 'code' }))).toThrow('этой вкладки');
    await authorize('https://sheet.example', 'winter', 'test-room');
    const query = new URL(assign.mock.lastCall![0]).searchParams;
    expect(query.get('ext_room_id')).toBe('winter');
    expect(query.has('campaign_id')).toBe(false);
    expect(query.get('room_id')).toBe('test-room');
    const params = new URLSearchParams({ state: query.get('state')!, code: 'code' });
    expect(takeOAuthCallback(params)).toEqual({
        code: 'code', roomId: 'test-room', redirectUri: 'https://table.example/demo/', verifier: expect.any(String),
    });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/demo/?ext_room_id=winter');
    expect(() => takeOAuthCallback(params)).toThrow('этой вкладки');
});

it('does not exchange an OAuth callback from an attempt saved with the old campaign field', () => {
    const removeItem = vi.fn();
    vi.stubGlobal('sessionStorage', {
        getItem: () => JSON.stringify({ state: 'stale', verifier: 'verifier', redirect: 'https://table.example/demo/', campaignId: 'winter' }),
        removeItem,
    });
    vi.stubGlobal('location', { origin: 'https://table.example', pathname: '/demo/' });
    vi.stubGlobal('history', { replaceState: vi.fn() });
    const params = new URLSearchParams({ state: 'stale', code: 'code' });
    expect(() => takeOAuthCallback(params)).toThrow('этой вкладки');
    expect(removeItem).toHaveBeenCalledTimes(1);
});

it('decodes one receipt across UTF-8 chunks and ignores SSE heartbeats', async () => {
    const data = new TextEncoder().encode('event: heartbeat\r\ndata: {}\r\n\r\nevent: command\r\ndata: {"name":"Меч","phase":"saved"}\r\n\r\n');
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
        for (const byte of data) controller.enqueue(Uint8Array.of(byte));
        controller.close();
    } });
    const receive = vi.fn();
    await readEvents(stream, receive);
    expect(receive.mock.calls).toEqual([['command', { name: 'Меч', phase: 'saved' }]]);
});

it('forwards checked player rolls and casts from the group stream alongside command receipts', async () => {
    const roll = { record: { notation: '2d6+3', total: 10 }, display: { title: 'Атака' } };
    const cast = {
        id: 'shield-cast', characterId: 'mage',
        spell: { id: 'shield', name: 'Щит', level: 1, castLevel: 1, payment: 'charge' }, rolls: [],
    };
    const manual = { id: 'manual-roll', characterId: 'mage', roll };
    const command = { requestId: 'command-1', characterId: 'mage', phase: 'rolled', roll };
    const frames = [
        ['roll', manual], ['heartbeat', {}], ['future-event', {}], ['spell.cast', cast], ['command', command],
    ] as const;
    const bytes = new TextEncoder().encode(frames.map(([name, data]) =>
        `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    const receive = vi.fn();
    await readEvents(stream, receive);
    expect(receive.mock.calls).toEqual([['roll', manual], ['spell.cast', cast], ['command', command]]);
});

it('keeps the bearer on the configured API while following no redirects', async () => {
    const network = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', network);
    await roomRequest('https://api.example', { accessToken: 'test-grant', roomId: 'group' }, '/characters', new AbortController().signal);
    const [url, init] = network.mock.calls[0];
    expect(url.href).toBe('https://api.example/character-api/v1/rooms/group/characters');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-grant');
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
});

it('loads the action schema from the configured API without bearer or redirects', async () => {
    const network = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ definitions: {} }));
    vi.stubGlobal('fetch', network);
    const signal = new AbortController().signal;
    const response = await actionSchemaRequest('http://localhost:3000', signal);
    expect(await response.json()).toEqual({ definitions: {} });
    expect(network.mock.calls).toEqual([[
        new URL('http://localhost:3000/character-api/v1/schema/character-actions.json'),
        { signal, credentials: 'omit', redirect: 'error' },
    ]]);
});

it('recovers a final receipt committed just before the new SSE subscription', async () => {
    const origin = 'https://api.example';
    const grant = { accessToken: 'test-grant', roomId: 'room' };
    const signal = new AbortController().signal;
    const statusPath = '/characters/hero/commands/request';
    let phase = 'claimed';
    vi.stubGlobal('fetch', async (url: URL) => {
        if (url.pathname.endsWith(statusPath)) return Response.json({ phase });
        if (!url.pathname.endsWith('/events')) throw new Error('Unexpected URL ' + url);
        // The save predates this subscription's cursor and will never arrive as an event.
        phase = 'saved';
        return new Response('event: roster\ndata: {"characters":[]}\n\n');
    });

    let displayed = 'claimed';
    await watchRoomEvents(origin, grant, signal, () => {}, async () => {
        const response = await roomRequest(origin, grant, statusPath, signal);
        displayed = (await response.json()).phase;
    });
    await vi.waitFor(() => expect(displayed).toBe('saved'));
});

it('rechecks outstanding receipts on heartbeats while the same stream stays open', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    vi.stubGlobal('fetch', async () => new Response(stream));
    const checks = vi.fn();
    const emit = (event: string) => controller.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: {}\n\n'));
    const watching = watchRoomEvents('https://api.example', { accessToken: 'grant', roomId: 'room' },
        new AbortController().signal, () => {}, checks);
    try {
        emit('roster');
        await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1));
        clock.mockReturnValue(12_000);
        emit('heartbeat');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(checks).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(26_000);
        emit('heartbeat');
        await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(2));
    } finally {
        controller.close();
        await watching;
        clock.mockRestore();
    }
});

it('keeps the newest receipt when an earlier HTTP reply follows an SSE update', () => {
    const receipt = (phase: string) => ({ characterId: 'hero', requestId: 'request', phase });
    expect(mergeReceipt(receipt('claimed'), receipt('queued')).phase).toBe('claimed');
    expect(mergeReceipt(receipt('saved'), receipt('claimed')).phase).toBe('saved');
    expect(mergeReceipt(receipt('unknown'), receipt('claimed')).phase).toBe('unknown');
    expect(mergeReceipt(receipt('unknown'), receipt('saved')).phase).toBe('saved');
});

it.each([
    ['17', 17_000],
    ['Tue, 01 Dec 2026 12:00:15 GMT', 15_000],
])('reads Retry-After %s from a rejected browser POST', async (header, wait) => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    vi.spyOn(Date, 'now').mockReturnValueOnce(now);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 429, headers: { 'Retry-After': header } }));
    await expect(roomRequest('https://api.example', { accessToken: 'grant', roomId: 'room' }, '/commands', new AbortController().signal, { method: 'POST' }))
        .rejects.toMatchObject({ status: 429, retryAt: now + wait });
});

it('shows a saved game result before Chronicle and never regresses to unknown game outcome', () => {
    const receipt = { characterId: 'hero', requestId: 'request', phase: 'saved' };
    const pending = { ...receipt, chronicle: 'pending' as const };
    const unconfirmed = { ...receipt, chronicle: 'unknown' as const };
    expect(mergeReceipt(undefined, pending)).toEqual(pending);
    expect(mergeReceipt(pending, { ...receipt, phase: 'unknown' })).toEqual(pending);
    expect(mergeReceipt(pending, unconfirmed)).toEqual(unconfirmed);
    expect(mergeReceipt(unconfirmed, pending)).toEqual(unconfirmed);
    expect(mergeReceipt(unconfirmed, receipt)).toEqual(receipt);
    expect(mergeReceipt(receipt, pending)).toEqual(receipt);
});

it('ends a silent room stream so the caller can reconnect after a dead connection', async () => {
    vi.useFakeTimers();
    const stream = new ReadableStream<Uint8Array>();
    const signal = new AbortController().signal;
    vi.stubGlobal('fetch', async () => new Response(stream));
    try {
        const watching = watchRoomEvents('https://api.example', { accessToken: 'grant', roomId: 'room' }, signal, () => {}, () => {});
        const expectTimeout = expect(watching).rejects.toThrow('Поток');
        await vi.advanceTimersByTimeAsync(76_000);
        await expectTimeout;
        expect(signal.aborted).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it('recovers a lost accepted spend by original GET after reload and room authorization', async () => {
    const { createRoomCommands } = await import('./room-commands');
    const origin = 'https://api.example';
    const now = Date.now();
    const characterId = 'mage';
    const room = 'campaign';
    const attempt = { roomId: room, characterId, requestId: 'spend-rune', firstSentAt: now };
    const firstGrant = { roomId: room, accessToken: 'initial-token' };
    const roomKey = '/character-api/v1/rooms/campaign/characters/mage/commands';
    const values = new Map<string, string>();
    const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
    };
    const signal = new AbortController().signal;
    let charges = 2;
    const requests: string[] = [];
    const action = { type: 'spell.charge.spend', spellId: 'spell-1' };
    const receipt = { requestId: attempt.requestId, characterId, phase: 'saved' };
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
        if (init.method === 'POST') {
            requests.push('POST ' + url.pathname);
            expect(url.pathname).toBe(roomKey);
            expect(JSON.parse(String(init.body))).toEqual({ requestId: attempt.requestId, action });
            const stored = [...values.values()].join('');
            expect(stored).toContain(attempt.requestId);
            expect(stored).not.toContain(firstGrant.accessToken);
            expect(stored).not.toContain(action.spellId);
            charges--;
            throw new TypeError('Lost POST reply after the server accepted it');
        }
        requests.push('GET ' + url.pathname);
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer new-token');
        expect(url.pathname).toBe(roomKey + '/' + attempt.requestId);
        return Response.json(receipt);
    });
    const firstPage = createRoomCommands(origin, storage);
    await expect(firstPage.send(firstGrant, attempt, action, signal)).rejects.toThrow('Lost POST reply');
    const reloadedPage = createRoomCommands(origin, storage);
    expect(reloadedPage.pending('different-room')).toEqual([]);
    const [original] = reloadedPage.pending(room);
    expect(original).toEqual(attempt);
    const nextGrant = { roomId: room, accessToken: 'new-token' };
    await expect(reloadedPage.read(nextGrant, original, signal)).resolves.toEqual(receipt);
    reloadedPage.forget(original);
    expect(reloadedPage.pending(room)).toEqual([]);
    expect(requests).toEqual(['POST ' + roomKey, 'GET ' + roomKey + '/' + attempt.requestId]);
    expect(charges).toBe(1);
});

it('never sends a retained request ID once its 24-hour retry window has ended', async () => {
    const { createRoomCommands } = await import('./room-commands');
    const storage = { getItem: () => null, setItem: vi.fn() };
    const commands = createRoomCommands('https://api.example', storage);
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    const old = { roomId: 'campaign', characterId: 'mage', requestId: 'old-spend', firstSentAt: Date.now() - 86_400_000 };
    await expect(commands.send({ roomId: old.roomId, accessToken: 'new-token' }, old, { type: 'resource.current.adjust' }, new AbortController().signal))
        .rejects.toThrow('24 часа');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
});

it('opts into dice execution on the existing room stream and reads the server decision', async () => {
    const response = 'event: roll.executor\ndata: {"enabled":true}\n\nevent: roll.request\ndata: {"requestId":"roll-1"}\n\n';
    const request = vi.fn(async (_url: URL) => new Response(response));
    vi.stubGlobal('fetch', request);
    const receive = vi.fn();
    const signal = new AbortController().signal;
    await watchRoomEvents('https://api.example', { accessToken: 'grant', roomId: 'room' },
        signal, receive, () => {}, 'executor-1');
    expect(request.mock.calls.map(([url]) => url.href))
        .toEqual(['https://api.example/character-api/v1/rooms/room/events?rollExecutor=executor-1']);
    expect(receive.mock.calls).toEqual([['roll.executor', { enabled: true }], ['roll.request', { requestId: 'roll-1' }]]);
});
