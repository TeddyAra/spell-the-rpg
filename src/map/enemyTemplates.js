import { readSize } from "./sizes.js";

/*
 * The DM's enemy templates: a name, size and max HP to place enemies with, saved in
 * this browser (for every room). [{ id, name, maxHp, size }]
 */

const TEMPLATES_KEY = "spellMap:enemyTemplates";

export function loadTemplates() {
    try {
        const templates = JSON.parse(localStorage.getItem(TEMPLATES_KEY));

        return Array.isArray(templates)
            ? templates.filter(template => template?.id && template.name && template.maxHp > 0)
            : [];
    } catch {
        return [];
    }
}

function storeTemplates(templates) {
    try {
        localStorage.setItem(TEMPLATES_KEY, JSON.stringify(templates));
    } catch {
        // Not remembered
    }
}

/* Adds a template, or updates the one with the same name. Returns it. */
export function saveTemplate({ name, maxHp, size }) {
    const templates = loadTemplates();
    const existing = templates.find(template => template.name.toLowerCase() === name.toLowerCase());
    const template = existing ?? { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}` };

    Object.assign(template, { name: name.slice(0, 30), maxHp: Math.max(1, Math.round(maxHp)), ...(size ? { size: readSize(size) } : {}) });

    if (!existing) {
        templates.push(template);
    }

    templates.sort((a, b) => a.name.localeCompare(b.name));
    storeTemplates(templates);

    return template;
}

export function deleteTemplate(id) {
    storeTemplates(loadTemplates().filter(template => template.id !== id));
}

/* Templates from an imported session, added unless there's already one with that name. */
export function mergeTemplates(imported) {
    if (!Array.isArray(imported)) {
        return;
    }

    const names = new Set(loadTemplates().map(template => template.name.toLowerCase()));

    for (const template of imported) {
        if (typeof template?.name === "string" && template.maxHp > 0 && !names.has(template.name.toLowerCase())) {
            saveTemplate(template);
        }
    }
}
