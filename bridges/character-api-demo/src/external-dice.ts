export type ExternalDieRequest = { requestId: string; characterId: string; formula: string; expiresAt?: string; intent?: string };
type Send = (hero: string, requestId: string, action: Record<string, unknown>) => Promise<unknown>;
type Draw = { faces: [number] } | { seed: number };
type Entry = { draw: Draw; active?: Promise<void>; done?: boolean };
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

export function randomD20() {
    const sample = new Uint8Array(1);
    do { crypto.getRandomValues(sample); } while (sample[0] >= 240);
    return sample[0] % 20 + 1;
}

const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];
const singleD20 = (request: ExternalDieRequest) => (!request.intent || request.intent === 'normal') && /^(?:1)?d20(?:[+-]\d+)?$/.test(request.formula);

function readDraw(saved: string | null | undefined): Draw | undefined {
    if (!saved) return;
    try {
        const value = JSON.parse(saved);
        const face = typeof value === 'number' ? value : value?.faces?.[0];
        if (Number.isInteger(face) && face >= 1 && face <= 20) return { faces: [face] };
        if (Number.isInteger(value?.seed) && value.seed >= 0 && value.seed <= 0xffffffff) return { seed: value.seed };
    } catch { /* Skip broken session data. */ }
}

export function createDemoDiceExecutor(face: () => number, storage?: Storage, seed: () => number = randomSeed) {
    const requests = new Map<string, Entry>();
    return async (request: ExternalDieRequest, send: Send) => {
        if (request.expiresAt && Date.parse(request.expiresAt) <= Date.now()) return;
        const { requestId, characterId } = request;
        const key = 'lss:demo:external-face:' + requestId;
        let entry = requests.get(requestId);
        if (!entry) {
            const stored = readDraw(storage?.getItem(key));
            entry = { draw: stored ?? (singleD20(request) ? { faces: [face()] } : { seed: seed() }) };
            storage?.setItem(key, JSON.stringify(entry.draw));
            requests.set(requestId, entry);
        }
        if (entry.done) return;
        if (entry.active) return entry.active;
        const live = entry;
        live.active = Promise.resolve().then(async () => {
            await send(characterId, requestId, { type: 'dice.result.record', rollRequestId: requestId, ...live.draw });
            live.done = true;
        });
        try { await live.active; } finally { live.active = undefined; }
    };
}
