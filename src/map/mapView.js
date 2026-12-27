import { $, clamp, element } from "../dom.js";
import { DRAW_STYLES, markerPath, pathData, readStyle, simplify } from "./drawings.js";
import { SegmentIndex, hatchBunches, lineData } from "./hatching.js";
import { cutLine, eraseBunches, isMarkerGone } from "./erasing.js";
import { areaFromDrag, areaPath, areaLabel } from "./areas.js";
import { SIZES, readSize, squaresOf } from "./sizes.js";
import personIcon from "../../imgs/person.png";
import enemyIcon from "../../imgs/enemy.png";

/*
 * The shared board: an endless blank sheet with a grid. Positions are in board
 * pixels (a grid square is gridSize of them) and can be negative.
 *
 * Everyone can draw, erase, measure and ping. The DM also has tools to place
 * enemies, allies, areas and note shortcuts.
 *
 * Dragging moves the view (right or middle drag always does), dragging a token
 * moves it, and holding Shift snaps a token to the middle of a grid square.
 * While a tool is in use, tokens stay put: the tool gets the pointer instead.
 * Alt+click or pressing and holding pings a spot for everyone.
 */

const MAX_ZOOM = 2;       // 1 = one board pixel per screen pixel
const MIN_ZOOM = 0.1;
const CENTER_ZOOM = 0.5;  // zoom used when jumping to a token
const MOVE_SEND_INTERVAL = 50; // ms between token updates sent while dragging

const LONG_PRESS_TIME = 550;   // ms to press and hold for a ping
const LONG_PRESS_SLOP = 8;     // screen pixels the pointer may wander while holding
const PING_TIME = 2200;        // ms a ping stays on screen

const AREA_LINE_WIDTH = 10; // board pixels

// The eraser keeps the same size on screen at any zoom (its cursor in map.css is this big too)
const ERASER_SCREEN_RADIUS = 14;
const ERASER_SPACING = 4;       // screen pixels between steps of the eraser
const STROKE_POINT_SPACING = 3; // screen pixels between recorded points
const STROKE_TOLERANCE = 0.5;   // screen pixels a finished line may shift when it's simplified

const FEET_PER_SQUARE = 5;

const TOKEN_COLORS = ["#9d7cff", "#34baeb", "#e0a526", "#4fbf73", "#a3b83a", "#e57bd0", "#5ec4b6", "#f08a4b"];

const SVG = "http://www.w3.org/2000/svg";

const viewport = $("mapViewport");
const world = $("mapWorld");
const gridPath = $("gridPath");
const drawLayer = $("drawLayer");
const noteMarkerLayer = $("noteMarkers");
const rulerLayer = $("rulerLayer");
const rulerLabel = $("rulerLabel");
const tokenLayer = $("tokenLayer");
const areaLayer = $("areaLayer");
const areaHandles = $("areaHandles");
const pingLayer = $("pingLayer");

let view = { x: 0, y: 0, scale: 0.5 };
let gridSize = 128;

// "ruler" / "ping" / "draw" / "erase" (everyone), DM tools "area" | "enemy" | "ally" | "note" | "place",
// or null (just move around)
let tool = null;
let drawColor = "#ffffff";
let drawStyle = "pen";
let areaShape = "circle";
let areaColor = "#f5c542";
let canEditEnemies = false;

// DM: whose turn it is ("player:<id>", "enemy:<id>" or "other:<id>"), highlighted on the map
let activeTokenKey = null;

const tokens = new Map();  // "player:<id>" / "enemy:<id>" / "other:<id>" → token element
const strokes = new Map(); // stroke id → { stroke, parts } (see createStroke)

let callbacks = {
    tokenMoved() {},     // (id, x, y)                player token dragged
    enemyMoved() {},     // (id, x, y, done)          DM dragged an enemy
    enemyPlaced() {},    // (x, y)                    DM clicked with the enemy tool (the exact spot)
    enemyRemoved() {},   // (id)                      DM clicked an enemy's ×
    allyPlaced() {},     // (x, y)                    DM clicked with the ally tool
    otherMoved() {},     // (id, x, y, done)          DM dragged an ally's or event's token
    otherTokenRemoved() {}, // (id)                   DM clicked the × on an ally's or event's token
    placed() {},         // (x, y)                    DM clicked with the place tool (middle of a square)
    pinged() {},         // (x, y)                    someone Alt+clicked or pressed and held
    areaPlaced() {},     // ({ shape, x, y, size, angle, width }) an area template was dragged out
    areaRemoved() {},    // (id)                      the × on an area template was clicked
    strokeDrawn() {},    // ({ style, color, width, points }) a line was finished
    erased() {},         // ({ radius, line }, first) the eraser went along a line (first: the drag just started)
    eraseEnded() {},     // ()                        the eraser was let go
    notePlaced() {},     // (x, y)                    DM clicked with the note tool
    noteOpened() {},     // (id)                      DM clicked a note shortcut
    noteRemoved() {}     // (id)                      DM clicked a note shortcut's ×
};

/*
 * =========================================================
 * VIEW (PAN / ZOOM)
 * =========================================================
 */

function applyView() {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
    world.style.setProperty("--zoom", view.scale);
    renderGrid();
}

/* Zooms by `factor`, keeping the map point under (screenX, screenY) in place. */
function zoomAt(factor, screenX, screenY) {
    const scale = clamp(view.scale * factor, MIN_ZOOM, MAX_ZOOM);
    const mapX = (screenX - view.x) / view.scale;
    const mapY = (screenY - view.y) / view.scale;

    view = { scale, x: screenX - mapX * scale, y: screenY - mapY * scale };
    applyView();
}

export function zoomBy(factor) {
    zoomAt(factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
}

// What to show once the page has a size (the board was opened in a hidden tab)
let waitingToFit = null;

/* Shows everything within bounds: { left, top, right, bottom }. */
function fitView(bounds) {
    const { clientWidth, clientHeight } = viewport;

    if (!clientWidth || !clientHeight) {
        waitingToFit = bounds;

        return;
    }

    waitingToFit = null;

    // Two squares of room on every side
    const width = bounds.right - bounds.left + gridSize * 4;
    const height = bounds.bottom - bounds.top + gridSize * 4;
    const scale = clamp(Math.min(clientWidth / width, clientHeight / height), MIN_ZOOM, CENTER_ZOOM);

    view = {
        scale,
        x: clientWidth / 2 - (bounds.left + bounds.right) / 2 * scale,
        y: clientHeight / 2 - (bounds.top + bounds.bottom) / 2 * scale
    };
    applyView();
}

/* The board point in the middle of the screen. */
export function viewCenter() {
    return {
        x: (viewport.clientWidth / 2 - view.x) / view.scale,
        y: (viewport.clientHeight / 2 - view.y) / view.scale
    };
}

/* Smoothly moves the view so the map point (x, y) is in the middle. */
export function centerOn(x, y) {
    const scale = Math.max(view.scale, CENTER_ZOOM);

    view = { scale, x: viewport.clientWidth / 2 - x * scale, y: viewport.clientHeight / 2 - y * scale };

    world.classList.add("animating");
    applyView();
    setTimeout(() => world.classList.remove("animating"), 300);
}

/* Converts a point on screen to map coordinates. */
function toMap(clientX, clientY) {
    const rect = viewport.getBoundingClientRect();

    return {
        x: (clientX - rect.left - view.x) / view.scale,
        y: (clientY - rect.top - view.y) / view.scale
    };
}

viewport.addEventListener("wheel", event => {
    event.preventDefault();

    const rect = viewport.getBoundingClientRect();

    zoomAt(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
}, { passive: false });

// Right-drag pans, so no context menu on the map
viewport.addEventListener("contextmenu", event => event.preventDefault());

/*
 * =========================================================
 * POINTER INPUT
 * pan, pinch-zoom, dragging tokens, and the tools
 * =========================================================
 */

const pointers = new Map(); // pointerId → { x, y }
let gesture = null;         // { kind: "pan" | "pinch" | "token" | "stroke" | "erase" | "ruler" | "template", ... }

function snapToGrid(value) {
    return Math.floor(value / gridSize) * gridSize + gridSize / 2;
}

/*
 * Where the middle of a piece this many squares wide goes to line up with the
 * grid: the middle of a square, or a corner if it's an even number wide.
 */
export function snapPiece(x, y, squares = 1) {
    const snap = value => squares % 2 ? snapToGrid(value) : Math.round(value / gridSize) * gridSize;

    return { x: snap(x), y: snap(y) };
}

const tokenSquares = token => squaresOf(token.dataset.size);

function cellAt(point) {
    return { x: Math.floor(point.x / gridSize), y: Math.floor(point.y / gridSize) };
}

const toHalf = value => Math.round(value * 2) / 2;

function startPan(pointer) {
    gesture = { kind: "pan", startX: pointer.x, startY: pointer.y, viewX: view.x, viewY: view.y };
}

/* Pressing and holding without moving pings the spot. */
function startLongPress(pointer) {
    const pan = gesture;

    pan.pressTimer = setTimeout(() => {
        if (gesture === pan && pointers.size === 1) {
            const spot = toMap(pointer.x, pointer.y);

            callbacks.pinged(spot.x, spot.y);
        }
    }, LONG_PRESS_TIME);
}

function cancelLongPress() {
    clearTimeout(gesture?.pressTimer);
}

function startPinch() {
    const [a, b] = [...pointers.values()];

    gesture = {
        kind: "pinch",
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        scale: view.scale,
        // The map point between the two fingers stays between them
        anchor: toMap((a.x + b.x) / 2, (a.y + b.y) / 2),
        rect: viewport.getBoundingClientRect()
    };
}

/* A token the pointer can grab: players' tokens, and enemies, allies and events for the DM. */
function grabbableToken(target) {
    const token = target.closest(".token");

    if (!token || (token.dataset.kind !== "player" && !canEditEnemies)) {
        return null;
    }

    return token;
}

/* Erases from where the eraser was to where it is now. */
function eraseStep(first = false) {
    const { last, now } = gesture;
    const round = value => Math.round(value * 10) / 10;

    gesture.last = now;
    callbacks.erased({
        radius: round(ERASER_SCREEN_RADIUS / view.scale),
        line: [last.x, last.y, now.x, now.y].map(round)
    }, first);
}

function startTool(event) {
    const point = toMap(event.clientX, event.clientY);

    switch (tool) {
        case "ruler": {
            const cell = cellAt(point);

            gesture = { kind: "ruler", start: cell, end: cell };
            showRuler(cell, cell);
            break;
        }

        case "note":
            callbacks.notePlaced(point.x, point.y);
            gesture = null;
            break;

        case "ping":
            callbacks.pinged(point.x, point.y);
            gesture = null;
            break;

        case "place":
            callbacks.placed(snapToGrid(point.x), snapToGrid(point.y));
            gesture = null;
            break;

        case "area": {
            // Areas start on a square's corner or middle
            const start = { x: toHalf(point.x / gridSize) * gridSize, y: toHalf(point.y / gridSize) * gridSize };
            const preview = document.createElementNS(SVG, "path");

            preview.setAttribute("class", "area-shape preview");
            preview.setAttribute("stroke-width", AREA_LINE_WIDTH);
            preview.style.setProperty("--area-color", areaColor);
            areaLayer.appendChild(preview);

            gesture = { kind: "template", start, area: null, preview };
            showAreaPreview(point);
            break;
        }

        case "enemy":
            callbacks.enemyPlaced(point.x, point.y);
            gesture = null;
            break;

        case "ally":
            callbacks.allyPlaced(snapToGrid(point.x), snapToGrid(point.y));
            gesture = null;
            break;

        case "draw": {
            const stroke = {
                style: drawStyle,
                color: drawColor,
                width: DRAW_STYLES[drawStyle].width,
                points: [[Math.round(point.x), Math.round(point.y)]]
            };

            gesture = { kind: "stroke", stroke, points: stroke.points, preview: createStroke(stroke) };
            break;
        }

        case "erase":
            gesture = { kind: "erase", last: point, now: point };
            eraseStep(true);
            break;

        default:
            startPan(pointers.get(event.pointerId));
            startLongPress(pointers.get(event.pointerId));
    }
}

viewport.addEventListener("pointerdown", event => {
    const isMouse = event.pointerType === "mouse";

    if (isMouse && event.button > 2) {
        return;
    }

    // Alt+click: ping
    if (event.altKey && (!isMouse || event.button === 0)) {
        const spot = toMap(event.clientX, event.clientY);

        callbacks.pinged(spot.x, spot.y);

        return;
    }

    // DM: the × on an enemy (removes it), or on an ally's or event's token (removes just the token)
    const remove = event.target.closest(".token-remove");

    if (remove && canEditEnemies && (!isMouse || event.button === 0)) {
        const token = remove.closest(".token");

        if (token.dataset.kind === "enemy") {
            callbacks.enemyRemoved(token.dataset.id);
        } else {
            callbacks.otherTokenRemoved(token.dataset.id);
        }

        return;
    }

    // The × on an area template (shown while the Area tool is in use)
    const areaRemove = event.target.closest(".area-remove");

    if (areaRemove && (!isMouse || event.button === 0)) {
        callbacks.areaRemoved(areaRemove.dataset.area);

        return;
    }

    // DM: a note shortcut opens its note (or the × removes it). While another tool is in use, the tool comes first.
    const marker = event.target.closest(".note-marker");

    if (marker && (!tool || tool === "note") && (!isMouse || event.button === 0)) {
        if (event.target.closest(".note-marker-remove")) {
            callbacks.noteRemoved(marker.dataset.id);
        } else {
            callbacks.noteOpened(marker.dataset.id);
        }

        return;
    }

    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    try {
        viewport.setPointerCapture(event.pointerId);
    } catch {
        // Dragging still works without pointer capture, it just stops at the window edge.
    }

    if (pointers.size === 2) {
        cancelLongPress();
        endTokenDrag(false);
        cancelToolGesture();
        startPinch();

        return;
    }

    // Right or middle mouse button: always move the view
    if (isMouse && event.button !== 0) {
        startPan(pointers.get(event.pointerId));

        return;
    }

    // While a tool is in use, tokens can't be moved (e.g. measuring from your own token)
    const token = tool ? null : grabbableToken(event.target);

    if (token) {
        const position = toMap(event.clientX, event.clientY);

        gesture = {
            kind: "token",
            id: token.dataset.id,
            tokenKind: token.dataset.kind,
            element: token,
            offsetX: position.x - Number(token.dataset.x),
            offsetY: position.y - Number(token.dataset.y),
            lastSent: 0
        };

        token.classList.add("dragging");
    } else {
        startTool(event);
    }
});

function reportTokenMove(done) {
    const { id, tokenKind, element: token } = gesture;
    const x = Number(token.dataset.x);
    const y = Number(token.dataset.y);

    if (tokenKind === "enemy") {
        callbacks.enemyMoved(id, x, y, done);
    } else if (tokenKind === "other") {
        callbacks.otherMoved(id, x, y, done);
    } else {
        callbacks.tokenMoved(id, x, y);
    }
}

viewport.addEventListener("pointermove", event => {
    if (!pointers.has(event.pointerId)) {
        return;
    }

    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    const point = () => toMap(event.clientX, event.clientY);

    switch (gesture?.kind) {
        case "pan":
            if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > LONG_PRESS_SLOP) {
                cancelLongPress();
            }

            view.x = gesture.viewX + event.clientX - gesture.startX;
            view.y = gesture.viewY + event.clientY - gesture.startY;
            applyView();
            break;

        case "pinch": {
            if (pointers.size < 2) {
                break;
            }

            const [a, b] = [...pointers.values()];
            const scale = clamp(gesture.scale * Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance, MIN_ZOOM, MAX_ZOOM);
            const midX = (a.x + b.x) / 2 - gesture.rect.left;
            const midY = (a.y + b.y) / 2 - gesture.rect.top;

            view = { scale, x: midX - gesture.anchor.x * scale, y: midY - gesture.anchor.y * scale };
            applyView();
            break;
        }

        case "ruler":
            gesture.end = cellAt(point());
            showRuler(gesture.start, gesture.end);
            break;

        case "template":
            showAreaPreview(point());
            break;

        case "stroke": {
            // Fast lines: use the positions the browser bundled into this event too
            const bundled = event.getCoalescedEvents?.() ?? [];

            for (const { clientX, clientY } of bundled.length ? bundled : [event]) {
                const { x, y } = toMap(clientX, clientY);
                const [lastX, lastY] = gesture.points[gesture.points.length - 1];

                if (Math.hypot(x - lastX, y - lastY) * view.scale >= STROKE_POINT_SPACING) {
                    gesture.points.push([Math.round(x), Math.round(y)]);
                }
            }

            shapeStroke(gesture.preview, gesture.stroke);
            break;
        }

        case "erase":
            gesture.now = point();

            if (Math.hypot(gesture.now.x - gesture.last.x, gesture.now.y - gesture.last.y) * view.scale >= ERASER_SPACING) {
                eraseStep();
            }
            break;

        case "token": {
            const position = point();
            let x = position.x - gesture.offsetX;
            let y = position.y - gesture.offsetY;

            if (event.shiftKey) {
                ({ x, y } = snapPiece(x, y, tokenSquares(gesture.element)));
            }

            placeToken(gesture.element, x, y);

            const now = Date.now();

            if (now - gesture.lastSent >= MOVE_SEND_INTERVAL) {
                gesture.lastSent = now;
                reportTokenMove(false);
            }
            break;
        }
    }
});

function endTokenDrag(snap) {
    if (gesture?.kind !== "token") {
        return;
    }

    const token = gesture.element;

    if (snap) {
        const { x, y } = snapPiece(Number(token.dataset.x), Number(token.dataset.y), tokenSquares(token));

        placeToken(token, x, y);
    }

    token.classList.remove("dragging");
    reportTokenMove(true);

    gesture = null;
}

/* Stops an area or line without using it (e.g. a second finger touched down). */
function cancelToolGesture() {
    if (gesture?.kind === "template") {
        gesture.preview.remove();
        hideRuler();
        gesture = null;
    }

    if (gesture?.kind === "stroke") {
        gesture.preview.forEach(path => path.remove());
    }

    if (gesture?.kind === "erase") {
        if (gesture.now !== gesture.last) {
            eraseStep();
        }

        callbacks.eraseEnded();
    }

    if (["stroke", "erase"].includes(gesture?.kind)) {
        gesture = null;
    }
}

function endToolGesture() {
    if (gesture?.kind === "template") {
        const { area } = gesture;

        cancelToolGesture();

        if (area) {
            callbacks.areaPlaced({ ...area, width: AREA_LINE_WIDTH });
        }
    } else if (gesture?.kind === "ruler") {
        gesture = null; // the measurement stays on screen until the next one
    } else if (gesture?.kind === "stroke") {
        const { stroke } = gesture;

        cancelToolGesture();
        callbacks.strokeDrawn({ ...stroke, points: simplify(stroke.points, STROKE_TOLERANCE / view.scale) });
    } else {
        cancelToolGesture();
    }
}

function onPointerEnd(event) {
    if (!pointers.delete(event.pointerId)) {
        return;
    }

    cancelLongPress();

    endTokenDrag(event.shiftKey);
    endToolGesture();

    // Lifting one finger of a pinch continues as a pan with the other
    if (pointers.size === 1) {
        startPan([...pointers.values()][0]);
    } else if (pointers.size === 0) {
        gesture = null;
    }
}

viewport.addEventListener("pointerup", onPointerEnd);
viewport.addEventListener("pointercancel", onPointerEnd);

/* "ruler", "area", the DM tools (see `tool`), or null to just move around. */
export function setTool(name) {
    if (gesture?.kind === "template") {
        cancelToolGesture();
    }

    tool = name;
    viewport.dataset.tool = name ?? "";

    if (name !== "ruler") {
        hideRuler();
    }
}

/*
 * =========================================================
 * RULER: from the middle of one square to another. As in D&D 5e,
 * a diagonal step counts as one square; one square is 5 feet.
 * =========================================================
 */

function showRuler(start, end) {
    const x1 = (start.x + 0.5) * gridSize;
    const y1 = (start.y + 0.5) * gridSize;
    const x2 = (end.x + 0.5) * gridSize;
    const y2 = (end.y + 0.5) * gridSize;
    const squares = Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y));

    rulerLayer.innerHTML = `
        <line class="ruler-casing" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" />
        <line class="ruler-line" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" />
        <circle class="ruler-end" cx="${x1}" cy="${y1}" r="${gridSize * 0.12}" />
        <circle class="ruler-end" cx="${x2}" cy="${y2}" r="${gridSize * 0.12}" />`;

    rulerLabel.textContent = `${squares * FEET_PER_SQUARE} ft`;
    rulerLabel.style.left = `${x2}px`;
    rulerLabel.style.top = `${y2}px`;
    rulerLabel.classList.remove("hidden");
}

function hideRuler() {
    rulerLayer.innerHTML = "";
    rulerLabel.classList.add("hidden");
}

/*
 * =========================================================
 * AREA TEMPLATES (see areas.js)
 * =========================================================
 */

/* The area being dragged out, with its size where the ruler's label goes. */
function showAreaPreview(to) {
    const area = areaFromDrag(areaShape, gesture.start, to, gridSize);
    const moved = Math.hypot(to.x - gesture.start.x, to.y - gesture.start.y) * view.scale > 6;

    gesture.area = moved ? area : null;
    gesture.preview.setAttribute("d", moved ? areaPath(area, gridSize) : "");

    rulerLabel.textContent = areaLabel(area);
    rulerLabel.style.left = `${to.x}px`;
    rulerLabel.style.top = `${to.y}px`;
    rulerLabel.classList.toggle("hidden", !moved);
}

/* What new areas look like: "circle" | "cone" | "line" | "square", in the placer's colour. */
export function setAreaStyle(shape, color) {
    areaShape = shape;
    areaColor = color;
}

/* areas: see areas.js. canRemove(area) says who gets a × (shown while the Area tool is in use). */
export function renderAreas(areas, canRemove = () => false) {
    areaLayer.replaceChildren(...areas.map(area => {
        const path = document.createElementNS(SVG, "path");

        path.setAttribute("class", "area-shape");
        path.setAttribute("d", areaPath(area, gridSize));
        path.setAttribute("stroke-width", area.width ?? AREA_LINE_WIDTH);
        path.style.setProperty("--area-color", area.color);

        return path;
    }));

    areaHandles.replaceChildren(...areas.map(area => {
        const handle = element("div", "area-handle");

        handle.style.left = `${area.x}px`;
        handle.style.top = `${area.y}px`;
        handle.append(element("span", "area-size", areaLabel(area)));

        if (canRemove(area)) {
            const remove = element("button", "area-remove", "×");

            remove.dataset.area = area.id;
            remove.title = "Remove this area";
            remove.setAttribute("aria-label", `Remove this ${area.shape}`);
            handle.append(remove);
        }

        return handle;
    }));
}

/*
 * =========================================================
 * PINGS
 * =========================================================
 */

/* A ring that flashes on the map for a moment. */
export function showPing(x, y, color, label) {
    const ping = element("div", "ping");

    ping.style.left = `${x}px`;
    ping.style.top = `${y}px`;
    ping.style.setProperty("--ping-color", color);
    ping.append(element("span", "ping-ring"), element("span", "ping-ring second"), element("span", "ping-label", label));

    pingLayer.appendChild(ping);
    setTimeout(() => ping.remove(), PING_TIME);
}

/*
 * =========================================================
 * NOTE SHORTCUTS (DM): buttons on the map that open a note
 * =========================================================
 */

const BOOK_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h6a2 2 0 0 1 2 2v12a2 2 0 0 0-2-2H4zM20 5h-6a2 2 0 0 0-2 2v12a2 2 0 0 1 2-2h6z"/></svg>`;

/* markers: [{ id, x, y, title }] in map pixels */
export function renderNoteMarkers(markers) {
    noteMarkerLayer.replaceChildren(...markers.map(marker => {
        const button = element("div", "note-marker");
        const remove = element("button", "note-marker-remove", "×");

        button.dataset.id = marker.id;
        button.style.left = `${marker.x}px`;
        button.style.top = `${marker.y}px`;
        button.title = `Open "${marker.title}"`;
        button.innerHTML = BOOK_ICON;
        button.append(element("span", "note-marker-title", marker.title), remove);

        remove.title = "Remove this shortcut";
        remove.setAttribute("aria-label", `Remove the shortcut to ${marker.title}`);

        return button;
    }));
}

export function setNoteMarkersVisible(visible) {
    world.classList.toggle("show-notes", visible);
}

export function areNoteMarkersVisible() {
    return world.classList.contains("show-notes");
}

export function setDrawColor(color) {
    drawColor = color;
}

/* "pen" | "marker" | "wall" (see drawings.js) */
export function setDrawStyle(style) {
    drawStyle = style;
}

/*
 * =========================================================
 * THE BOARD
 * =========================================================
 */

/* DM: opens a board (still empty), with the view on bounds (see fitView). */
export function showBoard({ gridSize: size, bounds }) {
    clearMap();
    setGridSize(size);

    canEditEnemies = true;
    world.classList.add("dm");

    fitView(bounds);
}

export function setGridSize(size) {
    if (size > 0 && size !== gridSize) {
        gridSize = size;
        world.style.setProperty("--grid-size", `${gridSize}px`);
        renderGrid(true);
    }
}

/* Empties the board (leaving a room, or before the DM sends a fresh copy). */
export function clearMap() {
    cancelToolGesture();
    world.classList.remove("dm");

    renderDrawings([]);
    renderEnemies({});
    renderOthers({});
    renderAreas([]);
    renderNoteMarkers([]);
    pingLayer.replaceChildren();
    hideRuler();

    canEditEnemies = false;
}

/*
 * =========================================================
 * DRAWINGS
 * =========================================================
 */

const WALL_LINE_WIDTH = 3; // board pixels

/*
 * Each kind of line has its own layer. The marker's layer is see-through as a
 * whole, so lines on top of each other don't add up. Walls go over it, and pen
 * lines on top.
 */
const strokeLayers = Object.fromEntries(["marker", "wall", "pen"].map(name => {
    const layer = document.createElementNS(SVG, "g");

    layer.setAttribute("class", `strokes-${name}`);
    drawLayer.appendChild(layer);

    return [name, layer];
}));

/*
 * All walls of a colour are one <path>, with every line in it once. Drawn on top
 * of each other, the lines would get thicker wherever walls overlap. Pen lines
 * stop the hatching: it only shows on the side the wall was drawn on.
 */
const walls = new Set();        // { color, points, width, cuts, bunches, data (null: to be worked out) }
const wallPaths = new Map();    // color → <path>
const changedWalls = new Set(); // colors to draw again
const penLines = new Map();     // stroke id → stroke
let barriers = null;            // what's left of the pen lines, as a SegmentIndex (null: to be made again)

/*
 * What stops the hatching of a wall. If a pen line was erased together with part of
 * the wall, it still stops that wall there: erasing shouldn't make hatching come out.
 */
function barriersFor(wall) {
    if (!barriers) {
        barriers = new SegmentIndex();
        penLines.forEach(({ points, cuts }) => cutLine(points, cuts).forEach(piece => barriers.addLine(piece)));
    }

    const wallCuts = new Set(wall.cuts.map(cut => cut.id));
    const erased = new SegmentIndex();

    for (const { points, cuts = [] } of penLines.values()) {
        const others = cuts.filter(cut => !wallCuts.has(cut.id));

        if (others.length < cuts.length) {
            cutLine(points, others).forEach(piece => erased.addLine(piece));
        }
    }

    return [barriers, erased];
}

/* The hatching of a wall that's to be seen: bunches of lines. */
function bunchesOf(wall) {
    wall.bunches ??= eraseBunches(hatchBunches(wall.points, wall.width, barriersFor(wall)), wall.cuts)
        .filter(lines => lines.length > 0);

    return wall.bunches;
}

function drawWalls(color) {
    if (changedWalls.size === 0) {
        requestAnimationFrame(() => {
            for (const changed of changedWalls) {
                const lines = new Set();

                for (const wall of walls) {
                    if (wall.color === changed) {
                        wall.data ??= bunchesOf(wall).flat().map(lineData);
                        wall.data.forEach(line => lines.add(line));
                    }
                }

                wallPaths.get(changed).setAttribute("d", [...lines].join(""));
            }

            changedWalls.clear();
        });
    }

    changedWalls.add(color);
}

function boundsOf(points) {
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];

    for (const [x, y] of points) {
        bounds[0] = Math.min(bounds[0], x);
        bounds[1] = Math.min(bounds[1], y);
        bounds[2] = Math.max(bounds[2], x);
        bounds[3] = Math.max(bounds[3], y);
    }

    return bounds;
}

/* Is a line through these points close enough to a wall to stop its hatching? */
function isNearWall(points, wall) {
    const [left, top, right, bottom] = boundsOf(points);
    const [wallLeft, wallTop, wallRight, wallBottom] = boundsOf(wall.points);
    const reach = wall.width * 2;

    return left <= wallRight + reach && right >= wallLeft - reach && top <= wallBottom + reach && bottom >= wallTop - reach;
}

/*
 * A pen line came, went or was partly erased (cutId): the walls around it have to
 * be cut again. Not the ones erased at the same time: for those it's still there.
 */
function penLineChanged(points, cutId = null) {
    barriers = null;

    for (const wall of walls) {
        if (!wall.cuts.some(cut => cut.id === cutId) && isNearWall(points, wall)) {
            wall.bunches = null;
            wall.data = null;
            drawWalls(wall.color);
        }
    }
}

function createWall(color) {
    const wall = { color, points: [], width: 0, cuts: [], bunches: null, data: null };

    walls.add(wall);

    if (!wallPaths.has(color)) {
        const path = document.createElementNS(SVG, "path");

        path.setAttribute("stroke", color);
        path.setAttribute("stroke-width", WALL_LINE_WIDTH);
        strokeLayers.wall.appendChild(path);
        wallPaths.set(color, path);
    }

    return {
        wall,
        shape({ points, width, cuts = [] }) {
            Object.assign(wall, { points, width, cuts, bunches: null, data: null });
            drawWalls(color);
        },
        /* One more step of the eraser (which is in `cuts` already). */
        cut(cuts, { radius, line }) {
            wall.cuts = cuts;
            wall.bunches &&= eraseBunches(wall.bunches, [{ radius, lines: [line] }]);
            wall.data = null;
            drawWalls(color);
        },
        remove() {
            walls.delete(wall);
            drawWalls(color);
        }
    };
}

/* A marker line. What was erased is masked: that can be anywhere in its width. */
const maskLayer = document.createElementNS(SVG, "defs");
let maskCount = 0;

drawLayer.appendChild(maskLayer);

function createMarker(color) {
    const path = document.createElementNS(SVG, "path");
    let mask = null;

    path.setAttribute("fill", color);
    strokeLayers.marker.appendChild(path);

    const create = (parent, name, attributes) => {
        const node = document.createElementNS(SVG, name);

        for (const [attribute, value] of Object.entries(attributes)) {
            node.setAttribute(attribute, value);
        }

        return parent.appendChild(node);
    };

    return {
        shape({ points, width, cuts = [] }) {
            path.setAttribute("d", markerPath(points, width));

            if (cuts.length === 0) {
                return;
            }

            const [left, top, right, bottom] = boundsOf(points);
            const area = { x: left - width, y: top - width, width: right - left + width * 2, height: bottom - top + width * 2 };

            if (!mask) {
                const id = `marker-mask-${++maskCount}`;

                mask = create(maskLayer, "mask", { id, maskUnits: "userSpaceOnUse", ...area });
                path.setAttribute("mask", `url(#${id})`);
            }

            // White stays, black goes
            mask.replaceChildren();
            create(mask, "rect", { ...area, fill: "#fff" });

            for (const { radius, lines } of cuts) {
                create(mask, "path", {
                    d: lines.map(([ax, ay, bx, by]) => pathData(ax === bx && ay === by ? [[ax, ay]] : [[ax, ay], [bx, by]])).join(""),
                    fill: "none",
                    stroke: "#000",
                    "stroke-width": radius * 2
                });
            }
        },
        remove() {
            path.remove();
            mask?.remove();
        }
    };
}

/* Puts a stroke on the board. Returns its parts: its <path>, its marker line or its share of the walls. */
function createStroke(stroke) {
    const add = (layer, attributes) => {
        const path = document.createElementNS(SVG, "path");

        for (const [name, value] of Object.entries(attributes)) {
            path.setAttribute(name, value);
        }

        strokeLayers[layer].appendChild(path);

        return path;
    };

    const { color, width } = stroke;
    let paths;

    switch (readStyle(stroke.style)) {
        case "marker":
            paths = [createMarker(color)];
            break;

        case "wall":
            paths = [createWall(color)];
            break;

        default:
            paths = [add("pen", { stroke: color, "stroke-width": width })];
    }

    shapeStroke(paths, stroke);

    return paths;
}

/* Brings a stroke's parts in line with its points. */
function shapeStroke(paths, stroke) {
    if (readStyle(stroke.style) !== "pen") {
        paths.forEach(part => part.shape(stroke));

        return;
    }

    // The round ends of what's left stop where the eraser was
    const data = cutLine(stroke.points, stroke.cuts, stroke.width / 2).map(pathData).join("");

    paths.forEach(path => path.setAttribute("d", data));
}

/* Adds a line (or replaces it: players get their own lines back from the DM). */
export function addStroke(stroke) {
    removeStrokes([stroke.id]);
    strokes.set(stroke.id, { stroke, parts: createStroke(stroke) });

    if (readStyle(stroke.style) === "pen") {
        penLines.set(stroke.id, stroke);
        penLineChanged(stroke.points);
    }
}

export function removeStrokes(ids) {
    for (const id of ids) {
        strokes.get(id)?.parts.forEach(part => part.remove());
        strokes.delete(id);

        if (penLines.has(id)) {
            const { points } = penLines.get(id);

            penLines.delete(id);
            penLineChanged(points);
        }
    }
}

/* The eraser took a step over these lines, which have the cut in them already. */
export function cutStrokes(list, cut) {
    const changed = list.filter(({ id }) => strokes.has(id));

    for (const stroke of changed) {
        const shown = strokes.get(stroke.id);

        shown.stroke = stroke;

        if (readStyle(stroke.style) === "wall") {
            shown.parts.forEach(wall => wall.cut(stroke.cuts, cut));
        } else {
            shapeStroke(shown.parts, stroke);
        }
    }

    // After the walls: those need to know they were erased together with the pen line
    for (const stroke of changed) {
        if (penLines.has(stroke.id)) {
            penLines.set(stroke.id, stroke);
            penLineChanged(stroke.points, cut.id);
        }
    }
}

/* Which of these lines have been erased completely. */
export function goneStrokes(ids) {
    return ids.filter(id => {
        if (!strokes.has(id)) {
            return false;
        }

        const { stroke, parts } = strokes.get(id);

        switch (readStyle(stroke.style)) {
            case "marker":
                return isMarkerGone(stroke);

            case "wall":
                return parts.every(({ wall }) => bunchesOf(wall).length === 0);

            default:
                // One that still stops the hatching of a wall has to stay (see barriersFor)
                return cutLine(stroke.points, stroke.cuts, stroke.width / 2).length === 0 &&
                    ![...walls].some(wall => isNearWall(stroke.points, wall) && wall.cuts.some(cut => stroke.cuts?.some(other => other.id === cut.id)));
        }
    });
}

export function renderDrawings(list) {
    removeStrokes([...strokes.keys()]);

    for (const stroke of list) {
        addStroke(stroke);
    }
}

/*
 * =========================================================
 * GRID
 * =========================================================
 */

const GRID_PREFERENCE_KEY = "spellMap:showGrid";

// The part of the board that has grid lines now
let gridArea = null;

/*
 * The grid is drawn as lines that are always exactly one screen pixel wide,
 * whatever the zoom (a scaled-up pattern can end up between pixels and vanish).
 * The board has no edges, so there are lines for what's on screen and one screen
 * around it, drawn again when the view gets past that (or always, with `force`).
 */
function renderGrid(force = false) {
    const g = gridSize;
    const width = viewport.clientWidth / view.scale;
    const height = viewport.clientHeight / view.scale;
    const left = -view.x / view.scale;
    const top = -view.y / view.scale;

    const covered = gridArea && gridArea.scale === view.scale &&
        left >= gridArea.left && top >= gridArea.top &&
        left + width <= gridArea.right && top + height <= gridArea.bottom;

    if (covered && !force) {
        return;
    }

    gridArea = {
        scale: view.scale,
        left: Math.floor((left - width) / g) * g,
        top: Math.floor((top - height) / g) * g,
        right: Math.ceil((left + width * 2) / g) * g,
        bottom: Math.ceil((top + height * 2) / g) * g
    };

    let path = "";

    for (let x = gridArea.left; x <= gridArea.right; x += g) {
        path += `M${x} ${gridArea.top}V${gridArea.bottom}`;
    }

    for (let y = gridArea.top; y <= gridArea.bottom; y += g) {
        path += `M${gridArea.left} ${y}H${gridArea.right}`;
    }

    gridPath.setAttribute("d", path);
}

export function setGridVisible(visible) {
    world.classList.toggle("show-grid", visible);

    try {
        localStorage.setItem(GRID_PREFERENCE_KEY, visible ? "1" : "0");
    } catch {
        // Not remembered
    }
}

export function isGridVisible() {
    return world.classList.contains("show-grid");
}

function initialGridPreference() {
    try {
        return localStorage.getItem(GRID_PREFERENCE_KEY) !== "0";
    } catch {
        return true;
    }
}

/*
 * =========================================================
 * TOKENS (players and enemies)
 * =========================================================
 */

function colorFor(id) {
    let hash = 0;

    for (const character of id) {
        hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    }

    return TOKEN_COLORS[hash % TOKEN_COLORS.length];
}

function placeToken(token, x, y) {
    token.dataset.x = x;
    token.dataset.y = y;
    token.style.left = `${x}px`;
    token.style.top = `${y}px`;
}

function createToken(id, kind) {
    const token = element("div", `token ${kind}`);
    const icon = element("img");

    icon.src = kind === "enemy" ? enemyIcon : personIcon;
    icon.alt = "";
    icon.draggable = false;

    token.dataset.id = id;
    token.dataset.kind = kind;
    token.append(icon, element("span", "token-glyph", "!"), element("span", "token-name"));

    if (kind === "player") {
        token.style.setProperty("--token-color", colorFor(id));
    }

    tokenLayer.appendChild(token);

    return token;
}

function isBeingDragged(id) {
    return gesture?.kind === "token" && gesture.id === id;
}

/* Brings the tokens of one kind in line with `entries` ({ [id]: { x, y, name, ... } }). */
function syncTokens(kind, entries, update) {
    for (const [key, token] of tokens) {
        if (token.dataset.kind === kind && !entries[token.dataset.id]) {
            token.remove();
            tokens.delete(key);
        }
    }

    for (const [id, entry] of Object.entries(entries)) {
        const key = `${kind}:${id}`;
        const token = tokens.get(key) ?? createToken(id, kind);

        tokens.set(key, token);
        token.classList.toggle("active-turn", key === activeTokenKey);
        update(token, entry);

        // Don't yank a token out from under the pointer while it's being dragged here
        if (!isBeingDragged(id)) {
            placeToken(token, entry.x, entry.y);
        }
    }
}

export function renderTokens(players, myId) {
    const entries = Object.fromEntries(
        Object.entries(players).map(([id, player]) => [id, { ...player, ...player.token }])
    );

    syncTokens("player", entries, (token, player) => {
        token.querySelector(".token-name").textContent = player.name;
        token.title = player.name;
        token.classList.toggle("offline", !player.online);
        token.classList.toggle("mine", token.dataset.id === myId);
    });
}

/* Another player moved a token. */
export function moveToken(id, x, y) {
    const token = tokens.get(`player:${id}`);

    if (token && !isBeingDragged(id)) {
        placeToken(token, x, y);
    }
}

/* enemies: { [id]: { x, y, number, name, size } }. The DM also gets a × to remove each one. */
export function renderEnemies(enemies) {
    syncTokens("enemy", enemies, (token, enemy) => {
        const name = enemy.name || `Enemy ${enemy.number}`;

        token.querySelector(".token-name").textContent = name;
        token.title = name;
        token.dataset.size = readSize(enemy.size);
        token.style.setProperty("--squares", SIZES[token.dataset.size]);

        if (canEditEnemies) {
            const remove = token.querySelector(".token-remove") ?? token.appendChild(element("button", "token-remove", "×"));

            remove.title = `Remove ${name}`;
            remove.setAttribute("aria-label", remove.title);
        }
    });
}

/*
 * Allies and events: { [id]: { name, type: "ally" | "event", token: { x, y } | null, hidden } }.
 * Only the ones with a token show up. The DM also gets a × on each to take the token off the map.
 */
export function renderOthers(others) {
    const placed = Object.fromEntries(
        Object.entries(others)
            .filter(([, other]) => other.token)
            .map(([id, other]) => [id, { ...other, ...other.token }])
    );

    syncTokens("other", placed, (token, other) => {
        token.querySelector(".token-name").textContent = other.name;
        token.title = other.name;
        token.dataset.type = other.type;
        token.classList.toggle("secret", Boolean(other.hidden));

        if (canEditEnemies) {
            const remove = token.querySelector(".token-remove") ?? token.appendChild(element("button", "token-remove", "×"));

            remove.title = `Take ${other.name} off the map`;
            remove.setAttribute("aria-label", remove.title);
        }
    });
}

/* DM: highlights the token whose turn it is (key like "enemy:<id>"), or none. */
export function setActiveToken(key) {
    activeTokenKey = key;

    for (const [tokenKey, token] of tokens) {
        token.classList.toggle("active-turn", tokenKey === key);
    }
}

export function tokenColor(id) {
    return colorFor(id);
}

/*
 * =========================================================
 * SETUP
 * =========================================================
 */

export function initMapView(handlers) {
    callbacks = { ...callbacks, ...handlers };

    world.style.setProperty("--grid-size", `${gridSize}px`);
    world.classList.toggle("show-grid", initialGridPreference());

    clearMap();
    applyView();

    new ResizeObserver(() => {
        if (waitingToFit) {
            fitView(waitingToFit);
        } else {
            renderGrid();
        }
    }).observe(viewport);
}
