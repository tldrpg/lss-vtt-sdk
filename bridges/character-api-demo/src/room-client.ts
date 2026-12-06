const clientId = 'character-api-demo';
const pendingKey = 'lss:character-api-demo:pkce';

function base64url(bytes: Uint8Array) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function authorize(sheetOrigin: string, campaignId: string, roomId?: string) {
    const state = crypto.randomUUID();
    const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const redirect = location.origin + location.pathname;
    sessionStorage.setItem(pendingKey, JSON.stringify({ state, verifier, redirect, campaignId }));
    const url = new URL('/oauth/authorize/', sheetOrigin);
    url.search = new URLSearchParams({
        response_type: 'code', client_id: clientId, scope: 'room:read room:command', redirect_uri: redirect,
        state, code_challenge: challenge, code_challenge_method: 'S256', campaign_id: campaignId,
        ...(campaignId === 'demo' && { campaign_name: 'Демо-кампания' }),
    }).toString();
    if (roomId) url.searchParams.set('room_id', roomId);
    location.assign(url.href);
}

export type Access = { accessToken: string; roomId: string };

export async function exchange(params: URLSearchParams, apiOrigin: string, signal: AbortSignal): Promise<Access & { roomCode: string }> {
    const stored = sessionStorage.getItem(pendingKey);
    sessionStorage.removeItem(pendingKey);
    const pending = stored && JSON.parse(stored);
    const matches = typeof pending?.campaignId === 'string' && pending.state && pending.state === params.get('state')
        && pending.redirect === location.origin + location.pathname;
    const search = matches ? '?' + new URLSearchParams({ campaignId: pending.campaignId }) : '';
    history.replaceState(null, '', location.pathname + search);
    if (!matches) {
        throw new Error('Ответ входа не соответствует запросу этой вкладки. Подключите стол заново.');
    }
    if (params.get('error') || !params.get('code')) throw new Error('Доступ к группе не предоставлен.');
    const response = await fetch(new URL('/oauth/token', apiOrigin), {
        method: 'POST', credentials: 'omit', redirect: 'error', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            grant_type: 'authorization_code', code: params.get('code'), client_id: clientId,
            redirect_uri: pending.redirect, code_verifier: pending.verifier,
        }),
    });
    if (!response.ok) throw new Error('Срок кода входа истёк или обмен отклонён. Подключите стол заново.');
    const access = await response.json();
    if (!access.roomId || !access.accessToken || access.tokenType !== 'Bearer' || typeof access.roomCode !== 'string' || !/^[A-Za-z0-9]{6}$/.test(access.roomCode)) {
        throw new Error('Некорректный ответ OAuth.');
    }
    return { accessToken: access.accessToken, roomId: access.roomId, roomCode: access.roomCode };
}

export function retryAt(value: string | null) {
    const now = Date.now();
    if (!value) return now + 15_000;
    const next = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
    return Number.isFinite(next) ? Math.max(now, next) : now + 15_000;
}

export class HttpError extends Error {
    constructor(readonly status: number, readonly retryAt?: number) { super(`HTTP ${status}`); }
}

export async function roomRequest(origin: string, access: Access, suffix: string, signal: AbortSignal,
    { allowNotFound = false, ...init }: RequestInit & { allowNotFound?: boolean } = {}) {
    const path = '/character-api/v1/groups/' + encodeURIComponent(access.roomId) + suffix;
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + access.accessToken);
    const response = await fetch(new URL(path, origin), { ...init, headers, credentials: 'omit', redirect: 'error', signal });
    if (!response.ok && !(allowNotFound && response.status === 404)) throw new HttpError(response.status,
        response.status === 429 ? retryAt(response.headers.get('Retry-After')) : undefined);
    return response;
}

export async function actionSchemaRequest(origin: string, signal: AbortSignal) {
    const response = await fetch(new URL('/character-api/v1/schema/character-actions.json', origin), {
        signal, credentials: 'omit', redirect: 'error',
    });
    if (!response.ok) throw new Error(`Не удалось загрузить схему действий у API (HTTP ${response.status}).`);
    return response;
}

export async function readEvents(stream: ReadableStream<Uint8Array>, receive: (event: string, data: unknown) => void,
    onFrame?: () => void, signal?: AbortSignal) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', cancel, { once: true });
    let buffer = '';
    try {
        while (!signal?.aborted) {
            const chunk = await reader.read();
            if (chunk.done) return;
            buffer += decoder.decode(chunk.value, { stream: true });
            let match: RegExpExecArray | null;
            while ((match = /\r?\n\r?\n/.exec(buffer))) {
                const lines = buffer.slice(0, match.index).split(/\r?\n/);
                buffer = buffer.slice(match.index + match[0].length);
                const name = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
                if (name === 'heartbeat') { onFrame?.(); continue; }
                if (!name || !['character', 'roster', 'command', 'roll', 'spell.cast'].includes(name)) continue;
                const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
                if (data) {
                    receive(name, JSON.parse(data));
                    onFrame?.();
                }
            }
        }
    } finally {
        signal?.removeEventListener('abort', cancel);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

export async function watchRoomEvents(origin: string, access: Access, signal: AbortSignal,
    receive: (event: string, data: unknown) => void, reconcile: (firstFrame: boolean) => void) {
    const stream = new AbortController();
    const stop = () => stream.abort();
    signal.addEventListener('abort', stop, { once: true });
    let timeout: ReturnType<typeof setTimeout>;
    let silent = false;
    const expectFrame = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => { silent = true; stop(); }, 75_000);
    };
    expectFrame();
    try {
        if (signal.aborted) return;
        const response = await roomRequest(origin, access, '/events', stream.signal, { headers: { Accept: 'text/event-stream' } });
        if (!response.body) throw new Error('Поток событий недоступен.');
        let nextCheck: number | undefined;
        await readEvents(response.body, (event, data) => {
            if (!stream.signal.aborted) receive(event, data);
        }, () => {
            expectFrame();
            const now = Date.now();
            if (stream.signal.aborted || (nextCheck !== undefined && now < nextCheck)) return;
            // A room frame confirms the new cursor. Further frames also cover missed updates.
            const firstFrame = nextCheck === undefined;
            nextCheck = now + 15_000;
            reconcile(firstFrame);
        }, stream.signal);
    } finally {
        clearTimeout(timeout!);
        signal.removeEventListener('abort', stop);
        if (silent) throw new Error('Поток не прислал события вовремя.');
    }
}

export type Receipt = { requestId: string; characterId: string; phase: string; chronicle?: 'pending' | 'unknown' };

export const awaitingReceipt = (receipt?: Receipt) => !receipt || ['queued', 'claimed', 'unknown'].includes(receipt.phase)
    || (receipt.phase === 'saved' && receipt.chronicle === 'pending');

export function mergeReceipt(previous: Receipt | undefined, incoming: Receipt) {
    if (previous?.phase === 'saved') {
        if (incoming.phase !== 'saved' || !previous.chronicle
            || (previous.chronicle === 'unknown' && incoming.chronicle === 'pending')) return previous;
        return incoming;
    }
    if (previous && (!awaitingReceipt(previous) || incoming.phase === 'queued'
        || (previous.phase === 'unknown' && incoming.phase === 'claimed'))) return previous;
    return incoming;
}
