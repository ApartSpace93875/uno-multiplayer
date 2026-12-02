'use strict';

/**
 * 服务端端到端测试：node test/server.e2e.js
 * 同进程启动真实 server.js（临时账号文件 + 缩短匹配/会话宽限），模拟真实 WebSocket 客户端：
 * 账号、房间、观战、积分、2v2 组队、排位匹配、管理员、个人设置、重连/过期。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 34000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws`;
const ACCOUNTS_FILE = path.join(os.tmpdir(), `uno-e2e-accounts-${Date.now()}.json`);

process.env.PORT = String(PORT);
process.env.UNO_SPEED = '0.02';
process.env.MATCH_WAIT_MS = '500';
process.env.SESSION_GRACE_MS = '600';
process.env.REGISTRATION_IP_LIMIT = '999';
process.env.REGISTRATION_IP_PREFIX = '32';
process.env.ACCOUNTS_FILE = ACCOUNTS_FILE;
const serverModule = require('../server');

const clients = [];

class TestClient {
    constructor(name) {
        this.name = name;
        this.username = name;
        this.password = '123456';
        this.token = '';
        this.user = null;
        this.ws = null;
        this.messages = [];
        this.waiters = [];
        this.lastGame = null;
        this.lastRoom = null;
        this.lastLobby = null;
        this.lastDuo = null;
        this.bot = false;
        this.lastActRev = -1;
        this.loggedOut = null;
        this.authError = null;
        this.pendingInvites = [];
    }

    connect() {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(WS);
            this.ws = ws;
            const timer = setTimeout(() => reject(new Error(`${this.name} 连接超时`)), 5000);
            ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); });
            ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`${this.name} ws error`)); });
            ws.addEventListener('close', () => { this.closed = true; });
            ws.addEventListener('message', event => {
                let msg;
                try { msg = JSON.parse(event.data); } catch (err) { return; }
                this._onMessage(msg);
            });
        });
    }

    _onMessage(msg) {
        this.messages.push(msg);
        if (msg.t === 'game') this.lastGame = msg.game;
        if (msg.t === 'room') this.lastRoom = msg.room;
        if (msg.t === 'lobby') { this.lastLobby = msg; if (msg.duo !== undefined) this.lastDuo = msg.duo; }
        if (msg.t === 'auth') { this.token = msg.token; this.user = msg.user; }
        if (msg.t === 'authError') this.authError = msg.message;
        if (msg.t === 'loggedOut') this.loggedOut = msg;
        if (msg.t === 'teamInvite') this.pendingInvites.push(msg);
        if (msg.t === 'duoStatus') this.lastDuo = msg.duo;
        for (let i = 0; i < this.waiters.length; i++) {
            const waiter = this.waiters[i];
            if (!waiter.used && waiter.pred(msg)) {
                waiter.used = true;
                this.waiters.splice(i, 1);
                clearTimeout(waiter.timer);
                waiter.resolve(msg);
                i -= 1;
            }
        }
        if (this.bot && msg.t === 'game') this._maybeAct(msg.game);
    }

    waitFor(pred, timeout = 8000, label = '') {
        for (const msg of this.messages) {
            if (!msg._used && pred(msg)) { msg._used = true; return Promise.resolve(msg); }
        }
        return new Promise((resolve, reject) => {
            const waiter = { pred, used: false, resolve: null, timer: null };
            waiter.timer = setTimeout(() => {
                const idx = this.waiters.indexOf(waiter);
                if (idx >= 0) this.waiters.splice(idx, 1);
                reject(new Error(`${this.name} 等待超时：${label || pred.toString()}`));
            }, timeout);
            waiter.resolve = msg => { msg._used = true; resolve(msg); };
            this.waiters.push(waiter);
        });
    }

    send(obj) {
        if (!this.ws || this.ws.readyState !== 1) return;
        this.ws.send(JSON.stringify(obj));
    }
    close() {
        try { this.ws && this.ws.close(); } catch (err) { /* ignore */ }
    }

    _maybeAct(game) {
        if (!game || game.phase !== 'playing') return;
        if (game.revision === this.lastActRev) return;
        const me = game.players.find(p => p.isYou);
        if (!me || game.currentSeat !== me.seat) return;
        this.lastActRev = game.revision;
        if (game.prompt) {
            if (game.prompt.type === 'color') this.send({ t: 'chooseColor', color: 'red' });
            else if (game.prompt.type === 'challenge') this.send({ t: 'challenge', accept: false });
            else if (game.prompt.type === 'dump') this.send({ t: 'dumpDecision', confirm: true });
            else if (game.prompt.type === 'drawn') this.send({ t: 'drawnDecision', play: false });
            return;
        }
        if (game.playableCardIds && game.playableCardIds.length > 0) {
            this.send({ t: 'play', cardId: game.playableCardIds[0] });
            return;
        }
        if (game.canDraw) this.send({ t: 'draw' });
    }
}

async function connectClient(name) {
    const client = new TestClient(name);
    clients.push(client);
    await client.connect();
    return client;
}
async function registerClient(name, password = '123456') {
    const client = await connectClient(name);
    client.password = password;
    client.send({ t: 'register', username: name, password });
    const auth = await client.waitFor(m => m.t === 'auth' || m.t === 'authError', 5000, '注册');
    if (auth.t === 'authError') throw new Error('注册失败：' + auth.message);
    await client.waitFor(m => m.t === 'lobby', 5000, '注册后大厅');
    return client;
}
async function loginClient(name, password = '123456') {
    const client = await connectClient(name);
    client.send({ t: 'login', username: name, password });
    const auth = await client.waitFor(m => m.t === 'auth' || m.t === 'authError', 5000, '登录');
    if (auth.t === 'authError') { client.authError = auth.message; return client; }
    await client.waitFor(m => m.t === 'lobby', 5000, '登录后大厅');
    return client;
}
async function resumeClient(token, label = 'resume') {
    const client = await connectClient(label);
    client.send({ t: 'resume', token });
    await client.waitFor(m => m.t === 'auth' || m.t === 'authError', 5000, 'resume');
    return client;
}

function roomMsg(client, pred = () => true, timeout = 6000) {
    return client.waitFor(m => m.t === 'room' && m.room && pred(m.room), timeout, 'room');
}
function gameOver(client, timeout = 90000) {
    return client.waitFor(m => m.t === 'game' && m.game && m.game.phase === 'over', timeout, 'game over');
}
async function waitHealth() {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        try { if ((await fetch(`${BASE}/health`)).ok) return; } catch (err) { /* retry */ }
        await sleep(100);
    }
    throw new Error('服务器未能启动');
}

async function main() {
    serverModule.start();
    await waitHealth();

    // ---------- HTTP ----------
    const health = await (await fetch(`${BASE}/health`)).json();
    assert.ok(health.ok);
    const page = await fetch(`${BASE}/`);
    assert.strictEqual(page.status, 200);
    assert.ok((await page.text()).includes('screen-login'));

    // ---------- 注册 / 登录 / 机器人不能登录 / 排行榜 ----------
    const host = await registerClient('房主甲');
    assert.ok(host.user.id && host.user.role === 'user');
    const botTry = await connectClient('bot-try');
    botTry.send({ t: 'login', username: '机器人01', password: '123456' });
    const botDenied = await botTry.waitFor(m => m.t === 'authError', 5000, '机器人登录');
    assert.ok(/机器人/.test(botDenied.message));
    botTry.close();
    host.send({ t: 'getLeaderboard' });
    const lb0 = await host.waitFor(m => m.t === 'leaderboard', 5000, '排行榜');
    assert.ok(lb0.entries.some(e => e.isBot) && lb0.entries.length >= 10);
    assert.ok(lb0.entries.findIndex(r => r.name === 'guzixi') >= 0, '排行榜应含超级管理员');

    // ---------- 房间：选座 / 权限 / 转让 / 观战 / 2v2 / 积分 ----------
    host.send({ t: 'createRoom', roomName: '测试房', mode: 'classic' });
    const created = await roomMsg(host);
    assert.strictEqual(created.room.you.isHost, true);
    assert.strictEqual(created.room.pointsEnabled, true);
    const roomId = created.room.id;

    const guest = await registerClient('玩家乙');
    guest.send({ t: 'joinRoom', roomId });
    await roomMsg(guest);
    guest.send({ t: 'sit', seat: 1 });
    await roomMsg(guest, r => r.you.seat === 1);
    const third = await registerClient('玩家丙');
    third.send({ t: 'joinRoom', roomId });
    await roomMsg(third);
    third.send({ t: 'sit', seat: 2 });
    await roomMsg(third, r => r.you.seat === 2);
    const spectator = await registerClient('观战丁');
    spectator.send({ t: 'joinRoom', roomId });
    await roomMsg(spectator);
    assert.strictEqual(spectator.lastRoom.you.isSpectator, true);

    guest.send({ t: 'setMode', mode: 'happy' });
    const nonHostMode = await guest.waitFor(m => (m.t === 'toast' || m.t === 'error') && /房主/.test(m.message), 5000, '非房主设置');
    assert.ok(nonHostMode);
    guest.send({ t: 'setRoomPoints', enabled: false });
    const nonHostPoints = await guest.waitFor(m => (m.t === 'toast' || m.t === 'error') && /房主/.test(m.message), 5000, '非房主积分');
    assert.ok(nonHostPoints);

    // 转让房主再转回
    host.send({ t: 'transferHost', targetId: guest.token });
    await roomMsg(guest, r => r.you.isHost === true, 6000);
    guest.send({ t: 'transferHost', targetId: host.token });
    await roomMsg(host, r => r.you.isHost === true, 6000);

    // 加 AI、开 2v2、开始
    host.send({ t: 'addAI', seat: 3 });
    await roomMsg(host, r => r.seats[3]);
    host.send({ t: 'setTeamMode', teamMode: '2v2' });
    await roomMsg(host, r => r.teamMode === '2v2');
    host.bot = true;
    guest.bot = true;
    third.bot = true;
    host.send({ t: 'start' });
    const hostGame = await host.waitFor(m => m.t === 'game', 6000, '房间开局');
    assert.strictEqual(hostGame.game.players.length, 4);
    assert.strictEqual(hostGame.room.ranked, false);
    const specGame = await spectator.waitFor(m => m.t === 'game', 6000, '观战对局');
    assert.strictEqual(specGame.game.hand, null);
    assert.ok(Array.isArray(specGame.game.revealAll) && specGame.game.revealAll.length === 4, '观战者可见全场手牌');
    await gameOver(host, 90000);
    const settledRoom = await roomMsg(host, r => !!r.lastResult, 8000);
    assert.ok(Array.isArray(settledRoom.room.lastResult.points) && settledRoom.room.lastResult.points.length === 4);
    assert.strictEqual(settledRoom.room.lastResult.points.reduce((s, p) => s + p.delta, 0), 0, '房间对局积分零和');

    host.send({ t: 'dissolveRoom' });
    for (const c of [guest, third, spectator]) await c.waitFor(m => m.t === 'roomClosed', 6000, '房间解散');
    await host.waitFor(m => m.t === 'lobby', 6000, '房主回主界面');

    // ---------- 房间关闭积分 ----------
    const pHost = await registerClient('积分房主');
    pHost.bot = true;
    pHost.send({ t: 'createRoom', roomName: '不计分房', mode: 'classic' });
    const pRoom = await roomMsg(pHost);
    pHost.send({ t: 'setRoomPoints', enabled: false });
    const pRoomOff = await roomMsg(pHost, r => r.pointsEnabled === false);
    assert.ok(pRoomOff);
    pHost.send({ t: 'addAI', seat: 1 });
    pHost.send({ t: 'addAI', seat: 2 });
    pHost.send({ t: 'addAI', seat: 3 });
    await roomMsg(pHost, r => r.seats[3]);
    pHost.send({ t: 'start' });
    await pHost.waitFor(m => m.t === 'game', 6000, '不计分房开局');
    await gameOver(pHost, 90000);
    const pSettled = await roomMsg(pHost, r => !!r.lastResult, 8000);
    assert.ok(!pSettled.room.lastResult.points, '关闭积分后不应结算积分');
    pHost.send({ t: 'getLeaderboard' });
    const lbPoints = await pHost.waitFor(m => m.t === 'leaderboard', 5000);
    assert.strictEqual(lbPoints.entries.find(e => e.name === '积分房主').points, pHost.user.points, '不计分房间不改变积分');
    pHost.send({ t: 'leaveRoom' });
    await pHost.waitFor(m => m.t === 'lobby', 5000);
    pHost.close();

    // ---------- 2v2 组队邀请 + 组队排位 ----------
    const teamA = await registerClient('组队甲');
    const teamB = await registerClient('组队乙');
    teamA.send({ t: 'getOnlineUsers' });
    const online = await teamA.waitFor(m => m.t === 'onlineUsers', 5000);
    assert.ok(online.users.some(u => u.accountId === teamB.user.id));
    assert.ok(!online.users.some(u => u.name.startsWith('机器人')));
    teamA.send({ t: 'inviteTeammate', targetId: teamB.user.id });
    const invite = await teamB.waitFor(m => m.t === 'teamInvite', 5000, '队友邀请');
    assert.strictEqual(invite.fromName, '组队甲');
    teamB.send({ t: 'respondTeamInvite', inviteId: invite.inviteId, accept: true });
    await teamA.waitFor(m => m.t === 'duoStatus' && m.duo && m.duo.members.length === 2, 5000, '组队成功');
    await teamB.waitFor(m => m.t === 'duoStatus' && m.duo && m.duo.members.length === 2, 5000, '组队成功');
    teamA.send({ t: 'queue', gameMode: 'classic', teamMode: '2v2' });
    await teamA.waitFor(m => m.t === 'queueStatus' && m.status === 'queued', 5000, '组队排队');
    await teamB.waitFor(m => m.t === 'queueStatus' && m.status === 'queued', 5000, '队友排队状态');
    const tgA = await teamA.waitFor(m => m.t === 'game', 10000, '组队匹配');
    const tgB = await teamB.waitFor(m => m.t === 'game', 10000, '组队匹配');
    assert.strictEqual(tgA.room.id, tgB.room.id);
    assert.strictEqual(tgA.game.teamMode, '2v2');
    const meA = tgA.game.players.find(p => p.isYou);
    const meB = tgB.game.players.find(p => p.isYou);
    assert.strictEqual(meA.team, meB.team, '预组队队友同队');
    teamA.send({ t: 'logout' });
    teamB.send({ t: 'logout' });
    await teamA.waitFor(m => m.t === 'loggedOut', 5000);
    await teamB.waitFor(m => m.t === 'loggedOut', 5000);

    // ---------- 排位：人类匹配 / 机器人补位 / 积分零和 / 模式隔离 ----------
    const rankA = await registerClient('排位甲');
    const rankB = await registerClient('排位乙');
    rankA.bot = true;
    rankB.bot = true;
    const rankBefore = rankA.user.points;
    rankA.send({ t: 'queue', gameMode: 'classic', teamMode: 'solo' });
    await rankA.waitFor(m => m.t === 'queueStatus' && m.status === 'queued', 5000);
    await sleep(80);
    rankB.send({ t: 'queue', gameMode: 'classic', teamMode: 'solo' });
    const rgA = await rankA.waitFor(m => m.t === 'game', 10000, '排位匹配');
    const rgB = await rankB.waitFor(m => m.t === 'game', 10000, '排位匹配');
    assert.strictEqual(rgA.room.id, rgB.room.id);
    assert.strictEqual(rgA.room.ranked, true);
    assert.strictEqual(rgA.game.players.length, 4);
    assert.ok(rgA.game.players.some(p => p.kind === 'ai'));
    const rEndA = await rankA.waitFor(m => m.t === 'rankedEnd', 90000, '排位结算');
    const rEndB = await rankB.waitFor(m => m.t === 'rankedEnd', 90000, '排位结算');
    assert.ok(rEndA.points.length === 4);
    assert.strictEqual(rEndA.points.reduce((s, p) => s + p.delta, 0), 0, '排位积分零和');
    const myDelta = rEndA.points.find(p => p.accountId === rankA.user.id);
    assert.strictEqual(rEndA.user.points, rankBefore + myDelta.delta);
    assert.ok(rEndA.rooms.every(r => !r.ranked), '排位房间不显示在房间列表');

    const isoA = await registerClient('隔离甲');
    const isoB = await registerClient('隔离乙');
    isoA.send({ t: 'queue', gameMode: 'classic', teamMode: 'solo' });
    isoB.send({ t: 'queue', gameMode: 'happy', teamMode: 'solo' });
    const igA = await isoA.waitFor(m => m.t === 'game', 10000);
    const igB = await isoB.waitFor(m => m.t === 'game', 10000);
    assert.strictEqual(igA.game.mode, 'classic');
    assert.strictEqual(igB.game.mode, 'happy');
    assert.notStrictEqual(igA.room.id, igB.room.id, '不同模式不混排');
    isoA.send({ t: 'logout' });
    isoB.send({ t: 'logout' });
    await isoA.waitFor(m => m.t === 'loggedOut', 5000);
    await isoB.waitFor(m => m.t === 'loggedOut', 5000);

    // ---------- 超级管理员 / 管理员权限 ----------
    const superClient = await loginClient('guzixi', 'guzixi123');
    assert.strictEqual(superClient.user.role, 'superadmin');
    superClient.send({ t: 'adminListUsers', search: '' });
    const adminList = await superClient.waitFor(m => m.t === 'adminUsers', 5000);
    assert.ok(adminList.entries.some(e => e.role === 'superadmin' && e.isSelf));

    const managed = await registerClient('管理目标');
    const managedId = managed.user.id;
    superClient.send({ t: 'adminSetPoints', userId: managedId, points: 2345 });
    await managed.waitFor(m => m.t === 'profileUpdated' && m.user.points === 2345, 6000, '管理员改积分');
    superClient.send({ t: 'adminRenameUser', userId: managedId, username: '管理目标改' });
    await managed.waitFor(m => m.t === 'profileUpdated' && m.user.name === '管理目标改', 6000, '管理员改名');
    superClient.send({ t: 'adminResetPassword', userId: managedId, newPassword: 'newpass9' });
    await sleep(120);
    managed.send({ t: 'logout' });
    await managed.waitFor(m => m.t === 'loggedOut', 5000);
    const managed2 = await loginClient('管理目标改', 'newpass9');
    assert.ok(managed2.user, '管理员重置后的新密码可登录');
    // 封禁
    superClient.send({ t: 'adminSetBanned', userId: managedId, banned: true });
    const bannedOut = await managed2.waitFor(m => m.t === 'loggedOut', 5000, '封禁下线');
    assert.ok(/封禁/.test(bannedOut.reason || ''));
    const bannedTry = await loginClient('管理目标改', 'newpass9');
    assert.ok(bannedTry.authError && /封禁/.test(bannedTry.authError), '封禁用户不能登录');
    bannedTry.close();
    // 解封 + 提升管理员
    superClient.send({ t: 'adminSetBanned', userId: managedId, banned: false });
    await sleep(120);
    superClient.send({ t: 'adminSetRole', userId: managedId, role: 'admin' });
    await sleep(120);
    const managed3 = await loginClient('管理目标改', 'newpass9');
    assert.strictEqual(managed3.user.role, 'admin', '应成为管理员');
    managed3.send({ t: 'adminSetPoints', userId: superClient.user.id, points: 0 });
    const adminDenied = await managed3.waitFor(m => (m.t === 'toast' || m.t === 'error') && /权限/.test(m.message), 5000, '管理员不能操作超管');
    assert.ok(adminDenied);
    managed3.send({ t: 'adminSetRole', userId: managed3.user.id, role: 'admin' });
    const roleDenied = await managed3.waitFor(m => (m.t === 'toast' || m.t === 'error') && /超级管理员/.test(m.message), 5000, '只有超管可设置管理员');
    assert.ok(roleDenied);
    managed3.send({ t: 'adminSetPoints', userId: managedId, points: 2000 });
    await managed3.waitFor(m => m.t === 'profileUpdated' && m.user.points === 2000, 5000, '管理员改自己积分');
    superClient.send({ t: 'adminSetRole', userId: managedId, role: 'user' });
    await sleep(120);

    // ---------- 注册限制 / 审批 / 批量注册 ----------
    // 调低为 0：同一 IP 的任何新注册都需要审批
    superClient.send({ t: 'adminSetRegistrationPolicy', limit: 0, prefix: 32 });
    const policyMsg = await superClient.waitFor(m => m.t === 'registrationPolicy', 5000, '注册策略');
    assert.strictEqual(policyMsg.policy.registrationIpLimit, 0);
    assert.strictEqual(policyMsg.policy.registrationIpPrefix, 32);

    const pendingClient = await connectClient('待审批用户');
    pendingClient.send({ t: 'register', username: '待审批用户', password: '123456' });
    const needApproval = await pendingClient.waitFor(m => m.t === 'authError' && m.code === 'IP_LIMIT_NEEDS_APPROVAL', 5000, '需要审批');
    assert.ok(needApproval);
    pendingClient.send({
        t: 'register', username: '待审批用户', password: '123456',
        verifyMessage: '同一局域网的同学，需要第二个账号一起玩'
    });
    const pendingMsg = await pendingClient.waitFor(m => m.t === 'authPending', 5000, '提交审批');
    assert.ok(pendingMsg.requestId);
    superClient.send({ t: 'adminListPendingRegistrations' });
    const pendingList = await superClient.waitFor(m => m.t === 'adminPendingRegistrations', 5000, '待审批列表');
    assert.ok(pendingList.entries.some(e => e.id === pendingMsg.requestId && /同学/.test(e.message)));
    superClient.send({ t: 'adminApproveRegistration', requestId: pendingMsg.requestId });
    const approvedAuth = await pendingClient.waitFor(m => m.t === 'auth', 6000, '审批通过自动登录');
    assert.strictEqual(approvedAuth.user.name, '待审批用户');
    await pendingClient.waitFor(m => m.t === 'lobby', 5000, '审批通过大厅');

    const rejectClient = await connectClient('被拒用户');
    rejectClient.send({
        t: 'register', username: '被拒用户', password: '123456',
        verifyMessage: '测试一下审批拒绝流程是否正常'
    });
    const rejectPending = await rejectClient.waitFor(m => m.t === 'authPending', 5000, '提交被拒审批');
    superClient.send({ t: 'adminRejectRegistration', requestId: rejectPending.requestId, reason: '验证消息不充分' });
    const rejected = await rejectClient.waitFor(m => m.t === 'registrationRejected', 5000, '审批拒绝');
    assert.ok(/验证消息/.test(rejected.reason));

    // 批量注册（超级管理员）
    superClient.send({
        t: 'adminBatchRegister', prefix: '批量', start: 1, count: 3, digits: 2,
        passwordMode: 'random'
    });
    const batch = await superClient.waitFor(m => m.t === 'adminBatchResult', 8000, '批量注册结果');
    assert.strictEqual(batch.created.length, 3);
    assert.ok(batch.created.every(u => /^批量\d{2}$/.test(u.username) && u.password.length === 10));
    const batchLogin = await loginClient(batch.created[0].username, batch.created[0].password);
    assert.ok(batchLogin.user, '批量账号可登录');
    superClient.send({
        t: 'adminBatchRegister', prefix: '固定', start: 7, count: 1, digits: 2,
        passwordMode: 'fixed', password: 'fixed1234'
    });
    const batchFixed = await superClient.waitFor(m => m.t === 'adminBatchResult', 8000, '固定密码批量注册');
    assert.strictEqual(batchFixed.created.length, 1);
    assert.strictEqual(batchFixed.created[0].username, '固定07');
    const fixedLogin = await loginClient('固定07', 'fixed1234');
    assert.ok(fixedLogin.user, '固定初始密码批量账号可登录');

    // 普通管理员不能改注册策略，只有超管可以
    superClient.send({ t: 'adminSetRole', userId: managedId, role: 'admin' });
    await sleep(150);
    managed3.send({ t: 'adminSetRegistrationPolicy', limit: 5, prefix: 24 });
    const policyDenied = await managed3.waitFor(m => (m.t === 'toast' || m.t === 'error') && /超级管理员/.test(m.message), 5000, '管理员不能改注册策略');
    assert.ok(policyDenied);
    // 恢复较高上限，避免影响后续注册测试
    superClient.send({ t: 'adminSetRegistrationPolicy', limit: 20, prefix: 32 });
    try {
        await superClient.waitFor(m => m.t === 'registrationPolicy', 5000, '恢复策略');
    } catch (err) {
        console.error('调试超级管理员最近消息:', JSON.stringify(superClient.messages.slice(-8).map(m => ({ t: m.t, message: m.message, policy: m.policy }))));
        throw err;
    }

    // ---------- 个人设置：改用户名 / 改密码 / 注销 ----------
    const settings = await registerClient('设置用户');
    settings.send({ t: 'updateProfile', username: '设置用户改' });
    await settings.waitFor(m => m.t === 'profileUpdated' && m.user.name === '设置用户改', 5000, '修改用户名');
    settings.send({ t: 'changePassword', oldPassword: '123456', newPassword: 'pass5678' });
    await settings.waitFor(m => m.t === 'toast' && /密码已修改/.test(m.message), 5000, '修改密码');
    settings.send({ t: 'logout' });
    await settings.waitFor(m => m.t === 'loggedOut', 5000);
    const settings2 = await loginClient('设置用户改', 'pass5678');
    assert.ok(settings2.user, '新密码登录');
    settings2.send({ t: 'deleteAccount', password: 'pass5678' });
    await settings2.waitFor(m => m.t === 'loggedOut', 5000, '注销账号');
    const deletedTry = await loginClient('设置用户改', 'pass5678');
    assert.ok(deletedTry.authError, '注销后账号不能登录');
    deletedTry.close();

    // ---------- 重连 & 会话过期 ----------
    const reconnect = await registerClient('重连玩家');
    reconnect.send({ t: 'createRoom', roomName: '重连房', mode: 'classic' });
    const reconnectRoom = await roomMsg(reconnect);
    reconnect.close();
    await sleep(200);
    const resumed = await resumeClient(reconnect.token, 'resume-room');
    assert.strictEqual(resumed.user.id, reconnect.user.id);
    const restored = await resumed.waitFor(m => m.t === 'room', 8000, '恢复房间');
    assert.strictEqual(restored.room.id, reconnectRoom.room.id);
    resumed.send({ t: 'leaveRoom' });
    await resumed.waitFor(m => m.t === 'lobby', 5000);

    const expiry = await registerClient('过期玩家');
    expiry.close();
    await sleep(1000);
    const expired = await resumeClient(expiry.token, 'resume-expired');
    assert.ok(expired.authError && /过期|重新登录/.test(expired.authError));

    // ---------- 登出后同一连接重新登录 ----------
    const relogin = await registerClient('重登玩家');
    relogin.send({ t: 'logout' });
    await relogin.waitFor(m => m.t === 'loggedOut', 5000);
    relogin.send({ t: 'login', username: '重登玩家', password: '123456' });
    const reloginAuth = await relogin.waitFor(m => m.t === 'auth', 5000, '同连接重登');
    assert.strictEqual(reloginAuth.user.name, '重登玩家');

    console.log('\n服务端端到端测试全部通过 ✓');
    return 0;
}

main()
    .then(code => {
        for (const client of clients) client.close();
        try { fs.unlinkSync(ACCOUNTS_FILE); } catch (err) { /* ignore */ }
        setTimeout(() => process.exit(code || 0), 100);
    })
    .catch(err => {
        console.error('\n端到端测试失败:', err && err.stack ? err.stack : err);
        for (const client of clients) client.close();
        try { fs.unlinkSync(ACCOUNTS_FILE); } catch (err2) { /* ignore */ }
        setTimeout(() => process.exit(1), 100);
    });
