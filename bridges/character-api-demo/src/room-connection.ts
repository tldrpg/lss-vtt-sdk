import { HttpError, retryAt, roomRequest, watchRoomEvents, type Access } from './room-client';

export type RoomBinding = { roomId: string; roomCode: string };
export type RoomCredentials = Access & RoomBinding & { scope: string; refreshToken: string; refreshAt: number; attempt?: string };
type IssuedRoomCredentials = Omit<RoomCredentials, 'roomCode'>;

export interface RoomStoreEntry {
    read(): Promise<RoomCredentials | undefined>;
    write(next: RoomCredentials | undefined): Promise<void>;
}

export interface RoomStore {
    // Key by authenticated table account and room. Serialize across server
    // instances. Each write must be durable before it resolves, even if work later throws.
    exclusive<T>(key: string, work: (entry: RoomStoreEntry) => Promise<T>): Promise<T>;
}

export class RoomConsentRequired extends Error {}

type Request = { signal: AbortSignal; command?: { requestId: string; action: object } };
type Watch = {
    rollExecutor?: string;
    signal: AbortSignal;
    onLive?(): void;
    onReconnect?(): void;
    receive(event: string, data: unknown): void;
    // Read pending command receipts by their persisted request IDs. Roster and
    // snapshots come from the new stream. Reconciliation never resends commands.
    // A missing receipt returns a 404 response without ending the stream.
    reconcile(get: (suffix: string) => Promise<Response>): Promise<void>;
};

function pause(ms: number, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
        const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        signal.addEventListener('abort', finish, { once: true });
    });
}

/** The same wire protocol and renewal logic in the browser and on a table server. */
export class RoomConnection {
    constructor(private readonly api: string, private readonly clientId: string, private readonly store: RoomStore) {
        const url = new URL(api);
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
            throw new Error('The table must connect to the Character API over HTTPS.');
        }
    }

    private async token(fields: Record<string, string>): Promise<{ credentials: IssuedRoomCredentials; roomCode?: unknown }> {
        const startedAt = Date.now();
        const response = await fetch(new URL('/oauth/token', this.api), {
            method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10_000),
            body: new URLSearchParams({ ...fields, client_id: this.clientId }),
        });
        if (!response.ok) {
            const error = response.status === 400 && await response.json().catch(() => undefined);
            if (error?.error === 'invalid_grant') throw new RoomConsentRequired('The room connection is no longer authorized.');
            throw new HttpError(response.status,
                response.status === 429 ? retryAt(response.headers.get('Retry-After')) : undefined);
        }
        const {
            access_token: accessToken, token_type: tokenType, expires_in: ttl, refresh_token: refreshToken,
            scope, room_id: roomId, room_code: roomCode,
        } = (await response.json()) ?? {};
        if (typeof accessToken !== 'string' || !accessToken || typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'
            || typeof refreshToken !== 'string' || !refreshToken || typeof scope !== 'string'
            || typeof roomId !== 'string' || !/^[0-9a-f]{24}$/.test(roomId) || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 3600) {
            throw new Error('Invalid Character API token response.');
        }
        return {
            credentials: { accessToken, refreshToken, scope, roomId,
                refreshAt: startedAt + ttl * 1000 - Math.min(60_000, ttl * 200) },
            roomCode,
        };
    }

    // Call only from the table's authenticated OAuth callback after validating
    // its stored state and resolving the account/room represented by key.
    connect(key: string, { code, redirectUri, verifier, roomId }: { code: string; redirectUri: string; verifier: string; roomId?: string }) {
        return this.store.exclusive(key, async entry => {
            const previous = await entry.read();
            const { credentials, roomCode } = await this.token({
                grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
            });
            if (typeof roomCode !== 'string' || !/^[A-Za-z0-9]{6}$/.test(roomCode)
                || (roomId && roomId !== credentials.roomId)
                || (previous && previous.roomId !== credentials.roomId)) throw new Error('Unexpected Character API room.');
            await entry.write({ ...credentials, roomCode });
            return { roomId: credentials.roomId, roomCode, scope: credentials.scope };
        });
    }

    private access(key: string, rejectedToken?: string) {
        return this.store.exclusive(key, async entry => {
            const current = await entry.read();
            if (!current) throw new RoomConsentRequired('Connect the room first.');
            if (!current.attempt && Date.now() < current.refreshAt && rejectedToken !== current.accessToken) return current;

            const attempt = current.attempt ?? crypto.randomUUID();
            if (!current.attempt) await entry.write({ ...current, attempt });
            try {
                const { credentials } = await this.token({
                    grant_type: 'refresh_token', refresh_token: current.refreshToken, refresh_id: attempt,
                });
                if (credentials.roomId !== current.roomId || credentials.scope !== current.scope) {
                    throw new Error('The token exchange changed the room or its permissions.');
                }
                const next = { ...credentials, roomCode: current.roomCode };
                await entry.write(next);
                return next;
            } catch (error) {
                if (error instanceof RoomConsentRequired) await entry.write(undefined);
                throw error;
            }
        });
    }

    private forget(key: string, access: RoomCredentials) {
        return this.store.exclusive(key, async entry => {
            if ((await entry.read())?.refreshToken === access.refreshToken) await entry.write(undefined);
        });
    }

    async withAccess<T>(key: string, signal: AbortSignal, run: (access: Access) => Promise<T>) {
        signal.throwIfAborted();
        let access = await this.access(key);
        try {
            return await run(access);
        } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 401) throw error;
        }
        signal.throwIfAborted();
        // Only a definite authentication rejection permits a retry. Loss of
        // a command response is handled separately via its original receipt.
        access = await this.access(key, access.accessToken);
        return run(access);
    }

    request(key: string, suffix: string, { signal, command }: Request) {
        const init = command && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) };
        return this.withAccess(key, signal, access => roomRequest(this.api, access, suffix, signal, init));
    }

    private async stream(access: RoomCredentials, handlers: Watch) {
        const cycle = new AbortController();
        const signal = AbortSignal.any([cycle.signal, handlers.signal]);
        let renew = false;
        let reconcile: Promise<void> | undefined;
        let failure: unknown;
        const timer = setTimeout(() => { renew = true; cycle.abort(); }, Math.max(0, access.refreshAt - Date.now()));
        try {
            await watchRoomEvents(this.api, access, signal, handlers.receive, firstFrame => {
                if (firstFrame) handlers.onLive?.();
                if (reconcile || signal.aborted) return;
                reconcile = Promise.resolve().then(() => handlers.reconcile(
                    suffix => roomRequest(this.api, access, suffix, signal, { allowNotFound: true }),
                )).catch(error => {
                    if (!signal.aborted) { failure = error; cycle.abort(); }
                }).finally(() => { reconcile = undefined; });
            }, handlers.rollExecutor);
        } catch (error) {
            if (!signal.aborted) throw error;
        } finally {
            clearTimeout(timer);
            cycle.abort();
            await reconcile;
        }
        if (failure) throw failure;
        return renew;
    }

    async watch(key: string, handlers: Watch) {
        let rejectedToken: string | undefined;
        let failures = 0;
        while (!handlers.signal.aborted) {
            let access: RoomCredentials | undefined;
            let wait = Math.min(15_000, 1000 * 2 ** Math.min(failures++, 4));
            try {
                access = await this.access(key, rejectedToken);
                rejectedToken = undefined;
                if (handlers.signal.aborted) return;
                if (await this.stream(access, {
                    ...handlers, onLive: () => { failures = 0; handlers.onLive?.(); },
                })) {
                    handlers.onReconnect?.();
                    continue;
                }
            } catch (error) {
                if (handlers.signal.aborted) return;
                if (error instanceof RoomConsentRequired) throw error;
                if (error instanceof HttpError) {
                    if (access && error.status === 403) {
                        await this.forget(key, access);
                        throw new RoomConsentRequired('The room connection is no longer authorized.');
                    }
                    if (access && error.status === 401) rejectedToken = access.accessToken;
                    else if (error.status < 500 && error.status !== 429) throw error;
                    if (error.retryAt) wait = Math.max(wait, error.retryAt - Date.now());
                }
            }
            handlers.onReconnect?.();
            await pause(wait, handlers.signal);
        }
    }
}
