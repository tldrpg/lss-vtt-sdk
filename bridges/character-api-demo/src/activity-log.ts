import { describeSpellCard } from './spell-card';

type ActivityName = 'roll' | 'spell.cast';

const visibleLimit = 100;
const payments = new Map([
    ['spells', 'Ячейка'],
    ['spellsPact', 'Ячейка договора'],
    ['charge', 'Заряд'],
    ['ritual', 'Ритуал'],
    ['none', 'Без расхода'],
]);

function object(value: unknown) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function rollText(value: unknown) {
    const roll = object(value);
    const record = object(roll?.record);
    if (typeof record?.notation !== 'string' || typeof record.total !== 'number' || !Number.isFinite(record.total)) return;
    const title = object(roll?.display)?.title;
    const result = `${record.notation} = ${record.total}`;
    return typeof title === 'string' && title ? `${title} · ${result}` : result;
}

function summarize(type: ActivityName, data: Record<string, unknown>) {
    if (type === 'roll') {
        const result = rollText(data.roll);
        return result ? { title: 'Бросок', lines: [result] } : undefined;
    }
    const spell = object(data.spell);
    if (typeof spell?.name !== 'string' || typeof spell.castLevel !== 'number' || !Array.isArray(data.rolls)) return;
    const rolls = data.rolls.map(rollText);
    if (!rolls.every((roll): roll is string => roll !== undefined)) return;
    const level = spell.castLevel === 0 ? 'Заговор' : `${spell.castLevel}-й уровень`;
    const payment = typeof spell.payment === 'string' ? payments.get(spell.payment) : undefined;
    return {
        title: `Каст «${spell.name}»`,
        lines: [payment ? `${level} · ${payment}` : level, ...(rolls.length ? rolls : ['Без броска'])],
    };
}

export function createActivityLog(list: HTMLOListElement, characterName: (id: string) => string) {
    const seen = new Set<string>();
    return {
        get size() { return list.childElementCount; },
        append(type: ActivityName, value: unknown) {
            const data = object(value);
            if (typeof data?.id !== 'string' || typeof data.characterId !== 'string') return false;
            const key = JSON.stringify([data.characterId, data.id]);
            if (seen.has(key)) return false;
            const summary = summarize(type, data);
            if (!summary) return false;
            const card = type === 'spell.cast' ? describeSpellCard(object(data.spell)?.card) : undefined;
            seen.add(key);
            if (seen.size > visibleLimit * 2) seen.delete(seen.values().next().value!);

            const row = document.createElement('li');
            row.dataset.eventId = data.id;
            row.dataset.eventType = type;
            const heading = document.createElement('strong');
            heading.textContent = `${characterName(data.characterId)} · ${summary.title}`;
            row.append(heading);
            for (const line of [...summary.lines, ...(card?.summary ?? [])]) {
                const result = document.createElement('p');
                result.textContent = line;
                row.append(result);
            }
            if (card && (card.details.length || card.description)) {
                const spellDetails = document.createElement('details');
                const toggle = document.createElement('summary');
                toggle.textContent = 'Карточка заклинания';
                spellDetails.append(toggle);
                for (const line of card.details) {
                    const content = document.createElement('p');
                    content.textContent = line;
                    spellDetails.append(content);
                }
                if (card.description) {
                    const description = document.createElement('p');
                    description.className = 'spell-description';
                    description.textContent = card.description;
                    spellDetails.append(description);
                }
                row.append(spellDetails);
            }
            const details = document.createElement('details');
            const label = document.createElement('summary');
            label.textContent = 'Событие (JSON)';
            const raw = document.createElement('pre');
            raw.textContent = JSON.stringify(data, null, 2);
            details.append(label, raw);
            row.append(details);
            list.prepend(row);
            if (list.childElementCount > visibleLimit) list.lastElementChild?.remove();
            return true;
        },
        clear() {
            // A duplicate of a just-cleared event should not bring the row back.
            list.replaceChildren();
        },
        reset() {
            list.replaceChildren();
            seen.clear();
        },
    };
}
