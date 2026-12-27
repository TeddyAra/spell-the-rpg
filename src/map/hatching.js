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
const MIN_REACH = 32;   // with less, a wall would have holes in it

const patches = new Map(); // "column,row" → SVG path data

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
    let data = "";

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
            const point = along => `${(x - dy * offset + dx * along).toFixed(1)} ${(y + dx * offset + dy * along).toFixed(1)}`;

            data += `M${point(from)}L${point(to)}`;
        }
    }

    return data;
}

/* The patches of a wall along these points, each as SVG path data. */
export function hatchPatches(points, width) {
    const reach = Math.max(MIN_REACH, width / 2);
    const found = new Set();
    const cell = value => Math.floor(value / PATCH);

    for (let i = 0; i < points.length; i++) {
        const a = points[Math.max(0, i - 1)];
        const b = points[i];
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const steps = Math.max(1, Math.ceil(length / PATCH));

        // Step by step, so a long diagonal line doesn't look at its whole rectangle
        for (let step = 0; step <= steps; step++) {
            const x = a[0] + (b[0] - a[0]) * step / steps;
            const y = a[1] + (b[1] - a[1]) * step / steps;
            const around = reach + PATCH;

            for (let column = cell(x - around); column <= cell(x + around); column++) {
                for (let row = cell(y - around); row <= cell(y + around); row++) {
                    const key = `${column},${row}`;

                    if (!found.has(key) && distanceToSegment(...centerOf(column, row), a, b) <= reach) {
                        found.add(key);

                        if (!patches.has(key)) {
                            patches.set(key, drawPatch(column, row));
                        }
                    }
                }
            }
        }
    }

    return [...found].map(key => patches.get(key));
}
