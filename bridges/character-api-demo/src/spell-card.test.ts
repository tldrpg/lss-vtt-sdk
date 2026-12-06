import { expect, it } from 'vitest';
import { describeSpellCard } from './spell-card';

it('uses structured range, dimensions and the actual saving throw without interpreting the description', () => {
    const card = describeSpellCard({
        range: { unit: 'ft', value: 120 },
        area: { shape: 'cylinder', size: 5, height: 40, unit: 'ft' },
        save: { ability: 'con', dc: 17 },
        duration: { unit: 'minute', value: 1 },
        concentration: true,
        description: 'The rule text remains separate.',
    });
    expect(card).toEqual({
        summary: ['Дистанция 120 фт.', 'Цилиндр, радиус 5 фт., высота 40 фт.', 'Спасбросок · Выносливость · КС 17'],
        details: ['Длительность · 1 мин.', 'Концентрация'],
        description: 'The rule text remains separate.',
    });
});

it('renders old and incomplete cards without creating a fake area', () => {
    expect(describeSpellCard(undefined)).toBeUndefined();
    expect(describeSpellCard({ range: { unit: 'touch' }, area: { shape: 'cone' } })?.summary).toEqual(['Дистанция · касание']);
});

it('shows resolved effects and the original damage type instead of guessing from a description', () => {
    const card = describeSpellCard({
        effects: [
            { kind: 'damage', damageType: 'fire', formula: '9d6', rollIndex: 0 },
            { kind: 'healing', formula: '1d8+4' },
            { kind: 'temporaryHp', formula: '3' },
        ],
    });
    expect(card?.summary).toEqual(['Урон · Огонь · 9d6', 'Лечение · 1d8+4', 'Временные хиты · 3']);
});
