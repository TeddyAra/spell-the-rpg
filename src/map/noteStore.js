/*
 * The DM's notes library (see noteFormat.js), kept in this browser (IndexedDB) so
 * its files only have to be picked once. It's never part of the public site.
 *
 * (The database and store are named after the map files they used to hold too.)
 */

const DB_NAME = "spell-the-rpg";
const STORE = "maps";
const NOTES_KEY = "notes";

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);

        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function withStore(mode, action) {
    const db = await openDatabase();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = action(transaction.objectStore(STORE));

        transaction.oncomplete = () => {
            db.close();
            resolve(request.result);
        };
        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };
    });
}

async function read(key) {
    try {
        return (await withStore("readonly", store => store.get(key))) ?? null;
    } catch {
        return null;
    }
}

async function write(key, value) {
    try {
        await withStore("readwrite", store => store.put(value, key));
    } catch {
        // Not remembered
    }
}

/* [{ title, text }] */
export async function loadStoredNotes() {
    return (await read(NOTES_KEY)) ?? [];
}

export async function storeNotes(notes) {
    // If this fails, the DM will have to load the notes again next time
    await write(NOTES_KEY, notes);
}
