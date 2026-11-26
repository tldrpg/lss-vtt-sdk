import { createActionEditor, type Action, type Snapshot } from './action-editor';
import { byId } from './elements';
import { createLiveSelection } from './live-selection';
import { createRoomCommands, withinReceiptWindow, type CommandIdentity } from './room-commands';
import { authorize, awaitingReceipt, exchange, HttpError, mergeReceipt, roomRequest, watchRoomEvents, type Access, type Receipt } from './room-client';

type Member = { characterId: string; name: string };
type Character = {
    characterId: string; actions: string[]; actionSchema: string; freshness: string;
    snapshot: Snapshot | null;
};
type Schema = { definitions: Record<string, { examples?: Action[] }> };
type Entry = CommandIdentity & {
    action?: Action; attempts: number; automaticUntil: number; receipt?: Receipt; error?: string; submissionRejected?: boolean;
};

const statusRecoveryMs = 120_000;
const characterPath = (id: string) => '/characters/' + encodeURIComponent(id);

export function createMasterDemo(sheetOrigin: string) {
    const local = new URL(sheetOrigin).hostname === 'localhost';
    const apiOrigin = new URL(import.meta.env.VITE_API_URL || (local ? 'http://localhost:3000' : 'https://api.longstoryshort.app')).origin;
    const connect = byId<HTMLButtonElement>('master-connect');
    const status = byId('master-room-status');
    const streamStatus = byId('master-group-stream');
    const target = byId<HTMLSelectElement>('master-target');
    const kind = byId<HTMLSelectElement>('master-kind');
    const items = byId<HTMLSelectElement>('master-items');
    const itemLabel = byId('master-items-label');
    const editor = byId<HTMLTextAreaElement>('master-action-json');
    const execute = byId<HTMLButtonElement>('master-execute');
    const repeat = byId<HTMLButtonElement>('master-repeat');
    const check = byId<HTMLButtonElement>('master-check');
    const journal = byId('master-command-log');
    const output = byId('master-snapshot');
    const schemas = new Map<string, Schema>();
    const entries = new Map<string, Entry>();
    const roomCommands = createRoomCommands(apiOrigin, sessionStorage);
    const characters = new Map<string, Character>();
    const checking = new Set<Entry>();
    let access: Access | undefined;
    let session: AbortController | undefined;
    let reconnect: number | undefined;
    let retryControls: number | undefined;
    let retryAllowedAt = 0;
    let roster: Member[] = [];
    let latest: Entry | undefined;
    const memberSelection = createLiveSelection();
    const actionSelection = createLiveSelection();
    const draft = createActionEditor(editor, items, itemLabel);
    let consecutiveErrors = 0;
    let requestedRoom = new URLSearchParams(location.search).get('roomId') ?? roomCommands.recentRoom() ?? null;

    function controls() {
        const character = characters.get(target.value);
        const waitingForQuota = Date.now() < retryAllowedAt;
        execute.disabled = !session || waitingForQuota || !character?.actions.includes(kind.value) || !editor.value || !draft.hasTarget();
        check.disabled = !session || !access || !latest || !roster.some(member => member.characterId === latest?.characterId);
        repeat.disabled = check.disabled || waitingForQuota || !latest?.action || !withinReceiptWindow(latest);
    }

    function refreshRetryControls() {
        clearTimeout(retryControls);
        const wait = retryAllowedAt - Date.now();
        if (wait > 0) retryControls = window.setTimeout(refreshRetryControls, Math.min(wait, 2_147_483_647));
        controls();
    }

    function renderCharacter() {
        const character = characters.get(target.value);
        output.textContent = character ? JSON.stringify(character, null, 2) : 'Снимок ещё не получен.';
        actionSelection.render(kind, (character?.actions ?? []).map(id => new Option(id, id)), 'Выберите действие');
        const example = character && schemas.get(character.actionSchema)?.definitions[kind.value]?.examples?.[0];
        draft.show(target.value, kind.value, example, character?.snapshot);
        controls();
    }

    function renderRoster(members: Member[]) {
        roster = members;
        memberSelection.render(target, members.map(member => new Option(member.name, member.characterId)), 'Выберите персонажа');
        for (const id of characters.keys()) {
            if (!members.some(member => member.characterId === id)) characters.delete(id);
        }
        renderCharacter();
    }

    function renderLog() {
        journal.replaceChildren(...Array.from(entries.values(), entry => {
            const row = document.createElement('li');
            row.dataset.requestId = entry.requestId;
            const name = document.createElement('strong');
            name.textContent = entry.action ? entry.action.type + ' · Отправок ' + entry.attempts : 'Команда из прошлой сессии';
            const id = document.createElement('code');
            id.textContent = entry.requestId;
            const result = document.createElement('pre');
            result.dataset.phase = entry.receipt?.phase ?? '';
            const chronicle = entry.receipt?.chronicle === 'pending' ? 'Лист сохранён. Хроника ещё подтверждает запись.'
                : entry.receipt?.chronicle === 'unknown' ? 'Лист сохранён. Запись в Хронике не подтверждена.' : '';
            result.textContent = [entry.receipt && JSON.stringify(entry.receipt, null, 2), chronicle, entry.error].filter(Boolean).join('\n')
                || (entry.action ? 'Отправляем команду' : 'Проверяем прежний ID без повторной отправки');
            row.append(name, id, result);
            return row;
        }));
        controls();
    }

    function setStreamState(state: 'idle' | 'connecting' | 'live' | 'reconnecting') {
        streamStatus.dataset.state = state;
        streamStatus.textContent = {
            idle: 'Поток не открыт',
            connecting: 'Подключаем поток…',
            live: 'Групповой поток активен',
            reconnecting: 'Восстанавливаем поток…',
        }[state];
    }

    function stop() {
        session?.abort();
        setStreamState('idle');
        session = undefined;
        clearTimeout(reconnect);
        clearTimeout(retryControls);
        renderRoster([]);
    }

    function failed(error: unknown, signal: AbortSignal) {
        if (signal.aborted) return;
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
            stop();
            requestedRoom = access?.roomId ?? requestedRoom;
            access = undefined;
            latest = undefined;
            entries.clear();
            renderLog();
            status.textContent = 'Доступ к группе завершён. Подключите стол заново.';
        } else {
            status.textContent = error instanceof Error ? error.message : String(error);
        }
    }

    function receiveReceipt(receipt: Receipt) {
        const entry = entries.get(receipt.requestId);
        if (!entry || entry.characterId !== receipt.characterId) return;
        const next = mergeReceipt(entry.receipt, receipt);
        if (!awaitingReceipt(next)) roomCommands.forget(entry);
        if (next === entry.receipt) return;
        entry.receipt = next;
        entry.error = undefined;
        renderLog();
    }

    async function command(entry: Entry, submit: boolean, background = false) {
        if (!session || !access || entry.roomId !== access.roomId || (!submit && checking.has(entry))) return;
        if (submit && (!entry.action || Date.now() < retryAllowedAt)) return;
        if (!submit) checking.add(entry);
        const { signal } = session;
        if (submit) {
            entry.attempts++;
            entry.submissionRejected = false;
            entry.automaticUntil = Date.now() + statusRecoveryMs;
        }
        if (!background) {
            entry.error = undefined;
            renderLog();
        }
        try {
            const receipt = submit
                ? await roomCommands.send(access, entry, entry.action!, signal)
                : await roomCommands.read(access, entry, signal);
            if (!signal.aborted) receiveReceipt(receipt);
        } catch (error) {
            if (signal.aborted) return;
            if (!submit && error instanceof HttpError && error.status === 404 && !entry.receipt) {
                entry.error = 'Квитанция пока не найдена. Демо не повторяет команду автоматически.';
                renderLog();
                return;
            }
            if (background && !(error instanceof HttpError && [401, 403].includes(error.status))) return;
            if (submit && error instanceof HttpError && error.status === 429) {
                retryAllowedAt = Math.max(retryAllowedAt, error.retryAt ?? Date.now());
                entry.submissionRejected = true;
                entry.error = 'Лимит команд. Повторите тот же ID после паузы.';
                renderLog();
                refreshRetryControls();
                return;
            }
            if (submit && error instanceof HttpError && [400, 404, 409].includes(error.status)) {
                entry.submissionRejected = true;
                roomCommands.forget(entry);
            }
            entry.error = error instanceof HttpError ? error.message : 'Проверьте статус по исходному ID. ' + String(error);
            renderLog();
            failed(error, signal);
        } finally {
            if (!submit) checking.delete(entry);
        }
    }

    function reconcilePending() {
        const now = Date.now();
        for (const entry of entries.values()) {
            if (!entry.submissionRejected && awaitingReceipt(entry.receipt) && now < entry.automaticUntil
                && withinReceiptWindow(entry, now) && roster.some(member => member.characterId === entry.characterId)) {
                void command(entry, false, true);
            }
        }
    }

    const loading = new Map<string, AbortSignal>();
    async function receiveCharacter(value: Character, signal: AbortSignal) {
        if (signal.aborted || !roster.some(member => member.characterId === value.characterId)) return;
        characters.set(value.characterId, value);
        if (value.characterId === target.value) renderCharacter();
        if (schemas.has(value.actionSchema) || loading.get(value.actionSchema) === signal) return;
        loading.set(value.actionSchema, signal);
        try {
            const response = await fetch(value.actionSchema, { signal, credentials: 'omit', redirect: 'error' });
            if (!response.ok) throw new Error('Не удалось загрузить схему действий.');
            const schema = await response.json();
            if (signal.aborted) return;
            schemas.set(value.actionSchema, schema);
            renderCharacter();
        } catch (error) {
            failed(error, signal);
        } finally {
            if (loading.get(value.actionSchema) === signal) loading.delete(value.actionSchema);
        }
    }

    async function watch(grant: Access, signal: AbortSignal) {
        try {
            const get = async (path: string) => (await roomRequest(apiOrigin, grant, path, signal)).json();
            const list = await get('/characters');
            if (signal.aborted) return;
            renderRoster(list.characters);
            reconcilePending();
            if (target.value) await receiveCharacter(await get(characterPath(target.value)), signal);
            if (signal.aborted) return;
            await watchRoomEvents(apiOrigin, grant, signal, (event, value) => {
                consecutiveErrors = 0;
                if (event === 'roster') renderRoster((value as { characters: Member[] }).characters);
                if (event === 'character') void receiveCharacter(value as Character, signal);
                if (event === 'command') receiveReceipt(value as Receipt);
            }, firstFrame => {
                if (firstFrame) {
                    setStreamState('live');
                    status.textContent = 'Подключена группа ' + grant.roomId;
                }
                reconcilePending();
            });
        } catch (error) {
            failed(error, signal);
        }
        if (signal.aborted) return;
        setStreamState('reconnecting');
        status.textContent = 'Связь прервалась. Обновляем состав, снимок и статусы команд.';
        reconnect = window.setTimeout(() => void watch(grant, signal), Math.min(15_000, 1000 * 2 ** consecutiveErrors++));
    }

    async function start() {
        stop();
        session = new AbortController();
        const { signal } = session;
        const params = new URLSearchParams(location.search);
        if (params.has('code') || params.has('error')) {
            history.replaceState(null, '', location.pathname + '?mode=master');
            try {
                const grant = await exchange(params, apiOrigin, signal);
                if (signal.aborted) return;
                access = grant;
                memberSelection.reset();
                actionSelection.reset();
                requestedRoom = null;
                entries.clear();
                latest = undefined;
                retryAllowedAt = 0;
                const automaticUntil = Date.now() + statusRecoveryMs;
                for (const pending of roomCommands.pending(grant.roomId)) {
                    latest = { ...pending, attempts: 0, automaticUntil };
                    entries.set(latest.requestId, latest);
                }
                renderLog();
            } catch (error) {
                failed(error, signal);
                return;
            }
        }
        if (access) {
            setStreamState('connecting');
            refreshRetryControls();
            void watch(access, signal);
        }
        else status.textContent = 'Подключите стол и выберите группу в ЛСС.';
    }

    connect.addEventListener('click', () => void authorize(sheetOrigin, requestedRoom).catch(error => {
        status.textContent = String(error);
    }));
    target.addEventListener('change', () => {
        memberSelection.choose(target.value);
        actionSelection.reset();
        renderCharacter();
    });
    kind.addEventListener('change', () => {
        actionSelection.choose(kind.value);
        renderCharacter();
    });
    items.addEventListener('change', () => {
        try { draft.chooseItem(); } catch {
            draft.selectDraftItem();
            status.textContent = 'Исправьте JSON, чтобы выбрать запись.';
        }
        controls();
    });
    editor.addEventListener('input', () => { draft.selectDraftItem(); controls(); });
    byId('master-actions').addEventListener('submit', event => {
        event.preventDefault();
        if (execute.disabled || !access) return;
        let action: Action;
        try { action = JSON.parse(editor.value); } catch { status.textContent = 'Проверьте JSON команды.'; return; }
        if (!action || action.type !== kind.value) { status.textContent = 'Поле type должно совпадать с выбранным действием.'; return; }
        const firstSentAt = Date.now();
        latest = {
            requestId: crypto.randomUUID(), roomId: access.roomId, characterId: target.value, action,
            attempts: 0, firstSentAt, automaticUntil: firstSentAt + statusRecoveryMs,
        };
        entries.set(latest.requestId, latest);
        void command(latest, true);
    });
    repeat.addEventListener('click', () => { if (latest) void command(latest, true); });
    check.addEventListener('click', () => { if (latest) void command(latest, false); });
    return { start, stop };
}
