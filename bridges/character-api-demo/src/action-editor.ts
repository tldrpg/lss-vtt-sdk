export type Action = { type: string; [key: string]: unknown };
type Item = { id: string; name: string };
type Spell = Item & { charge?: { current: number; max: number } };
export type Snapshot = { catalog?: { attacks?: Item[]; spells?: Spell[] | null; skills?: Item[] }; resources?: (Item & { max?: number | null })[] };

export function createActionEditor(editor: HTMLTextAreaElement, items: HTMLSelectElement, itemLabel: HTMLElement) {
    let context = '';
    let waitingForExample = true;
    let itemKey = '';
    let options = '';

    function selectDraftItem() {
        if (!itemKey) return;
        try {
            const id: unknown = JSON.parse(editor.value)?.[itemKey];
            items.value = typeof id === 'string' ? id : '';
            if (items.selectedIndex < 0) items.value = '';
        } catch {
            items.value = '';
        }
    }

    function show(characterId: string, type: string, example: Action | undefined, snapshot?: Snapshot | null, conditionIds?: string[]) {
        const spells = snapshot?.catalog?.spells;
        const sources: Record<string, Item[] | null | undefined> = {
            weaponId: snapshot?.catalog?.attacks,
            spellId: type === 'spell.charge.spend' ? spells?.filter(spell => spell.charge) : spells,
            skillId: snapshot?.catalog?.skills,
            resourceId: type === 'resource.current.reset' ? snapshot?.resources?.filter(item => item.max != null) : snapshot?.resources,
            condition: conditionIds?.map(id => ({ id, name: id })),
        };
        itemKey = Object.keys(sources).find(key => example && key in example) ?? '';
        const candidates = sources[itemKey] ?? [];
        const nextOptions = JSON.stringify(candidates.map(({ id, name }) => [id, name]));
        if (options !== nextOptions) {
            options = nextOptions;
            items.replaceChildren(new Option('Выберите запись', ''), ...candidates.map(item => new Option(item.name, item.id)));
        }
        items.hidden = itemLabel.hidden = !itemKey;
        const nextContext = JSON.stringify([characterId, type]);
        if (context !== nextContext) {
            context = nextContext;
            editor.value = '';
            waitingForExample = true;
        }
        if (waitingForExample && example) {
            waitingForExample = false;
            if (!editor.value) {
                const action = { ...example };
                if (itemKey && !candidates.some(item => item.id === action[itemKey])) action[itemKey] = candidates[0]?.id ?? '';
                editor.value = JSON.stringify(action, null, 2);
            }
        }
        selectDraftItem();
    }

    function chooseItem() {
        const action = JSON.parse(editor.value);
        action[itemKey] = items.value;
        editor.value = JSON.stringify(action, null, 2);
    }

    return { show, chooseItem, selectDraftItem, hasTarget: () => !itemKey || Boolean(items.value) };
}
