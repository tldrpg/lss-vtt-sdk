import { expect, it, vi } from 'vitest';
import { createLiveSelection } from './live-selection';

it('keeps a lost selection empty across more snapshots until the user chooses again', () => {
    vi.stubGlobal('Option', class {
        constructor(readonly text: string, readonly value: string) {}
    });
    try {
        const select = { value: '', disabled: false, replaceChildren() {} } as HTMLSelectElement;
        const selection = createLiveSelection();
        const show = (...ids: string[]) => selection.render(select, ids.map(id => new Option(id, id)), 'Выберите');
        show();
        show('A', 'B');
        expect(select.value).toBe('A');
        show('B', 'A');
        expect(select.value).toBe('A');
        show('B');
        expect(select.value).toBe('');
        show();
        show('B', 'A');
        expect(select.value).toBe('');
        expect(select.disabled).toBe(false);
        selection.choose('B');
        show('A', 'B');
        expect(select.value).toBe('B');
    } finally {
        vi.unstubAllGlobals();
    }
});
