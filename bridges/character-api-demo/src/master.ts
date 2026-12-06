import { createActionEditor, type Action, type Snapshot } from './action-editor';
import { createActivityLog } from './activity-log';
import { byId } from './elements';
import { createLiveSelection } from './live-selection';
import { createRoomCommands, withinReceiptWindow, type CommandIdentity } from './room-commands';
import { actionSchemaRequest, authorize, awaitingReceipt, exchange, HttpError, mergeReceipt, roomRequest, watchRoomEvents, type Access, type Receipt } from './room-client';

type Member = { characterId: string; name: string };
type GroupBinding = { roomId: string; roomCode: string };
type CampaignAccess = Access & GroupBinding;
type Character = {
    characterId: string; actions: string[]; actionSchema: string; freshness: string;
    snapshot: Snapshot | null;
};
type Schema = { definitions: Record<string, { examples?: Action[]; enum?: string[] }> };
type Entry = CommandIdentity & {
    action?: Action; attempts: number; postsInFlight: number; automaticUntil: number;
    receipt?: Receipt; error?: string; submissionRejected?: 'retry' | 'final';
};

const statusRecoveryMs = 120_000;
const characterPath = (id: string) => '/characters/' + encodeURIComponent(id);
const canClearCommand = (entry: Entry) => entry.postsInFlight === 0
    && (!awaitingReceipt(entry.receipt) || entry.submissionRejected === 'final');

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
    let schema: Schema | undefined;
    const entries = new Map<string, Entry>();
    const roomCommands = createRoomCommands(apiOrigin, sessionStorage);
    const characters = new Map<string, Character>();
    const checking = new Set<Entry>();
    let access: CampaignAccess | undefined;
    let session: AbortController | undefined;
    let reconnect: number | undefined;
    let retryControls: number | undefined;
    let retryAllowedAt = 0;
    let roster: Member[] = [];
    const activity = createActivityLog(byId<HTMLOListElement>('master-activity-log'),
        id => roster.find(member => member.characterId === id)?.name ?? id);
    let latest: Entry | undefined;
    const memberSelection = createLiveSelection();
    const actionSelection = createLiveSelection();
    const draft = createActionEditor(editor, items, itemLabel);
    let consecutiveErrors = 0;
    const invite = byId('master-invite');
    const roomCode = byId('master-room-code');
    const party = byId('master-party');
    const partyStatus = byId('party-status');
    const actionsPanel = byId('master-panel');
    const historyPanel = byId('master-history');
    const historyEmpty = byId('master-history-empty');
    const activityPanel = byId('master-activity');
    const commandsPanel = byId('master-commands');
    const clearHistory = byId<HTMLButtonElement>('master-clear-history');
    const groupTools = byId('master-tools');
    const copyStatus = byId('copy-code-status');
    byId<HTMLAnchorElement>('player-sheets').href = new URL('/characters/list/', sheetOrigin).href;
    const campaignId = () => new URLSearchParams(location.search).get('campaignId') || 'demo';
    const bindingKey = () => 'lss:character-api-demo:group:' + apiOrigin + ':' + campaignId();
    const tabTokenKey = (roomId: string) => bindingKey() + ':' + roomId;

    function savedGroup(): GroupBinding | undefined {
        try {
            const stored = JSON.parse(localStorage.getItem(bindingKey()) ?? 'null');
            if (typeof stored?.roomId === 'string' && stored.roomId && typeof stored.roomCode === 'string') {
                return { roomId: stored.roomId, roomCode: stored.roomCode };
            }
        } catch { /* The current OAuth session still works without browser storage. */ }
    }

    function savedAccess(binding: GroupBinding): CampaignAccess | undefined {
        try {
            const accessToken = sessionStorage.getItem(tabTokenKey(binding.roomId));
            if (accessToken) return { ...binding, accessToken };
        } catch { /* The master can reconnect when tab storage is unavailable. */ }
    }

    function renderBinding(binding?: { roomCode: string }) {
        const campaign = campaignId();
        byId('campaign-name').textContent = campaign === 'demo' ? 'Демо-кампания' : campaign;
        invite.hidden = groupTools.hidden = !binding;
        roomCode.textContent = binding?.roomCode ?? '';
        copyStatus.textContent = '';
        const manage = byId<HTMLAnchorElement>('master-manage-group');
        if (binding) {
            const url = new URL('/iframe/group/', sheetOrigin);
            url.searchParams.set('code', binding.roomCode);
            manage.href = url.href;
        } else {
            manage.removeAttribute('href');
        }
    }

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
        const definitions = character && schema?.definitions;
        draft.show(target.value, kind.value, definitions?.[kind.value]?.examples?.[0], character?.snapshot, definitions?.conditionId?.enum);
        controls();
    }

    function renderRoster(members: Member[]) {
        roster = members;
        target.hidden = actionsPanel.hidden = members.length === 0;
        partyStatus.hidden = members.length > 0;
        partyStatus.textContent = 'В группе пока нет персонажей.';
        memberSelection.render(target, members.map(member => new Option(member.name, member.characterId)), 'Выберите персонажа');
        for (const id of characters.keys()) {
            if (!members.some(member => member.characterId === id)) characters.delete(id);
        }
        renderCharacter();
    }

    function renderHistory() {
        historyPanel.hidden = !session || !access;
        activityPanel.hidden = activity.size === 0;
        commandsPanel.hidden = entries.size === 0;
        historyEmpty.hidden = !activityPanel.hidden || !commandsPanel.hidden;
        clearHistory.disabled = activityPanel.hidden && !Array.from(entries.values()).some(canClearCommand);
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
        renderHistory();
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
        party.hidden = historyPanel.hidden = true;
        clearTimeout(reconnect);
        clearTimeout(retryControls);
        renderRoster([]);
    }

    function failed(error: unknown, signal: AbortSignal) {
        if (signal.aborted) return;
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
            if (access) {
                try { sessionStorage.removeItem(tabTokenKey(access.roomId)); } catch { /* Storage may be disabled. */ }
            }
            stop();
            access = undefined;
            latest = undefined;
            entries.clear();
            activity.reset();
            renderLog();
            renderBinding();
            connect.hidden = false;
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
            entry.postsInFlight++;
            entry.submissionRejected = undefined;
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
                entry.submissionRejected = 'retry';
                entry.error = 'Лимит команд. Повторите тот же ID после паузы.';
                renderLog();
                refreshRetryControls();
                return;
            }
            if (submit && error instanceof HttpError && [400, 404, 409].includes(error.status)) {
                entry.submissionRejected = 'final';
                roomCommands.forget(entry);
            }
            entry.error = error instanceof HttpError ? error.message : 'Проверьте статус по исходному ID. ' + String(error);
            renderLog();
            failed(error, signal);
        } finally {
            if (submit) {
                entry.postsInFlight--;
                if (!signal.aborted) renderHistory();
            } else {
                checking.delete(entry);
            }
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

    let loadingSchema: AbortSignal | undefined;
    async function receiveCharacter(value: Character, signal: AbortSignal) {
        if (signal.aborted || !roster.some(member => member.characterId === value.characterId)) return;
        characters.set(value.characterId, value);
        if (value.characterId === target.value) renderCharacter();
        if (schema || loadingSchema === signal) return;
        loadingSchema = signal;
        try {
            const response = await actionSchemaRequest(apiOrigin, signal);
            const loaded = await response.json() as Schema;
            if (signal.aborted) return;
            schema = loaded;
            renderCharacter();
        } catch (error) {
            failed(error, signal);
        } finally {
            if (loadingSchema === signal) loadingSchema = undefined;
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
                if ((event === 'roll' || event === 'spell.cast') && activity.append(event, value)) renderHistory();
            }, firstFrame => {
                if (firstFrame) {
                    setStreamState('live');
                    status.textContent = 'Кампания подключена.';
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
        let binding = savedGroup();
        let grant: CampaignAccess | undefined;
        connect.hidden = false;
        if (params.has('code') || params.has('error')) {
            connect.disabled = true;
            status.textContent = 'Проверяем ответ LSS…';
            try {
                grant = await exchange(params, apiOrigin, signal);
                if (signal.aborted) return;
                binding = { roomId: grant.roomId, roomCode: grant.roomCode };
                try {
                    localStorage.setItem(bindingKey(), JSON.stringify(binding));
                    sessionStorage.setItem(tabTokenKey(grant.roomId), grant.accessToken);
                } catch { /* The grant remains usable in this document. */ }
            } catch (error) {
                if (!signal.aborted) {
                    renderBinding();
                    connect.disabled = false;
                    failed(error, signal);
                }
                return;
            }
        } else if (!access && binding) {
            grant = savedAccess(binding);
        }
        if (grant) {
            access = grant;
            memberSelection.reset();
            actionSelection.reset();
            entries.clear();
            activity.reset();
            latest = undefined;
            retryAllowedAt = 0;
            const automaticUntil = Date.now() + statusRecoveryMs;
            for (const pending of roomCommands.pending(grant.roomId)) {
                latest = { ...pending, attempts: 0, postsInFlight: 0, automaticUntil };
                entries.set(latest.requestId, latest);
            }
        }
        renderBinding(access ?? binding);
        connect.hidden = Boolean(access);
        connect.disabled = false;
        if (access) {
            renderLog();
            party.hidden = false;
            partyStatus.textContent = 'Получаем состав группы…';
            status.textContent = 'Подключаем стол к группе…';
            setStreamState('connecting');
            refreshRetryControls();
            void watch(access, signal);
        } else if (binding) {
            party.hidden = false;
            partyStatus.textContent = 'Нажмите «Подключить стол», чтобы увидеть персонажей этой группы.';
            status.textContent = 'Группа кампании сохранена.';
        } else {
            status.textContent = 'При первом подключении LSS создаст для кампании группу. Игроки войдут в неё по коду из своих листов.';
        }
    }

    byId('copy-room-code').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(roomCode.textContent ?? '');
            copyStatus.textContent = 'Код скопирован.';
        } catch {
            const range = document.createRange();
            range.selectNodeContents(roomCode);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
            copyStatus.textContent = 'Скопируйте выделенный код вручную.';
        }
    });
    connect.addEventListener('click', async () => {
        connect.disabled = true;
        try {
            await authorize(sheetOrigin, campaignId(), access?.roomId ?? savedGroup()?.roomId);
        } catch (error) {
            connect.disabled = false;
            status.textContent = String(error);
        }
    });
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
            attempts: 0, postsInFlight: 0, firstSentAt, automaticUntil: firstSentAt + statusRecoveryMs,
        };
        entries.set(latest.requestId, latest);
        void command(latest, true);
    });
    repeat.addEventListener('click', () => { if (latest) void command(latest, true); });
    check.addEventListener('click', () => { if (latest) void command(latest, false); });
    clearHistory.addEventListener('click', () => {
        activity.clear();
        // Pending entries still receive receipts and retain their original request IDs.
        for (const [id, entry] of entries) {
            if (canClearCommand(entry)) entries.delete(id);
        }
        latest = Array.from(entries.values()).at(-1);
        renderLog();
    });
    return { start, stop };
}
