import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoomConnection, type RoomCredentials, type RoomStore, type RoomStoreEntry } from './room-connection';

const group = '000000000000000000000001';
const roomPrefix = '/character-api/v1/groups/' + group;
const accountCampaign = 'account/campaign';
const api = 'https://api.example';
const clientId = 'character-api-table';
const secret = 'dev-credential-only';
const oauth = { code: 'code', redirectUri: 'https://table.example/callback', verifier: 'verifier' };

function fixture() {
    let value: RoomCredentials | undefined;
    let queue: Promise<unknown> = Promise.resolve();
    const store: RoomStore = {
        exclusive<T>(key: string, work: (entry: RoomStoreEntry) => Promise<T>) {
            expect(key).toBe(accountCampaign);
            const result = queue.then(() => work({
                read: async () => value && { ...value },
                write: async next => { value = { ...next }; },
            }));
            queue = result.catch(() => {});
            return result;
        },
    };
    const client = () => new RoomConnection(api, clientId, secret, store);
    return { client, state: () => value };
}

function token(version: 1 | 2, ttl = 2) {
    return Response.json({
        room_id: group, ...(version === 1 && { room_code: 'aB2c4D' }), scope: 'room:read room:command', token_type: 'Bearer',
        access_token: 'access-' + version, refresh_token: 'refresh-' + version, expires_in: ttl,
    });
}

function intercept(handler: (path: string, req: RequestInit, auth: string | null) => Promise<Response>) {
    // Replace the HTTP boundary only. The client handles real streamed chunks,
    // timers, loss of a response, and persistence calls as it does on the table.
    vi.stubGlobal('fetch', vi.fn(async (url: URL, req: RequestInit) => {
        expect(url.origin).toBe(api);
        const auth = new Headers(req.headers).get('Authorization');
        if (url.pathname === '/oauth/token') {
            expect(auth).toBe('Basic ' + Buffer.from(`${clientId}:${secret}`).toString('base64'));
            expect(req.redirect).toBe('error');
        }
        return handler(url.pathname, req, auth);
    }));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('durably reuses the refresh attempt after a lost response and shares it across devices', async () => {
    const f = fixture();
    const attempts: string[] = [];
    intercept(async (path, req, auth) => {
        if (path === '/oauth/token') {
            const body = req.body as URLSearchParams;
            if (body.get('grant_type') === 'authorization_code') return token(1);
            expect(body.get('refresh_token')).toBe('refresh-1');
            const attempt = body.get('refresh_id')!;
            expect(f.state()?.attempt).toBe(attempt); // persisted before the HTTP request
            attempts.push(attempt);
            if (attempts.length === 1) throw new TypeError('Connection dropped after the server rotated.');
            return token(2);
        }
        expect(path).toBe(roomPrefix + '/characters');
        expect(auth).toBe('Bearer access-2');
        return Response.json({ characters: [] });
    });
    const first = f.client();
    const second = f.client();
    const signal = new AbortController().signal;
    expect(await first.connect(accountCampaign, oauth)).toEqual({ roomId: group, roomCode: 'aB2c4D', scope: 'room:read room:command' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(attempts).toEqual([]); // idle connection never refreshes
    await expect(first.request(accountCampaign, '/characters', { signal })).rejects.toThrow('Connection dropped');
    await Promise.all([
        second.request(accountCampaign, '/characters', { signal }),
        first.request(accountCampaign, '/characters', { signal }),
    ]);
    expect(attempts).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), attempts[0]]);
    expect(f.state()).toMatchObject({ refreshToken: 'refresh-2', accessToken: 'access-2', roomId: group });
    expect(f.state()).not.toHaveProperty('attempt');
});

it('reopens one stream with a fresh token and reads the original receipt without resending the command', async () => {
    const f = fixture();
    const stop = new AbortController();
    const client = f.client();
    const receiptPath = '/characters/player/commands/original-id';
    const missingPath = '/characters/left/commands/other-id';
    const command = { requestId: 'original-id', action: { type: 'resource.current.adjust', resourceId: 'focus', delta: -1 } };
    let resource = 2;
    let streamCount = 0;
    let openStreams = 0;
    let refreshes = 0;
    let posts = 0;
    let rosterFrames = 0;
    const receipts: unknown[] = [];
    intercept(async (path, req, auth) => {
        if (path === '/oauth/token') {
            if ((req.body as URLSearchParams).get('grant_type') === 'authorization_code') return token(1);
            refreshes++;
            return token(2, 900);
        }
        if (path === roomPrefix + '/events') {
            expect(openStreams).toBe(0);
            streamCount++;
            expect(auth).toBe('Bearer access-' + streamCount);
            openStreams++;
            return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('event: roster\ndata: {"characters":[{"characterId":"player"}]}\n\n'));
                },
                cancel() { openStreams--; },
            }));
        }
        if (path === roomPrefix + '/characters/player/commands') {
            posts++;
            expect(JSON.parse(req.body as string)).toEqual(command);
            resource--;
            throw new TypeError('Accepted command; POST response was lost.');
        }
        expect(auth).toBe('Bearer access-2');
        // A pending receipt can disappear when its character leaves the group.
        if (path === roomPrefix + missingPath) return new Response(null, { status: 404 });
        if (path === roomPrefix + receiptPath) return Response.json({ requestId: 'original-id', phase: 'saved' });
        expect(path).toBe(roomPrefix + '/characters/player');
        return Response.json({ focus: { remaining: resource, max: 2 } });
    });

    await client.connect(accountCampaign, oauth);
    let watchError: unknown;
    const watching = client.watch(accountCampaign, {
        signal: stop.signal,
        receive: (event, data) => {
            expect(event).toBe('roster');
            expect(data).toEqual({ characters: [{ characterId: 'player' }] });
            rosterFrames++;
        },
        reconcile: async get => {
            if (rosterFrames !== 2) return;
            expect((await get(missingPath)).status).toBe(404);
            receipts.push(await (await get(receiptPath)).json());
        },
    }).catch(error => { watchError = error; });
    try {
        await vi.advanceTimersByTimeAsync(0);
        expect(rosterFrames).toBe(1);
        await expect(client.request(accountCampaign, '/characters/player/commands', { signal: stop.signal, command }))
            .rejects.toThrow('POST response was lost');
        await vi.advanceTimersByTimeAsync(2000);
        expect(rosterFrames).toBe(2);
        expect(watchError).toBeUndefined();
        expect(openStreams).toBe(1);
        expect(receipts).toEqual([{ requestId: 'original-id', phase: 'saved' }]);
        const saved = await client.request(accountCampaign, '/characters/player', { signal: stop.signal });
        expect(await saved.json()).toEqual({ focus: { remaining: 1, max: 2 } });
        expect(posts).toBe(1);
        expect(refreshes).toBe(1);
    } finally {
        stop.abort();
        await watching;
    }
    expect(openStreams).toBe(0);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(refreshes).toBe(1);
});

it('on 401 retries exactly once with the same command ID and payload', async () => {
    const f = fixture();
    const client = f.client();
    const bodies: unknown[] = [];
    intercept(async (path, req, auth) => {
        if (path === '/oauth/token') {
            return token((req.body as URLSearchParams).get('grant_type') === 'authorization_code' ? 1 : 2);
        }
        expect(path).toBe(roomPrefix + '/characters/player/commands');
        bodies.push(JSON.parse(req.body as string));
        if (auth === 'Bearer access-1') return new Response(null, { status: 401 });
        expect(auth).toBe('Bearer access-2');
        return Response.json({ requestId: 'same-id', phase: 'saved' });
    });
    await client.connect(accountCampaign, oauth);
    const command = { requestId: 'same-id', action: { type: 'health.damage', amount: 7 } };
    const result = await client.request(accountCampaign, '/characters/player/commands', { signal: new AbortController().signal, command });
    expect(bodies).toEqual([command, command]);
    expect(await result.json()).toEqual({ requestId: 'same-id', phase: 'saved' });
});
