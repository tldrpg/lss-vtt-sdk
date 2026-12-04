import { afterEach, expect, it, vi } from 'vitest';
import { createActionEditor } from './action-editor';

afterEach(() => vi.unstubAllGlobals());

function setup() {
    vi.stubGlobal('Option', class {
        constructor(readonly text: string, readonly value: string) {}
    });
    const editor = { value: '' };
    const items = {
        options: [] as HTMLOptionElement[],
        selectedIndex: -1,
        replaceChildren(...options: HTMLOptionElement[]) { this.options = options; this.selectedIndex = 0; },
        get value() { return this.options[this.selectedIndex]?.value ?? ''; },
        set value(id: string) { this.selectedIndex = this.options.findIndex(option => option.value === id); },
    };
    const form = createActionEditor(editor as HTMLTextAreaElement, items as unknown as HTMLSelectElement, {} as HTMLElement);
    return { editor, items, form };
}

it('keeps the entered damage when a live spell charge changes and starts a new draft for another character', () => {
    const { editor, form } = setup();
    const damage = { type: 'health.damage', amount: 8 };
    const snapshot = (current: number) => ({ catalog: { spells: [{ id: 'shield', name: 'Щит', charge: { current, max: 2 } }] } });
    form.show('hero', damage.type, damage, snapshot(2));
    editor.value = '{"type":"health.damage","amount":1}';
    form.show('hero', damage.type, damage, snapshot(1));
    expect(editor.value).toBe('{"type":"health.damage","amount":1}');
    form.show('ally', damage.type, damage, snapshot(1));
    expect(JSON.parse(editor.value)).toEqual(damage);
});

it('keeps the resource amount and requires a new selection if the resource in the draft disappears', () => {
    const { editor, items, form } = setup();
    const adjust = { type: 'resource.current.adjust', resourceId: 'arrows', delta: -1 };
    const arrows = { id: 'arrows', name: 'Стрелы' };
    const bolts = { id: 'bolts', name: 'Болты' };
    form.show('hero', adjust.type, adjust, { resources: [arrows, bolts] });
    editor.value = '{"type":"resource.current.adjust","resourceId":"arrows","delta":-3}';
    form.show('hero', adjust.type, adjust, { resources: [bolts] });
    expect(form.hasTarget()).toBe(false);
    expect(JSON.parse(editor.value)).toEqual({ type: adjust.type, resourceId: 'arrows', delta: -3 });
    items.value = 'bolts';
    form.chooseItem();
    expect(form.hasTarget()).toBe(true);
    expect(JSON.parse(editor.value)).toEqual({ type: adjust.type, resourceId: 'bolts', delta: -3 });
    form.show('hero', 'health.heal', { type: 'health.heal', amount: 5 }, { resources: [bolts] });
    expect(JSON.parse(editor.value)).toEqual({ type: 'health.heal', amount: 5 });
});

it('offers reset for counters with a maximum, including zero', () => {
    const { editor, items, form } = setup();
    const reset = { type: 'resource.current.reset', resourceId: 'example' };
    form.show('hero', reset.type, reset, { resources: [
        { id: 'unbounded', name: 'Запас', max: null }, { id: 'zero', name: 'Шкала', max: 0 },
    ] });
    expect(items.options.map(option => option.value)).toEqual(['', 'zero']);
    expect(JSON.parse(editor.value)).toEqual({ type: reset.type, resourceId: 'zero' });
});

it('offers only spells with a bound charge counter, including an empty counter', () => {
    const { editor, items, form } = setup();
    const action = { type: 'spell.charge.spend', spellId: 'example' };
    const light = { id: 'light', name: 'Свет' };
    const shield = { id: 'shield', name: 'Щит', charge: { current: 0, max: 2 } };
    form.show('hero', action.type, action, { catalog: { spells: [light, shield] } });
    expect(items.options.map(option => option.value)).toEqual(['', 'shield']);
    expect(JSON.parse(editor.value)).toEqual({ type: 'spell.charge.spend', spellId: 'shield' });
    expect(form.hasTarget()).toBe(true);
    editor.value = JSON.stringify({ ...action, spellId: 'light' });
    form.selectDraftItem();
    expect(form.hasTarget()).toBe(false);
});
