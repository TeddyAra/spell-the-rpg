/*
 * Drawings on the board: freehand strokes in board pixels, by anyone in the room.
 * stroke: { id, style, color, width, points: [[x, y], ...], owner }
 *   style  a key of DRAW_STYLES (older saves have none: those are the pen's)
 *   owner  "dm" or a player's id (older saves have none: those are the DM's).
 *          Players can only erase their own; the DM can erase everything.
 */

export const DRAW_COLORS = [
    "#ffffff", "#9aa0ae", "#a9744f", "#e5484d", "#f58a3c", "#f5c542",
    "#4fbf73", "#2fc7b5", "#34baeb", "#9d7cff", "#f27cc4"
];

/* What there is to draw with, and how wide its lines are in board pixels (a square is 128), at any zoom. */
export const DRAW_STYLES = {
    pen: { name: "Pen", width: 10 },
    marker: { name: "Marker", width: 64 }, // see-through, with a square tip
    wall: { name: "Wall", width: 40 }      // two edges with a crisscross pattern in between
};

export const readStyle = style => Object.hasOwn(DRAW_STYLES, style) ? style : "pen";

const MAX_WIDTH = 200;
const MAX_POINTS = 20000;

/* A stroke a player sent, checked and marked as theirs. null if it isn't a proper stroke. */
export function readStroke(data, owner) {
    const { id, color, width, points } = data ?? {};

    const valid = typeof id === "string" && id.length > 0 && id.length <= 40 &&
        DRAW_COLORS.includes(color) &&
        width > 0 && width <= MAX_WIDTH &&
        Array.isArray(points) && points.length > 0 && points.length <= MAX_POINTS &&
        points.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));

    return valid ? { id, style: readStyle(data.style), color, width, points, owner } : null;
}

/*
 * Leaves out points that hardly change the line (Ramer–Douglas–Peucker): no point
 * ends up further than `tolerance` from it. Keeps rooms full of drawings small.
 */
export function simplify(points, tolerance) {
    if (points.length < 3) {
        return points;
    }

    const keep = new Set([0, points.length - 1]);
    const ranges = [[0, points.length - 1]];

    while (ranges.length) {
        const [first, last] = ranges.pop();
        let furthest = 0;
        let index = -1;

        for (let i = first + 1; i < last; i++) {
            const distance = distanceToSegment(points[i][0], points[i][1], points[first], points[last]);

            if (distance > furthest) {
                furthest = distance;
                index = i;
            }
        }

        if (furthest > tolerance) {
            keep.add(index);
            ranges.push([first, index], [index, last]);
        }
    }

    return points.filter((_, index) => keep.has(index));
}

/* SVG path data for a stroke. A single point becomes a dot (thanks to round line caps). */
export function pathData(points) {
    if (points.length === 1) {
        const [x, y] = points[0];

        return `M${x} ${y}l0.01 0`;
    }

    return points.map(([x, y], index) => `${index ? "L" : "M"}${x} ${y}`).join("");
}

/*
 * SVG path data for the shape a square tip leaves behind (to be filled in): for
 * each piece of the line, the square at both ends and everything in between.
 */
export function markerPath(points, width) {
    const half = width / 2;
    const pieces = points.length === 1 ? [[points[0], points[0]]] : points.slice(1).map((point, index) => [points[index], point]);

    return pieces.map(([[ax, ay], [bx, by]]) => {
        const x = bx < ax ? -half : half;
        const y = by < ay ? -half : half;
        const corners = [[ax - x, ay - y], [ax + x, ay - y], [bx + x, by - y], [bx + x, by + y], [bx - x, by + y], [ax - x, ay + y]];

        // All in the same direction, or overlapping pieces would cancel each other out
        if (x * y < 0) {
            corners.reverse();
        }

        return `M${corners.map(corner => corner.join(" ")).join("L")}Z`;
    }).join("");
}

function distanceToSegment(px, py, [ax, ay], [bx, by]) {
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared)) : 0;

    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/* Does the eraser (a circle at x, y) touch the stroke? */
export function strokeTouches(stroke, x, y, radius) {
    const reach = radius + stroke.width / 2;
    const points = stroke.points;

    if (points.length === 1) {
        return Math.hypot(x - points[0][0], y - points[0][1]) <= reach;
    }

    for (let i = 1; i < points.length; i++) {
        if (distanceToSegment(x, y, points[i - 1], points[i]) <= reach) {
            return true;
        }
    }

    return false;
}
