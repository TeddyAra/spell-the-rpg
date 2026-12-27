import Peer from "peerjs";

/*
 * Peer-to-peer game rooms.
 *
 * The DM hosts: their browser keeps the shared game and relays every change.
 * Players connect straight to the DM's browser (WebRTC). The PeerJS cloud
 * server is only used to find each other; no game data goes through it.
 * The DM isn't a player and has no token.
 *
 * Shared game (the DM's copy):
 *   { players: { [playerId]: { name, summary, token: { x, y }, online } },
 *     mapName (the board being shown), coordinates,
 *     ...the scene on that board:
 *     gridSize,
 *     enemies: { [id]: { x, y, number, name, size, hp, maxHp, template? } },
 *     others: { [id]: { name, type: "ally" | "event", hp, maxHp, token: { x, y } | null, hidden } },
 *     drawings: [{ id, color, width, points, owner }] (see drawings.js), areas: [area] (see areas.js),
 *     turnOrder: ["player:<id>" | "enemy:<id>" | "other:<id>", ...], initiative: { [key]: number },
 *     currentTurn: key | null, round (the DM's secret),
 *     noteMarkers: [{ id, x, y, title }] (the DM's shortcuts to notes; never sent to players),
 *     scenes: { [board name]: the same for the room's other boards, plus tokens: { [playerId]: { x, y } } } }
 *
 * Only the DM gets the full character summaries. Players are sent names,
 * health and token positions only (see publicPlayer), so the rest can't be
 * dug out of their browser either.
 *
 * Messages
 *   player → DM:  hello { id, name, summary }, summary { summary }, move { id, x, y },
 *                 ping { x, y }, stroke { stroke }, erase { ids },
 *                 cut { ids, cut } (part of those lines was erased, see erasing.js; only their own)
 *   DM → player:  game { game }  (also when the DM switches to another board)
 *                 player { id, player }, move { id, x, y },
 *                 enemies { enemies }   without their health
 *                 others { others }     allies and events the DM hasn't hidden
 *                 order { order, initiative }   the initiative list (visible entries only)
 *                 areas { areas }       the DM's area templates
 *                 ping { x, y, color, name }
 *                 drawings { drawings }, stroke { stroke }, erase { ids }, cut { ids, cut }
 *                                       from the DM or any player
 */

// Namespaces our room ids on the shared PeerJS server
const PEER_PREFIX = "spell-the-rpg-room-";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 5;

const RETRY_DELAY = 3000;
const SAVE_DELAY = 300; // ms: changes in quick succession (dragging a token) are saved once

export function newRoomCode() {
    let code = "";

    for (let i = 0; i < CODE_LENGTH; i++) {
        code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }

    return code;
}

export function normalizeRoomCode(text) {
    return text.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/* What players get to see of another player. */
function publicPlayer(player) {
    const summary = player.summary;

    return {
        name: player.name,
        online: player.online,
        token: player.token,
        summary: summary ? { hp: summary.hp, maxHp: summary.maxHp, tempHp: summary.tempHp } : null
    };
}

function publicGame(game) {
    return {
        gridSize: game.gridSize,
        players: Object.fromEntries(
            Object.entries(game.players).map(([id, player]) => [id, publicPlayer(player)])
        )
    };
}

function savedGameKey(code) {
    return `spellMap:game:${code}`;
}

/* The host remembers the game (token positions) so re-hosting the same code restores it. */
export function loadSavedGame(code) {
    try {
        const game = JSON.parse(localStorage.getItem(savedGameKey(code)));

        return game?.players ? game : null;
    } catch {
        return null;
    }
}

/* Returns whether it worked. If storage is full or blocked the game still works, it just won't be restored. */
function saveGame(code, game) {
    try {
        localStorage.setItem(savedGameKey(code), JSON.stringify(game));

        return true;
    } catch {
        return false;
    }
}

export class Room {
    /*
     * me:      { id, name, summary }
     * spawn:   () => { x, y } for a new player's token
     * events:  { status(text, kind), game(game), move(id, x, y),
     *            playerJoined(connection)  DM: send them the board
     *            saveFailed()              DM: the browser didn't store the game
     *            boardReset()              player: forget the board (a fresh copy follows)
     *            dmMessage(message)        player: enemies / others / order / areas / drawings /
     *                                      stroke / erase / cut / ping from the DM
     *            playerMessage(connection, message)   DM: a ping / stroke / erase / cut from a player }
     *          kind is "connecting", "connected" or "error"
     */
    constructor({ code, isHost, me, spawn, events }) {
        // me.summary is unused for the DM
        this.code = code;
        this.isHost = isHost;
        this.me = me;
        this.spawn = spawn;
        this.events = events;

        this.game = { players: {}, coordinates: "full" };
        this.peer = null;
        this.host = null;              // player: connection to the host
        this.connections = new Set();  // host: connections to players
        this.retryTimer = null;
        this.saveTimer = null;
        this.closed = false;

        if (isHost) {
            this.startHost();
        } else {
            this.startPlayer();
        }
    }

    /*
     * =========================================================
     * ACTIONS
     * =========================================================
     */

    moveToken(id, x, y) {
        const player = this.game.players[id];

        if (!player) {
            return;
        }

        player.token = { x, y };

        if (this.isHost) {
            this.broadcast({ type: "move", id, x, y });
            this.save();
        } else {
            this.sendToHost({ type: "move", id, x, y });
        }
    }

    /* Players only: share your character sheet with the DM. */
    updateSummary(summary) {
        this.me.summary = summary;

        this.sendToHost({ type: "summary", summary });
    }

    /* DM: everyone forgets the board and gets the game again (e.g. another board). */
    resendGame() {
        this.broadcast({ type: "game", game: publicGame(this.game) });
    }

    /* DM: send a message to one player, or to everyone. */
    sendToPlayers(message, connection = null) {
        if (connection) {
            if (connection.open) {
                connection.send(message);
            }
        } else {
            this.broadcast(message);
        }
    }

    leave() {
        this.closed = true;

        this.flushSave();
        clearTimeout(this.retryTimer);
        this.peer?.destroy();
    }

    /*
     * =========================================================
     * HOST
     * =========================================================
     */

    startHost() {
        this.game = loadSavedGame(this.code) ?? { players: {}, coordinates: "full" };

        for (const player of Object.values(this.game.players)) {
            player.online = false;
        }

        // Older saves included the DM as a player
        delete this.game.players[this.me.id];

        // Older saves used the half-size map image, so their positions were half as big
        if (this.game.coordinates !== "full") {
            for (const player of Object.values(this.game.players)) {
                player.token = { x: player.token.x * 2, y: player.token.y * 2 };
            }

            this.game.coordinates = "full";
        }

        this.events.game(this.game);

        this.events.status("Opening room…", "connecting");

        this.peer = new Peer(PEER_PREFIX + this.code, { debug: 0 });

        this.peer.on("open", () => {
            this.events.status("Hosting as DM", "connected");
        });

        this.peer.on("connection", connection => this.acceptPlayer(connection));

        this.peer.on("disconnected", () => {
            // Lost the lobby server. Players already connected keep playing; new ones can't join until this reconnects.
            if (!this.closed) {
                this.events.status("Reconnecting to the lobby server…", "connecting");
                this.peer.reconnect();
            }
        });

        this.peer.on("error", error => {
            if (error.type === "unavailable-id") {
                this.leave();
                this.events.status(`Room ${this.code} is already being hosted. Join it instead, or host a new game.`, "error");
            } else {
                this.events.status(`Connection problem (${error.type}).`, "error");
            }
        });
    }

    acceptPlayer(connection) {
        this.connections.add(connection);

        connection.on("data", message => this.handleFromPlayer(connection, message));

        connection.on("close", () => {
            this.connections.delete(connection);

            const id = connection.playerId;

            // Only offline if they have no other open connection (e.g. a second map tab)
            if (id && ![...this.connections].some(other => other.playerId === id)) {
                this.upsertPlayer(id, { online: false });
                this.broadcastPlayer(id);
                this.events.game(this.game);
            }
        });
    }

    handleFromPlayer(connection, message) {
        if (!message || typeof message !== "object") {
            return;
        }

        switch (message.type) {
            case "hello": {
                const id = String(message.id);

                connection.playerId = id;

                this.upsertPlayer(id, {
                    name: String(message.name || "Player").slice(0, 30),
                    summary: message.summary ?? null,
                    online: true
                });

                connection.send({ type: "game", game: publicGame(this.game) });
                this.broadcastPlayer(id, connection);
                this.events.game(this.game);
                this.events.playerJoined(connection);
                break;
            }

            case "summary": {
                const id = connection.playerId;

                if (!id) {
                    return;
                }

                this.upsertPlayer(id, { summary: message.summary ?? null });
                this.broadcastPlayer(id); // including the sender: their own health bar comes from here
                this.events.game(this.game);
                break;
            }

            case "move": {
                const { id, x, y } = message;

                if (!this.game.players[id] || !Number.isFinite(x) || !Number.isFinite(y)) {
                    return;
                }

                this.game.players[id].token = { x, y };
                this.broadcast({ type: "move", id, x, y }, connection);
                this.events.move(id, x, y);
                this.save();
                break;
            }

            case "ping":
            case "stroke":
            case "erase":
            case "cut":
                if (connection.playerId) {
                    this.events.playerMessage(connection, message);
                }
                break;
        }
    }

    upsertPlayer(id, changes) {
        const players = this.game.players;

        if (!players[id]) {
            players[id] = {
                name: "Player",
                summary: null,
                online: false,
                token: this.spawn()
            };
        }

        Object.assign(players[id], changes);

        this.save();
    }

    broadcastPlayer(id, except = null) {
        this.broadcast({ type: "player", id, player: publicPlayer(this.game.players[id]) }, except);
    }

    broadcast(message, except = null) {
        for (const connection of this.connections) {
            if (connection !== except && connection.open) {
                connection.send(message);
            }
        }
    }

    save() {
        if (this.isHost) {
            this.saveTimer ??= setTimeout(() => this.flushSave(), SAVE_DELAY);
        }
    }

    /* Saves right now if there's anything waiting to be saved. */
    flushSave() {
        if (this.saveTimer === null) {
            return;
        }

        clearTimeout(this.saveTimer);
        this.saveTimer = null;

        if (!saveGame(this.code, this.game) && !this.closed) {
            this.events.saveFailed();
        }
    }

    /*
     * =========================================================
     * PLAYER (JOINING SOMEONE ELSE'S ROOM)
     * =========================================================
     */

    startPlayer() {
        this.events.status("Connecting…", "connecting");

        this.peer = new Peer({ debug: 0 });

        this.peer.on("open", () => this.connectToHost());

        this.peer.on("disconnected", () => {
            if (!this.closed) {
                this.peer.reconnect();
            }
        });

        this.peer.on("error", error => {
            if (error.type === "peer-unavailable") {
                this.events.status(`Waiting for room ${this.code}… Check the code, and that the host has their board open.`, "connecting");
                this.retryLater();
            } else {
                this.events.status(`Connection problem (${error.type}). Retrying…`, "error");
                this.retryLater();
            }
        });
    }

    connectToHost() {
        if (this.closed) {
            return;
        }

        if (this.peer.disconnected) {
            this.peer.reconnect();
            this.retryLater();

            return;
        }

        // PeerJS's default binary format splits big messages (lots of drawings) into chunks
        const connection = this.peer.connect(PEER_PREFIX + this.code, { reliable: true });

        connection.on("open", () => {
            this.host = connection;

            connection.send({ type: "hello", id: this.me.id, name: this.me.name, summary: this.me.summary });

            this.events.status("Connected", "connected");
        });

        connection.on("data", message => this.handleFromHost(message));

        connection.on("close", () => {
            if (this.host !== connection || this.closed) {
                return;
            }

            this.host = null;
            this.events.status("Lost the connection to the host. Reconnecting…", "connecting");
            this.retryLater();
        });
    }

    retryLater() {
        clearTimeout(this.retryTimer);

        if (!this.closed && !this.host) {
            this.retryTimer = setTimeout(() => this.connectToHost(), RETRY_DELAY);
        }
    }

    get isConnected() {
        return Boolean(this.host?.open);
    }

    sendToHost(message) {
        if (this.host?.open) {
            this.host.send(message);
        }
    }

    handleFromHost(message) {
        if (!message || typeof message !== "object") {
            return;
        }

        switch (message.type) {
            case "game":
                if (message.game?.players) {
                    this.game = message.game;
                    this.events.boardReset();
                    this.events.game(this.game);
                }
                break;

            case "enemies":
            case "others":
            case "order":
            case "areas":
            case "drawings":
            case "stroke":
            case "erase":
            case "cut":
            case "ping":
                this.events.dmMessage(message);
                break;

            case "player":
                if (message.id && message.player) {
                    this.game.players[message.id] = message.player;
                    this.events.game(this.game);
                }
                break;

            case "move": {
                const player = this.game.players[message.id];

                if (player) {
                    player.token = { x: message.x, y: message.y };
                    this.events.move(message.id, message.x, message.y);
                }
                break;
            }
        }
    }
}
