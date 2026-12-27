import { distanceToSegment } from "./drawings.js";

/*
 * Rubbing out parts of drawings. A line keeps all its points, and remembers where
 * the eraser went over it:
 *   stroke.cuts: [{ id, radius, lines: [[ax, ay, bx, by], ...] }], one for each time
 *   someone dragged the eraser (id: which time). Each line is the path of a round
 *   eraser from a to b, in board pixels.
 *
 * While erasing, one step of the eraser is a cut: { id, radius, line }.
 */

const MAX_RADIUS = 300;
const WALL_OVERHANG = 50;  // how far hatching can stick out of its wall (board pixels)
const SAMPLE_SPACING = 6;  // leftovers of a marker line smaller than this don't count

/* A cut a player sent, checked. null if it isn't a proper one. */
export function readCut(data) {
    const { id, radius, line } = data ?? {};

    const valid = typeof id === "string" && id.length > 0 && id.length <= 40 &&
        radius > 0 && radius <= MAX_RADIUS &&
        Array.isArray(line) && line.length === 4 && line.every(Number.isFinite);

    return valid ? { id, radius, line } : null;
}

/* The stroke with one more cut in it (a copy: undo keeps the old one). The same stroke if it was in there. */
export function withCut(stroke, { id, radius, line }) {
    const cuts = stroke.cuts ?? [];
    const known = cuts.find(cut => cut.id === id);

    if (!known) {
        return { ...stroke, cuts: [...cuts, { id, radius, lines: [line] }] };
    }

    if (known.lines.some(other => other.every((value, index) => value === line[index]))) {
        return stroke;
    }

    return { ...stroke, cuts: cuts.map(cut => cut === known ? { ...cut, lines: [...cut.lines, line] } : cut) };
}

/* Which part of a → b (from 0 to 1) the eraser covers on its way along `line`, or null. */
function coveredPart([ax, ay], [bx, by], [cx, cy, dx, dy], radius) {
    if (Math.max(ax, bx) < Math.min(cx, dx) - radius || Math.min(ax, bx) > Math.max(cx, dx) + radius ||
        Math.max(ay, by) < Math.min(cy, dy) - radius || Math.min(ay, by) > Math.max(cy, dy) + radius) {
        return null;
    }

    const x = bx - ax;
    const y = by - ay;
    const lengthSquared = x * x + y * y;

    if (lengthSquared === 0) {
        return distanceToSegment(ax, ay, [cx, cy], [dx, dy]) <= radius ? [0, 1] : null;
    }

    let from = Infinity;
    let to = -Infinity;

    const add = (start, end) => {
        if (start <= end) {
            from = Math.min(from, start);
            to = Math.max(to, end);
        }
    };

    // The round ends
    for (const [centerX, centerY] of [[cx, cy], [dx, dy]]) {
        const middle = ((centerX - ax) * x + (centerY - ay) * y) / lengthSquared;
        const distanceSquared = (ax + middle * x - centerX) ** 2 + (ay + middle * y - centerY) ** 2;

        if (distanceSquared <= radius * radius) {
            const half = Math.sqrt((radius * radius - distanceSquared) / lengthSquared);

            add(middle - half, middle + half);
        }
    }

    // The rectangle in between
    const length = Math.hypot(dx - cx, dy - cy);

    if (length > 0) {
        const alongX = (dx - cx) / length;
        const alongY = (dy - cy) / length;
        let start = -Infinity;
        let end = Infinity;

        // Where a value that starts at `first` and changes by `change` is between low and high
        const clip = (first, change, low, high) => {
            if (Math.abs(change) < 1e-9) {
                if (first < low || first > high) {
                    end = -Infinity;
                }

                return;
            }

            const times = [(low - first) / change, (high - first) / change];

            start = Math.max(start, Math.min(...times));
            end = Math.min(end, Math.max(...times));
        };

        clip((ax - cx) * alongX + (ay - cy) * alongY, x * alongX + y * alongY, 0, length);
        clip((ay - cy) * alongX - (ax - cx) * alongY, y * alongX - x * alongY, -radius, radius);
        add(start, end);
    }

    return from <= 1 && to >= 0 && from <= to ? [Math.max(0, from), Math.min(1, to)] : null;
}

/* What's left of a → b: [[from, to], ...], each from 0 to 1. `margin` makes the eraser that much bigger. */
function remainingParts(a, b, cuts, margin) {
    const covered = [];

    for (const { radius, lines } of cuts) {
        for (const line of lines) {
            const part = coveredPart(a, b, line, radius + margin);

            if (part) {
                covered.push(part);
            }
        }
    }

    const parts = [];
    let from = 0;

    for (const [start, end] of covered.sort((first, second) => first[0] - second[0])) {
        if (start > from) {
            parts.push([from, start]);
        }

        from = Math.max(from, end);
    }

    if (from < 1) {
        parts.push([from, 1]);
    }

    return parts;
}

const pointAt = ([ax, ay], [bx, by], part) => [ax + (bx - ax) * part, ay + (by - ay) * part];

/* What's left of a line: a list of lines, each a list of points. */
export function cutLine(points, cuts = [], margin = 0) {
    if (cuts.length === 0) {
        return [points];
    }

    if (points.length === 1) {
        return remainingParts(points[0], points[0], cuts, margin).length ? [points] : [];
    }

    const pieces = [];
    let open = null; // the piece that goes on at the next point

    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        let next = null;

        for (const [from, to] of remainingParts(a, b, cuts, margin)) {
            let piece = open;

            if (from > 0 || !piece) {
                piece = [pointAt(a, b, from)];
                pieces.push(piece);
            }

            piece.push(pointAt(a, b, to));
            next = to === 1 ? piece : null;
        }

        open = next;
    }

    return pieces;
}

/* What's left of loose lines ([from, to] each), without crumbs shorter than minLength. */
export function cutSegments(segments, cuts = [], minLength = 0) {
    return cuts.length === 0 ? segments : segments.flatMap(segment => {
        const [a, b] = segment;
        const parts = remainingParts(a, b, cuts, 0);

        if (parts.length === 1 && parts[0][0] === 0 && parts[0][1] === 1) {
            return [segment];
        }

        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);

        return parts.filter(([from, to]) => (to - from) * length >= minLength)
            .map(([from, to]) => [pointAt(a, b, from), pointAt(a, b, to)]);
    });
}

/* Is there nothing left to see of a marker line? */
export function isMarkerGone({ points, width, cuts = [] }) {
    const isCovered = (x, y) => cuts.some(({ radius, lines }) =>
        lines.some(([ax, ay, bx, by]) => distanceToSegment(x, y, [ax, ay], [bx, by]) <= radius));

    const count = Math.ceil(width / SAMPLE_SPACING);
    const offsets = Array.from({ length: count }, (_, index) => ((index + 0.5) / count - 0.5) * width);

    // The square tip, at small steps along the line
    return points.every((b, index) => {
        const a = points[Math.max(0, index - 1)];
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / SAMPLE_SPACING));

        for (let step = 0; step <= steps; step++) {
            const [x, y] = pointAt(a, b, step / steps);

            if (!offsets.every(right => offsets.every(down => isCovered(x + right, y + down)))) {
                return false;
            }
        }

        return true;
    });
}

/* The shortest distance between a → b and c → d. */
function distanceBetween(a, b, c, d) {
    const side = (from, to, point) => Math.sign((to[0] - from[0]) * (point[1] - from[1]) - (to[1] - from[1]) * (point[0] - from[0]));

    if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) {
        return 0;
    }

    return Math.min(
        distanceToSegment(...a, c, d), distanceToSegment(...b, c, d),
        distanceToSegment(...c, a, b), distanceToSegment(...d, a, b)
    );
}

/* Does this step of the eraser touch the stroke? */
export function strokeTouches({ style, width, points, cuts }, { radius, line }) {
    const from = line.slice(0, 2);
    const to = line.slice(2);
    let reach = radius + width / 2;
    let pieces = [points];

    if (style === "marker") {
        reach = radius + width * Math.SQRT1_2; // up to the corners of the square tip
    } else if (style === "wall") {
        reach += WALL_OVERHANG;
    } else {
        pieces = cutLine(points, cuts, width / 2);
    }

    return pieces.some(piece => piece.some((point, index) =>
        distanceBetween(piece[Math.max(0, index - 1)], point, from, to) <= reach));
}
