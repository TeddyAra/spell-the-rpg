/*
 * Area templates: spell areas the DM puts on the map (everyone sees them), like in D&D 5e.
 *
 * area: { id, shape, x, y, size, angle, width, color, owner }
 *   x, y   where it starts, in map pixels (on a square's corner or middle)
 *   size   in squares (1 square = 5 ft): a circle's radius, a cone's or line's
 *          length, a square's side
 *   angle  which way it points, in radians (cones and lines; squares grow that way)
 *   width  how thick its outline is, in board pixels: the same as a line drawn at that zoom
 *   owner  "dm" (older saves may have areas a player placed)
 */

export const AREA_SHAPES = ["circle", "cone", "line", "square"];

export const MAX_AREA_SIZE = 60;

const FEET_PER_SQUARE = 5;

/* The area a drag from `start` to `end` (map pixels) makes. start is already snapped. */
export function areaFromDrag(shape, start, end, gridSize) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;

    const squares = shape === "square"
        ? Math.max(Math.abs(dx), Math.abs(dy)) / gridSize
        : Math.hypot(dx, dy) / gridSize;

    return {
        shape,
        x: start.x,
        y: start.y,
        size: Math.min(MAX_AREA_SIZE, Math.max(1, Math.round(squares))),
        angle: dx || dy ? Math.atan2(dy, dx) : 0
    };
}

export function areaLabel(area) {
    const feet = area.size * FEET_PER_SQUARE;

    return area.shape === "circle" ? `${feet} ft radius` : `${feet} ft`;
}

const point = (x, y) => `${x.toFixed(1)} ${y.toFixed(1)}`;

/* The SVG path of an area. */
export function areaPath(area, gridSize) {
    const length = area.size * gridSize;
    const { x, y } = area;

    // Along the area, and across it
    const ux = Math.cos(area.angle);
    const uy = Math.sin(area.angle);
    const nx = -uy;
    const ny = ux;

    switch (area.shape) {
        case "circle":
            return `M${point(x - length, y)}a${length} ${length} 0 1 0 ${length * 2} 0a${length} ${length} 0 1 0 ${-length * 2} 0z`;

        // As wide at its end as it is long
        case "cone": {
            const endX = x + ux * length;
            const endY = y + uy * length;

            return `M${point(x, y)}L${point(endX + nx * length / 2, endY + ny * length / 2)}L${point(endX - nx * length / 2, endY - ny * length / 2)}z`;
        }

        // One square wide
        case "line": {
            const half = gridSize / 2;
            const endX = x + ux * length;
            const endY = y + uy * length;

            return `M${point(x + nx * half, y + ny * half)}L${point(endX + nx * half, endY + ny * half)}` +
                `L${point(endX - nx * half, endY - ny * half)}L${point(x - nx * half, y - ny * half)}z`;
        }

        // A corner where it starts, growing towards where it was dragged
        case "square": {
            const left = ux < -1e-9 ? x - length : x;
            const top = uy < -1e-9 ? y - length : y;

            return `M${point(left, top)}h${length}v${length}h${-length}z`;
        }
    }

    return "";
}
