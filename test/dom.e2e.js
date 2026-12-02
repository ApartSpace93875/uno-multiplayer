'use strict';

/**
 * DOM 集成测试（可选）：用 jsdom 真实执行 index.html 的内联脚本，
 * 连接真实 server.js，模拟两名玩家建局、选座、开始、自动对局到结算，
 * 校验指示环、自己座位在下方、结算弹窗等真实 DOM 行为。
 *
 * 依赖 jsdom（仅测试用，不属于运行依赖）：
 *   npm install jsdom --no-save
 * 然后：node test/dom.e2e.js
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 36000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const ACCOUNTS_FILE = path.join(os.tmpdir(), `uno-dom-accounts-${Date.now()}.json`);
process.env.PORT = String(PORT);
process.env.UNO_SPEED = '0.03';
process.env.MATCH_WAIT_MS = '800';
process.env.SESSION_GRACE_MS = '5000';
process.env.REGISTRATION_IP_LIMIT = '999';
process.env.REGISTRATION_IP_PREFIX = '32';
process.env.ACCOUNTS_FILE = ACCOUNTS_FILE;

let JSDOM;
try {
    JSDOM = require(path.join(__dirname, '..', '.tmp-jsdom', 'node_modules', 'jsdom')).JSDOM;
} catch (err) {
    try { JSDOM = require('jsdom').JSDOM; } catch (err2) {
        console.log('未安装 jsdom，跳过 DOM 集成测试（npm install jsdom --no-save 后可运行）');
        process.exit(0);
    }
}

const serverModule = require('../server');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const doms = [];

function createWindow() {
    const dom = new JSDOM(HTML, {
        url: `${BASE}/`,
        runScripts: 'dangerously',
        pretendToBeVisual: true,
        beforeParse(window) {
            window.WebSocket = WebSocket;
        }
    });
    doms.push(dom);
    return dom;
}

async function waitFor(fn, timeout, label) {
    const deadline = Date.now() + timeout;
    let lastErr = null;
    while (Date.now() < deadline) {
        try {
            const value = await fn();
            if (value) return value;
        } catch (err) { lastErr = err; }
        await sleep(80);
    }
    throw new Error('等待超时：' + label + (lastErr ? ' / ' + lastErr.message : ''));
}

const doc = dom => dom.window.document;
const active = (dom, id) => doc(dom).getElementById(id).classList.contains('active');
const q = (dom, sel) => doc(dom).querySelector(sel);
const qa = (dom, sel) => Array.from(doc(dom).querySelectorAll(sel));
const click = (dom, sel) => {
    const el = q(dom, sel);
    if (!el) throw new Error('找不到元素：' + sel);
    el.click();
    return el;
};
const text = (dom, id) => {
    const el = doc(dom).getElementById(id);
    return el ? el.textContent.trim() : '';
};

function ringSnapshot(dom) {
    const ring = doc(dom).getElementById('turnRing');
    const slotMap = { seatDown: 0, seatLeft: 1, seatUp: 2, seatRight: 3 };
    let activeSlot = null;
    for (const slot of Object.keys(slotMap)) {
        if (doc(dom).querySelector('#' + slot + ' .game-seat.active')) { activeSlot = slot; break; }
    }
    return {
        on: ring.classList.contains('on'),
        angle: ring.style.getPropertyValue('--ring-angle'),
        color: ring.style.getPropertyValue('--ring-color'),
        activeSlot,
        expectedAngle: activeSlot ? [180, 270, 0, 90][slotMap[activeSlot]] : null,
        colorName: text(dom, 'gameColorName')
    };
}

async function registerPlayer(dom, username) {
    await waitFor(() => active(dom, 'screen-login'), 15000, username + ' 登录页');
    await waitFor(() => text(dom, 'connectStatus').indexOf('已连接') >= 0, 15000, username + ' 连接服务器');
    doc(dom).getElementById('inputUsername').value = username;
    doc(dom).getElementById('inputPassword').value = '123456';
    click(dom, '[data-act="pickAuthMode"][data-auth-mode="register"]');
    click(dom, '[data-act="authSubmit"]');
    await waitFor(() => active(dom, 'screen-main'), 10000, username + ' 进入主界面');
}

async function loginPlayer(dom, username, password) {
    await waitFor(() => active(dom, 'screen-login'), 15000, username + ' 登录页');
    await waitFor(() => text(dom, 'connectStatus').indexOf('已连接') >= 0, 15000, username + ' 连接服务器');
    doc(dom).getElementById('inputUsername').value = username;
    doc(dom).getElementById('inputPassword').value = password;
    click(dom, '[data-act="pickAuthMode"][data-auth-mode="login"]');
    click(dom, '[data-act="authSubmit"]');
    await waitFor(() => active(dom, 'screen-main'), 10000, username + ' 登录进入主界面');
}

function clickInviteFor(dom, name) {
    const rows = qa(dom, '#duoBody .duo-user-row');
    for (const row of rows) {
        if (String(row.textContent || '').indexOf(name) < 0) continue;
        const btn = row.querySelector('[data-act="inviteTeammate"]');
        if (btn && !btn.disabled) { btn.click(); return true; }
    }
    return false;
}

function ownTeamInGame(dom) {
    const tags = qa(dom, '#seatDown .tag').map(el => el.textContent.trim());
    return tags.find(t => t === 'A 队' || t === 'B 队') || '';
}

async function main() {
    serverModule.start();
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        try { if ((await fetch(`${BASE}/health`)).ok) break; } catch (err) { /* retry */ }
        await sleep(100);
    }

    const domA = createWindow();
    const domB = createWindow();
    await registerPlayer(domA, 'DOM甲');
    await registerPlayer(domB, 'DOM乙');
    click(domA, '[data-act="switchTab"][data-tab="rooms"]');
    click(domB, '[data-act="switchTab"][data-tab="rooms"]');

    // A 创建房间
    await waitFor(() => !!q(domA, '[data-act="createRoom"]'), 5000, 'A 房间页');
    doc(domA).getElementById('inputRoomName').value = 'DOM 测试房';
    click(domA, '[data-act="createRoom"]');
    await waitFor(() => active(domA, 'screen-room'), 10000, 'A 进入房间');
    await waitFor(() => /^[A-Z0-9]{4,8}$/.test(text(domA, 'roomIdText')), 5000, '房号');
    const code = text(domA, 'roomIdText');
    assert.ok(!q(domA, '[data-act="leaveRoom"]'), '房间界面不应有离开房间按钮');

    // 房主切换“是否计入积分”，非房主只读
    assert.ok(text(domA, 'roomPointsTag').indexOf('计入') >= 0, '默认计入积分');
    click(domA, '[data-act="setRoomPoints"][data-enabled="0"]');
    await waitFor(() => text(domA, 'roomPointsTag').indexOf('不计') >= 0, 5000, '关闭积分');
    click(domA, '[data-act="setRoomPoints"][data-enabled="1"]');
    await waitFor(() => text(domA, 'roomPointsTag').indexOf('计入') >= 0, 5000, '恢复积分');

    // B 进房、入座
    await waitFor(() => !!q(domB, `[data-room-id="${code}"]`), 8000, 'B 看到房间');
    click(domB, `[data-room-id="${code}"]`);
    await waitFor(() => active(domB, 'screen-room'), 8000, 'B 进入房间');
    await waitFor(() => !!q(domB, '#roomSeatLeft [data-act="sit"]'), 8000, 'B 可选座');
    click(domB, '#roomSeatLeft [data-act="sit"]');
    try {
        // 入座后 B 自己的座位会旋转到下方
        await waitFor(() => !!q(domB, '#roomSeatDown [data-act="stand"]'), 8000, 'B 已入座');

    // --- 房主在他人座位卡片上“转让房主” ---
    await waitFor(() => !!q(domA, '#roomSeatLeft [data-act="transferHost"]'), 8000, 'A 看到转让房主按钮');
    click(domA, '#roomSeatLeft [data-act="transferHost"]');
    await waitFor(() => doc(domA).getElementById('confirmOverlay').classList.contains('show'), 5000, '转让确认框');
    click(domA, '[data-act="confirmOk"]');
    await waitFor(() => !!q(domB, '[data-act="start"]'), 8000, 'B 成为新房主');
    assert.ok(!q(domA, '[data-act="start"]'), '转让后 A 不再是房主');
    // B 再把房主转回给 A（B 的视角里 A 在右侧）
    await waitFor(() => !!q(domB, '#roomSeatRight [data-act="transferHost"]'), 8000, 'B 看到转让房主按钮');
    click(domB, '#roomSeatRight [data-act="transferHost"]');
    await waitFor(() => doc(domB).getElementById('confirmOverlay').classList.contains('show'), 5000, 'B 转让确认框');
    click(domB, '[data-act="confirmOk"]');
    await waitFor(() => !!q(domA, '[data-act="start"]'), 8000, 'A 重新成为房主');
    } catch (err) {
        console.error('调试 B 左侧座位 HTML:', q(domB, '#roomSeatLeft') && q(domB, '#roomSeatLeft').innerHTML);
        console.error('调试 B toast:', text(domB, 'toastLayer'));
        console.error('调试 B 提示:', text(domB, 'roomHint'));
        console.error('调试 A 座位:', qa(domA, '.room-seat .seat-name').map(el => el.textContent));
        throw err;
    }

    // A 加两个 AI，开 2v2，开始
    await waitFor(() => !!q(domA, '#roomSeatUp [data-act="addAI"]'), 8000, 'A 加 AI');
    click(domA, '#roomSeatUp [data-act="addAI"]');
    await waitFor(() => !!q(domA, '#roomSeatRight [data-act="addAI"]'), 5000, 'A 加第二个 AI');
    click(domA, '#roomSeatRight [data-act="addAI"]');
    await waitFor(() => qa(domA, '#roomSeatUp .seat-card:not(.empty), #roomSeatRight .seat-card:not(.empty)').length === 2, 8000, '两个 AI');
    await waitFor(() => {
        const btn = q(domA, '[data-act="setTeamMode"][data-team="2v2"]');
        return btn && !btn.disabled;
    }, 5000, '2v2 可用');
    click(domA, '[data-act="setTeamMode"][data-team="2v2"]');
    await waitFor(() => q(domA, '[data-act="setTeamMode"][data-team="2v2"]').classList.contains('active'), 5000, '2v2 已选');
    click(domA, '[data-act="start"]');
    await waitFor(() => active(domA, 'screen-game'), 10000, 'A 进入对局');
    await waitFor(() => active(domB, 'screen-game'), 10000, 'B 进入对局');
    await waitFor(() => doc(domA).getElementById('countdownText').textContent.trim() === '', 15000, '倒数结束');

    // 自己座位在下方
    assert.ok(q(domA, '#seatDown .tag.you'), 'A 自己的座位应在下方');
    assert.ok(q(domB, '#seatDown .tag.you'), 'B 自己的座位应在下方');
    // 不应出现“离开房间”按钮
    assert.ok(!q(domA, '[data-act="leaveRoom"]'), '对局界面不应有离开房间按钮');
    assert.ok(!q(domB, '[data-act="leaveRoom"]'), '对局界面不应有离开房间按钮');
    // 对局中房主也能在他人座位卡片上转让房主
    assert.ok(q(domA, '.game-seat [data-act="transferHost"]'), '对局中房主应看到转让房主按钮');
    // 指示环出现且指向当前行动者
    await waitFor(() => ringSnapshot(domA).on, 10000, '指示环出现');
    const ring = ringSnapshot(domA);
    assert.ok(ring.activeSlot, '应高亮当前行动者');
    const normalized = ((parseFloat(ring.angle) % 360) + 360) % 360;
    assert.ok(Math.abs(normalized - ring.expectedAngle) < 0.6,
        `指示环角度应指向当前行动者：${JSON.stringify(ring)}`);
    assert.ok(ring.color, '指示环颜色应已设置');

    // 观战者进入对局：应能看到所有人的手牌
    const domC = createWindow();
    await registerPlayer(domC, 'DOM丙');
    click(domC, '[data-act="switchTab"][data-tab="rooms"]');
    await waitFor(() => !!q(domC, `[data-room-id="${code}"]`), 8000, 'C 看到房间');
    click(domC, `[data-room-id="${code}"]`);
    await waitFor(() => active(domC, 'screen-game'), 10000, 'C 进入观战');
    await waitFor(() => qa(domC, '#seatDown .mini-card, #seatLeft .mini-card, #seatUp .mini-card, #seatRight .mini-card').length >= 4, 8000, '观战者看到所有人手牌');
    await waitFor(() => qa(domC, '.observe-row').length >= 2, 8000, '观战明牌面板');
    assert.ok(text(domC, 'myHandHeader').indexOf('观战中') >= 0, '观战者手牌区显示观战状态');
    assert.strictEqual(qa(domC, '.observe-row').length, 4, '观战面板应列出全部 4 名玩家');
    assert.ok(qa(domC, '.observe-row .card').length >= 8, '观战面板应显示所有人的手牌');

    // 自动操作两名玩家直到结算
    let resultSeen = false;
    const deadline2 = Date.now() + 120000;
    let lastActionAt = Date.now();
    while (Date.now() < deadline2) {
        for (const dom of [domA, domB]) {
            if (doc(dom).getElementById('resultOverlay').classList.contains('show')) {
                resultSeen = true;
                continue;
            }
            const modal = doc(dom).getElementById('modalOverlay');
            if (modal.classList.contains('show')) {
                const btn = modal.querySelector('[data-act]');
                if (btn) { btn.click(); lastActionAt = Date.now(); continue; }
            }
            const card = q(dom, '#myHand .card.playable');
            if (card) { card.click(); lastActionAt = Date.now(); continue; }
            const draw = doc(dom).getElementById('drawPile');
            if (draw.classList.contains('can-draw')) { draw.click(); lastActionAt = Date.now(); }
        }
        if (resultSeen) break;
        if (Date.now() - lastActionAt > 45000) {
            for (const [label, dom] of [['A', domA], ['B', domB], ['C', domC]]) {
                console.error('调试 ' + label, JSON.stringify({
                    view: ['login', 'main', 'room', 'game'].filter(v => active(dom, 'screen-' + v)),
                    hint: text(dom, 'myHint'),
                    header: text(dom, 'myHandHeader'),
                    handCards: qa(dom, '#myHand .card').length,
                    playable: qa(dom, '#myHand .card.playable').length,
                    canDraw: doc(dom).getElementById('drawPile').classList.contains('can-draw'),
                    modal: doc(dom).getElementById('modalOverlay').classList.contains('show'),
                    modalActions: qa(dom, '#modalActions [data-act]').map(b => b.getAttribute('data-act')),
                    result: doc(dom).getElementById('resultOverlay').classList.contains('show')
                }));
            }
            for (const room of serverModule.rooms.values()) {
                const g = room.game;
                console.error('调试 server', JSON.stringify(g ? {
                    phase: g.phase, awaiting: g.awaiting, promptFor: g.promptFor,
                    current: g.currentPlayerIndex, seat: g.currentPlayer() && g.currentPlayer().seat,
                    names: g.players.map(p => p.name + ':' + p.kind + ':' + p.hand.length),
                    desk: g.deck.length, pendingDraw: g.pendingDraw, base: g.basePenalty,
                    playerStates: g.players.map(p => ({ seat: p.seat, kind: p.kind, hand: p.hand.length }))
                } : { noGame: true, status: room.status }));
            }
            throw new Error('45 秒内没有可执行操作，可能卡住');
        }
        await sleep(120);
    }
    assert.ok(resultSeen, '对局应产生结算弹窗');

    // 结算内容
    await sleep(400);
    assert.ok(text(domA, 'resultTitle').length > 0, '结算标题存在');
    assert.ok(doc(domA).getElementById('resultScores').textContent.length > 0, '结算分数表存在');
    assert.ok(q(domA, '[data-act="restartFromResult"]'), '房主结算弹窗应有再来一局');
    assert.ok(q(domA, '#resultScores .winner-row'), '结算应有获胜行');
    assert.ok(text(domA, 'resultScores').indexOf('积分') >= 0, '房间对局结算也应显示积分变化');

    // 回房间，展示上一局结果
    click(domA, '[data-act="closeResult"]');
    await waitFor(() => active(domA, 'screen-room'), 8000, '回房间');
    await waitFor(() => !!q(domA, '#roomCenter .last-result'), 8000, '房间展示上一局结果');

    // --- 房主解散房间，所有人回到主界面 ---
    await waitFor(() => !!q(domA, '#roomSide [data-act="dissolveRoom"]'), 5000, '房主解散按钮');
    click(domA, '#roomSide [data-act="dissolveRoom"]');
    await waitFor(() => doc(domA).getElementById('confirmOverlay').classList.contains('show'), 5000, '解散确认框');
    click(domA, '[data-act="confirmOk"]');
    for (const [label, dom] of [['A', domA], ['B', domB], ['C', domC]]) {
        await waitFor(() => active(dom, 'screen-main'), 8000, label + ' 回到主界面');
        assert.ok(!active(dom, 'screen-room') && !active(dom, 'screen-game'), label + ' 已离开房间界面');
    }

    // --- 排行榜 ---
    click(domA, '[data-act="switchTab"][data-tab="leaderboard"]');
    await waitFor(() => qa(domA, '#leaderboardBody tr').length >= 10, 8000, '排行榜数据');
    const lbText = text(domA, 'leaderboardBody');
    assert.ok(lbText.indexOf('机器人') >= 0, '排行榜应包含机器人');

    // --- 规则页 ---
    click(domA, '[data-act="switchTab"][data-tab="rules"]');
    assert.ok(doc(domA).getElementById('tab-rules').classList.contains('active'), '规则标签可切换');

    // --- 2v2 队友邀请 + 组队排位 ---
    click(domA, '[data-act="switchTab"][data-tab="ranked"]');
    click(domB, '[data-act="switchTab"][data-tab="ranked"]');
    click(domA, '[data-act="pickQueueTeamMode"][data-team-mode="2v2"]');
    click(domA, '[data-act="pickQueueGameMode"][data-game-mode="classic"]');
    click(domB, '[data-act="pickQueueTeamMode"][data-team-mode="2v2"]');
    click(domB, '[data-act="pickQueueGameMode"][data-game-mode="classic"]');
    await waitFor(() => !doc(domA).getElementById('duoPanel').classList.contains('hidden'), 5000, 'A 队友面板');
    await waitFor(() => qa(domA, '#duoBody .duo-user-row').length >= 1, 8000, 'A 在线玩家列表');
    await waitFor(() => clickInviteFor(domA, 'DOM乙'), 5000, 'A 邀请 B');
    await waitFor(() => doc(domB).getElementById('teamInviteOverlay').classList.contains('show'), 8000, 'B 收到邀请');
    click(domB, '[data-act="respondInvite"][data-accept="1"]');
    await waitFor(() => qa(domA, '#duoBody .duo-member').length === 2, 8000, 'A 组队成功');
    await waitFor(() => qa(domB, '#duoBody .duo-member').length === 2, 8000, 'B 组队成功');
    click(domA, '[data-act="startQueue"]');
    await waitFor(() => doc(domA).getElementById('queueStatusBox').classList.contains('queued'), 5000, 'A 进入组队匹配');
    await waitFor(() => active(domA, 'screen-game'), 15000, 'A 组队排位匹配成功');
    await waitFor(() => active(domB, 'screen-game'), 15000, 'B 组队排位匹配成功');
    assert.strictEqual(qa(domA, '.game-seat').length, 4, '排位应为 4 人局');
    await waitFor(() => doc(domA).getElementById('countdownText').textContent.trim() === '', 15000, '排位倒数结束');
    const teamOfA = ownTeamInGame(domA);
    const teamOfB = ownTeamInGame(domB);
    assert.ok(teamOfA && teamOfB, '对局应显示队伍标记');
    assert.strictEqual(teamOfA, teamOfB, '预组队队友应在同一队');

    // 排位自动对局到结算
    let rankedResult = false;
    const rankedDeadline = Date.now() + 120000;
    let rankedLastAction = Date.now();
    while (Date.now() < rankedDeadline) {
        for (const dom of [domA, domB]) {
            if (doc(dom).getElementById('resultOverlay').classList.contains('show')) { rankedResult = true; continue; }
            const modal = doc(dom).getElementById('modalOverlay');
            if (modal.classList.contains('show')) {
                const btn = modal.querySelector('[data-act]');
                if (btn) { btn.click(); rankedLastAction = Date.now(); continue; }
            }
            const card = q(dom, '#myHand .card.playable');
            if (card) { card.click(); rankedLastAction = Date.now(); continue; }
            const draw = doc(dom).getElementById('drawPile');
            if (draw.classList.contains('can-draw')) { draw.click(); rankedLastAction = Date.now(); }
        }
        if (rankedResult) break;
        if (Date.now() - rankedLastAction > 45000) throw new Error('排位对局 45 秒无操作，可能卡住');
        await sleep(120);
    }
    assert.ok(rankedResult, '排位对局应产生结算');
    await sleep(500);
    const pointsTable = text(domA, 'resultScores');
    assert.ok(pointsTable.indexOf('积分') >= 0, '排位结算应显示积分变化');
    click(domA, '[data-act="closeResult"]');
    await waitFor(() => active(domA, 'screen-main'), 8000, '排位结束回到主界面');
    assert.ok(doc(domA).getElementById('tab-ranked').classList.contains('active'), '排位结束应停在排位页');
    assert.ok(text(domA, 'mainUserPoints').length > 0, '顶栏显示积分');

    // --- 个人设置：修改用户名 ---
    click(domA, '[data-act="openSettings"]');
    await waitFor(() => doc(domA).getElementById('settingsOverlay').classList.contains('show'), 5000, '个人设置弹窗');
    doc(domA).getElementById('inputSettingsUsername').value = 'DOM甲改';
    click(domA, '[data-act="saveUsername"]');
    await waitFor(() => text(domA, 'mainUserName').indexOf('DOM甲改') >= 0, 8000, '修改用户名生效');
    click(domA, '[data-act="closeSettings"]');

    // --- 超级管理员登录，管理页可见 ---
    const domD = createWindow();
    await loginPlayer(domD, 'guzixi', 'guzixi123');
    assert.ok(!doc(domD).getElementById('tabBtnAdmin').classList.contains('hidden'), '超级管理员应看到管理标签');
    click(domD, '[data-act="switchTab"][data-tab="admin"]');
    await waitFor(() => qa(domD, '#adminUserBody tr').length >= 3, 8000, '管理页用户列表');
    const adminRowsText = text(domD, 'adminUserBody');
    assert.ok(adminRowsText.indexOf('DOM甲改') >= 0, '管理页应包含已改名用户');

    // --- 注册限制：0 名额 -> 填写验证消息 -> 管理员审批通过自动登录 ---
    doc(domD).getElementById('inputPolicyLimit').value = '0';
    doc(domD).getElementById('selectPolicyPrefix').value = '32';
    click(domD, '[data-act="adminSaveRegistrationPolicy"]');
    await waitFor(() => text(domD, 'toastLayer').indexOf('注册限制已更新') >= 0, 5000, '保存注册限制');

    const domE = createWindow();
    await waitFor(() => active(domE, 'screen-login'), 10000, 'E 登录页');
    await waitFor(() => text(domE, 'connectStatus').indexOf('已连接') >= 0, 10000, 'E 连接服务器');
    doc(domE).getElementById('inputUsername').value = 'DOM审批';
    doc(domE).getElementById('inputPassword').value = '123456';
    click(domE, '[data-act="pickAuthMode"][data-auth-mode="register"]');
    doc(domE).getElementById('inputVerifyMessage').value = '同一个局域网的同学，需要第二个账号一起玩';
    click(domE, '[data-act="authSubmit"]');
    await waitFor(() => !doc(domE).getElementById('authPendingBox').classList.contains('hidden'), 8000, 'E 等待审批');
    assert.ok(text(domE, 'authPendingId').length > 0, '显示申请编号');
    await waitFor(() => text(domD, 'adminPendingBody').indexOf('DOM审批') >= 0, 8000, '管理员看到待审批');
    let approvedClick = false;
    for (const row of qa(domD, '#adminPendingBody tr')) {
        if (String(row.textContent || '').indexOf('DOM审批') < 0) continue;
        const btn = row.querySelector('[data-act="adminApproveRegistration"]');
        if (btn) { btn.click(); approvedClick = true; break; }
    }
    assert.ok(approvedClick, '点击通过审批');
    await waitFor(() => active(domE, 'screen-main'), 8000, 'E 审批通过自动登录');
    assert.ok(text(domE, 'mainUserName').indexOf('DOM审批') >= 0, '审批通过后显示用户名');

    // --- 批量注册 UI ---
    doc(domD).getElementById('inputBatchPrefix').value = 'DOM批';
    doc(domD).getElementById('inputBatchStart').value = '1';
    doc(domD).getElementById('inputBatchCount').value = '2';
    doc(domD).getElementById('inputBatchDigits').value = '2';
    doc(domD).getElementById('selectBatchPasswordMode').value = 'random';
    click(domD, '[data-act="adminBatchRegister"]');
    await waitFor(() => !doc(domD).getElementById('adminBatchResultBox').classList.contains('hidden'), 8000, '批量注册结果');
    assert.strictEqual(qa(domD, '#adminBatchCreatedBody tr').length, 2, '批量注册创建 2 个账号');
    const batchCopy = doc(domD).getElementById('adminBatchCopyArea').value;
    assert.ok(/DOM批01/.test(batchCopy) && /DOM批02/.test(batchCopy), '批量结果包含用户名与密码');

    // 恢复注册限制，避免影响其他测试
    doc(domD).getElementById('inputPolicyLimit').value = '20';
    click(domD, '[data-act="adminSaveRegistrationPolicy"]');
    await waitFor(() => text(domD, 'toastLayer').indexOf('注册限制已更新') >= 0, 5000, '恢复注册限制');

    // --- 登出 ---
    click(domA, '[data-act="logout"]');
    await waitFor(() => active(domA, 'screen-login'), 8000, '登出回登录页');
    assert.strictEqual(domA.window.sessionStorage.getItem('uno_session_token'), null, '登出应清除会话 token');

    // --- 重新登录同一账号（新用户名）---
    doc(domA).getElementById('inputUsername').value = 'DOM甲改';
    doc(domA).getElementById('inputPassword').value = '123456';
    click(domA, '[data-act="pickAuthMode"][data-auth-mode="login"]');
    click(domA, '[data-act="authSubmit"]');
    try {
        await waitFor(() => active(domA, 'screen-main'), 10000, '重新登录进入主界面');
    } catch (err) {
        console.error('调试登录状态:', text(domA, 'connectStatus'), '|', text(domA, 'authError'));
        throw err;
    }
    assert.ok(text(domA, 'mainUserName').indexOf('DOM甲改') >= 0, '重新登录显示用户名');

    console.log('\nDOM 集成测试通过 ✓');
}

main()
    .then(() => setTimeout(() => process.exit(0), 200))
    .catch(err => {
        console.error('\nDOM 集成测试失败:', err && err.stack ? err.stack : err);
        setTimeout(() => process.exit(1), 200);
    })
    .finally(() => {
        for (const dom of doms) {
            try { dom.window.close(); } catch (err) { /* ignore */ }
        }
    });
