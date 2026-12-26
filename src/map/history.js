/*
 * The DM's undo / redo: snapshots of the scene taken just before each change.
 *
 *   capture()          returns a snapshot of how things are now
 *   restore(snapshot)  puts things back the way a snapshot has them
 *   onChange()         after anything changed (e.g. to enable the buttons)
 */

const LIMIT = 60;

export class History {
    constructor({ capture, restore, onChange = () => {} }) {
        this.capture = capture;
        this.restore = restore;
        this.onChange = onChange;

        this.undoStack = [];
        this.redoStack = [];
    }

    get canUndo() {
        return this.undoStack.length > 0;
    }

    get canRedo() {
        return this.redoStack.length > 0;
    }

    /* Call before a change. Pass a snapshot taken earlier, e.g. when a drag started. */
    checkpoint(snapshot = this.capture()) {
        this.undoStack.push(snapshot);

        if (this.undoStack.length > LIMIT) {
            this.undoStack.shift();
        }

        this.redoStack = [];
        this.onChange();
    }

    /* Changes every snapshot, for things undo shouldn't touch (what players draw). */
    patch(change) {
        this.undoStack = this.undoStack.map(change);
        this.redoStack = this.redoStack.map(change);
    }

    undo() {
        this.step(this.undoStack, this.redoStack);
    }

    redo() {
        this.step(this.redoStack, this.undoStack);
    }

    step(from, to) {
        if (!from.length) {
            return;
        }

        to.push(this.capture());
        this.restore(from.pop());
        this.onChange();
    }

    clear() {
        this.undoStack = [];
        this.redoStack = [];
        this.onChange();
    }
}
