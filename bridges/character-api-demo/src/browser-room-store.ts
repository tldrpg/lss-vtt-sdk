import type { RoomBinding, RoomCredentials, RoomStore, RoomStoreEntry } from './room-connection';

type RecordState = RoomBinding & { credentials?: RoomCredentials };

function readState(value: string | null | undefined): RecordState | undefined {
    try {
        const state = JSON.parse(value || 'null');
        if (!/^[a-f0-9]{24}$/.test(state?.roomId) || !/^[a-zA-Z0-9]{6}$/.test(state?.roomCode)) return;
        const { credentials } = state;
        const valid = credentials?.roomId === state.roomId && credentials.roomCode === state.roomCode
            && typeof credentials.accessToken === 'string' && typeof credentials.refreshToken === 'string'
            && typeof credentials.scope === 'string' && Number.isFinite(credentials.refreshAt)
            && (credentials.attempt === undefined || typeof credentials.attempt === 'string');
        return { roomId: state.roomId, roomCode: state.roomCode, ...(valid && { credentials }) };
    } catch { return undefined; }
}

export function createBrowserRoomStore() {
    let storage: Storage | undefined;
    try {
        const candidate = localStorage;
        const probe = 'lss:character-api-demo:storage-probe';
        candidate.setItem(probe, '1');
        candidate.removeItem(probe);
        storage = candidate;
    } catch { /* A blocked origin can still keep a connection for this page. */ }
    const locks = navigator.locks;
    const persistent = Boolean(locks && storage);
    const memory = new Map<string, RecordState>();
    const queues = new Map<string, Promise<unknown>>();
    const state = (key: string) => {
        if (!persistent && memory.has(key)) return memory.get(key);
        const saved = readState(storage?.getItem(key));
        // Without a cross-tab lock, never read or write a shared refresh token.
        return !persistent && saved ? { roomId: saved.roomId, roomCode: saved.roomCode } : saved;
    };
    const store: RoomStore = {
        async exclusive<T>(key: string, work: (entry: RoomStoreEntry) => Promise<T>): Promise<T> {
            const run = () => work({
                read: async () => state(key)?.credentials,
                write: async credentials => {
                    const binding = credentials ?? state(key);
                    if (!binding) return;
                    const { roomId, roomCode } = binding;
                    const next = { roomId, roomCode, ...(credentials && { credentials }) };
                    if (persistent) storage!.setItem(key, JSON.stringify(next));
                    else memory.set(key, next);
                },
            });
            if (persistent) return await locks.request(key, run);
            const result = (queues.get(key) ?? Promise.resolve()).then(run);
            const tail = result.catch(() => {});
            queues.set(key, tail);
            void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
            return result;
        },
    };
    return {
        store,
        binding(key: string): RoomBinding | undefined {
            const saved = state(key);
            return saved && { roomId: saved.roomId, roomCode: saved.roomCode };
        },
        connected: (key: string) => Boolean(state(key)?.credentials),
    };
}
