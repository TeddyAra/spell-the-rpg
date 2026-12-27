import { distanceToSegment } from "./drawings.js";

/*
 * Walls: hatching like on hand-drawn dungeon maps, small bunches of parallel lines
 * at all angles. The board is divided into irregular patches, each with its own
 * bunch, and a wall shows the patches along its line. A patch always looks the
 * same (its place decides everything), for everyone, so walls that meet blend together.
 */

const PATCH = 42;       // board pixels: the usual size of a patch
const LINE_SPACING = 8;
const LINE_GAP = 0.5;     // between the end of a line and the edge of its patch
const MIN_LENGTH = 5;
const MIN_PART = 1.5;   // of a line that's cut off at a barrier
const MIN_REACH = 32;   // with less, a wall would have holes in it

const patches = new Map(); // "column,row" → its lines, [[x, y], [x, y]]

/* A number from 0 to 1 that looks random, but is always the same for a patch and `salt`. */
function random(column, row, salt) {
    let hash = Math.imul(column, 374761393) ^ Math.imul(row, 668265263) ^ Math.imul(salt, 1274126177);

    hash = Math.imul(hash ^ (hash >>> 15), 2246822519);
    hash = Math.imul(hash ^ (hash >>> 13), 3266489917);

    return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

const centerOf = (column, row) => [
    (column + 0.12 + random(column, row, 1) * 0.76) * PATCH,
    (row + 0.12 + random(column, row, 2) * 0.76) * PATCH
];

/* The lines of one patch: everything closer to its center than to any other. */
function drawPatch(column, row) {
    const [x, y] = centerOf(column, row);
    const borders = [];

    for (let i = -2; i <= 2; i++) {
        for (let j = -2; j <= 2; j++) {
            if (i || j) {
                const [otherX, otherY] = centerOf(column + i, row + j);
                const distance = Math.hypot(otherX - x, otherY - y);

                borders.push({ x: (otherX - x) / distance, y: (otherY - y) / distance, distance: distance / 2 - LINE_GAP });
            }
        }
    }

    // Patches next to each other always get clearly different angles
    const turn = (((column + row * 2) % 5) + 5) % 5;
    const angle = (turn * 36 + (random(column, row, 3) - 0.5) * 30) * Math.PI / 180;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const shift = random(column, row, 4) * LINE_SPACING;
    const lines = [];

    for (let index = -6; index <= 6; index++) {
        const offset = index * LINE_SPACING + shift + (random(column, row, 20 + index) - 0.5) * 2;
        let from = -PATCH * 2;
        let to = PATCH * 2;

        // Cut the line off at every border
        for (const border of borders) {
            const start = -dy * offset * border.x + dx * offset * border.y;
            const slope = dx * border.x + dy * border.y;
            const room = border.distance - start;

            if (Math.abs(slope) < 1e-6) {
                if (room < 0) {
                    to = from;
                }
            } else if (slope > 0) {
                to = Math.min(to, room / slope);
            } else {
                from = Math.max(from, room / slope);
            }
        }

        // Not all exactly as long, like a hand would
        from += random(column, row, 40 + index) * 3;
        to -= random(column, row, 60 + index) * 3;

        if (to - from >= MIN_LENGTH) {
            const point = along => [x - dy * offset + dx * along, y + dx * offset + dy * along];

            lines.push([point(from), point(to)]);
        }
    }

    return lines;
}

const INDEX_CELL = 64; // board pixels

/* Line segments ([[ax, ay], [bx, by]]) that can be looked up by place. */
export class SegmentIndex {
    cells = new Map();

    /* The segments of a line through these points. */
    addLine(points) {
        for (let i = Math.min(1, points.length - 1); i < points.length; i++) {
            const segment = [points[Math.max(0, i - 1)], points[i]];
            const [[ax, ay], [bx, by]] = segment;
            const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / INDEX_CELL));

            // In pieces, so a long diagonal line doesn't fill its whole rectangle
            for (let step = 0; step < steps; step++) {
                const x = [step, step + 1].map(part => ax + (bx - ax) * part / steps);
                const y = [step, step + 1].map(part => ay + (by - ay) * part / steps);

                for (const key of this.keys(Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y))) {
                    this.cells.has(key) ? this.cells.get(key).add(segment) : this.cells.set(key, new Set([segment]));
                }
            }
        }
    }

    * keys(left, top, right, bottom) {
        const cell = value => Math.floor(value / INDEX_CELL);

        for (let column = cell(left); column <= cell(right); column++) {
            for (let row = cell(top); row <= cell(bottom); row++) {
                yield `${column},${row}`;
            }
        }
    }

    /* Every segment within `distance` of a point (and maybe a few just outside it). */
    near(x, y, distance) {
        const found = new Set();

        for (const key of this.keys(x - distance, y - distance, x + distance, y + distance)) {
            this.cells.get(key)?.forEach(segment => found.add(segment));
        }

        return [...found];
    }
}

/* How far along a → b (0 to 1) it crosses c → d, or null if it doesn't. */
function crossing([ax, ay], [bx, by], [[cx, cy], [dx, dy]]) {
    const cross = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);

    if (Math.abs(cross) < 1e-9) {
        return null;
    }

    const along = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / cross;
    const other = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / cross;

    // A hair of slack, so nothing slips through where two segments meet
    return along >= 0 && along <= 1 && other >= -1e-6 && other <= 1 + 1e-6 ? along : null;
}

/* The point of these segments that's closest to (x, y). */
function closestPoint([x, y], segments) {
    let closest = null;
    let shortest = Infinity;

    for (const [[ax, ay], [bx, by]] of segments) {
        const lengthSquared = (bx - ax) ** 2 + (by - ay) ** 2;
        const t = lengthSquared ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / lengthSquared)) : 0;
        const point = [ax + t * (bx - ax), ay + t * (by - ay)];
        const distance = Math.hypot(x - point[0], y - point[1]);

        if (distance < shortest) {
            shortest = distance;
            closest = point;
        }
    }

    return closest;
}

/* SVG path data for one line of a wall. */
export const lineData = ([[ax, ay], [bx, by]]) => `M${ax.toFixed(1)} ${ay.toFixed(1)}L${bx.toFixed(1)} ${by.toFixed(1)}`;

/* The parts of one hatching line on the same side of every barrier as the wall. */
function cutLine([from, to], barriers, wall) {
    const cuts = barriers.map(barrier => crossing(from, to, barrier)).filter(cut => cut !== null);
    const ends = [0, ...cuts.sort((a, b) => a - b), 1];
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const at = part => [from[0] + (to[0] - from[0]) * part, from[1] + (to[1] - from[1]) * part];
    const parts = [];

    for (let i = 1; i < ends.length; i++) {
        if ((ends[i] - ends[i - 1]) * length < MIN_PART) {
            continue;
        }

        const middle = at((ends[i - 1] + ends[i]) / 2);
        const source = closestPoint(middle, wall);

        if (!barriers.some(barrier => crossing(middle, source, barrier) !== null)) {
            parts.push([at(ends[i - 1]), at(ends[i])]);
        }
    }

    return parts;
}

/*
 * The bunches of a wall along these points, each a list of lines ([[x, y], [x, y]]).
 * Hatching doesn't
 * get past barriers (SegmentIndexes): it stays on the side the wall was drawn on.
 */
export function hatchBunches(points, width, barriers) {
    const reach = Math.max(MIN_REACH, width / 2);
    const around = reach + PATCH;
    const cell = value => Math.floor(value / PATCH);
    const wall = new SegmentIndex();
    const found = new Set();
    const bunches = [];

    wall.addLine(points);

    const addPatch = (column, row) => {
        const key = `${column},${row}`;

        if (!patches.has(key)) {
            patches.set(key, drawPatch(column, row));
        }

        const center = centerOf(column, row);
        const near = barriers.flatMap(index => index.near(...center, around + PATCH));

        if (near.length === 0) {
            bunches.push(patches.get(key));
        } else {
            const source = wall.near(...center, around + PATCH);

            bunches.push(patches.get(key).flatMap(line => cutLine(line, near, source)));
        }
    };

    for (let i = 0; i < points.length; i++) {
        const a = points[Math.max(0, i - 1)];
        const b = points[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / PATCH));

        // Step by step, so a long diagonal line doesn't look at its whole rectangle
        for (let step = 0; step <= steps; step++) {
            const x = a[0] + (b[0] - a[0]) * step / steps;
            const y = a[1] + (b[1] - a[1]) * step / steps;

            for (let column = cell(x - around); column <= cell(x + around); column++) {
                for (let row = cell(y - around); row <= cell(y + around); row++) {
                    const key = `${column},${row}`;

                    if (!found.has(key) && distanceToSegment(...centerOf(column, row), a, b) <= reach) {
                        found.add(key);
                        addPatch(column, row);
                    }
                }
            }
        }
    }

    return bunches;
}
