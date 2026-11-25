import type { Action } from './action-editor';
import { roomRequest, type Access, type Receipt } from './room-client';

const retentionMs = 24 * 60 * 60_000;

export type CommandIdentity = {
    roomId: string;
    characterId: string;
    requestId: string;
    firstSentAt: number;
};

export const withinReceiptWindow = (entry: CommandIdentity, now = Date.now()) => now < entry.firstSentAt + retentionMs;

export function createRoomCommands(origin: string, storage: Pick<Storage, 'getItem' | 'setItem'>) {
    const key = 'lss:character-api-demo:pending:' + origin;
    const same = (a: CommandIdentity, b: CommandIdentity) => a.roomId === b.roomId && a.requestId === b.requestId;

    function load(): CommandIdentity[] {
        try {
            const value = JSON.parse(storage.getItem(key) || '[]');
            return Array.isArray(value) ? value.filter(entry => entry && typeof entry.roomId === 'string'
                && typeof entry.characterId === 'string' && typeof entry.requestId === 'string'
                && Number.isFinite(entry.firstSentAt) && withinReceiptWindow(entry)) : [];
        } catch { return []; }
    }

    function path(access: Access, entry: CommandIdentity) {
        if (access.roomId !== entry.roomId) throw new Error('Команда относится к другой группе.');
        return '/characters/' + encodeURIComponent(entry.characterId) + '/commands';
    }

    return {
        pending: (roomId: string) => load().filter(entry => entry.roomId === roomId),
        recentRoom: () => load().at(-1)?.roomId,
        forget(entry: CommandIdentity) {
            const existing = load();
            const rest = existing.filter(other => !same(other, entry));
            if (rest.length === existing.length) return;
            try { storage.setItem(key, JSON.stringify(rest)); } catch { /* An additional GET after reload is harmless. */ }
        },
        async send(access: Access, entry: CommandIdentity, action: Action, signal: AbortSignal): Promise<Receipt> {
            const suffix = path(access, entry);
            if (!withinReceiptWindow(entry)) throw new Error('Защита от повтора действует только 24 часа. Не отправляем команду снова.');
            const { roomId, characterId, requestId, firstSentAt } = entry;
            const existing = load();
            if (!existing.some(other => same(other, entry))) {
                // Save only the receipt coordinates, never the token or payload. If storage is
                // unavailable, don't send a command we couldn't recover after losing the reply.
                try { storage.setItem(key, JSON.stringify([...existing, { roomId, characterId, requestId, firstSentAt }])); }
                catch { throw new Error('Не удалось сохранить ID команды. Запрос не отправлен.'); }
            }
            const response = await roomRequest(origin, access, suffix, signal, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId, action }),
            });
            return response.json();
        },
        async read(access: Access, entry: CommandIdentity, signal: AbortSignal): Promise<Receipt> {
            const response = await roomRequest(origin, access, path(access, entry) + '/' + encodeURIComponent(entry.requestId), signal);
            return response.json();
        },
    };
}
