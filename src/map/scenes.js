import { element } from "../dom.js";
import { openWindow } from "./windows.js";
/*
 * DM: the "Boards" window. A room can have several boards: each keeps its own
 * drawings, enemies, areas, turn order and token positions (see main.js).
 * Also saves the whole session to a file and loads it back.
 *
 * handlers: { names(), activeName(), open(name), add(), rename(name, newName), remove(name),
 *             exportSession(), importSession(file) }
 * importSession may return a promise; errors any of them throw are shown in the window.
 */

const WINDOW_ID = "scenes";

let handlers = null;
let content = null;

function fileButton(label, accept, onFile) {
    const button = element("button", "", label);
    const input = element("input");

    input.type = "file";
    input.accept = accept;
    input.hidden = true;

    button.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
        const file = input.files[0];

        input.value = "";

        if (file) {
            onFile(file);
        }
    });

    return [button, input];
}

async function run(action) {
    let problem = "";

    try {
        await action();
    } catch (error) {
        problem = error.message;
    }

    render(problem);
}

function boardRow(name, active) {
    const row = element("div", "scene-row");
    const nameInput = element("input", "scene-name");

    row.classList.toggle("active", active);

    nameInput.value = name;
    nameInput.maxLength = 40;
    nameInput.spellcheck = false;
    nameInput.title = "Click to rename";
    nameInput.setAttribute("aria-label", "Board name");
    nameInput.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            nameInput.blur();
        }
    });
    nameInput.addEventListener("change", () => {
        const newName = nameInput.value.trim();

        run(() => newName && newName !== name && handlers.rename(name, newName));
    });

    row.append(nameInput);

    if (active) {
        row.append(element("span", "overview-chip active", "Showing"));

        return row;
    }

    const open = element("button", "primary", "Show");

    open.title = "Switch everyone to this board";
    open.addEventListener("click", () => run(() => handlers.open(name)));

    const remove = element("button", "entry-icon-button", "×");

    remove.title = "Delete this board";
    remove.setAttribute("aria-label", `Delete ${name}`);
    remove.addEventListener("click", () => {
        if (confirm(`Delete "${name}" and everything on it? This can't be undone.`)) {
            run(() => handlers.remove(name));
        }
    });

    row.append(open, remove);

    return row;
}

function render(problem = "") {
    if (!content?.isConnected) {
        return;
    }

    const active = handlers.activeName();
    const message = element("p", "result-label scenes-message", problem);
    const list = element("div", "scene-list");

    list.append(...handlers.names().map(name => boardRow(name, name === active)));

    const addButton = element("button", "primary", "New board");

    addButton.title = "Add a blank board and switch everyone to it";
    addButton.addEventListener("click", () => run(() => handlers.add()));

    const [importButton, importInput] = fileButton("Load session…", ".json,application/json", file => {
        run(() => handlers.importSession(file));
    });

    const exportButton = element("button", "", "Save session");

    exportButton.title = "Download everything in this room (boards, turn order, templates) as a file";
    importButton.title = "Replace this room with a saved session file";
    exportButton.addEventListener("click", () => run(() => handlers.exportSession()));

    const boardActions = element("div", "scene-actions");
    const sessionActions = element("div", "scene-actions");

    boardActions.append(addButton);
    sessionActions.append(exportButton, importButton, importInput);

    content.replaceChildren(
        element("div", "rolls-title", "Boards"),
        list,
        boardActions,
        element("div", "rolls-title", "Session"),
        sessionActions,
        message
    );
}

export function openScenesWindow(sceneHandlers) {
    handlers = sceneHandlers;
    content = element("div", "scenes-content");

    // Always wide enough for a board's name and buttons; as tall as its list of boards
    const body = openWindow({ id: WINDOW_ID, title: "Boards", content, remember: true, resizable: false, width: 420 });

    // Already open: use the window's own content
    content = body.firstElementChild;
    render();
}

/* Redraws the window if it's open (e.g. after switching boards). */
export function refreshScenesWindow() {
    render();
}
