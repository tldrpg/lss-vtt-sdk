const units = new Map([['ft', 'фт.'], ['mi', 'миль']]);
const ranges = new Map([['self', 'на себя'], ['touch', 'касание'], ['sight', 'в пределах видимости'],
    ['spec', 'особая'], ['any', 'не ограничена']]);
const shapes = new Map([
    ['line', 'Линия, длина'], ['radius', 'Область, радиус'], ['sphere', 'Сфера, радиус'],
    ['cone', 'Конус, длина'], ['cylinder', 'Цилиндр, радиус'], ['cube', 'Куб, сторона'],
    ['wall', 'Стена, длина'], ['square', 'Квадрат, сторона'],
]);
const abilities = new Map([['str', 'Сила'], ['dex', 'Ловкость'], ['con', 'Выносливость'],
    ['int', 'Интеллект'], ['wis', 'Мудрость'], ['cha', 'Харизма']]);
const times = new Map([['action', 'действие'], ['bonus', 'бонусное действие'], ['reaction', 'реакция'],
    ['minute', 'мин.'], ['hour', 'ч.']]);
const durations = new Map([['inst', 'мгновенно'], ['round', 'раунд.'], ['minute', 'мин.'],
    ['hour', 'ч.'], ['day', 'дн.'], ['disp', 'до рассеивания'], ['dstr', 'до уничтожения'], ['spec', 'особая']]);
const targets = new Map([['creature', 'существо'], ['object', 'предмет'], ['self', 'на себя'], ['space', 'точка пространства']]);
const effectKinds = new Map([['damage', 'Урон'], ['healing', 'Лечение'], ['temporaryHp', 'Временные хиты']]);
const damageTypes = new Map([
    ['acid', 'Кислота'], ['bludgeoning', 'Дробящий'], ['cold', 'Холод'], ['fire', 'Огонь'],
    ['force', 'Силовое поле'], ['lightning', 'Электричество'], ['necrotic', 'Некротический'],
    ['piercing', 'Колющий'], ['poison', 'Яд'], ['psychic', 'Психический'], ['radiant', 'Излучение'],
    ['slashing', 'Рубящий'], ['thunder', 'Звук'],
]);
const schools = new Map([['evo', 'Воплощение'], ['enc', 'Очарование'], ['abj', 'Ограждение'], ['ill', 'Иллюзия'],
    ['con', 'Вызов'], ['div', 'Прорицание'], ['trs', 'Преобразование'], ['nec', 'Некромантия']]);

function object(value: unknown) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function label(values: ReadonlyMap<string, string>, value: unknown) {
    return typeof value === 'string' ? values.get(value) : undefined;
}

function amount(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function describeSpellCard(value: unknown) {
    const card = object(value);
    if (!card) return;
    const summary: string[] = [];
    const details: string[] = [];
    const range = object(card.range);
    const rangeUnit = label(units, range?.unit);
    const specialRange = label(ranges, range?.unit);
    if (rangeUnit && range && amount(range.value)) {
        summary.push(`Дистанция ${range.value} ${rangeUnit}${amount(range.long) ? ` (дальняя ${range.long} ${rangeUnit})` : ''}`);
    } else if (specialRange) summary.push(`Дистанция · ${specialRange}`);

    const area = object(card.area);
    const shape = label(shapes, area?.shape);
    const areaUnit = label(units, area?.unit);
    if (shape && areaUnit && area && amount(area.size)) {
        const width = amount(area.width) ? `, ширина ${area.width} ${areaUnit}` : '';
        const height = amount(area.height) ? `, высота ${area.height} ${areaUnit}` : '';
        summary.push(`${shape} ${area.size} ${areaUnit}${width}${height}`);
    }
    const save = object(card.save);
    const ability = label(abilities, save?.ability);
    if (ability && save && amount(save.dc)) summary.push(`Спасбросок · ${ability} · КС ${save.dc}`);
    const attack = object(card.attack);
    if (attack && typeof attack.bonus === 'number' && (attack.type === 'melee' || attack.type === 'ranged')) {
        summary.push(`${attack.type === 'melee' ? 'Рукопашная' : 'Дальнобойная'} атака · ${attack.bonus >= 0 ? '+' : ''}${attack.bonus}`);
    }

    if (Array.isArray(card.effects)) {
        for (const value of card.effects) {
            const effect = object(value);
            const kind = label(effectKinds, effect?.kind);
            if (!effect || !kind || typeof effect.formula !== 'string') continue;
            const damageType = typeof effect.damageType === 'string' ? label(damageTypes, effect.damageType) ?? effect.damageType : undefined;
            summary.push([kind, damageType, effect.formula].filter(Boolean).join(' · '));
        }
    }

    const source = object(card.source);
    if (typeof source?.book === 'string') {
        details.push([source.book, typeof source.page === 'string' && `стр. ${source.page}`].filter(Boolean).join(' · '));
    }
    const school = label(schools, card.school);
    if (school) details.push(school);
    const castingTime = object(card.castingTime);
    const time = label(times, castingTime?.type);
    if (time && castingTime) {
        const cost = (castingTime.type === 'hour' || castingTime.type === 'minute') && amount(castingTime.value) ? castingTime.value + ' ' : '';
        details.push(`Время сотворения · ${cost}${time}`);
        if (typeof castingTime.condition === 'string' && castingTime.condition) details.push(castingTime.condition);
    }
    const target = object(card.target);
    const targetLabel = label(targets, target?.type);
    if (targetLabel && target) details.push(`Цель · ${targetLabel}${amount(target.count) ? ` (до ${target.count})` : ''}`);
    const duration = object(card.duration);
    const durationUnit = label(durations, duration?.unit);
    if (durationUnit && duration) details.push(`Длительность · ${amount(duration.value) ? duration.value + ' ' : ''}${durationUnit}`);
    if (card.concentration === true) details.push('Концентрация');
    if (card.ritual === true) details.push('Можно сотворить ритуалом');
    const components = object(card.components);
    const codes = [components?.verbal && 'В', components?.somatic && 'С', components?.material && 'М'].filter(Boolean);
    if (codes.length) details.push(`Компоненты · ${codes.join(', ')}`);
    const materials = object(card.materials);
    if (materials) {
        const line = [typeof materials.text === 'string' && materials.text, amount(materials.cost) && `${materials.cost} зм`,
            materials.consumed === true && 'расходуются'].filter(Boolean).join(' · ');
        if (line) details.push(line);
    }
    return { summary, details, description: typeof card.description === 'string' ? card.description : undefined };
}
