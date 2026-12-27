import { $, show, hide, clamp, element } from "../dom.js";
import { Room, newRoomCode, normalizeRoomCode, loadSavedGame } from "./network.js";
import {
    initMapView,
    renderTokens,
    moveToken,
    zoomBy,
    centerOn,
    setGridVisible,
    isGridVisible,
    setGridSize,
    setTool,
    setDrawColor,
    setDrawStyle,
    setAreaStyle,
    showBoard,
    viewCenter,
    snapPiece,
    clearMap,
    renderEnemies,
    renderOthers,
    renderAreas,
    renderDrawings,
    addStroke,
    removeStrokes,
    cutStrokes,
    goneStrokes,
    renderNoteMarkers,
    setNoteMarkersVisible,
    areNoteMarkersVisible,
    setActiveToken,
    showPing,
    tokenColor
} from "./mapView.js";
import { DRAW_COLORS, readStroke } from "./drawings.js";
import { readCut, strokeTouches, withCut } from "./erasing.js";
import { AREA_SHAPES } from "./areas.js";
import { renderOverview } from "./overview.js";
import { readSize, squaresOf } from "./sizes.js";
import { readCharacterSummary } from "./summary.js";
import { History } from "./history.js";
import { loadTemplates, saveTemplate as saveEnemyTemplate, deleteTemplate, mergeTemplates } from "./enemyTemplates.js";
import { openScenesWindow, refreshScenesWindow } from "./scenes.js";
import { closeWindow } from "./windows.js";
import { setLibraryAvailable, pickNote, openNote } from "./notes.js";
import { STATE_STORAGE_KEY, TILE_BOARD_STORAGE_KEY } from "../state.js";

const PLAYER_ID_KEY = "spellMap:playerId";
const PLAYER_NAME_KEY = "spellMap:name";
const LAST_ROOM_KEY = "spellMap:lastRoom";
const SHOW_NOTE_MARKERS_KEY = "spellMap:showNoteMarkers";
const ENEMY_TEMPLATE_KEY = "spellMap:enemyTemplate";
const AREA_SHAPE_KEY = "spellMap:areaShape";

const DEFAULT_ENEMY_HP = 10;

// The DM's pings and areas
const DM_COLOR = "#f5c542";

const PING_INTERVAL = 400;    // ms: pinging faster than this is ignored

const SESSION_FORMAT = "spell-the-rpg-session";

const FIRST_BOARD = "Board 1";
const BOARD_GRID_SIZE = 128; // board pixels per grid square

// What belongs to one board (a scene); see network.js
const SCENE_FIELDS = [
    "gridSize", "enemies", "others", "drawings", "noteMarkers", "areas",
    "turnOrder", "initiative", "currentTurn", "round"
];

// What the DM's undo puts back, besides the drawings. Whose turn it is isn't undone.
const UNDO_FIELDS = ["enemies", "others", "noteMarkers", "areas", "turnOrder", "initiative"];

const lobbyOverlay = $("lobbyOverlay");
const nameInput = $("playerNameInput");
const roomCodeInput = $("roomCodeInput");
const lobbyMessage = $("lobbyMessage");

let room = null;
let isDM = false;

// Players' views jump to their own token once, when they join (and when the DM changes boards)
let centeredOnMyToken = false;

// Players only: what the DM shares about enemies, allies and events, areas, drawings and the turn order
let shownEnemies = {};
let shownOthers = {};
let shownAreas = [];
let shownDrawings = [];
let sharedOrder = { order: [], initiative: {} };

function storageGet(key) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function storageSet(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Not remembered, but everything still works
    }
}

/* A stable id per browser, so your token stays yours when you reconnect. */
function playerId() {
    let id = storageGet(PLAYER_ID_KEY);

    if (!id) {
        id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        storageSet(PLAYER_ID_KEY, id);
    }

    return id;
}

const myId = playerId();

function newId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/* The colour of your pings and areas. */
function myColor() {
    return isDM ? DM_COLOR : tokenColor(myId);
}

/*
 * =========================================================
 * MAP + INITIATIVE LIST
 * =========================================================
 */

// List entries are keyed "player:<id>", "enemy:<id>" or "other:<id>" (an ally or event)
function splitKey(key) {
    const colon = key.indexOf(":");

    return [key.slice(0, colon), key.slice(colon + 1)];
}

function enemyName(enemy) {
    return enemy.name || `Enemy ${enemy.number}`;
}

/* The template an enemy is (or would be saved as): "Goblin 3" is a "Goblin". */
function templateName(enemy) {
    return enemy.template ?? (enemyName(enemy).replace(/\s+\d+$/, "") || "Enemy");
}

function findTemplate(enemy) {
    const name = templateName(enemy).toLowerCase();

    return loadTemplates().find(template => template.name.toLowerCase() === name);
}

/* Where an entry's token is, if it has one. */
function entryPosition(key) {
    const [kind, id] = splitKey(key);

    if (kind === "player") {
        return room?.game.players[id]?.token;
    }

    if (kind === "enemy") {
        return (isDM ? room?.game.enemies : shownEnemies)?.[id];
    }

    return (isDM ? room?.game.others : shownOthers)?.[id]?.token;
}

/* Clicking a name in the list shows that token on the map. */
function selectEntry(key) {
    const position = entryPosition(key);

    if (position) {
        centerOn(position.x, position.y);
    }
}

/* DM: the turn order, with every player, enemy, ally and event in it exactly once (newcomers at the end). */
function turnOrder() {
    const game = room.game;
    const keys = [
        ...Object.keys(game.players).map(id => `player:${id}`),
        ...Object.keys(game.enemies ?? {}).map(id => `enemy:${id}`),
        ...Object.keys(game.others ?? {}).map(id => `other:${id}`)
    ];
    const order = (game.turnOrder ?? []).filter(key => keys.includes(key));

    for (const key of keys) {
        if (!order.includes(key)) {
            order.push(key);
        }
    }

    game.turnOrder = order;

    return order;
}

function listEntry(key, players, enemies, others, initiative) {
    const [kind, id] = splitKey(key);
    const base = { key, kind, id, initiative: initiative[key] ?? null };

    if (kind === "player") {
        const player = players[id];

        return { ...base, name: player.name, online: player.online, summary: player.summary };
    }

    if (kind === "enemy") {
        const enemy = enemies[id];

        return { ...base, name: enemyName(enemy), hp: enemy.hp, maxHp: enemy.maxHp, size: readSize(enemy.size) };
    }

    const other = others[id];

    return {
        ...base,
        name: other.name,
        type: other.type,
        hp: other.hp ?? null,
        maxHp: other.maxHp ?? null,
        hasToken: Boolean(other.token),
        hidden: other.type !== "ally" && Boolean(other.hidden)
    };
}

function listEntries() {
    if (!room) {
        return [];
    }

    const players = room.game.players;

    if (isDM) {
        const game = room.game;
        const saved = new Set(loadTemplates().map(template => template.name.toLowerCase()));

        return turnOrder().map(key => {
            const [kind, id] = splitKey(key);

            return {
                ...listEntry(key, players, game.enemies ?? {}, game.others ?? {}, game.initiative ?? {}),
                current: key === game.currentTurn,
                saved: kind === "enemy" && saved.has(templateName(game.enemies[id]).toLowerCase())
            };
        });
    }

    // Players: the DM's order, plus anyone who joined since
    const keys = sharedOrder.order.filter(key => {
        const [kind, id] = splitKey(key);

        return kind === "player" ? players[id] : kind === "enemy" ? shownEnemies[id] : shownOthers[id];
    });

    for (const id of Object.keys(players)) {
        if (!keys.includes(`player:${id}`)) {
            keys.push(`player:${id}`);
        }
    }

    return keys.map(key => listEntry(key, players, shownEnemies, shownOthers, sharedOrder.initiative));
}

function renderList() {
    renderOverview(listEntries(), myId, isDM, listHandlers);

    if (room && isDM) {
        renderTurnBar();
    }

    // Only the DM knows whose turn it is
    setActiveToken(room && isDM ? room.game.currentTurn ?? null : null);
}

function renderGame(game) {
    setGridSize(game.gridSize);
    renderTokens(game.players, myId);
    renderList();

    const me = game.players[myId];

    if (!isDM && me && !centeredOnMyToken) {
        centeredOnMyToken = true;
        centerOn(me.token.x, me.token.y);
    }
}

$("zoomIn").addEventListener("click", () => zoomBy(1.25));
$("zoomOut").addEventListener("click", () => zoomBy(0.8));

// On/off buttons light up while they're on
function toggleGrid() {
    setGridVisible(!isGridVisible());
    $("toggleGrid").classList.toggle("primary", isGridVisible());
}

$("toggleGrid").addEventListener("click", toggleGrid);

$("togglePanel").addEventListener("click", () => {
    $("togglePanel").classList.toggle("primary", document.body.classList.toggle("panel-open"));
});

$("togglePanel").classList.toggle("primary", document.body.classList.contains("panel-open"));

// DM: the note shortcuts on the board
$("toggleNoteMarkers").addEventListener("click", () => {
    const visible = !areNoteMarkersVisible();

    setNoteMarkersVisible(visible);
    storageSet(SHOW_NOTE_MARKERS_KEY, visible ? "1" : "0");
    $("toggleNoteMarkers").classList.toggle("primary", visible);
});

setNoteMarkersVisible(storageGet(SHOW_NOTE_MARKERS_KEY) !== "0");
$("toggleNoteMarkers").classList.toggle("primary", areNoteMarkersVisible());

// Players: your character sheet (in another tab) changed or your letter tiles moved, so tell the DM
window.addEventListener("storage", event => {
    const relevant = event.key === STATE_STORAGE_KEY || event.key === TILE_BOARD_STORAGE_KEY;

    if (relevant && room && !isDM) {
        room.updateSummary(readCharacterSummary());
    }
});

/*
 * =========================================================
 * TOOLS
 * =========================================================
 */

const HINTS = {
    none: "Hold Shift to snap to the grid · Alt+click or press and hold to ping",
    ruler: "Drag from one square to another to measure · 1 square = 5 ft",
    ping: "Click a spot to point it out to everyone",
    area: "Drag out an area (1 square = 5 ft) · × removes one",
    enemy: "Click a square to place an enemy · Hover an enemy for × to remove it",
    ally: "Click a square to place an ally · Hover an ally for × to remove it",
    draw: "Drag to draw · Everyone sees it · Right-drag moves the board",
    note: "Click a spot, then pick the note it opens · Hover a shortcut for × to remove it",
    place: "Click a square to put the token there"
};

// Keyboard shortcuts: tools for everyone, and the DM's tools
const TOOL_KEYS = { m: "ruler", p: "ping", d: "draw", x: "erase" };
const DM_TOOL_KEYS = { a: "area", e: "enemy", l: "ally", n: "note" };

let activeTool = null;
let drawColor = DRAW_COLORS[0];
let drawStyle = "pen";

let hintTimer = null;

function hintFor(tool) {
    if (tool === "erase") {
        return isDM ? "Drag to rub out parts of drawings · Undo brings them back" : "Drag to rub out parts of your own drawings";
    }

    return HINTS[tool ?? "none"];
}

function selectTool(tool) {
    if (tool !== "place") {
        placingOther = null;
    }

    activeTool = tool;
    setTool(tool);

    // (Move is the button without a tool)
    for (const button of document.querySelectorAll("#toolRail [data-tool]")) {
        button.classList.toggle("primary", button.dataset.tool === (tool ?? ""));
    }

    for (const swatch of document.querySelectorAll("#colorSwatches button")) {
        swatch.classList.toggle("selected", swatch.dataset.color === drawColor);
    }

    for (const button of document.querySelectorAll("#drawStyles button")) {
        const selected = button.dataset.style === drawStyle;

        button.classList.toggle("selected", selected);
        button.setAttribute("aria-pressed", String(selected));
    }

    $("drawOptions").classList.toggle("hidden", tool !== "draw");
    $("enemyOptions").classList.toggle("hidden", tool !== "enemy");
    $("areaOptions").classList.toggle("hidden", tool !== "area");
    placeToolOptions();

    // Note shortcuts need to be visible to add them
    if (tool === "note" && !areNoteMarkersVisible()) {
        $("toggleNoteMarkers").click();
    }

    clearTimeout(hintTimer);
    $("mapHint").textContent = hintFor(tool);
}

/* A tool's options open next to its button on the rail. */
function placeToolOptions() {
    const options = document.querySelector("#toolRail .tool-options:not(.hidden)");
    const button = document.querySelector("#toolRail .rail-button.primary");

    if (!options || !button) {
        return;
    }

    const rail = $("toolRail").getBoundingClientRect();
    const rect = button.getBoundingClientRect();

    options.style.top = `${rect.top - rail.top + (rect.height - options.offsetHeight) / 2}px`;
}

// The rail scrolls on short screens: keep the options next to their button
$("toolRailButtons").addEventListener("scroll", placeToolOptions);
window.addEventListener("resize", placeToolOptions);

/* Tool buttons (and their shortcut keys) switch a tool on, or back off. */
function toggleTool(tool) {
    selectTool(tool === activeTool ? null : tool);
}

/* Shows a message where the hints go for a moment. */
function flashHint(text) {
    clearTimeout(hintTimer);
    $("mapHint").textContent = text;

    hintTimer = setTimeout(() => {
        $("mapHint").textContent = hintFor(activeTool);
    }, 3500);
}

// What to draw with: pen, marker or wall
for (const button of document.querySelectorAll("#drawStyles button")) {
    button.addEventListener("click", () => {
        drawStyle = button.dataset.style;
        setDrawStyle(drawStyle);
        selectTool("draw");
    });
}

// Colour swatches for the draw tool
for (const color of DRAW_COLORS) {
    const swatch = document.createElement("button");

    swatch.className = "color-swatch";
    swatch.dataset.color = color;
    swatch.style.background = color;
    swatch.title = "Line colour";
    swatch.setAttribute("aria-label", `Line colour ${color}`);

    swatch.addEventListener("click", () => {
        drawColor = color;
        setDrawColor(color);
        selectTool("draw");
    });

    $("colorSwatches").appendChild(swatch);
}

for (const button of document.querySelectorAll("#toolRail [data-tool]")) {
    button.addEventListener("click", () => toggleTool(button.dataset.tool || null));
}

/* Keys don't count while typing (the note search, names, initiative numbers...). */
function isTyping(event) {
    return event.target instanceof Element && Boolean(event.target.closest("input, textarea, select, [contenteditable]"));
}

document.addEventListener("keydown", event => {
    if (!room || isTyping(event)) {
        return;
    }

    const key = event.key.toLowerCase();

    if (event.key === "Escape") {
        selectTool(null);

        return;
    }

    // DM: Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes
    if (event.ctrlKey || event.metaKey) {
        if (isDM && key === "z") {
            event.preventDefault();

            if (event.shiftKey) {
                history.redo();
            } else {
                history.undo();
            }
        } else if (isDM && key === "y") {
            event.preventDefault();
            history.redo();
        }

        return;
    }

    if (event.altKey || event.repeat) {
        return;
    }

    const tool = TOOL_KEYS[key] ?? (isDM ? DM_TOOL_KEYS[key] : undefined);

    if (tool) {
        event.preventDefault();

        // A tool button clicked earlier would keep a focus ring that looks like it's still selected
        if (document.activeElement?.closest?.("#toolRail")) {
            document.activeElement.blur();
        }

        toggleTool(tool);
    } else if (key === "g") {
        toggleGrid();
    } else if (!isDM && key === "f") {
        findMe();
    } else if (isDM && key === "t") {
        // T: next turn, Shift+T: back a turn
        event.preventDefault();
        advanceTurn(event.shiftKey ? -1 : 1);
    }
});

/*
 * =========================================================
 * DM: UNDO / REDO
 * Snapshots of the scene (see history.js), taken before each change. What players
 * draw or erase goes into every snapshot, so the DM's undo leaves it alone.
 * =========================================================
 */

/* The list of drawings is replaced, never changed in place, so snapshots can share it. */
function captureScene() {
    const game = room.game;

    return {
        drawings: game.drawings,
        rest: JSON.stringify(Object.fromEntries(UNDO_FIELDS.map(field => [field, game[field]])))
    };
}

function restoreScene(snapshot) {
    const data = JSON.parse(snapshot.rest);

    for (const field of UNDO_FIELDS) {
        room.game[field] = data[field];
    }

    room.game.drawings = snapshot.drawings;

    refreshScene();
}

const history = new History({
    capture: captureScene,
    restore: restoreScene,
    onChange() {
        $("undoButton").disabled = !history.canUndo;
        $("redoButton").disabled = !history.canRedo;
    }
});

/* DM: call before changing the scene, so it can be undone. */
function checkpoint() {
    if (room && isDM) {
        history.checkpoint();
    }
}

// Dragging an enemy's or ally's token is one step, however long the drag
let dragSnapshot = null;

function pieceDragging() {
    dragSnapshot ??= captureScene();
}

function pieceDropped() {
    if (dragSnapshot && dragSnapshot.rest !== captureScene().rest) {
        history.checkpoint(dragSnapshot);
    }

    dragSnapshot = null;
    room.save();
}

$("undoButton").addEventListener("click", () => history.undo());
$("redoButton").addEventListener("click", () => history.redo());

/* DM: draws everything in the scene again and sends it all to the players. */
function refreshScene() {
    const game = room.game;

    renderEnemies(game.enemies);
    renderOthers(game.others);
    renderNoteMarkers(game.noteMarkers);
    renderDrawings(game.drawings);
    renderAreaView();
    renderList();

    room.sendToPlayers({ type: "drawings", drawings: game.drawings });
    sendShared();
    room.save();
}

/*
 * =========================================================
 * DM: WHAT PLAYERS GET TO SEE
 * Enemies (without their health), allies, events the DM hasn't hidden, the turn
 * order of what they can see, and areas.
 * =========================================================
 */

function visibleEnemies() {
    const enemies = room?.game.enemies ?? {};

    return Object.fromEntries(
        Object.entries(enemies)
            .map(([id, enemy]) => [id, { x: enemy.x, y: enemy.y, number: enemy.number, name: enemyName(enemy), size: readSize(enemy.size) }])
    );
}

function visibleOthers() {
    const others = room?.game.others ?? {};

    return Object.fromEntries(
        Object.entries(others)
            .filter(([, other]) => other.type === "ally" || !other.hidden)
            .map(([id, other]) => [id, {
                name: other.name,
                type: other.type,
                token: other.token ?? null
            }])
    );
}

function sendShared(connection = null) {
    if (!room || !isDM) {
        return;
    }

    const enemies = visibleEnemies();
    const others = visibleOthers();
    const initiative = room.game.initiative ?? {};
    const order = turnOrder().filter(key => {
        const [kind, id] = splitKey(key);

        return kind === "player" || (kind === "enemy" ? enemies[id] : others[id]);
    });

    room.sendToPlayers({ type: "enemies", enemies }, connection);
    room.sendToPlayers({ type: "others", others }, connection);
    room.sendToPlayers({
        type: "order",
        order,
        initiative: Object.fromEntries(order.filter(key => key in initiative).map(key => [key, initiative[key]]))
    }, connection);
    room.sendToPlayers({ type: "areas", areas: room.game.areas ?? [] }, connection);
}

/*
 * =========================================================
 * DM: NOTE SHORTCUTS (never sent to players)
 * =========================================================
 */

function notePlaced(x, y) {
    if (!room || !isDM) {
        return;
    }

    pickNote(title => {
        checkpoint();
        room.game.noteMarkers.push({ id: newId(), x: Math.round(x), y: Math.round(y), title });
        room.save();
        renderNoteMarkers(room.game.noteMarkers);
    });
}

function noteOpened(id) {
    const marker = room?.game.noteMarkers.find(other => other.id === id);

    if (marker) {
        openNote(marker.title);
    }
}

function noteRemoved(id) {
    if (!room) {
        return;
    }

    checkpoint();
    room.game.noteMarkers = room.game.noteMarkers.filter(marker => marker.id !== id);
    room.save();
    renderNoteMarkers(room.game.noteMarkers);
}

/*
 * =========================================================
 * DM: TURNS
 * Whose turn it is and the round are the DM's alone: players never get them.
 * =========================================================
 */

function renderTurnBar() {
    const game = room.game;
    const started = Boolean(game.currentTurn);

    $("roundLabel").textContent = started ? `Round ${game.round || 1}` : "Not started";
    $("nextTurn").textContent = started ? "Next turn" : "Start";
    $("prevTurn").disabled = !started || ((game.round || 1) <= 1 && turnOrder()[0] === game.currentTurn);
    $("endCombat").disabled = !started;
}

/* step 1: the next in line (after the last, a new round starts); -1: back one. */
function advanceTurn(step) {
    if (!room || !isDM) {
        return;
    }

    const game = room.game;
    const order = turnOrder();

    if (!order.length) {
        return;
    }

    const index = order.indexOf(game.currentTurn);

    if (index === -1) {
        if (step < 0) {
            return;
        }

        game.currentTurn = order[0];
        game.round = Math.max(1, game.round || 0);
    } else if (index + step >= order.length) {
        game.currentTurn = order[0];
        game.round = (game.round || 1) + 1;
    } else if (index + step < 0) {
        if ((game.round || 1) <= 1) {
            return;
        }

        game.currentTurn = order[order.length - 1];
        game.round -= 1;
    } else {
        game.currentTurn = order[index + step];
    }

    room.save();
    renderList();
    selectEntry(game.currentTurn);
}

function endCombat() {
    room.game.currentTurn = null;
    room.game.round = 0;
    room.save();
    renderList();
}

$("nextTurn").addEventListener("click", () => advanceTurn(1));
$("prevTurn").addEventListener("click", () => advanceTurn(-1));
$("endCombat").addEventListener("click", endCombat);

/* An entry is about to go: if it was their turn, it's the next one's turn now. */
function leaveTurnOrder(key) {
    const game = room.game;
    const order = turnOrder();

    if (game.currentTurn === key) {
        const index = order.indexOf(key);
        const rest = order.filter(other => other !== key);

        if (!rest.length) {
            game.currentTurn = null;
            game.round = 0;
        } else if (index >= rest.length) {
            game.currentTurn = rest[0];
            game.round = (game.round || 1) + 1;
        } else {
            game.currentTurn = rest[index];
        }
    }

    delete game.initiative?.[key];
}

/*
 * =========================================================
 * DM: THE INITIATIVE LIST
 * =========================================================
 */

function orderChanged() {
    room.save();
    renderList();
    sendShared();
}

/* An enemy, ally or event by its list key. */
function pieceFor(key) {
    const [kind, id] = splitKey(key);

    if (kind === "enemy") {
        return room.game.enemies[id];
    }

    return kind === "other" ? room.game.others[id] : null;
}

/* Enemies, allies or events changed: draw them again and tell the players. */
function piecesChanged() {
    renderEnemies(room.game.enemies);
    renderOthers(room.game.others);
    room.save();
    renderList();
    sendShared();
}

const listHandlers = {
    select: selectEntry,

    reorder(key, targetKey, after) {
        checkpoint();

        const order = turnOrder().filter(other => other !== key);

        order.splice(order.indexOf(targetKey) + (after ? 1 : 0), 0, key);
        room.game.turnOrder = order;
        orderChanged();
    },

    setInitiative(key, value) {
        checkpoint();
        room.game.initiative ??= {};

        if (value === null) {
            delete room.game.initiative[key];
        } else {
            room.game.initiative[key] = value;
        }

        orderChanged();
    },

    rename(key, name) {
        const piece = pieceFor(key);

        if (piece) {
            checkpoint();
            piece.name = name.slice(0, 30);
            piecesChanged();
        }
    },

    // Health is the DM's secret: saved and shown here, never sent to players
    health(key, change) {
        const piece = pieceFor(key);

        if (piece?.maxHp) {
            checkpoint();
            piece.hp = clamp(piece.hp + change, 0, piece.maxHp);
            room.save();
            renderList();
        }
    },

    // Like the character sheet: at full health stays at full health
    maxHealth(key, value) {
        const piece = pieceFor(key);

        if (piece) {
            checkpoint();

            const wasAtFullHealth = !piece.maxHp || piece.hp === piece.maxHp;

            piece.maxHp = value;
            piece.hp = wasAtFullHealth ? value : Math.min(piece.hp, value);
            room.save();
            renderList();
        }
    },

    resize(id, size) {
        const enemy = room.game.enemies[id];

        if (enemy) {
            checkpoint();
            setEnemySize(enemy, size);
            piecesChanged();
        }
    },

    // The star: saves an enemy as a template, or (filled in) forgets that template
    toggleTemplate(id) {
        const enemy = room.game.enemies[id];

        if (!enemy) {
            return;
        }

        const existing = findTemplate(enemy);

        if (existing) {
            deleteTemplate(existing.id);
            renderTemplateOptions();
            renderList();
            flashHint(`Deleted the template "${existing.name}".`);

            return;
        }

        const template = saveEnemyTemplate({ name: templateName(enemy), maxHp: enemy.maxHp, size: readSize(enemy.size) });

        enemyTemplateId = template.id;
        storageSet(ENEMY_TEMPLATE_KEY, template.id);
        renderTemplateOptions();
        renderList();
        flashHint(`Saved the template "${template.name}" (${template.maxHp} HP). Pick it with the Enemy tool.`);
    },

    toggleToken(id) {
        const other = room.game.others[id];

        if (!other) {
            return;
        }

        if (other.token) {
            checkpoint();
            other.token = null;
            piecesChanged();
        } else {
            placingOther = id;
            selectTool("place");
            $("mapHint").textContent = `Click a square to put ${other.name}'s token there · Esc cancels`;
        }
    },

    toggleHidden(id) {
        const other = room.game.others[id];

        if (other) {
            checkpoint();
            other.hidden = !other.hidden;
            piecesChanged();
        }
    },

    removeOther(id) {
        if (room.game.others[id]) {
            checkpoint();
            leaveTurnOrder(`other:${id}`);
            delete room.game.others[id];
            piecesChanged();
        }
    }
};

/* Highest initiative first; entries without a number keep their place at the end. */
$("sortInitiative").addEventListener("click", () => {
    if (!room || !isDM) {
        return;
    }

    checkpoint();

    const initiative = room.game.initiative ?? {};
    const order = turnOrder();
    const withNumber = order.filter(key => initiative[key] !== undefined).sort((a, b) => initiative[b] - initiative[a]);

    room.game.turnOrder = [...withNumber, ...order.filter(key => initiative[key] === undefined)];
    orderChanged();
});

/*
 * =========================================================
 * DM: ALLIES AND EVENTS ("others")
 * Allies are placed like enemies (the Ally tool) and have health; players see
 * them. Events are added from the initiative list: a
 * token and health are optional, and the DM can hide them from players.
 * =========================================================
 */

// The ally or event whose token the DM is about to place (with the "place" tool)
let placingOther = null;

/* "Event 3" after "Event 1" and "Event 2": one more than the highest number after `prefix`. */
function nextNumber(prefix, names) {
    const start = `${prefix.toLowerCase()} `;
    const numbers = names
        .map(name => name.toLowerCase())
        .filter(name => name.startsWith(start))
        .map(name => Number(name.slice(start.length)) || 0);

    return Math.max(0, ...numbers) + 1;
}

function otherNames(type) {
    return Object.values(room.game.others).filter(other => other.type === type).map(other => other.name);
}

function allyPlaced(x, y) {
    if (!room || !isDM) {
        return;
    }

    checkpoint();

    room.game.others[newId()] = {
        name: `Ally ${nextNumber("Ally", otherNames("ally"))}`,
        type: "ally",
        hp: DEFAULT_ENEMY_HP,
        maxHp: DEFAULT_ENEMY_HP,
        token: { x, y },
        hidden: false
    };

    piecesChanged();
}

$("addEventButton").addEventListener("click", () => {
    if (!room || !isDM) {
        return;
    }

    checkpoint();

    room.game.others[newId()] = {
        name: `Event ${nextNumber("Event", otherNames("event"))}`,
        type: "event",
        hp: null,
        maxHp: null,
        token: null,
        hidden: false
    };

    piecesChanged();
});

function placed(x, y) {
    const other = room?.game.others[placingOther];

    if (other) {
        checkpoint();
        other.token = { x, y };

        // An event's token starts out as the DM's secret (show it from its card)
        if (other.type === "event") {
            other.hidden = true;
        }

        piecesChanged();
    }

    selectTool(null);
}

function otherMoved(id, x, y, done) {
    const other = room?.game.others[id];

    if (!other?.token) {
        return;
    }

    pieceDragging();
    other.token = { x, y };
    sendShared();

    if (done) {
        pieceDropped();
    }
}

/* The × on a token: removes an ally (like an enemy), but only takes an event's token off the map. */
function otherTokenRemoved(id) {
    const other = room?.game.others[id];

    if (other?.type === "ally") {
        listHandlers.removeOther(id);
    } else if (other?.token) {
        checkpoint();
        other.token = null;
        piecesChanged();
    }
}

/*
 * =========================================================
 * DM: ENEMIES AND ENEMY TEMPLATES
 * =========================================================
 */

let enemyTemplateId = storageGet(ENEMY_TEMPLATE_KEY) ?? "";

function renderTemplateOptions() {
    const select = $("enemyTemplateSelect");
    const templates = loadTemplates();

    if (!templates.some(template => template.id === enemyTemplateId)) {
        enemyTemplateId = "";
    }

    const option = (value, text) => {
        const node = element("option", "", text);

        node.value = value;

        return node;
    };

    select.replaceChildren(
        option("", `Enemy (${DEFAULT_ENEMY_HP} HP)`),
        ...templates.map(template => option(template.id, `${template.name} (${template.maxHp} HP)`))
    );
    select.value = enemyTemplateId;

    $("deleteTemplate").disabled = !enemyTemplateId;
}

$("enemyTemplateSelect").addEventListener("change", event => {
    enemyTemplateId = event.target.value;
    storageSet(ENEMY_TEMPLATE_KEY, enemyTemplateId);
    renderTemplateOptions();
});

$("deleteTemplate").addEventListener("click", () => {
    const template = loadTemplates().find(other => other.id === enemyTemplateId);

    if (template && confirm(`Delete the enemy template "${template.name}"?`)) {
        deleteTemplate(template.id);
        renderTemplateOptions();

        if (room && isDM) {
            renderList();
        }
    }
});

renderTemplateOptions();

/* Keeps the top left corner in place, so it stays lined up with the grid. */
function setEnemySize(enemy, size) {
    const shift = (squaresOf(size) - squaresOf(enemy.size)) * room.game.gridSize / 2;

    enemy.size = size;
    enemy.x += shift;
    enemy.y += shift;
}

function enemyPlaced(pointX, pointY) {
    if (!room) {
        return;
    }

    const enemies = room.game.enemies;
    const number = Math.max(0, ...Object.values(enemies).map(enemy => enemy.number)) + 1;
    const template = loadTemplates().find(other => other.id === enemyTemplateId);
    const size = readSize(template?.size);
    const { x, y } = snapPiece(pointX, pointY, squaresOf(size));
    const enemy = { x, y, number, name: `Enemy ${number}`, size, hp: DEFAULT_ENEMY_HP, maxHp: DEFAULT_ENEMY_HP };

    // From a template: "Goblin 1", "Goblin 2"... after the highest Goblin already there
    if (template) {
        Object.assign(enemy, {
            name: `${template.name} ${nextNumber(template.name, Object.values(enemies).map(enemyName))}`,
            hp: template.maxHp,
            maxHp: template.maxHp,
            template: template.name
        });
    }

    checkpoint();
    enemies[newId()] = enemy;
    piecesChanged();
}

function enemyMoved(id, x, y, done) {
    const enemy = room?.game.enemies[id];

    if (!enemy) {
        return;
    }

    pieceDragging();
    enemy.x = x;
    enemy.y = y;
    sendShared();

    if (done) {
        pieceDropped();
    }
}

function enemyRemoved(id) {
    if (room?.game.enemies[id]) {
        checkpoint();
        leaveTurnOrder(`enemy:${id}`);
        delete room.game.enemies[id];
        piecesChanged();
    }
}

/*
 * =========================================================
 * DRAWINGS (see drawings.js): everyone draws. Players' lines go to the DM, who
 * keeps them and passes them on to everybody (the player who drew it included).
 * =========================================================
 */

const strokeOwner = stroke => stroke.owner ?? "dm";

/* Players: false (with a hint) while there's nobody to send a drawing to. */
function canReachDM() {
    if (room.isConnected) {
        return true;
    }

    flashHint("Not connected to the DM right now, so you can't draw.");

    return false;
}

function strokeDrawn(line) {
    if (!room) {
        return;
    }

    const stroke = { id: newId(), ...line, owner: isDM ? "dm" : myId };

    if (!isDM) {
        if (canReachDM()) {
            shownDrawings = [...shownDrawings, stroke];
            addStroke(stroke);
            room.sendToHost({ type: "stroke", stroke });
        }

        return;
    }

    checkpoint();
    room.game.drawings = [...room.game.drawings, stroke];
    addStroke(stroke);
    room.sendToPlayers({ type: "stroke", stroke });
    room.save();
}

// One erasing drag is one step to undo; taken when it first erases something
let eraseSnapshot = null;
let eraseId = null;          // of this drag
const erasedIds = new Set(); // the lines it touched

/* These drawings, with a cut in some of them. */
const cutDrawings = (drawings, ids, cut) => drawings.map(stroke => ids.includes(stroke.id) ? withCut(stroke, cut) : stroke);

/* The eraser rubs out what it touches: any drawing for the DM, their own lines for players. */
function erased(step, first) {
    if (!room) {
        return;
    }

    if (first) {
        eraseId = newId();
        eraseSnapshot = isDM ? captureScene() : null;
        erasedIds.clear();
    }

    const cut = { id: eraseId, ...step };
    const drawings = isDM ? room.game.drawings : shownDrawings.filter(stroke => strokeOwner(stroke) === myId);
    const ids = drawings.filter(stroke => strokeTouches(stroke, cut)).map(stroke => stroke.id);

    if (ids.length === 0 || (!isDM && !canReachDM())) {
        return;
    }

    ids.forEach(id => erasedIds.add(id));

    if (!isDM) {
        shownDrawings = cutDrawings(shownDrawings, ids, cut);
        cutStrokes(shownDrawings.filter(stroke => ids.includes(stroke.id)), cut);
        room.sendToHost({ type: "cut", ids, cut });

        return;
    }

    if (eraseSnapshot) {
        history.checkpoint(eraseSnapshot);
        eraseSnapshot = null;
    }

    room.game.drawings = cutDrawings(room.game.drawings, ids, cut);
    cutStrokes(room.game.drawings.filter(stroke => ids.includes(stroke.id)), cut);
    room.sendToPlayers({ type: "cut", ids, cut });
    room.save();
}

/* The eraser was let go: lines with nothing left of them can go. */
function eraseEnded() {
    const ids = room ? goneStrokes([...erasedIds]) : [];

    erasedIds.clear();

    if (ids.length === 0) {
        return;
    }

    if (!isDM) {
        eraseOwn(stroke => ids.includes(stroke.id));

        return;
    }

    room.game.drawings = room.game.drawings.filter(stroke => !ids.includes(stroke.id));
    removeStrokes(ids);
    room.sendToPlayers({ type: "erase", ids });
    room.save();
}

/* Players: removes your own lines that match. */
function eraseOwn(matches) {
    const ids = shownDrawings.filter(stroke => strokeOwner(stroke) === myId && matches(stroke)).map(stroke => stroke.id);

    if (ids.length && canReachDM()) {
        shownDrawings = shownDrawings.filter(stroke => !ids.includes(stroke.id));
        removeStrokes(ids);
        room.sendToHost({ type: "erase", ids });
    }
}

/* DM: a player drew or erased something. change(drawings) returns the new list. */
function playerChangedDrawings(change) {
    const patch = snapshot => snapshot && { ...snapshot, drawings: change(snapshot.drawings) };

    room.game.drawings = change(room.game.drawings);
    history.patch(patch);
    dragSnapshot = patch(dragSnapshot);
    eraseSnapshot = patch(eraseSnapshot);
    room.save();
}

function playerDrew(playerId, data) {
    const stroke = readStroke(data, playerId);

    if (!stroke || stroke.style === "wall" || room.game.drawings.some(other => other.id === stroke.id)) {
        return;
    }

    playerChangedDrawings(drawings => [...drawings, stroke]);
    addStroke(stroke);
    room.sendToPlayers({ type: "stroke", stroke });
}

function playerErased(playerId, data) {
    const wanted = new Set(Array.isArray(data) ? data : []);
    const theirs = stroke => wanted.has(stroke.id) && strokeOwner(stroke) === playerId;
    const ids = room.game.drawings.filter(theirs).map(stroke => stroke.id);

    playerChangedDrawings(drawings => drawings.filter(stroke => !theirs(stroke)));
    removeStrokes(ids);
    room.sendToPlayers({ type: "erase", ids });
}

/* DM: a player rubbed out a bit of their own lines. */
function playerCut(playerId, data, list) {
    const cut = readCut(data);
    const wanted = new Set(Array.isArray(list) ? list : []);
    const ids = room.game.drawings.filter(stroke => wanted.has(stroke.id) && strokeOwner(stroke) === playerId).map(stroke => stroke.id);

    if (!cut || ids.length === 0) {
        return;
    }

    playerChangedDrawings(drawings => cutDrawings(drawings, ids, cut));
    cutStrokes(room.game.drawings.filter(stroke => ids.includes(stroke.id)), cut);
    room.sendToPlayers({ type: "cut", ids, cut });
}

$("clearDrawings").addEventListener("click", () => {
    if (!room) {
        return;
    }

    if (!isDM) {
        eraseOwn(() => true);

        return;
    }

    if (room.game.drawings.length === 0) {
        return;
    }

    checkpoint();
    room.game.drawings = [];
    renderDrawings([]);
    room.sendToPlayers({ type: "drawings", drawings: [] });
    room.save();
});

/*
 * =========================================================
 * DM: AREA TEMPLATES (see areas.js)
 * =========================================================
 */

let areaShape = AREA_SHAPES.includes(storageGet(AREA_SHAPE_KEY)) ? storageGet(AREA_SHAPE_KEY) : "circle";

function updateAreaStyle() {
    setAreaStyle(areaShape, DM_COLOR);

    for (const button of document.querySelectorAll("#areaOptions [data-shape]")) {
        button.classList.toggle("selected", button.dataset.shape === areaShape);
    }
}

for (const button of document.querySelectorAll("#areaOptions [data-shape]")) {
    button.addEventListener("click", () => {
        areaShape = button.dataset.shape;
        storageSet(AREA_SHAPE_KEY, areaShape);
        updateAreaStyle();
    });
}

updateAreaStyle();

/* The DM gets a × on each area (while the Area tool is in use). */
function renderAreaView() {
    renderAreas(isDM ? room?.game.areas ?? [] : shownAreas, () => isDM);
}

function areasChanged() {
    room.save();
    renderAreaView();
    sendShared();
}

function areaPlaced(shape) {
    if (!room || !isDM) {
        return;
    }

    checkpoint();
    room.game.areas.push({ id: newId(), ...shape, color: DM_COLOR, owner: "dm" });
    areasChanged();
}

function areaRemoved(id) {
    if (room && isDM && room.game.areas.some(area => area.id === id)) {
        checkpoint();
        room.game.areas = room.game.areas.filter(area => area.id !== id);
        areasChanged();
    }
}

$("clearAreas").addEventListener("click", () => {
    if (room && isDM && room.game.areas.length) {
        checkpoint();
        room.game.areas = [];
        areasChanged();
    }
});

/* Players: back to your own token. */
function findMe() {
    const token = room?.game.players[myId]?.token;

    if (token) {
        centerOn(token.x, token.y);
    }
}

$("findMeButton").addEventListener("click", findMe);

/*
 * =========================================================
 * PINGS (everyone)
 * =========================================================
 */

let lastPing = 0;

function pinged(x, y) {
    if (!room) {
        return;
    }

    const now = Date.now();

    if (now - lastPing < PING_INTERVAL) {
        return;
    }

    lastPing = now;

    const ping = { x: Math.round(x), y: Math.round(y) };

    if (isDM) {
        showPing(ping.x, ping.y, DM_COLOR, "DM");
        room.sendToPlayers({ type: "ping", ...ping, color: DM_COLOR, name: "DM" });
    } else {
        showPing(ping.x, ping.y, myColor(), room.game.players[myId]?.name ?? "");
        room.sendToHost({ type: "ping", ...ping });
    }
}

/* DM: a ping, line or erasing from a player, passed on to everyone. */
function playerMessage(connection, message) {
    const player = room?.game.players[connection.playerId];

    if (!player) {
        return;
    }

    if (message.type === "stroke") {
        playerDrew(connection.playerId, message.stroke);
    } else if (message.type === "erase") {
        playerErased(connection.playerId, message.ids);
    } else if (message.type === "cut") {
        playerCut(connection.playerId, message.cut, message.ids);
    } else if (message.type === "ping") {
        playerPinged(connection, player, message);
    }
}

function playerPinged(connection, player, message) {
    if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) {
        return;
    }

    const ping = { x: message.x, y: message.y, color: tokenColor(connection.playerId), name: player.name };

    showPing(ping.x, ping.y, ping.color, ping.name);
    room.broadcast({ type: "ping", ...ping }, connection);
}

/*
 * =========================================================
 * PLAYERS: WHAT THE DM SENDS
 * =========================================================
 */

function dmMessage(message) {
    switch (message.type) {
        case "enemies":
            shownEnemies = message.enemies ?? {};
            renderEnemies(shownEnemies);
            renderList();
            break;

        case "others":
            shownOthers = message.others ?? {};
            renderOthers(shownOthers);
            renderList();
            break;

        case "order":
            sharedOrder = { order: message.order ?? [], initiative: message.initiative ?? {} };
            renderList();
            break;

        case "areas":
            shownAreas = Array.isArray(message.areas) ? message.areas : [];
            renderAreaView();
            break;

        case "drawings":
            shownDrawings = message.drawings ?? [];
            renderDrawings(shownDrawings);
            break;

        case "stroke":
            shownDrawings = [...shownDrawings.filter(stroke => stroke.id !== message.stroke.id), message.stroke];
            addStroke(message.stroke);
            break;

        case "erase":
            shownDrawings = shownDrawings.filter(stroke => !message.ids.includes(stroke.id));
            removeStrokes(message.ids);
            break;

        case "cut": {
            // (Your own come back from the DM too: only what's new here changes)
            const before = new Set(shownDrawings);

            shownDrawings = cutDrawings(shownDrawings, message.ids, message.cut);
            cutStrokes(shownDrawings.filter(stroke => !before.has(stroke)), message.cut);
            break;
        }

        case "ping":
            if (Number.isFinite(message.x) && Number.isFinite(message.y)) {
                showPing(message.x, message.y, String(message.color ?? DM_COLOR), String(message.name ?? ""));
            }
            break;
    }
}

/*
 * =========================================================
 * DM: BOARDS
 * A room can have several boards, each with its own scene (see network.js). The
 * one being shown lives at the top of the game; the others wait in game.scenes.
 * =========================================================
 */

function sceneFields(source) {
    return Object.fromEntries(SCENE_FIELDS.filter(field => field in source).map(field => [field, source[field]]));
}

/* Puts the scene being shown away, with where everyone's token was on it. */
function stashScene() {
    const game = room.game;

    if (!game.mapName) {
        return;
    }

    game.scenes ??= {};
    game.scenes[game.mapName] = {
        ...sceneFields(game),
        tokens: Object.fromEntries(Object.entries(game.players).map(([id, player]) => [id, player.token]))
    };
}

/* Brings out the scene of another board (empty if it's new). Returns where tokens were on it. */
function unstashScene(name) {
    const game = room.game;
    const scene = game.scenes?.[name] ?? null;
    const lastGridSize = game.gridSize;

    for (const field of SCENE_FIELDS) {
        delete game[field];
    }

    if (scene) {
        // Scenes from when boards were map files didn't keep their grid size
        Object.assign(game, { gridSize: lastGridSize }, sceneFields(scene));
        delete game.scenes[name];
    }

    game.mapName = name;

    return scene?.tokens ?? {};
}

/* Everything on the board: { left, top, right, bottom } (the middle of the board if it's empty). */
function boardBounds() {
    const game = room.game;
    const bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };

    const include = (x, y) => {
        bounds.left = Math.min(bounds.left, x);
        bounds.top = Math.min(bounds.top, y);
        bounds.right = Math.max(bounds.right, x);
        bounds.bottom = Math.max(bounds.bottom, y);
    };

    const pieces = [...Object.values(game.players), ...Object.values(game.others)].map(piece => piece.token).filter(Boolean);

    for (const { x, y } of [...pieces, ...Object.values(game.enemies), ...game.areas]) {
        include(x, y);
    }

    for (const stroke of game.drawings) {
        for (const [x, y] of stroke.points) {
            include(x, y);
        }
    }

    return bounds.left === Infinity ? { left: 0, top: 0, right: 0, bottom: 0 } : bounds;
}

/* DM: shows a board of this room (a new, empty one if there's none with that name). */
function startBoard(name) {
    const game = room.game;
    const waiting = []; // players who have never been on this board

    if (game.mapName !== name) {
        stashScene();

        const tokens = unstashScene(name);

        for (const [id, player] of Object.entries(game.players)) {
            player.token = tokens[id] ?? null;

            if (!player.token) {
                waiting.push(player);
            }
        }
    }

    game.gridSize ??= BOARD_GRID_SIZE;
    game.enemies ??= {};
    game.others ??= {};
    game.drawings ??= [];
    game.areas ??= [];
    game.turnOrder ??= [];
    game.initiative ??= {};
    game.currentTurn ??= null;
    game.round ??= 0;
    game.noteMarkers ??= [];

    // From when boards were map files with hidden squares and doors
    delete game.secretDoors;
    delete game.doors;
    delete game.revealed;

    // Allies can't be hidden any more (only events can)
    for (const other of Object.values(game.others)) {
        if (other.type === "ally") {
            other.hidden = false;
        }
    }

    // Enemies saved before they had names and health
    for (const enemy of Object.values(game.enemies)) {
        enemy.name ??= `Enemy ${enemy.number}`;
        enemy.maxHp ??= DEFAULT_ENEMY_HP;
        enemy.hp ??= enemy.maxHp;
    }

    showBoard({ gridSize: game.gridSize, bounds: boardBounds() });

    for (const player of waiting) {
        player.token = spawnPoint();
    }

    room.save();
    history.clear();
    dragSnapshot = null;
    eraseSnapshot = null;

    renderEnemies(game.enemies);
    renderOthers(game.others);
    renderDrawings(game.drawings);
    renderNoteMarkers(game.noteMarkers);
    renderAreaView();
    renderGame(game);

    setLibraryAvailable(true);
    selectTool(null);
    refreshScenesWindow();
}

/* DM: everyone gets the board that's now being shown. */
function showSceneToPlayers() {
    room.resendGame();
    sendShared();
    room.sendToPlayers({ type: "drawings", drawings: room.game.drawings });
}

function boardNames() {
    return [room.game.mapName, ...Object.keys(room.game.scenes ?? {})]
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function switchBoard(name) {
    startBoard(name);
    showSceneToPlayers();
}

const sceneHandlers = {
    names: boardNames,
    activeName: () => room.game.mapName,

    open(name) {
        if (name !== room.game.mapName) {
            switchBoard(name);
        }
    },

    add() {
        switchBoard(`Board ${nextNumber("Board", boardNames())}`);
    },

    rename(name, newName) {
        if (boardNames().includes(newName)) {
            throw new Error(`There's already a board called "${newName}".`);
        }

        const game = room.game;

        if (game.mapName === name) {
            game.mapName = newName;
        } else {
            game.scenes[newName] = game.scenes[name];
            delete game.scenes[name];
        }

        room.save();
    },

    remove(name) {
        delete room.game.scenes[name];
        room.save();
    },

    exportSession,
    importSession
};

$("scenesButton").addEventListener("click", () => openScenesWindow(sceneHandlers));

/*
 * =========================================================
 * DM: SAVING AND LOADING A SESSION
 * Everything in the room (all boards) and the enemy templates, in a file.
 * =========================================================
 */

function exportSession() {
    const data = {
        format: SESSION_FORMAT,
        version: 1,
        room: room.code,
        savedAt: new Date().toISOString(),
        game: room.game,
        enemyTemplates: loadTemplates()
    };

    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
    const link = element("a");

    link.href = url;
    link.download = `spell-session-${room.code}-${data.savedAt.slice(0, 10)}.json`;
    link.click();

    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importSession(file) {
    let data;

    try {
        data = JSON.parse(await file.text());
    } catch {
        data = null;
    }

    if (data?.format !== SESSION_FORMAT || !data.game?.players) {
        throw new Error("That isn't a saved session.");
    }

    if (!confirm("Replace everything in this room with the saved session? Save this one first if you want to keep it.")) {
        return;
    }

    const game = data.game;

    // Whoever is here now stays (with their own name and character); the rest start offline
    for (const player of Object.values(game.players)) {
        player.online = false;
    }

    for (const [id, player] of Object.entries(room.game.players)) {
        game.players[id] = {
            token: player.token,
            ...game.players[id],
            name: player.name,
            summary: player.summary,
            online: player.online
        };
    }

    game.coordinates = "full";
    mergeTemplates(data.enemyTemplates);
    renderTemplateOptions();

    room.game = game;
    startBoard(game.mapName ?? FIRST_BOARD);
    showSceneToPlayers();
}

/*
 * New players start on a free square next to the others, 4 per row, or in the
 * middle of the DM's screen if they're the first.
 */
function spawnPoint() {
    const size = room.game.gridSize;
    const tokens = Object.values(room.game.players).map(player => player.token).filter(Boolean);
    const start = tokens[0] ?? viewCenter();
    const cell = ({ x, y }) => ({ x: Math.floor(x / size), y: Math.floor(y / size) });

    const taken = new Set(tokens.map(token => {
        const { x, y } = cell(token);

        return `${x},${y}`;
    }));

    const { x: startX, y: startY } = cell(start);
    let count = 0;

    while (taken.has(`${startX + count % 4},${startY + Math.floor(count / 4)}`)) {
        count++;
    }

    return {
        x: (startX + count % 4) * size + size / 2,
        y: (startY + Math.floor(count / 4)) * size + size / 2
    };
}

initMapView({
    tokenMoved(id, x, y) {
        room?.moveToken(id, x, y);
    },
    enemyPlaced,
    allyPlaced,
    enemyMoved,
    enemyRemoved,
    otherMoved,
    otherTokenRemoved,
    placed,
    pinged,
    areaPlaced,
    areaRemoved,
    strokeDrawn,
    erased,
    eraseEnded,
    notePlaced,
    noteOpened,
    noteRemoved
});

// The map view has applied the saved grid setting by now
$("toggleGrid").classList.toggle("primary", isGridVisible());

/*
 * =========================================================
 * ROOM / LOBBY
 * =========================================================
 */

function setStatus(text, kind) {
    const status = $("roomStatus");

    status.textContent = text;
    status.dataset.kind = kind;

    if (kind === "error" && room?.closed) {
        // Couldn't open the room at all: back to the lobby
        leaveRoom();
        lobbyMessage.textContent = text;
    }
}

function enterRoom(code, isHost) {
    const name = nameInput.value.trim().slice(0, 30) || "Player";

    storageSet(PLAYER_NAME_KEY, name);
    storageSet(LAST_ROOM_KEY, JSON.stringify({ code, isHost }));

    lobbyMessage.textContent = "";
    hide(lobbyOverlay);

    $("roomCode").textContent = code;
    show($("roomBar"));

    centeredOnMyToken = false;
    isDM = isHost; // set before the room exists: it renders straight away

    // Walls are the DM's
    if (!isDM && drawStyle === "wall") {
        drawStyle = "pen";
        setDrawStyle(drawStyle);
    }

    // DM-only buttons and panels
    document.body.classList.toggle("is-dm", isHost);

    room = new Room({
        code,
        isHost,
        // The DM has no character; players share theirs
        me: { id: myId, name, summary: isHost ? null : readCharacterSummary() },
        spawn: spawnPoint,

        events: {
            status: setStatus,
            game: renderGame,
            move: moveToken,

            // DM: a player (re)joined, so send them everything on the board
            playerJoined: connection => {
                sendShared(connection);
                room.sendToPlayers({ type: "drawings", drawings: room.game.drawings }, connection);
            },

            playerMessage,

            // DM: the browser wouldn't store the room
            saveFailed: () => setStatus("Not saved: browser storage is full. Save the session from Boards.", "error"),

            // Player: a fresh copy of the board follows, and what the DM shares
            boardReset: forgetDMState,
            dmMessage
        }
    });

    if (isHost) {
        startBoard(room.game.mapName ?? FIRST_BOARD);
    } else {
        // Start on Move, with its hint
        selectTool(null);
    }
}

$("hostButton").addEventListener("click", () => enterRoom(newRoomCode(), true));

$("rehostButton").addEventListener("click", event => {
    enterRoom(event.currentTarget.dataset.code, true);
});

// Changes are saved a moment later (see network.js): don't lose the last ones
window.addEventListener("pagehide", () => room?.flushSave());

$("joinForm").addEventListener("submit", event => {
    event.preventDefault();

    const code = normalizeRoomCode(roomCodeInput.value);

    if (!code) {
        lobbyMessage.textContent = "Enter the room code the host gave you.";

        return;
    }

    enterRoom(code, false);
});

$("copyRoomCode").addEventListener("click", async () => {
    try {
        await navigator.clipboard.writeText($("roomCode").textContent);
        $("copyRoomCode").textContent = "Copied";
    } catch {
        $("copyRoomCode").textContent = "Copy failed";
    }

    setTimeout(() => {
        $("copyRoomCode").textContent = "Copy";
    }, 1500);
});

/* Players: (re)joining, or the DM changed boards, so a fresh copy of everything follows. */
function forgetDMState() {
    clearMap();
    shownEnemies = {};
    shownOthers = {};
    shownAreas = [];
    shownDrawings = [];
    sharedOrder = { order: [], initiative: {} };
    centeredOnMyToken = false;
}

function leaveRoom() {
    room?.leave();
    room = null;
    isDM = false;

    forgetDMState();
    history.clear();
    selectTool(null);
    document.body.classList.remove("is-dm");
    closeWindow("scenes");
    setLibraryAvailable(false);

    renderGame({ players: {} });
    hide($("roomBar"));
    showLobby();
}

$("leaveRoom").addEventListener("click", leaveRoom);

function showLobby() {
    nameInput.value = storageGet(PLAYER_NAME_KEY) ?? "";

    let lastRoom = null;

    try {
        lastRoom = JSON.parse(storageGet(LAST_ROOM_KEY));
    } catch {
        // ignore
    }

    // Offer to host your last room again (with its boards and token positions)
    const rehost = $("rehostButton");

    if (lastRoom?.isHost && loadSavedGame(lastRoom.code)) {
        rehost.dataset.code = lastRoom.code;
        rehost.textContent = `Host ${lastRoom.code} again`;
        show(rehost);
    } else {
        hide(rehost);
    }

    roomCodeInput.value = lastRoom && !lastRoom.isHost ? lastRoom.code : "";

    show(lobbyOverlay);
    nameInput.focus();
}

showLobby();
