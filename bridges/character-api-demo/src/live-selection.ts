// undefined permits an initial default. null records that a previously selected option disappeared.
export function createLiveSelection() {
    let value: string | null | undefined;

    function render(select: HTMLSelectElement, options: HTMLOptionElement[], prompt: string) {
        select.disabled = options.length === 0;
        if (value === undefined) value = options[0]?.value;
        else if (value !== null && !options.some(option => option.value === value)) value = null;

        if (value === null && options.length) {
            const placeholder = new Option(prompt, '');
            placeholder.disabled = true;
            select.replaceChildren(placeholder, ...options);
        } else {
            select.replaceChildren(...options);
        }
        select.value = value ?? '';
    }

    return {
        render,
        choose(id: string) { value = id || null; },
        reset() { value = undefined; },
    };
}
