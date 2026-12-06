import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, retryAt, roomRequest, watchRoomEvents, type Access } from '../src/room-client';

export type RoomCredentials = Access & { scope: string; refreshToken: string; refreshAt: number; attempt?: string };

export interface RoomStoreEntry {
    read(): Promise<RoomCredentials | undefined>;
    write(next: RoomCredentials): Promise<void>;
}

export interface RoomStore {
    // Key by authenticated table account and campaign. Serialize across server
    // instances. Each write must be durable before it resolves, even if work later throws.
    exclusive<T>(key: string, work: (entry: RoomStoreEntry) => Promise<T>): Promise<T>;
}

export class RoomConsentRequired extends Error {}

type Request = { signal: AbortSignal; command?: { requestId: string; action: object } };
type Watch = {
    signal: AbortSignal;
    receive(event: string, data: unknown): void;
    // Read pending command receipts by their persisted request IDs. Roster and
    // snapshots come from the new stream. Reconciliation never resends commands.
    // A missing receipt returns a 404 response without ending the stream.
    reconcile(get: (suffix: string) => Promise<Response>): Promise<void>;
};

/** Reference client for the table's server. Do not bundle this module in the web UI. */
export class RoomConnection {
    private readonly authorization: string;

    constructor(private readonly api: string, clientId: string, clientSecret: string, private readonly store: RoomStore) {
        const url = new URL(api);
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
            throw new Error('The table must connect to the Character API over HTTPS.');
        }
        this.authorization = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    }

    private async token(fields: Record<string, string>): Promise<{ credentials: RoomCredentials; roomCode?: unknown }> {
        const startedAt = Date.now();
        const response = await fetch(new URL('/oauth/token', this.api), {
            method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10_000),
            headers: { Authorization: this.authorization }, body: new URLSearchParams(fields),
        });
        if (!response.ok) {
            const error = response.status === 400 && await response.json().catch(() => undefined);
            if (error?.error === 'invalid_grant') throw new RoomConsentRequired('The campaign connection is no longer authorized.');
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
    // its stored state and resolving the account/campaign represented by key.
    connect(key: string, { code, redirectUri, verifier }: { code: string; redirectUri: string; verifier: string }) {
        return this.store.exclusive(key, async entry => {
            const previous = await entry.read();
            const { credentials, roomCode } = await this.token({
                grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier,
            });
            if (typeof roomCode !== 'string' || !/^[A-Za-z0-9]{6}$/.test(roomCode)
                || (previous && previous.roomId !== credentials.roomId)) throw new Error('Unexpected Character API room.');
            await entry.write(credentials);
            return { roomId: credentials.roomId, roomCode, scope: credentials.scope };
        });
    }

    private access(key: string, rejectedToken?: string) {
        return this.store.exclusive(key, async entry => {
            const current = await entry.read();
            if (!current) throw new RoomConsentRequired('Connect the campaign first.');
            if (!current.attempt && Date.now() < current.refreshAt && rejectedToken !== current.accessToken) return current;

            const attempt = current.attempt ?? randomUUID();
            if (!current.attempt) await entry.write({ ...current, attempt });
            const { credentials } = await this.token({
                grant_type: 'refresh_token', refresh_token: current.refreshToken, refresh_id: attempt,
            });
            if (credentials.roomId !== current.roomId || credentials.scope !== current.scope) {
                throw new Error('The token exchange changed the campaign or its permissions.');
            }
            await entry.write(credentials);
            return credentials;
        });
    }

    async request(key: string, suffix: string, { signal, command }: Request) {
        signal.throwIfAborted();
        const init = command && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) };
        const access = await this.access(key);
        try {
            return await roomRequest(this.api, access, suffix, signal, init);
        } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 401) throw error;
            signal.throwIfAborted();
            // Repeat only an authentication rejection and keep the exact original
            // request ID and body. A lost POST response is reconciled with a GET.
            return roomRequest(this.api, await this.access(key, access.accessToken), suffix, signal, init);
        }
    }

    private async stream(access: RoomCredentials, handlers: Watch) {
        const cycle = new AbortController();
        const signal = AbortSignal.any([cycle.signal, handlers.signal]);
        let renew = false;
        let reconcile: Promise<void> | undefined;
        let failure: unknown;
        const timer = setTimeout(() => { renew = true; cycle.abort(); }, Math.max(0, access.refreshAt - Date.now()));
        try {
            await watchRoomEvents(this.api, access, signal, handlers.receive, () => {
                if (reconcile || signal.aborted) return;
                reconcile = Promise.resolve().then(() => handlers.reconcile(
                    suffix => roomRequest(this.api, access, suffix, signal, { allowNotFound: true }),
                )).catch(error => {
                    if (!signal.aborted) { failure = error; cycle.abort(); }
                }).finally(() => { reconcile = undefined; });
            });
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
        while (!handlers.signal.aborted) {
            let access: RoomCredentials | undefined;
            let wait = 1000;
            try {
                access = await this.access(key, rejectedToken);
                rejectedToken = undefined;
                if (handlers.signal.aborted) return;
                if (await this.stream(access, handlers)) continue;
            } catch (error) {
                if (handlers.signal.aborted) return;
                if (error instanceof RoomConsentRequired) throw error;
                if (error instanceof HttpError) {
                    if (access && error.status === 403) throw new RoomConsentRequired('The campaign connection is no longer authorized.');
                    if (access && error.status === 401) rejectedToken = access.accessToken;
                    else if (error.status < 500 && error.status !== 429) throw error;
                    if (error.retryAt) wait = Math.max(wait, error.retryAt - Date.now());
                }
            }
            await delay(wait, undefined, { signal: handlers.signal }).catch(error => {
                if (!handlers.signal.aborted) throw error;
            });
        }
    }
}
