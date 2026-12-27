/* Creature sizes, and how many squares wide each one is on the board. */

export const SIZES = { tiny: 0.5, small: 1, medium: 1, large: 2, huge: 3, gargantuan: 4 };

export const DEFAULT_SIZE = "medium";

/* From storage, a file or another browser: a size we know, or medium. */
export const readSize = size => Object.hasOwn(SIZES, size) ? size : DEFAULT_SIZE;

/* The squares a creature takes up in each direction (a tiny one still stands in one). */
export const squaresOf = size => Math.max(1, SIZES[readSize(size)]);
