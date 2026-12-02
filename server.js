'use strict';

/**
 * UNO 多人版服务器
 * - 同一端口提供静态页面（index.html）与 WebSocket（ws://host:port/ws）
 * - 房间、座位、观战、房主转移、AI 凑数、2v2 全部由服务端处理
 * - 对局计算全部在服务端（uno-engine.js），前端只渲染
 *
 * 启动： node server.js
 * 端口： PORT 环境变量，默认 3000
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { UNOGame } = require('./uno-engine');
const { AccountStore } = require('./accounts');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const SPEED = Number(process.env.UNO_SPEED) > 0 ? Number(process.env.UNO_SPEED) : 1;
const ROOT = __dirname;
const MAX_ROOMS = 200;
const MAX_SPECTATORS = 16;
const MAX_MESSAGE = 1024 * 1024;
const SESSION_GRACE_MS = Number(process.env.SESSION_GRACE_MS) > 0 ? Number(process.env.SESSION_GRACE_MS) : 30000;
const MATCH_WAIT_MS = Number(process.env.MATCH_WAIT_MS) > 0 ? Number(process.env.MATCH_WAIT_MS) : 10000;
const RANKED_SIZE = 4;

const accounts = new AccountStore(process.env.ACCOUNTS_FILE || path.join(__dirname, 'accounts.json'), {
    registrationIpLimit: process.env.REGISTRATION_IP_LIMIT !== undefined
        ? Number(process.env.REGISTRATION_IP_LIMIT) : 1,
    registrationIpPrefix: process.env.REGISTRATION_IP_PREFIX !== undefined
        ? Number(process.env.REGISTRATION_IP_PREFIX) : 32
});

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const COLORS = ['red', 'yellow', 'green', 'blue'];

let idSeq = 0;
function randomId(len = 8) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    const bytes = crypto.randomBytes(len);
    for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
    return out;
}
function nextRoomId() {
    for (let i = 0; i < 500; i++) {
        const id = randomId(4);
        if (!rooms.has(id)) return id;
    }
    return randomId(8);
}
function cleanName(raw, fallback) {
    let name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (!name) name = fallback || '玩家';
    if (name.length > 16) name = name.slice(0, 16);
    return name;
}
function cleanRoomName(raw, hostName) {
    let name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    if (!name) name = `${hostName}的房间`;
    if (name.length > 24) name = name.slice(0, 24);
    return name;
}
function isValidToken(token) {
    return typeof token === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(token);
}

function normalizeClientIp(raw) {
    let ip = String(raw || '').trim();
    if (!ip) return '';
    const comma = ip.indexOf(',');
    if (comma >= 0) ip = ip.slice(0, comma).trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    const zone = ip.indexOf('%');
    if (zone > 0) ip = ip.slice(0, zone);
    return ip;
}
function ipGroupOf(ip, prefix) {
    if (!ip) return '';
    if (ip.includes(':')) {
        const parts = ip.split(':');
        return parts.slice(0, 4).join(':') + '::/64';
    }
    const parts = ip.split('.').map(n => Number(n));
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return ip;
    if (prefix === 24) return parts.slice(0, 3).join('.') + '.0/24';
    if (prefix === 16) return parts.slice(0, 2).join('.') + '.0.0/16';
    return ip;
}
function sendRegistrationPolicy(client) {
    send(client, { t: 'registrationPolicy', policy: accounts.getPolicy() });
}
function broadcastPendingRegistrations() {
    for (const client of clients.values()) {
        if (!client.connected) continue;
        const account = accounts.getUser(client.accountId);
        if (!account || (account.role !== 'admin' && account.role !== 'superadmin')) continue;
        send(client, { t: 'adminPendingRegistrations', entries: accounts.listPendingRegistrations() });
    }
}

// ---------------------------------------------------------------------------
// 极简 WebSocket 服务端实现（无第三方依赖）
// ---------------------------------------------------------------------------

class WSConnection {
    constructor(socket, head) {
        this.socket = socket;
        this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
        this.closed = false;
        this.alive = true;
        this.onmessage = null;
        this.onclose = null;
        this.fragments = [];
        this.fragOpcode = 0;
        this.fragSize = 0;

        socket.setNoDelay(true);
        socket.on('data', chunk => this._onData(chunk));
        socket.on('error', () => this.terminate());
        socket.on('close', () => this._closed());
        socket.on('end', () => this.terminate());
    }

    _closed() {
        if (this.closed) return;
        this.closed = true;
        if (this.onclose) {
            try { this.onclose(); } catch (err) { console.error(err); }
        }
    }

    terminate() {
        if (this.closed) return;
        this.closed = true;
        try { this.socket.destroy(); } catch (err) { /* ignore */ }
        if (this.onclose) {
            try { this.onclose(); } catch (err) { console.error(err); }
        }
    }

    _onData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (!this.closed) {
            const frame = this._parseFrame();
            if (!frame) return;
            this._handleFrame(frame);
        }
    }

    _parseFrame() {
        const buf = this.buffer;
        if (buf.length < 2) return null;
        const first = buf[0];
        const second = buf[1];
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
            if (buf.length < offset + 2) return null;
            length = buf.readUInt16BE(offset);
            offset += 2;
        } else if (length === 127) {
            if (buf.length < offset + 8) return null;
            const high = buf.readUInt32BE(offset);
            const low = buf.readUInt32BE(offset + 4);
            length = high * 4294967296 + low;
            offset += 8;
        }
        if (length > MAX_MESSAGE) {
            this.terminate();
            return null;
        }
        let maskKey = null;
        if (masked) {
            if (buf.length < offset + 4) return null;
            maskKey = buf.subarray(offset, offset + 4);
            offset += 4;
        }
        if (buf.length < offset + length) return null;
        const payload = Buffer.from(buf.subarray(offset, offset + length));
        this.buffer = buf.subarray(offset + length);
        if (masked && maskKey) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
        }
        return { fin, opcode, payload };
    }

    _handleFrame(frame) {
        const { fin, opcode, payload } = frame;
        if (opcode === 0x8) { // close
            this.sendFrame(0x8, Buffer.alloc(0));
            this.terminate();
            return;
        }
        if (opcode === 0x9) { // ping
            this.sendFrame(0xA, payload);
            return;
        }
        if (opcode === 0xA) { // pong
            this.alive = true;
            return;
        }
        if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
            if (opcode !== 0x0) {
                this.fragments = [payload];
                this.fragOpcode = opcode;
                this.fragSize = payload.length;
            } else {
                this.fragments.push(payload);
                this.fragSize += payload.length;
                if (this.fragSize > MAX_MESSAGE) {
                    this.terminate();
                    return;
                }
            }
            if (!fin) return;
            const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
            const fullOpcode = this.fragments.length ? this.fragOpcode : opcode;
            this.fragments = [];
            this.fragSize = 0;
            this.fragOpcode = 0;
            if (fullOpcode === 0x1 && this.onmessage) {
                try { this.onmessage(full.toString('utf8')); } catch (err) { console.error(err); }
            }
            return;
        }
    }

    sendFrame(opcode, payload) {
        if (this.closed || !this.socket.writable) return;
        const len = payload.length;
        let header;
        if (len < 126) {
            header = Buffer.alloc(2);
            header[1] = len;
        } else if (len < 65536) {
            header = Buffer.alloc(4);
            header[1] = 126;
            header.writeUInt16BE(len, 2);
        } else {
            header = Buffer.alloc(10);
            header[1] = 127;
            header.writeUInt32BE(Math.floor(len / 4294967296), 2);
            header.writeUInt32BE(len >>> 0, 6);
        }
        header[0] = 0x80 | opcode;
        try {
            this.socket.write(Buffer.concat([header, payload]));
        } catch (err) {
            this.terminate();
        }
    }

    sendJson(obj) {
        if (this.closed) return;
        const text = JSON.stringify(obj);
        this.sendFrame(0x1, Buffer.from(text, 'utf8'));
    }

    ping() {
        this.alive = false;
        this.sendFrame(0x9, Buffer.alloc(0));
    }
}

// ---------------------------------------------------------------------------
// 大厅 / 房间状态
// ---------------------------------------------------------------------------

/** @type {Map<string, Client>} */
const clients = new Map();
/** @type {Map<string, Client>} 账号 id -> 当前会话（同账号只允许一个在线会话） */
const sessionsByAccount = new Map();
/** @type {Map<string, WSConnection>} 待审批注册的请求 id -> 发起注册的连接 */
const pendingRegistrationConns = new Map();
/** @type {Map<string, Room>} */
const rooms = new Map();

function seatIndexOf(room, clientId) {
    return room.seats.findIndex(s => s && s.kind === 'human' && s.id === clientId);
}
function isSpectator(room, clientId) {
    return room.spectators.some(s => s.id === clientId);
}
function humanMembers(room) {
    const members = [];
    room.seats.forEach(seat => {
        if (seat && seat.kind === 'human') members.push({ id: seat.id, name: seat.name, seat: room.seats.indexOf(seat) });
    });
    for (const spec of room.spectators) {
        members.push({ id: spec.id, name: spec.name, seat: null });
    }
    return members;
}
function occupiedSeats(room) {
    return room.seats.filter(Boolean).length;
}
function normalizeTeamMode(room) {
    if (room.teamMode === '2v2' && occupiedSeats(room) < 4) {
        room.teamMode = 'solo';
    }
    return room.teamMode;
}
function makeHumanSeat(client) {
    return {
        kind: 'human',
        id: client.id,
        accountId: client.accountId,
        name: client.name,
        connected: true
    };
}
function makeBotSeat(room) {
    const used = [];
    if (room) {
        for (const seat of room.seats) {
            if (seat && seat.kind === 'ai' && seat.accountId) used.push(seat.accountId);
        }
    }
    let pool = accounts.randomBots(1, used);
    if (!pool.length) pool = accounts.randomBots(1);
    const bot = pool[0];
    if (!bot) return { kind: 'ai', accountId: null, name: '机器人' };
    return { kind: 'ai', accountId: bot.id, name: bot.username };
}
function send(client, obj) {
    if (!client || !client.connected || !client.ws) return;
    client.ws.sendJson(obj);
}
function toast(client, message, kind = 'info') {
    send(client, { t: 'toast', message, kind });
}
function toastRoom(room, message, kind = 'info') {
    forEachMember(room, id => {
        const c = clients.get(id);
        if (c) toast(c, message, kind);
    });
}
function forEachMember(room, fn) {
    for (const member of humanMembers(room)) fn(member.id);
}
function connectedHumans(room) {
    return humanMembers(room).filter(m => {
        const c = clients.get(m.id);
        return c && c.connected;
    });
}
function roomHostName(room) {
    const seat = room.seats.find(s => s && s.kind === 'human' && s.id === room.hostId);
    if (seat) return seat.name;
    const spec = room.spectators.find(s => s.id === room.hostId);
    return spec ? spec.name : '—';
}
function userOf(client) {
    if (!client) return null;
    const account = accounts.getUser(client.accountId);
    return {
        id: account ? account.id : (client.accountId || client.id),
        name: account ? account.username : client.name,
        points: account ? account.points : 0,
        isBot: false,
        role: account ? account.role : 'user'
    };
}
function lobbyYou(client) {
    const user = userOf(client);
    return {
        id: client.id,
        accountId: user ? user.id : null,
        name: user ? user.name : client.name,
        points: user ? user.points : 0,
        isBot: false,
        role: user ? user.role : 'user',
        isHost: false
    };
}
function publicRoomList() {
    const list = [];
    for (const room of rooms.values()) {
        if (room.ranked) continue;
        list.push({
            id: room.id,
            name: room.name,
            mode: room.mode,
            teamMode: room.teamMode,
            status: room.status === 'playing' ? 'playing' : 'waiting',
            occupied: occupiedSeats(room),
            capacity: 4,
            hostName: roomHostName(room),
            spectators: room.spectators.length
        });
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    return list;
}
function broadcastLobby() {
    const list = publicRoomList();
    for (const client of clients.values()) {
        if (client.connected && !client.roomId) {
            send(client, {
                t: 'lobby',
                rooms: list,
                you: lobbyYou(client),
                queue: queueStatusFor(client),
                duo: duoPayload(getDuoForClient(client))
            });
        }
    }
}
function sendLobby(client) {
    const list = publicRoomList();
    client.roomId = null;
    send(client, {
        t: 'lobby',
        rooms: list,
        you: lobbyYou(client),
        queue: queueStatusFor(client),
        duo: duoPayload(getDuoForClient(client))
    });
}
function roomView(room, client) {
    const hostSeat = room.seats.find(s => s && s.kind === 'human' && s.id === room.hostId);
    const mySeat = seatIndexOf(room, client.id);
    const spectator = isSpectator(room, client.id);
    return {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        hostName: hostSeat ? hostSeat.name : ((room.spectators.find(s => s.id === room.hostId) || {}).name || '—'),
        status: room.status === 'playing' ? 'playing' : 'waiting',
        mode: room.mode,
        teamMode: room.teamMode,
        pointsEnabled: room.ranked ? true : room.pointsEnabled !== false,
        occupied: occupiedSeats(room),
        capacity: 4,
        seats: room.seats.map((seat, index) => {
            if (!seat) return null;
            if (seat.kind === 'ai') {
                return { seat: index, kind: 'ai', id: seat.accountId, name: seat.name, connected: true, isHost: false, isYou: false };
            }
            return {
                seat: index,
                kind: 'human',
                id: seat.id,
                name: seat.name,
                connected: !!seat.connected,
                isHost: seat.id === room.hostId,
                isYou: seat.id === client.id
            };
        }),
        spectators: room.spectators.map(s => ({
            id: s.id,
            name: s.name,
            connected: !!s.connected,
            isYou: s.id === client.id,
            isHost: s.id === room.hostId
        })),
        you: {
            seat: mySeat >= 0 ? mySeat : null,
            isHost: room.hostId === client.id,
            isSpectator: spectator,
            points: userOf(client) ? userOf(client).points : 0
        },
        canStart: room.status !== 'playing' && occupiedSeats(room) >= 2,
        lastResult: room.lastResult || null
    };
}
function broadcastRoom(room) {
    if (!rooms.has(room.id)) return;
    for (const member of humanMembers(room)) {
        const client = clients.get(member.id);
        if (!client || !client.connected) continue;
        if (room.game) {
            sendGameState(room, client);
        } else {
            send(client, { t: 'room', room: roomView(room, client), you: lobbyYou(client) });
        }
    }
    broadcastLobby();
}
function gameYou(room, client) {
    return {
        id: client.id,
        accountId: client.accountId,
        name: client.name,
        points: userOf(client) ? userOf(client).points : 0,
        seat: seatIndexOf(room, client.id) >= 0 ? seatIndexOf(room, client.id) : null,
        isHost: !room.ranked && room.hostId === client.id,
        isSpectator: isSpectator(room, client.id)
    };
}
function sendGameState(room, client) {
    if (!room.game) return;
    const seat = seatIndexOf(room, client.id);
    send(client, {
        t: 'game',
        you: gameYou(room, client),
        room: { id: room.id, name: room.name, mode: room.mode, teamMode: room.teamMode, ranked: !!room.ranked },
        game: room.game.stateFor({ seat: seat >= 0 ? seat : null })
    });
}
function broadcastGame(room) {
    if (!room.game) return;
    for (const member of humanMembers(room)) {
        const client = clients.get(member.id);
        if (!client || !client.connected) continue;
        sendGameState(room, client);
    }
}

// ---------------------------------------------------------------------------
// 房间生命周期
// ---------------------------------------------------------------------------

function createRoom(client, message) {
    dissolveDuoBySession(client.id, '加入房间，已解除组队', true);
    if (rooms.size >= MAX_ROOMS) {
        toast(client, '房间数量已达上限，请稍后再试', 'error');
        return;
    }
    const room = {
        id: nextRoomId(),
        name: cleanRoomName(message.roomName, client.name),
        hostId: client.id,
        mode: message.mode === 'happy' ? 'happy' : 'classic',
        teamMode: 'solo',
        status: 'waiting',
        pointsEnabled: true,
        seats: [null, null, null, null],
        spectators: [],
        game: null,
        lastResult: null,
        ranked: false,
        pointsApplied: false,
        createdAt: Date.now(),
        cleanupTimers: new Map(),
        pendingSwaps: new Map(),
        dissolveTimer: null
    };
    room.seats[0] = makeHumanSeat(client);
    rooms.set(room.id, room);
    client.roomId = room.id;
    send(client, { t: 'room', room: roomView(room, client), you: lobbyYou(client) });
    broadcastLobby();
}
function joinRoom(client, message) {
    dissolveDuoBySession(client.id, '加入房间，已解除组队', true);
    const roomId = String(message.roomId || '').toUpperCase();
    const room = rooms.get(roomId);
    if (!room || room.ranked) {
        toast(client, '房间不存在或已解散', 'error');
        return;
    }
    if (client.roomId && client.roomId !== room.id) {
        client.roomId = room.id;
    }
    if (isSpectator(room, client.id)) {
        send(client, { t: 'room', room: roomView(room, client), you: lobbyYou(client) });
        return;
    }
    if (seatIndexOf(room, client.id) >= 0) {
        send(client, { t: 'room', room: roomView(room, client), you: lobbyYou(client) });
        return;
    }
    if (room.spectators.length >= MAX_SPECTATORS) {
        toast(client, '该房间观战位已满', 'error');
        return;
    }
    room.spectators.push({ id: client.id, name: client.name, connected: true });
    client.roomId = room.id;
    toast(client, room.status === 'playing' ? '已进入房间，当前对局进行中，你正在观战' : '已进入房间，点击空座位即可入座');
    broadcastRoom(room);
}
function leaveRoom(client, options = {}) {
    const room = rooms.get(client.roomId);
    client.roomId = null;
    if (!room) {
        sendLobby(client);
        return;
    }
    const wasHost = room.hostId === client.id;
    removeMember(room, client.id, { kicked: !!options.kicked, reason: options.reason });
    clearRoomTimer(room, client.id);
    if (!rooms.has(room.id)) {
        sendLobby(client);
        return;
    }
    if (!humanMembers(room).length) {
        // 房主/最后一人退出且房间已无人：立即解散
        dissolveRoom(room, '房间已解散');
        sendLobby(client);
        return;
    }
    if (wasHost) transferHost(room, client.id);
    cleanupIfEmpty(room);
    broadcastRoom(room);
    sendLobby(client);
}
function removeMember(room, clientId, options = {}) {
    const seatIndex = seatIndexOf(room, clientId);
    if (seatIndex >= 0) {
        const seat = room.seats[seatIndex];
        if (room.status === 'playing' && room.game) {
            // 对局中退出：座位由 AI 接管，游戏继续
            scheduleSeatAI(room, seatIndex, seat.name);
        } else {
            room.seats[seatIndex] = null;
        }
    }
    room.spectators = room.spectators.filter(s => s.id !== clientId);
    normalizeTeamMode(room);
    if (options.kicked) {
        const c = clients.get(clientId);
        if (c) {
            c.roomId = null;
            send(c, { t: 'kicked', reason: '你被房主移出了房间' });
        }
    }
}
function scheduleSeatAI(room, seatIndex, name) {
    const seat = room.seats[seatIndex];
    if (!seat || seat.kind !== 'human') return;
    const botSeat = makeBotSeat(room);
    if (room.game) {
        room.game.replaceWithBot(seatIndex, { accountId: botSeat.accountId, name: botSeat.name });
    }
    room.seats[seatIndex] = { ...botSeat, name: name || botSeat.name };
}
function transferHost(room, leavingId) {
    const candidates = connectedHumans(room).filter(m => m.id !== leavingId);
    if (!candidates.length) {
        // 房内没有其他在线人类：等待重连超时后解散
        scheduleDissolve(room, 60 * 1000);
        return;
    }
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    room.hostId = picked.id;
    toastRoom(room, `${picked.name} 成为新房主`, 'info');
}
function handoffHost(room, targetId) {
    const member = humanMembers(room).find(m => m.id === targetId);
    const targetClient = clients.get(targetId);
    if (!member || !targetClient || !targetClient.connected) return false;
    room.hostId = targetId;
    toastRoom(room, `${member.name} 成为新房主`, 'success');
    return true;
}
function cleanupIfEmpty(room) {
    if (!rooms.has(room.id)) return;
    const online = connectedHumans(room);
    if (online.length === 0) {
        scheduleDissolve(room, 60 * 1000);
    }
}
function scheduleDissolve(room, ms) {
    if (!rooms.has(room.id) || room.dissolveTimer) return;
    room.dissolveTimer = setTimeout(() => {
        room.dissolveTimer = null;
        if (!rooms.has(room.id)) return;
        if (connectedHumans(room).length > 0) return;
        dissolveRoom(room, '房间已解散');
    }, ms);
}
function cancelDissolve(room) {
    if (room.dissolveTimer) {
        clearTimeout(room.dissolveTimer);
        room.dissolveTimer = null;
    }
}
function clearRoomTimer(room, clientId) {
    const timer = room.cleanupTimers.get(clientId);
    if (timer) {
        clearTimeout(timer);
        room.cleanupTimers.delete(clientId);
    }
}
function dissolveRoom(room, reason) {
    if (!rooms.has(room.id)) return;
    rooms.delete(room.id);
    cancelDissolve(room);
    for (const timer of room.cleanupTimers.values()) clearTimeout(timer);
    room.cleanupTimers.clear();
    for (const swap of room.pendingSwaps.values()) clearTimeout(swap.timer);
    room.pendingSwaps.clear();
    if (room.game) {
        room.game.destroy();
        room.game = null;
    }
    for (const member of humanMembers(room)) {
        const client = clients.get(member.id);
        if (client) {
            client.roomId = null;
            send(client, { t: 'roomClosed', reason });
        }
    }
    broadcastLobby();
}
function finalizeGame(room) {
    if (!room.game) return;
    const game = room.game;
    room.lastResult = game.result || null;
    game.destroy();
    room.game = null;
    room.status = 'waiting';
    // 掉线未归的玩家座位转为 AI，避免残局无法继续
    room.seats.forEach((seat, index) => {
        if (seat && seat.kind === 'human' && !seat.connected) {
            const c = clients.get(seat.id);
            if (c) c.roomId = null;
            clearRoomTimer(room, seat.id);
            room.seats[index] = { ...makeBotSeat(room), name: seat.name };
        }
    });
    normalizeTeamMode(room);
    broadcastRoom(room);
}

// ---------------------------------------------------------------------------
// 游戏
// ---------------------------------------------------------------------------

function launchGame(room) {
    const seats = room.seats.map(seat => {
        if (!seat) return null;
        if (seat.kind === 'ai') return { kind: 'ai', name: seat.name, accountId: seat.accountId };
        return { kind: 'human', id: seat.id, name: seat.name, accountId: seat.accountId, online: seat.connected !== false };
    });
    room.status = 'playing';
    room.lastResult = null;
    room.pointsApplied = false;
    const game = new UNOGame({
        mode: room.mode,
        teamMode: room.teamMode,
        seats,
        speed: SPEED,
        aiDelay: SPEED < 1 ? 60 : 1100,
        onUpdate: () => onGameUpdate(room, game)
    });
    room.game = game;
    game.start();
}
function startGame(room, client) {
    if (room.game && room.game.phase === 'over') finalizeGame(room);
    if (room.hostId !== client.id) {
        toast(client, '只有房主可以开始游戏', 'error');
        return;
    }
    if (room.status === 'playing' || room.game) {
        toast(client, '游戏已经开始了', 'error');
        return;
    }
    if (occupiedSeats(room) < 2) {
        toast(client, '至少需要 2 名玩家（可以添加 AI）', 'error');
        return;
    }
    normalizeTeamMode(room);
    if (room.teamMode === '2v2' && occupiedSeats(room) !== 4) {
        room.teamMode = 'solo';
    }
    launchGame(room);
    toastRoom(room, '游戏开始！', 'success');
    broadcastLobby();
}

function splitPoints(total, parts) {
    if (parts <= 0) return [];
    const base = Math.floor(total / parts);
    const result = new Array(parts).fill(base);
    let rest = total - base * parts;
    for (let i = 0; i < rest; i++) result[i] += 1;
    return result;
}
/** 结算积分：败者扣自己的手牌分，胜者平分这些分（零和） */
function applyGamePoints(room, game) {
    const result = game.result;
    if (!result || !Array.isArray(game.players)) return;
    const players = game.players;
    const deltas = [];
    if (game.teamMode === '2v2' && result.winningTeam) {
        const winners = players.filter(p => p.team === result.winningTeam);
        const losers = players.filter(p => p.team !== result.winningTeam);
        const total = losers.reduce((sum, p) => sum + game.calculateHandScore(p), 0);
        const shares = splitPoints(total, winners.length);
        winners.forEach((p, i) => deltas.push({ player: p, delta: shares[i] || 0 }));
        losers.forEach(p => deltas.push({ player: p, delta: -game.calculateHandScore(p) }));
    } else {
        const winner = players.find(p => p.seat === result.winnerSeat);
        const losers = players.filter(p => p !== winner);
        const total = losers.reduce((sum, p) => sum + game.calculateHandScore(p), 0);
        if (winner) deltas.push({ player: winner, delta: total });
        losers.forEach(p => deltas.push({ player: p, delta: -game.calculateHandScore(p) }));
    }

    const accountDeltas = deltas
        .filter(item => item.player.accountId)
        .map(item => ({ accountId: item.player.accountId, delta: item.delta }));
    accounts.applyDeltas(accountDeltas);

    result.points = deltas.map(item => {
        const player = item.player;
        const accountId = player.accountId || null;
        return {
            seat: player.seat,
            name: player.name,
            accountId,
            team: player.team || null,
            isBot: accountId ? accounts.isBot(accountId) : false,
            delta: item.delta,
            pointsAfter: accountId ? accounts.points(accountId) : 0
        };
    });
}
function onGameUpdate(room, game) {
    if (!rooms.has(room.id) || room.game !== game) return;
    if (game.phase === 'over') {
        const shouldApplyPoints = room.ranked || room.pointsEnabled !== false;
        if (!room.pointsApplied) {
            room.pointsApplied = true;
            if (shouldApplyPoints) applyGamePoints(room, game);
        }
        broadcastGame(room);
        if (room.ranked) finalizeRankedRoom(room);
        else finalizeGame(room);
        return;
    }
    broadcastGame(room);
}
function finalizeRankedRoom(room) {
    const game = room.game;
    if (!game) return;
    const result = game.result || {};
    const sessions = humanMembers(room)
        .map(member => clients.get(member.id))
        .filter(Boolean);
    for (const client of sessions) {
        client.roomId = null;
        send(client, {
            t: 'rankedEnd',
            result,
            points: result.points || [],
            user: userOf(client),
            rooms: publicRoomList()
        });
    }
    rooms.delete(room.id);
    cancelDissolve(room);
    for (const timer of room.cleanupTimers.values()) clearTimeout(timer);
    room.cleanupTimers.clear();
    for (const swap of room.pendingSwaps.values()) clearTimeout(swap.timer);
    room.pendingSwaps.clear();
    game.destroy();
    room.game = null;
    broadcastLobby();
}

function gameAction(room, client, handler) {
    if (!room || !room.game) {
        toast(client, '当前没有进行中的对局', 'error');
        return;
    }
    if (room.status !== 'playing') {
        toast(client, '当前没有进行中的对局', 'error');
        return;
    }
    const seat = seatIndexOf(room, client.id);
    if (seat < 0) {
        toast(client, '观战者不能参与对局', 'error');
        return;
    }
    let result;
    try {
        result = handler(room.game);
    } catch (err) {
        console.error('[uno-server] game action error:', err);
        toast(client, '操作失败，请重试', 'error');
        return;
    }
    if (result && result.ok === false && result.error) {
        toast(client, result.error, 'error');
    }
}

// ---------------------------------------------------------------------------
// 排位匹配（支持 2v2 组队：队友邀请 + 队伍队列）
// ---------------------------------------------------------------------------

/** @type {Map<string, {key:string,teamMode:string,gameMode:string,parties:Map<string,Party>,timer:any,deadline:number}>} */
const rankedQueues = new Map();
/** @type {Map<string, {id:string, memberIds:string[], leaderId:string, createdAt:number}>} */
const duos = new Map();
/** @type {Map<string, string>} session id -> duo id */
const duoBySession = new Map();
/** @type {Map<string, {id:string,fromId:string,toId:string,timer:any}>} */
const teamInvites = new Map();

function rankQueueKey(teamMode, gameMode) {
    return `${teamMode}:${gameMode}`;
}
function pointsOfClient(client) {
    return client ? accounts.points(client.accountId) : 0;
}
function duoMembers(duo) {
    return (duo ? duo.memberIds : []).map(id => clients.get(id)).filter(Boolean);
}
function duoPayload(duo) {
    if (!duo) return null;
    const members = duoMembers(duo).map(client => ({
        accountId: client.accountId,
        name: client.name,
        points: pointsOfClient(client)
    }));
    return {
        id: duo.id,
        leaderId: duoMembers(duo).find(c => c.id === duo.leaderId)?.accountId || (members[0] && members[0].accountId) || null,
        members
    };
}
function sendDuoState(duo, reason) {
    if (!duo) return;
    for (const client of duoMembers(duo)) {
        send(client, { t: 'duoStatus', duo: duoPayload(duo), reason: reason || '' });
    }
}
function notifyDuoGone(duo, reason) {
    if (!duo) return;
    for (const client of duoMembers(duo)) {
        send(client, { t: 'duoStatus', duo: null, reason: reason || '' });
    }
}
function cancelDuoQueue(duo) {
    if (!duo) return;
    for (const client of duoMembers(duo)) cancelRankedQueue(client, false);
}
function dissolveDuo(duo, reason, notify = true) {
    if (!duo) return;
    duos.delete(duo.id);
    for (const id of duo.memberIds) {
        if (duoBySession.get(id) === duo.id) duoBySession.delete(id);
    }
    cancelDuoQueue(duo);
    if (notify) notifyDuoGone(duo, reason);
}
function dissolveDuoBySession(sessionId, reason, notify = true) {
    const duoId = duoBySession.get(sessionId);
    if (!duoId) return;
    const duo = duos.get(duoId);
    if (duo) dissolveDuo(duo, reason, notify);
}
function getDuoForClient(client) {
    if (!client) return null;
    const duoId = duoBySession.get(client.id);
    return duoId ? duos.get(duoId) || null : null;
}
function onlineUsersFor(client) {
    const rows = [];
    for (const other of clients.values()) {
        if (!other || other === client || !other.connected) continue;
        const account = accounts.getUser(other.accountId);
        if (!account || account.isBot) continue;
        const room = other.roomId ? rooms.get(other.roomId) : null;
        rows.push({
            accountId: other.accountId,
            name: other.name,
            points: account.points,
            role: account.role,
            inRoom: !!room,
            inGame: !!(room && room.game),
            queued: !!queueStatusFor(other),
            inDuo: !!getDuoForClient(other)
        });
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return rows;
}
function inviteTeammate(client, targetAccountId) {
    if (!client) return;
    if (getDuoForClient(client)) { toast(client, '你已经有队友了，请先解除队友', 'error'); return; }
    if (client.roomId) { toast(client, '请先退出房间再邀请队友', 'error'); return; }
    if (queueStatusFor(client)) { toast(client, '请先取消匹配再邀请队友', 'error'); return; }
    const target = sessionsByAccount.get(String(targetAccountId || ''));
    const account = accounts.getUser(String(targetAccountId || ''));
    if (!target || !target.connected || !account || account.isBot) {
        toast(client, '该玩家不在线或不能成为队友', 'error');
        return;
    }
    if (target.id === client.id) { toast(client, '不能邀请自己', 'error'); return; }
    const targetRoom = target.roomId ? rooms.get(target.roomId) : null;
    if (targetRoom && targetRoom.game) { toast(client, '对方正在游戏中，无法邀请', 'error'); return; }
    if (getDuoForClient(target)) { toast(client, '对方已经有队友了', 'error'); return; }
    for (const invite of teamInvites.values()) {
        if (invite.fromId === client.id && invite.toId === target.id) {
            toast(client, '已向该玩家发送过邀请，请等待回应');
            return;
        }
    }
    const id = randomId(10);
    const timer = setTimeout(() => {
        if (!teamInvites.has(id)) return;
        teamInvites.delete(id);
        toast(client, '队友邀请已超时', 'warning');
    }, 30000);
    teamInvites.set(id, { id, fromId: client.id, toId: target.id, timer });
    send(target, { t: 'teamInvite', inviteId: id, fromId: client.accountId, fromName: client.name, points: pointsOfClient(client) });
    toast(client, `已向 ${target.name} 发送队友邀请，等待对方接受`);
}
function respondTeamInvite(client, inviteId, accept) {
    const invite = teamInvites.get(String(inviteId || ''));
    if (!invite || invite.toId !== client.id) { toast(client, '队友邀请不存在或已过期', 'error'); return; }
    clearTimeout(invite.timer);
    teamInvites.delete(invite.id);
    const inviter = clients.get(invite.fromId);
    if (!inviter || !inviter.connected) { toast(client, '邀请者已离线', 'error'); return; }
    if (!accept) {
        toast(inviter, `${client.name} 拒绝了组队邀请`, 'warning');
        toast(client, '已拒绝组队邀请');
        return;
    }
    if (getDuoForClient(client) || getDuoForClient(inviter)) { toast(client, '组队状态已变化，邀请失效', 'error'); return; }
    if (inviter.roomId) {
        const room = rooms.get(inviter.roomId);
        if (room && room.game) { toast(client, '邀请者已进入游戏，邀请失效', 'error'); return; }
        leaveRoom(inviter);
    }
    if (client.roomId) {
        const room = rooms.get(client.roomId);
        if (room && room.game) { toast(client, '你正在游戏中，无法接受邀请', 'error'); return; }
        leaveRoom(client);
    }
    cancelRankedQueue(inviter, false);
    cancelRankedQueue(client, false);
    const duo = {
        id: randomId(10),
        memberIds: [inviter.id, client.id],
        leaderId: inviter.id,
        createdAt: Date.now()
    };
    duos.set(duo.id, duo);
    duoBySession.set(inviter.id, duo.id);
    duoBySession.set(client.id, duo.id);
    sendDuoState(duo, '组队成功');
    toast(inviter, `已与 ${client.name} 组队，可在 2v2 排位中一起匹配`, 'success');
    toast(client, `已与 ${inviter.name} 组队，可在 2v2 排位中一起匹配`, 'success');
}
function leaveDuo(client) {
    const duo = getDuoForClient(client);
    if (!duo) { toast(client, '你当前没有队友', 'warning'); return; }
    dissolveDuo(duo, `${client.name} 解除了组队`, true);
}

function queuePartyMembers(party) {
    return (party ? party.memberIds : []).map(id => clients.get(id)).filter(Boolean);
}
function queueHumanCount(queue) {
    let count = 0;
    for (const party of queue.parties.values()) count += party.memberIds.length;
    return count;
}
function queueStatusPayload(queue) {
    return {
        status: 'queued',
        teamMode: queue.teamMode,
        gameMode: queue.gameMode,
        waiting: queueHumanCount(queue),
        secondsLeft: Math.max(0, Math.ceil((queue.deadline - Date.now()) / 1000)),
        deadline: queue.deadline
    };
}
function queueStatusFor(client) {
    if (!client) return null;
    for (const queue of rankedQueues.values()) {
        for (const party of queue.parties.values()) {
            if (party.memberIds.includes(client.id)) return queueStatusPayload(queue);
        }
    }
    return null;
}
function sendQueueStatus(client, queue) {
    send(client, { t: 'queueStatus', ...queueStatusPayload(queue) });
}
function broadcastQueueStatus(queue) {
    for (const party of queue.parties.values()) {
        for (const client of queuePartyMembers(party)) {
            if (client.connected) sendQueueStatus(client, queue);
        }
    }
}
function notifyQueueCancelled(party, reason) {
    for (const client of queuePartyMembers(party)) {
        send(client, { t: 'queueStatus', status: 'cancelled', reason: reason || '' });
    }
}
function scheduleQueueTimer(queue) {
    if (queue.timer) clearTimeout(queue.timer);
    queue.deadline = Date.now() + MATCH_WAIT_MS;
    queue.timer = setTimeout(() => processRankedQueue(queue.key), MATCH_WAIT_MS);
}
function buildPartyForQueue(client, teamMode) {
    const duo = teamMode === '2v2' ? getDuoForClient(client) : null;
    const memberIds = duo ? duo.memberIds.slice() : [client.id];
    const members = memberIds.map(id => clients.get(id)).filter(Boolean);
    const avgPoints = members.length
        ? Math.round(members.reduce((sum, c) => sum + pointsOfClient(c), 0) / members.length)
        : pointsOfClient(client);
    return {
        id: duo ? `duo:${duo.id}` : `solo:${client.id}`,
        duoId: duo ? duo.id : null,
        memberIds,
        points: avgPoints
    };
}
function joinRankedQueue(client, message) {
    if (client.roomId) {
        toast(client, '请先退出当前房间再匹配', 'error');
        return;
    }
    const teamMode = message.teamMode === '2v2' ? '2v2' : 'solo';
    const gameMode = message.gameMode === 'happy' ? 'happy' : 'classic';
    const duo = getDuoForClient(client);
    if (duo && teamMode === 'solo') {
        dissolveDuo(duo, '切换为单人排位，已解除队友', true);
    }
    if (teamMode === '2v2' && duo) {
        const partner = duoMembers(duo).find(c => c.id !== client.id);
        if (!partner || !partner.connected || partner.roomId) {
            toast(client, '队友当前不在线或不在主界面，无法匹配', 'error');
            return;
        }
    }
    for (const [key, queue] of [...rankedQueues]) {
        if (key !== rankQueueKey(teamMode, gameMode)) {
            for (const [partyId, party] of [...queue.parties]) {
                if (party.memberIds.includes(client.id) || (duo && party.memberIds.some(id => duo.memberIds.includes(id)))) {
                    queue.parties.delete(partyId);
                    notifyQueueCancelled(party, '已切换匹配模式');
                    if (queue.parties.size === 0) {
                        if (queue.timer) clearTimeout(queue.timer);
                        rankedQueues.delete(key);
                    } else {
                        broadcastQueueStatus(queue);
                    }
                }
            }
        }
    }
    const key = rankQueueKey(teamMode, gameMode);
    let queue = rankedQueues.get(key);
    if (!queue) {
        queue = {
            key,
            teamMode,
            gameMode,
            parties: new Map(),
            timer: null,
            deadline: Date.now() + MATCH_WAIT_MS
        };
        rankedQueues.set(key, queue);
        scheduleQueueTimer(queue);
    }
    const party = buildPartyForQueue(client, teamMode);
    queue.parties.set(party.id, party);
    for (const member of queuePartyMembers(party)) {
        if (member.connected) sendQueueStatus(member, queue);
    }
    broadcastQueueStatus(queue);
    toast(client, duo && teamMode === '2v2' ? '已与队友一起进入排位匹配，10 秒后确定对局' : '已进入排位匹配，10 秒后确定对局', 'info');
}
function cancelRankedQueue(client, notify) {
    if (!client) return false;
    let removed = false;
    for (const [key, queue] of [...rankedQueues]) {
        for (const [partyId, party] of [...queue.parties]) {
            if (!party.memberIds.includes(client.id)) continue;
            queue.parties.delete(partyId);
            removed = true;
            notifyQueueCancelled(party, '已取消匹配');
            if (queue.parties.size === 0) {
                if (queue.timer) clearTimeout(queue.timer);
                rankedQueues.delete(key);
            } else {
                broadcastQueueStatus(queue);
            }
        }
    }
    if (removed && notify) send(client, { t: 'queueStatus', status: 'cancelled' });
    return removed;
}
function pickClosestParties(parties, maxPlayers) {
    const total = parties.reduce((sum, p) => sum + p.memberIds.length, 0);
    if (total <= maxPlayers) return parties.slice();
    const sorted = parties.slice().sort((a, b) => a.points - b.points);
    let best = [];
    let bestPlayers = 0;
    let bestRange = Infinity;
    for (let i = 0; i < sorted.length; i++) {
        let players = 0;
        const window = [];
        for (let j = i; j < sorted.length; j++) {
            const size = sorted[j].memberIds.length;
            if (players + size > maxPlayers) break;
            players += size;
            window.push(sorted[j]);
            if (players > bestPlayers || (players === bestPlayers && (sorted[j].points - sorted[i].points) < bestRange)) {
                bestPlayers = players;
                bestRange = sorted[j].points - sorted[i].points;
                best = window.slice();
            }
        }
    }
    return best;
}
function processRankedQueue(key) {
    const queue = rankedQueues.get(key);
    if (!queue) return;
    queue.timer = null;
    const allParties = [...queue.parties.values()];
    queue.parties.clear();
    const validParties = [];
    for (const party of allParties) {
        const members = queuePartyMembers(party);
        const valid = party.memberIds.length === members.length
            && members.every(client => client && client.connected && !client.roomId);
        if (valid) validParties.push(party);
        else notifyQueueCancelled(party, '队友离线或已进入其他对局，匹配取消');
    }
    const selected = pickClosestParties(validParties, RANKED_SIZE);
    const leftovers = validParties.filter(party => !selected.includes(party));
    for (const party of leftovers) queue.parties.set(party.id, party);
    if (queue.parties.size > 0) {
        scheduleQueueTimer(queue);
        broadcastQueueStatus(queue);
    } else {
        rankedQueues.delete(key);
    }
    if (!selected.length) return;
    const selectedClients = selected.flatMap(party => queuePartyMembers(party));
    const humanCount = selectedClients.length;
    const bots = humanCount < RANKED_SIZE
        ? accounts.randomBots(RANKED_SIZE - humanCount, selectedClients.map(c => c.accountId))
        : [];
    createRankedRoom(queue.teamMode, queue.gameMode, selected, selectedClients, bots);
}
function shuffleList(list) {
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}
function createRankedRoom(teamMode, gameMode, selectedParties, humanClients, botAccounts) {
    const humanDescriptors = humanClients.map(client => ({
        kind: 'human',
        client,
        accountId: client.accountId,
        name: client.name,
        points: pointsOfClient(client)
    }));
    const botDescriptors = botAccounts.map(bot => ({
        kind: 'ai',
        client: null,
        accountId: bot.id,
        name: bot.username,
        points: bot.points
    }));
    let ordered;
    if (teamMode === '2v2') {
        const duoParties = selectedParties.filter(party => party.memberIds.length === 2);
        let teamA = [];
        let teamB = [];
        const byAccount = new Map(humanDescriptors.map(p => [p.accountId, p]));
        if (duoParties.length >= 2) {
            teamA = duoParties[0].memberIds.map(id => byAccount.get((clients.get(id) || {}).accountId)).filter(Boolean);
            teamB = duoParties[1].memberIds.map(id => byAccount.get((clients.get(id) || {}).accountId)).filter(Boolean);
        } else if (duoParties.length === 1) {
            teamA = duoParties[0].memberIds.map(id => byAccount.get((clients.get(id) || {}).accountId)).filter(Boolean);
            const usedIds = new Set(teamA.map(p => p.accountId));
            const restHumans = humanDescriptors.filter(p => !usedIds.has(p.accountId));
            teamB = restHumans.slice(0, RANKED_SIZE / 2 - teamA.length + restHumans.length)
                .slice(0, RANKED_SIZE / 2);
        }
        const used = new Set([...teamA, ...teamB].map(p => p.accountId));
        const rest = [...humanDescriptors, ...botDescriptors].filter(p => !used.has(p.accountId));
        while (teamA.length < 2) teamA.push(rest.shift());
        while (teamB.length < 2) teamB.push(rest.shift());
        if (duoParties.length === 0) {
            const all = shuffleList([...humanDescriptors, ...botDescriptors]);
            const sorted = all.slice().sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
            teamA = [sorted[0], sorted[3]];
            teamB = [sorted[1], sorted[2]];
        }
        teamA = teamA.filter(Boolean).sort((a, b) => b.points - a.points);
        teamB = teamB.filter(Boolean).sort((a, b) => b.points - a.points);
        ordered = [teamA[0], teamB[0], teamA[1], teamB[1]];
    } else {
        ordered = shuffleList([...humanDescriptors, ...botDescriptors]);
    }
    const room = {
        id: nextRoomId(),
        name: `排位 ${gameMode === 'happy' ? '欢乐场' : '经典'} ${teamMode === '2v2' ? '2v2' : '混战'}`,
        hostId: humanClients[0] ? humanClients[0].id : null,
        mode: gameMode,
        teamMode,
        status: 'playing',
        ranked: true,
        pointsEnabled: true,
        pointsApplied: false,
        seats: [null, null, null, null],
        spectators: [],
        game: null,
        lastResult: null,
        createdAt: Date.now(),
        cleanupTimers: new Map(),
        pendingSwaps: new Map(),
        dissolveTimer: null
    };
    ordered.forEach((participant, seat) => {
        if (participant.kind === 'human') {
            room.seats[seat] = makeHumanSeat(participant.client);
            participant.client.roomId = room.id;
        } else {
            room.seats[seat] = { kind: 'ai', accountId: participant.accountId, name: participant.name };
        }
    });
    rooms.set(room.id, room);
    broadcastLobby();
    launchGame(room);
}

// ---------------------------------------------------------------------------
// 个人设置 / 管理员 / 在线用户
// ---------------------------------------------------------------------------

function accountOfClient(client) {
    return client ? accounts.getUser(client.accountId) : null;
}
function syncSessionName(client) {
    if (!client) return;
    const account = accountOfClient(client);
    if (account) client.name = account.username;
    for (const room of rooms.values()) {
        let changed = false;
        for (const seat of room.seats) {
            if (seat && seat.kind === 'human' && seat.id === client.id) {
                seat.name = client.name;
                changed = true;
            }
        }
        for (const spec of room.spectators) {
            if (spec.id === client.id) {
                spec.name = client.name;
                changed = true;
            }
        }
        if (room.game) {
            for (const player of room.game.players) {
                if (player.accountId === client.accountId) {
                    player.name = client.name;
                    changed = true;
                }
            }
        }
        if (changed) {
            if (room.game) room.game.update();
            else broadcastRoom(room);
        }
    }
}
function profileUpdated(client) {
    if (!client) return;
    send(client, { t: 'profileUpdated', user: userOf(client) });
}
function updateOwnUsername(client, username) {
    const result = accounts.renameUser(client.accountId, username);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    syncSessionName(client);
    profileUpdated(client);
    const duo = getDuoForClient(client);
    if (duo) sendDuoState(duo);
    toast(client, '用户名已更新', 'success');
}
function getSettingsPayload(client) {
    const account = accountOfClient(client);
    return {
        user: userOf(client),
        account: account ? {
            id: account.id,
            name: account.username,
            points: account.points,
            role: account.role,
            createdAt: account.createdAt
        } : null
    };
}
function adminActor(client) {
    const account = accountOfClient(client);
    if (!account || (account.role !== 'admin' && account.role !== 'superadmin')) return null;
    return account;
}
function adminTarget(client, targetId) {
    const actor = adminActor(client);
    if (!actor) { toast(client, '没有管理员权限', 'error'); return null; }
    const target = accounts.getUser(String(targetId || ''));
    if (!target) { toast(client, '用户不存在', 'error'); return null; }
    if (target.isBot) { toast(client, '不能管理机器人账号', 'error'); return null; }
    if (!accounts.canModerate(actor, target)) { toast(client, '你没有权限管理该用户', 'error'); return null; }
    return { actor, target };
}
function notifyAdminTarget(target, message, kind = 'info') {
    const session = sessionsByAccount.get(target.id);
    if (session && session.connected) toast(session, message, kind);
}
function adminList(client, message) {
    const actor = adminActor(client);
    if (!actor) { toast(client, '没有管理员权限', 'error'); return; }
    const entries = accounts.listUsers(message.search || '').map(user => {
        const session = sessionsByAccount.get(user.id);
        return {
            ...user,
            online: !!(session && session.connected),
            isSelf: user.id === actor.id
        };
    });
    send(client, { t: 'adminUsers', entries, me: accounts.publicUser(actor) });
}
function adminSetPoints(client, message) {
    const pair = adminTarget(client, message.userId);
    if (!pair) return;
    const result = accounts.setPoints(pair.target.id, message.points);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    notifyAdminTarget(pair.target, '管理员调整了你的积分', 'info');
    const session = sessionsByAccount.get(pair.target.id);
    if (session) profileUpdated(session);
    broadcastLobby();
    toast(client, `已将 ${pair.target.username} 的积分设为 ${pair.target.points}`, 'success');
}
function adminResetPassword(client, message) {
    const pair = adminTarget(client, message.userId);
    if (!pair) return;
    const result = accounts.resetPassword(pair.target.id, message.newPassword);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    notifyAdminTarget(pair.target, '管理员重置了你的密码，请使用新密码登录', 'warning');
    toast(client, `已重置 ${pair.target.username} 的密码`, 'success');
}
function adminRename(client, message) {
    const pair = adminTarget(client, message.userId);
    if (!pair) return;
    const result = accounts.renameUser(pair.target.id, message.username);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    const session = sessionsByAccount.get(pair.target.id);
    if (session) {
        syncSessionName(session);
        profileUpdated(session);
        const duo = getDuoForClient(session);
        if (duo) sendDuoState(duo);
    }
    broadcastLobby();
    toast(client, `已将该用户重命名为 ${result.user.username}`, 'success');
}
function adminSetBanned(client, message) {
    const pair = adminTarget(client, message.userId);
    if (!pair) return;
    const banned = !!message.banned;
    if (banned && pair.actor.id === pair.target.id) { toast(client, '不能封禁自己', 'error'); return; }
    const result = accounts.setBanned(pair.target.id, banned);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    if (banned) {
        const session = sessionsByAccount.get(pair.target.id);
        if (session) destroySession(session, '账号已被管理员封禁', true);
        toast(client, `已封禁 ${pair.target.username}`, 'success');
    } else {
        toast(client, `已解封 ${pair.target.username}`, 'success');
    }
    broadcastLobby();
}
function adminSetRole(client, message) {
    const actor = adminActor(client);
    if (!actor || actor.role !== 'superadmin') { toast(client, '只有超级管理员可以设置管理员', 'error'); return; }
    const target = accounts.getUser(String(message.userId || ''));
    if (!target || target.isBot) { toast(client, '用户不存在', 'error'); return; }
    if (target.id === actor.id) { toast(client, '不能修改自己的超级管理员权限', 'error'); return; }
    const role = message.role === 'admin' ? 'admin' : 'user';
    const result = accounts.setRole(target.id, role);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    const session = sessionsByAccount.get(target.id);
    if (session) profileUpdated(session);
    toast(client, `已将 ${target.username} 设为${role === 'admin' ? '管理员' : '普通用户'}`, 'success');
}
function adminListPendingRegistrations(client) {
    if (!adminActor(client)) { toast(client, '没有管理员权限', 'error'); return; }
    send(client, { t: 'adminPendingRegistrations', entries: accounts.listPendingRegistrations() });
}
function adminApproveRegistration(client, requestId) {
    if (!adminActor(client)) { toast(client, '没有管理员权限', 'error'); return; }
    const request = accounts.getPendingRegistration(requestId);
    if (!request) { toast(client, '审批请求不存在或已处理', 'error'); return; }
    const conn = pendingRegistrationConns.get(request.id) || null;
    const result = accounts.approvePendingRegistration(request.id);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    pendingRegistrationConns.delete(request.id);
    if (conn && !conn.closed) {
        conn.pendingRegistrationId = null;
        const pendingClient = createSession(conn, result.user);
        toast(pendingClient, '注册申请已通过，已自动登录', 'success');
    }
    toast(client, `已通过 ${result.user.username} 的注册申请`, 'success');
    broadcastPendingRegistrations();
    broadcastLobby();
}
function adminRejectRegistration(client, requestId, reason) {
    if (!adminActor(client)) { toast(client, '没有管理员权限', 'error'); return; }
    const conn = pendingRegistrationConns.get(String(requestId || '')) || null;
    const result = accounts.rejectPendingRegistration(requestId);
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    pendingRegistrationConns.delete(result.request.id);
    if (conn && !conn.closed) {
        conn.sendJson({ t: 'registrationRejected', reason: reason || '管理员拒绝了你的注册申请' });
    }
    toast(client, `已拒绝 ${result.request.username} 的注册申请`, 'success');
    broadcastPendingRegistrations();
}
function adminBatchRegister(client, message) {
    const actor = adminActor(client);
    if (!actor || actor.role !== 'superadmin') { toast(client, '只有超级管理员可以批量注册', 'error'); return; }
    const result = accounts.batchRegister({
        prefix: message.prefix,
        start: message.start,
        count: message.count,
        digits: message.digits,
        passwordMode: message.passwordMode,
        password: message.password
    });
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    send(client, { t: 'adminBatchResult', created: result.created, skipped: result.skipped });
    toast(client, `批量注册完成：成功 ${result.created.length} 个，跳过 ${result.skipped.length} 个`, result.created.length ? 'success' : 'warning');
    broadcastLobby();
}
function adminGetRegistrationPolicy(client) {
    if (!adminActor(client)) { toast(client, '没有管理员权限', 'error'); return; }
    sendRegistrationPolicy(client);
}
function adminSetRegistrationPolicy(client, message) {
    const actor = adminActor(client);
    if (!actor || actor.role !== 'superadmin') { toast(client, '只有超级管理员可以修改注册限制', 'error'); return; }
    const result = accounts.setPolicy({
        registrationIpLimit: message.limit,
        registrationIpPrefix: message.prefix
    });
    if (!result.ok) { toast(client, result.error, 'error'); return; }
    for (const c of clients.values()) {
        const account = accountOfClient(c);
        if (account && (account.role === 'admin' || account.role === 'superadmin')) sendRegistrationPolicy(c);
    }
    toast(client, '注册限制已更新', 'success');
}


function handleProfileMessage(client, type, message) {
    if (type === 'updateProfile') {
        updateOwnUsername(client, message.username);
        return true;
    }
    if (type === 'changePassword') {
        const result = accounts.changePassword(client.accountId, message.oldPassword, message.newPassword);
        if (!result.ok) { toast(client, result.error, 'error'); return true; }
        toast(client, '密码已修改', 'success');
        return true;
    }
    if (type === 'deleteAccount') {
        const account = accountOfClient(client);
        if (!account) return true;
        if (account.role === 'superadmin') { toast(client, '超级管理员账号不能注销', 'error'); return true; }
        if (!accounts.verifyPassword(account, message.password)) { toast(client, '密码不正确', 'error'); return true; }
        dissolveDuoBySession(client.id, '队友已注销账号', true);
        const current = client;
        destroySession(current, '账号已注销', true);
        accounts.deleteAccount(account.id);
        broadcastLobby();
        return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// 消息处理
// ---------------------------------------------------------------------------

function handleMessage(conn, raw) {
    let message;
    try {
        message = JSON.parse(raw);
    } catch (err) {
        return;
    }
    if (!message || typeof message !== 'object') return;
    const type = message.t;

    if (type === 'login' || type === 'register' || type === 'resume') {
        handleAuth(conn, message);
        return;
    }
    if (type === 'ping') {
        if (conn.client) send(conn.client, { t: 'pong' });
        else conn.sendJson({ t: 'pong' });
        return;
    }

    const client = conn.client;
    if (!client) {
        conn.sendJson({ t: 'authError', message: '请先登录账号' });
        return;
    }

    if (type === 'logout') {
        destroySession(client, '已退出登录', true);
        conn.client = null;
        return;
    }
    if (type === 'getLeaderboard') {
        send(client, { t: 'leaderboard', entries: accounts.leaderboard(100), you: userOf(client) });
        return;
    }
    if (type === 'getOnlineUsers') {
        send(client, {
            t: 'onlineUsers',
            users: onlineUsersFor(client),
            duo: duoPayload(getDuoForClient(client))
        });
        return;
    }
    if (type === 'inviteTeammate') {
        inviteTeammate(client, message.targetId);
        return;
    }
    if (type === 'respondTeamInvite') {
        respondTeamInvite(client, message.inviteId, !!message.accept);
        return;
    }
    if (type === 'leaveDuo') {
        leaveDuo(client);
        return;
    }
    if (handleProfileMessage(client, type, message)) return;
    if (type === 'adminListUsers') {
        adminList(client, message);
        return;
    }
    if (type === 'adminSetPoints') {
        adminSetPoints(client, message);
        return;
    }
    if (type === 'adminResetPassword') {
        adminResetPassword(client, message);
        return;
    }
    if (type === 'adminRenameUser') {
        adminRename(client, message);
        return;
    }
    if (type === 'adminSetBanned') {
        adminSetBanned(client, message);
        return;
    }
    if (type === 'adminSetRole') {
        adminSetRole(client, message);
        return;
    }
    if (type === 'adminListPendingRegistrations') {
        adminListPendingRegistrations(client);
        return;
    }
    if (type === 'adminApproveRegistration') {
        adminApproveRegistration(client, message.requestId);
        return;
    }
    if (type === 'adminRejectRegistration') {
        adminRejectRegistration(client, message.requestId, message.reason);
        return;
    }
    if (type === 'adminBatchRegister') {
        adminBatchRegister(client, message);
        return;
    }
    if (type === 'adminGetRegistrationPolicy') {
        adminGetRegistrationPolicy(client);
        return;
    }
    if (type === 'adminSetRegistrationPolicy') {
        adminSetRegistrationPolicy(client, message);
        return;
    }
    if (type === 'queue') {
        joinRankedQueue(client, message);
        return;
    }
    if (type === 'cancelQueue') {
        cancelRankedQueue(client, true);
        return;
    }

    const room = client.roomId ? rooms.get(client.roomId) : null;
    const RANKED_FORBIDDEN = new Set([
        'setMode', 'setTeamMode', 'addAI', 'removeAI', 'kick', 'transferHost',
        'start', 'restart', 'dissolveRoom', 'sit', 'stand', 'respondSwap'
    ]);
    if (room && room.ranked && RANKED_FORBIDDEN.has(type)) {
        toast(client, '排位对局不支持房间管理操作', 'error');
        return;
    }

    switch (type) {
        case 'listRooms':
            if (!client.roomId) sendLobby(client);
            break;
        case 'createRoom':
            cancelRankedQueue(client, false);
            if (client.roomId) leaveRoom(client);
            createRoom(client, message);
            break;
        case 'joinRoom':
            cancelRankedQueue(client, false);
            if (client.roomId) {
                if (client.roomId === String(message.roomId || '').toUpperCase()) {
                    sendState(client);
                } else {
                    toast(client, '请先退出当前房间', 'error');
                }
            } else {
                joinRoom(client, message);
            }
            break;
        case 'leaveRoom':
            leaveRoom(client);
            break;
        case 'dissolveRoom': {
            if (!room) { toast(client, '你不在房间中', 'error'); break; }
            if (room.hostId !== client.id) { toast(client, '只有房主可以解散房间', 'error'); break; }
            dissolveRoom(room, '房主解散了房间');
            break;
        }
        case 'sit': {
            if (!room) { toast(client, '你不在房间中', 'error'); break; }
            sit(room, client, message);
            break;
        }
        case 'stand': {
            if (!room) { toast(client, '你不在房间中', 'error'); break; }
            stand(room, client);
            break;
        }
        case 'respondSwap': {
            if (!room) break;
            respondSwap(room, client, message);
            break;
        }
        case 'setMode': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以切换模式', 'error'); break; }
            if (room.status === 'playing') { toast(client, '对局进行中不能切换模式', 'error'); break; }
            if (message.mode !== 'classic' && message.mode !== 'happy') break;
            room.mode = message.mode;
            broadcastRoom(room);
            toastRoom(room, `模式已切换为${room.mode === 'happy' ? '欢乐场' : '标准模式'}`);
            break;
        }
        case 'setTeamMode': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以选择 2v2', 'error'); break; }
            if (room.status === 'playing') { toast(client, '对局进行中不能修改队伍模式', 'error'); break; }
            if (message.teamMode === '2v2') {
                if (occupiedSeats(room) !== 4) {
                    toast(client, '四人坐满后才能选择 2v2', 'error');
                    break;
                }
                room.teamMode = '2v2';
                toastRoom(room, '已开启 2v2：座位 0/2 为 A 队，座位 1/3 为 B 队');
            } else {
                room.teamMode = 'solo';
                toastRoom(room, '已切换为单人混战模式');
            }
            broadcastRoom(room);
            break;
        }
        case 'setRoomPoints': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以设置是否积分', 'error'); break; }
            if (room.status === 'playing') { toast(client, '对局进行中不能修改积分设置', 'error'); break; }
            room.pointsEnabled = !!message.enabled;
            toastRoom(room, room.pointsEnabled ? '本房间对局将计入积分' : '本房间对局不计积分', 'info');
            broadcastRoom(room);
            break;
        }
        case 'addAI': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以添加 AI', 'error'); break; }
            if (room.status === 'playing') { toast(client, '对局进行中不能添加 AI', 'error'); break; }
            const seat = Number(message.seat);
            if (!Number.isInteger(seat) || seat < 0 || seat > 3) break;
            if (room.seats[seat]) { toast(client, '该座位已有人', 'error'); break; }
            room.seats[seat] = makeBotSeat(room);
            normalizeTeamMode(room);
            broadcastRoom(room);
            break;
        }
        case 'removeAI': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以移除 AI', 'error'); break; }
            if (room.status === 'playing') { toast(client, '对局进行中不能移除 AI', 'error'); break; }
            const seat = Number(message.seat);
            if (!Number.isInteger(seat) || seat < 0 || seat > 3) break;
            if (!room.seats[seat] || room.seats[seat].kind !== 'ai') { toast(client, '该座位不是 AI', 'error'); break; }
            room.seats[seat] = null;
            normalizeTeamMode(room);
            broadcastRoom(room);
            break;
        }
        case 'kick': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以踢人', 'error'); break; }
            const targetId = String(message.targetId || '');
            if (targetId === client.id) { toast(client, '不能踢出自己', 'error'); break; }
            const member = humanMembers(room).find(m => m.id === targetId);
            if (!member) { toast(client, '该玩家不在房间中', 'error'); break; }
            removeMember(room, targetId, { kicked: true });
            clearRoomTimer(room, targetId);
            toastRoom(room, `${member.name} 已被房主移出房间`, 'warning');
            if (!rooms.has(room.id)) break;
            cleanupIfEmpty(room);
            broadcastRoom(room);
            break;
        }
        case 'transferHost': {
            if (!room) break;
            if (room.hostId !== client.id) { toast(client, '只有房主可以转让房主', 'error'); break; }
            const targetId = String(message.targetId || '');
            if (targetId === client.id) { toast(client, '你已经是房主', 'error'); break; }
            if (!handoffHost(room, targetId)) { toast(client, '该玩家不在线，无法转让房主', 'error'); break; }
            broadcastRoom(room);
            break;
        }
        case 'start':
        case 'restart': {
            if (!room) break;
            startGame(room, client);
            break;
        }
        case 'play':
            gameAction(room, client, game => game.playCard(client.id, message.cardId));
            break;
        case 'chooseColor':
            gameAction(room, client, game => game.chooseColor(client.id, message.color));
            break;
        case 'draw':
            gameAction(room, client, game => game.draw(client.id));
            break;
        case 'drawnDecision':
            gameAction(room, client, game => game.drawnDecision(client.id, !!message.play));
            break;
        case 'dumpDecision':
            gameAction(room, client, game => game.dumpDecision(client.id, !!message.confirm));
            break;
        case 'challenge':
            gameAction(room, client, game => game.challenge(client.id, !!message.accept));
            break;
        case 'ping':
            send(client, { t: 'pong' });
            break;
        default:
            break;
    }
}

function sendAuthError(conn, message, code) {
    conn.sendJson({ t: 'authError', message, code: code || null });
}
function authPayload(client) {
    return { t: 'auth', token: client.id, user: userOf(client) };
}
function registerWithPolicy(conn, username, password, verifyMessage) {
    const validateError = accounts.validateRegister(username, password);
    if (validateError) {
        sendAuthError(conn, validateError);
        return;
    }
    const policy = accounts.getPolicy();
    const ip = normalizeClientIp(conn.ip || '');
    const group = ipGroupOf(ip, policy.registrationIpPrefix);
    const registered = accounts.countRegisteredByGroup(group);
    if (group && registered >= policy.registrationIpLimit) {
        const message = String(verifyMessage || '').trim();
        if (!message) {
            sendAuthError(
                conn,
                `当前 IP/IP 段（${group}）的注册名额已满（上限 ${policy.registrationIpLimit} 个），需要填写验证消息并等待管理员审批`,
                'IP_LIMIT_NEEDS_APPROVAL'
            );
            return;
        }
        const result = accounts.addPendingRegistration(username, password, { ip, group, message });
        if (!result.ok) {
            sendAuthError(conn, result.error);
            return;
        }
        pendingRegistrationConns.set(result.request.id, conn);
        conn.pendingRegistrationId = result.request.id;
        conn.sendJson({
            t: 'authPending',
            requestId: result.request.id,
            ipGroup: group,
            message: '注册申请已提交，请等待管理员审批'
        });
        broadcastPendingRegistrations();
        return;
    }
    const result = accounts.register(username, password, { ip, group });
    if (!result.ok) {
        sendAuthError(conn, result.error);
        return;
    }
    createSession(conn, result.user);
}
function createSession(conn, user) {
    for (const [requestId, pendingConn] of pendingRegistrationConns) {
        if (pendingConn === conn) pendingRegistrationConns.delete(requestId);
    }
    conn.pendingRegistrationId = null;
    const existing = sessionsByAccount.get(user.id);
    if (existing) {
        const oldWs = existing.ws;
        destroySession(existing, '账号已在另一处登录', true);
        if (oldWs) { try { oldWs.terminate(); } catch (err) { /* ignore */ } }
    }
    const token = crypto.randomBytes(24).toString('hex');
    const client = {
        id: token,
        accountId: user.id,
        name: user.username,
        ws: conn,
        connected: true,
        roomId: null,
        expiryTimer: null
    };
    clients.set(token, client);
    sessionsByAccount.set(user.id, client);
    conn.client = client;
    send(client, authPayload(client));
    sendState(client);
    return client;
}
function destroySession(client, reason, notify) {
    if (!client) return;
    if (client.expiryTimer) {
        clearTimeout(client.expiryTimer);
        client.expiryTimer = null;
    }
    dissolveDuoBySession(client.id, '队友已退出', true);
    cancelRankedQueue(client, false);
    if (client.roomId) leaveRoom(client);
    clients.delete(client.id);
    if (sessionsByAccount.get(client.accountId) === client) sessionsByAccount.delete(client.accountId);
    if (notify) send(client, { t: 'loggedOut', reason });
    if (client.ws) client.ws.client = null;
    client.connected = false;
    client.ws = null;
}
function resumeSession(conn, token) {
    for (const [requestId, pendingConn] of pendingRegistrationConns) {
        if (pendingConn === conn) pendingRegistrationConns.delete(requestId);
    }
    conn.pendingRegistrationId = null;
    const client = clients.get(String(token || ''));
    if (!client) {
        sendAuthError(conn, '登录状态已过期，请重新登录');
        return;
    }
    const oldWs = client.ws;
    client.ws = conn;
    client.connected = true;
    if (client.expiryTimer) {
        clearTimeout(client.expiryTimer);
        client.expiryTimer = null;
    }
    conn.client = client;
    if (oldWs && oldWs !== conn) {
        try { oldWs.terminate(); } catch (err) { /* ignore */ }
    }
    reattachToRoom(client);
    send(client, authPayload(client));
    sendState(client);
}
function handleAuth(conn, message) {
    const type = message.t;
    if (type === 'resume') {
        resumeSession(conn, message.token);
        return;
    }
    const username = String(message.username || '').trim();
    const password = String(message.password || '');
    if (type === 'register') {
        registerWithPolicy(conn, username, password, message.verifyMessage);
        return;
    }
    if (type === 'login') {
        const result = accounts.verifyLogin(username, password);
        if (!result.ok) {
            sendAuthError(conn, result.error);
            return;
        }
        createSession(conn, result.user);
    }
}
function reattachToRoom(client) {
    const room = rooms.get(client.roomId);
    if (!room) {
        client.roomId = null;
        return;
    }
    cancelDissolve(room);
    const seatIndex = seatIndexOf(room, client.id);
    if (seatIndex >= 0) {
        const seat = room.seats[seatIndex];
        seat.connected = true;
        seat.name = client.name;
        if (room.game && room.game.findPlayerBySeat(seatIndex)) {
            room.game.reclaimByHuman(seatIndex, client.id, client.name);
        }
        toastRoom(room, `${client.name} 已重新连接`, 'info');
    } else if (isSpectator(room, client.id)) {
        const spec = room.spectators.find(s => s.id === client.id);
        if (spec) {
            spec.connected = true;
            spec.name = client.name;
        }
    } else {
        client.roomId = null;
    }
}
function sendState(client) {
    const room = rooms.get(client.roomId);
    if (!room) {
        sendLobby(client);
        return;
    }
    if (room.game) sendGameState(room, client);
    else send(client, { t: 'room', room: roomView(room, client), you: lobbyYou(client) });
}

// ---------------------------------------------------------------------------
// 座位
// ---------------------------------------------------------------------------

function sit(room, client, message) {
    const seatIndex = Number(message.seat);
    if (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex > 3) return;
    if (room.status === 'playing') {
        toast(client, '对局进行中不能换座位', 'error');
        return;
    }
    const mySeat = seatIndexOf(room, client.id);
    const inSpectators = isSpectator(room, client.id);
    if (mySeat < 0 && !inSpectators) {
        toast(client, '你不在这个房间中', 'error');
        return;
    }
    if (mySeat === seatIndex) return;

    const target = room.seats[seatIndex];
    if (!target) {
        // 移到空座位
        if (mySeat >= 0) room.seats[mySeat] = null;
        else room.spectators = room.spectators.filter(s => s.id !== client.id);
        room.seats[seatIndex] = makeHumanSeat(client);
        normalizeTeamMode(room);
        broadcastRoom(room);
        return;
    }

    if (target.kind === 'ai') {
        if (mySeat < 0) {
            if (room.hostId !== client.id) {
                toast(client, '该座位是 AI，仅房主可以替换', 'error');
                return;
            }
            room.seats[seatIndex] = makeHumanSeat(client);
            room.spectators = room.spectators.filter(s => s.id !== client.id);
        } else {
            room.seats[seatIndex] = makeHumanSeat(client);
            room.seats[mySeat] = target;
        }
        normalizeTeamMode(room);
        broadcastRoom(room);
        return;
    }

    // 目标是其他人类
    if (target.id === client.id) return;
    if (mySeat < 0) {
        toast(client, '该座位已有人，请选择空位，或在房主离开后入座', 'error');
        return;
    }
    const targetClient = clients.get(target.id);
    if (!targetClient || !targetClient.connected) {
        toast(client, '对方不在线，无法换座', 'error');
        return;
    }
    // 避免重复请求
    for (const [id, swap] of room.pendingSwaps) {
        if (swap.fromId === client.id && swap.toId === target.id) {
            toast(client, '换座请求已发送，等待对方确认');
            return;
        }
    }
    const requestId = randomId(8);
    const timer = setTimeout(() => {
        if (room.pendingSwaps.has(requestId)) {
            room.pendingSwaps.delete(requestId);
            toast(client, '换座请求已超时', 'warning');
        }
    }, 30000);
    room.pendingSwaps.set(requestId, {
        fromId: client.id,
        toId: target.id,
        fromSeat: mySeat,
        toSeat: seatIndex,
        timer
    });
    send(targetClient, { t: 'swapRequest', requestId, fromId: client.id, fromName: client.name, seat: mySeat });
    toast(client, `已向 ${target.name} 发送换座请求`);
}

function respondSwap(room, client, message) {
    const requestId = String(message.requestId || '');
    const swap = room.pendingSwaps.get(requestId);
    if (!swap || swap.toId !== client.id) {
        toast(client, '换座请求不存在或已过期', 'error');
        return;
    }
    clearTimeout(swap.timer);
    room.pendingSwaps.delete(requestId);
    if (!message.accept) {
        const fromClient = clients.get(swap.fromId);
        if (fromClient) toast(fromClient, `${client.name} 拒绝了换座请求`, 'warning');
        return;
    }
    const fromSeat = seatIndexOf(room, swap.fromId);
    const toSeat = seatIndexOf(room, swap.toId);
    if (fromSeat < 0 || toSeat < 0 || fromSeat === toSeat || room.status === 'playing') {
        toast(client, '换座失败，座位已变化', 'error');
        return;
    }
    const a = room.seats[fromSeat];
    const b = room.seats[toSeat];
    room.seats[fromSeat] = b;
    room.seats[toSeat] = a;
    const fromClient = clients.get(swap.fromId);
    if (fromClient) toast(fromClient, `换座成功，你坐到了 ${toSeat + 1} 号位`, 'success');
    toast(client, `换座成功，你坐到了 ${fromSeat + 1} 号位`, 'success');
    broadcastRoom(room);
}

function stand(room, client) {
    if (room.status === 'playing') {
        toast(client, '对局进行中不能起身', 'error');
        return;
    }
    const seatIndex = seatIndexOf(room, client.id);
    if (seatIndex < 0) {
        toast(client, '你还没有入座', 'error');
        return;
    }
    room.seats[seatIndex] = null;
    room.spectators.push({ id: client.id, name: client.name, connected: true });
    normalizeTeamMode(room);
    broadcastRoom(room);
    toast(client, '你已起身，当前为观战状态');
}

// ---------------------------------------------------------------------------
// 断线处理
// ---------------------------------------------------------------------------

function handleDisconnect(client) {
    if (!client || !client.connected) return;
    client.connected = false;
    const room = rooms.get(client.roomId);
    if (room) {
        const seatIndex = seatIndexOf(room, client.id);
        const inSpectators = isSpectator(room, client.id);
        if (seatIndex >= 0) room.seats[seatIndex].connected = false;
        if (inSpectators) {
            const spec = room.spectators.find(s => s.id === client.id);
            if (spec) spec.connected = false;
        }
        if (room.status === 'playing' && seatIndex >= 0 && room.game) {
            room.game.takeoverWithAI(seatIndex);
            toastRoom(room, `${client.name} 掉线，AI 暂时托管其座位`, 'warning');
        }
        if (room.hostId === client.id) transferHost(room, client.id);
        cleanupIfEmpty(room);
        broadcastRoom(room);
    }
    // 30 秒内可用同一会话 token 无登录重连；超时后需要重新登录
    if (client.expiryTimer) clearTimeout(client.expiryTimer);
    client.expiryTimer = setTimeout(() => expireSession(client), SESSION_GRACE_MS);
}
function expireSession(client) {
    if (!client) return;
    client.expiryTimer = null;
    if (client.connected) return;
    dissolveDuoBySession(client.id, '队友已离线', true);
    const room = rooms.get(client.roomId);
    client.roomId = null;
    if (room) {
        const wasHost = room.hostId === client.id;
        removeMember(room, client.id, {});
        clearRoomTimer(room, client.id);
        if (rooms.has(room.id)) {
            if (!humanMembers(room).length) {
                dissolveRoom(room, '玩家已离线，房间解散');
            } else {
                if (wasHost) transferHost(room, client.id);
                cleanupIfEmpty(room);
                broadcastRoom(room);
            }
        }
    }
    cancelRankedQueue(client, false);
    clients.delete(client.id);
    if (sessionsByAccount.get(client.accountId) === client) sessionsByAccount.delete(client.accountId);
    client.ws = null;
}

// ---------------------------------------------------------------------------
// HTTP / WebSocket 入口
// ---------------------------------------------------------------------------

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};
const STATIC_FILES = new Set(['/index.html', '/PROTOCOL.md']);

const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clients.size, uptime: process.uptime() }));
        return;
    }
    if (pathname === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ name: 'UNO 多人服务器', port: PORT, ips: lanIPs() }));
        return;
    }

    let filePath = null;
    if (pathname === '/' || pathname === '/index.html') {
        filePath = path.join(ROOT, 'index.html');
    } else if (STATIC_FILES.has(pathname)) {
        filePath = path.join(ROOT, pathname.slice(1));
    }
    if (!filePath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
    }
    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('无法读取 index.html，请确认它与 server.js 在同一目录。');
            return;
        }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        });
        res.end(data);
    });
});

httpServer.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const conn = new WSConnection(socket, head);
    conn.ip = normalizeClientIp(
        (req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0] : '')
        || (req.socket && req.socket.remoteAddress)
        || ''
    );
    conn.onmessage = raw => handleMessage(conn, raw);
    conn.onclose = () => {
        for (const [requestId, pendingConn] of pendingRegistrationConns) {
            if (pendingConn === conn) pendingRegistrationConns.delete(requestId);
        }
        const client = conn.client;
        if (client && client.ws === conn) handleDisconnect(client);
    };
});

// 心跳
const heartbeat = setInterval(() => {
    for (const client of clients.values()) {
        if (!client.connected || !client.ws) continue;
        if (client.ws.alive === false) {
            client.ws.terminate();
            continue;
        }
        client.ws.ping();
    }
}, 30000);
heartbeat.unref && heartbeat.unref();

function lanIPs() {
    const out = [];
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const info of interfaces[name] || []) {
            if (info && info.family === 'IPv4' && !info.internal) out.push(info.address);
        }
    }
    return out;
}

function start() {
    httpServer.listen(PORT, HOST, () => {
        const ips = lanIPs();
        console.log('');
        console.log('==============================================');
        console.log('       UNO 多人服务器已启动');
        console.log('==============================================');
        console.log(`  本机访问:    http://127.0.0.1:${PORT}`);
        if (ips.length) {
            for (const ip of ips) console.log(`  局域网访问:  http://${ip}:${PORT}   （把这个地址发给朋友）`);
        } else {
            console.log('  未检测到局域网 IPv4 地址');
        }
        console.log(`  客户端也可手动输入服务器 IP: <ip>:${PORT}`);
        console.log('  按 Ctrl+C 停止服务器');
        console.log('==============================================');
        console.log('');
    });
}

if (require.main === module) {
    start();
}

process.on('SIGINT', () => {
    console.log('\n正在关闭服务器…');
    for (const room of rooms.values()) {
        if (room.game) room.game.destroy();
    }
    clearInterval(heartbeat);
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
});

module.exports = {
    httpServer,
    start,
    rooms,
    clients,
    WSConnection
};
