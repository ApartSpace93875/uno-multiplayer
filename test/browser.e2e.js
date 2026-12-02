'use strict';

/**
 * 真实浏览器验收：node test/browser.e2e.js
 * 使用本机 Chrome Headless + CDP：
 *  - 打开两个独立浏览器实例（不同玩家）
 *  - 注册登录、进入房间页、创建房间、加入、选座、加 AI、开 2v2、开始游戏
 *  - 页面内自动出牌直到结算
 *  - 校验“当前出牌指示环”的角度/颜色/自己座位在下方
 *  - 输出主界面/房间/对局/结算截图到 screenshots/
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 35000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(__dirname, '..', 'screenshots');
const CHROME = 'C:\\Users\\Gu Zixi\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';

process.env.PORT = String(PORT);
process.env.UNO_SPEED = '0.03';
process.env.REGISTRATION_IP_LIMIT = '999';
process.env.ACCOUNTS_FILE = path.join(os.tmpdir(), `uno-browser-accounts-${Date.now()}.json`);
const serverModule = require('../server');

const chromeProcesses = [];
const tempDirs = [];

class CDP {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
        this.events = [];
        this.eventWaiters = [];
        this.pageErrors = [];
        this.consoleErrors = [];
    }

    connect() {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 8000);
            ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
            ws.addEventListener('error', () => reject(new Error('CDP 连接失败')));
            ws.addEventListener('message', event => {
                let msg;
                try { msg = JSON.parse(event.data); } catch (err) { return; }
                if (msg.id && this.pending.has(msg.id)) {
                    const waiter = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    clearTimeout(waiter.timer);
                    if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
                    else waiter.resolve(msg.result);
                    return;
                }
                if (msg.method === 'Runtime.exceptionThrown') {
                    this.pageErrors.push(msg.params && msg.params.exceptionDetails);
                }
                if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
                    this.consoleErrors.push((msg.params.args || []).map(a => a.value || a.description || '').join(' '));
                }
                for (let i = 0; i < this.eventWaiters.length; i++) {
                    const waiter = this.eventWaiters[i];
                    if (!waiter.used && waiter.method === msg.method) {
                        waiter.used = true;
                        this.eventWaiters.splice(i, 1);
                        clearTimeout(waiter.timer);
                        waiter.resolve(msg.params);
                        i -= 1;
                    }
                }
            });
        });
    }

    send(method, params = {}, timeout = 15000) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('CDP 命令超时：' + method));
            }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression) {
        const result = await this.send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
            userGesture: true
        });
        if (result.exceptionDetails) {
            throw new Error('页面脚本异常：' + JSON.stringify(result.exceptionDetails).slice(0, 800));
        }
        return result.result ? result.result.value : undefined;
    }

    async waitFor(expression, timeout = 15000, label = expression) {
        const deadline = Date.now() + timeout;
        let lastErr = null;
        while (Date.now() < deadline) {
            try {
                if (await this.evaluate(expression)) return;
            } catch (err) { lastErr = err; }
            await sleep(100);
        }
        throw new Error('等待页面条件超时：' + label + (lastErr ? ' / ' + lastErr.message : ''));
    }

    async screenshot(file) {
        const result = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    }
}

async function launchChrome(label, debugPort) {
    const userDataDir = path.join(os.tmpdir(), `uno-chrome-${label}-${Date.now()}`);
    tempDirs.push(userDataDir);
    fs.mkdirSync(userDataDir, { recursive: true });
    const proc = spawn(CHROME, [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        '--mute-audio',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        '--window-size=1440,900',
        `${BASE}/`
    ], { stdio: 'ignore' });
    chromeProcesses.push(proc);
    return proc;
}

async function getPageTarget(debugPort, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
            const page = list.find(t => t.type === 'page' && String(t.url).startsWith('http://127.0.0.1:' + PORT));
            if (page && page.webSocketDebuggerUrl) return page;
        } catch (err) { /* retry */ }
        await sleep(150);
    }
    throw new Error('未找到 Chrome 页面目标');
}

async function openPage(debugPort) {
    const target = await getPageTarget(debugPort);
    const cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.waitFor('document.readyState === "complete"', 15000, '页面加载完成');
    return cdp;
}

async function setupPlayer(page, name) {
    // 等待自动连接，然后注册账号进入主界面
    await page.waitFor('document.getElementById("screen-login") && document.getElementById("screen-login").classList.contains("active")', 15000, name + ' 登录页');
    await page.waitFor('(document.getElementById("connectStatus").textContent||"").indexOf("已连接") >= 0', 15000, name + ' 连接服务器');
    await page.evaluate(`(function(){
        document.getElementById('inputUsername').value = ${JSON.stringify(name)};
        document.getElementById('inputPassword').value = '123456';
        var reg = document.querySelector('[data-act="pickAuthMode"][data-auth-mode="register"]');
        if (reg) reg.click();
        var btn = document.querySelector('[data-act="authSubmit"]');
        if (btn) btn.click();
    })()`);
    await page.waitFor('document.getElementById("screen-main") && document.getElementById("screen-main").classList.contains("active")', 10000, name + ' 进入主界面');
    return page;
}

function clickScript(selector) {
    return `(function(){var el=document.querySelector(${JSON.stringify(selector)}); if(!el) return false; el.click(); return true;})()`;
}

async function click(page, selector) {
    const ok = await page.evaluate(clickScript(selector));
    if (!ok) throw new Error('找不到可点击元素：' + selector);
}

async function roomCode(page) {
    return page.evaluate(`(function(){var el=document.getElementById('roomIdText'); return el ? el.textContent.trim() : '';})()`);
}

async function main() {
    fs.mkdirSync(SHOTS, { recursive: true });
    serverModule.start();
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        try { if ((await fetch(`${BASE}/health`)).ok) break; } catch (err) { /* retry */ }
        await sleep(100);
    }

    await launchChrome('a', 9301);
    await launchChrome('b', 9302);
    const pageA = await openPage(9301);
    const pageB = await openPage(9302);
    await setupPlayer(pageA, '玩家A');
    await setupPlayer(pageB, '玩家B');
    await pageA.screenshot(path.join(SHOTS, '01-main.png'));

    // 进入房间页
    await click(pageA, '[data-act="switchTab"][data-tab="rooms"]');
    await click(pageB, '[data-act="switchTab"][data-tab="rooms"]');

    // 玩家A创建房间
    await pageA.evaluate(`(function(){var i=document.getElementById('inputRoomName'); if(i) i.value='浏览器验收房';})()`);
    await click(pageA, '[data-act="createRoom"]');
    await pageA.waitFor('document.getElementById("screen-room").classList.contains("active")', 10000, 'A 进入房间');
    await pageA.waitFor('document.getElementById("roomIdText").textContent.trim() !== "—"', 5000, '房号出现');
    const code = await roomCode(pageA);
    assert.ok(/^[A-Z0-9]{4,8}$/.test(code), '房间号格式：' + code);

    // 玩家B刷新大厅并进入房间
    await pageB.evaluate(`(function(){var b=document.querySelector('[data-act="refreshRooms"]'); if(b) b.click();})()`);
    await pageB.waitFor(`!!document.querySelector('[data-room-id="${code}"]')`, 8000, 'B 看到房间');
    await click(pageB, `[data-room-id="${code}"]`);
    await pageB.waitFor('document.getElementById("screen-room").classList.contains("active")', 8000, 'B 进入房间');
    // B 坐到左边座位（相对 B 的视角，左侧是座位 1）
    await pageB.waitFor('!!document.querySelector("#roomSeatLeft [data-act=\\"sit\\"]")', 8000, 'B 可选座');
    await click(pageB, '#roomSeatLeft [data-act="sit"]');
    await pageB.waitFor('!document.querySelector("#roomSeatLeft .empty") && document.querySelector("#roomSeatLeft [data-act=\\"stand\\"]")', 8000, 'B 入座');

    // A 添加两个 AI
    await pageA.waitFor('!!document.querySelector("#roomSeatUp [data-act=\\"addAI\\"]")', 8000, 'A 加 AI 按钮');
    await click(pageA, '#roomSeatUp [data-act="addAI"]');
    await pageA.waitFor('!!document.querySelector("#roomSeatRight [data-act=\\"addAI\\"]")', 5000, '第二个加 AI 按钮');
    await click(pageA, '#roomSeatRight [data-act="addAI"]');
    await pageA.waitFor('(function(){var s=document.querySelectorAll("#roomSeatUp .seat-card:not(.empty), #roomSeatRight .seat-card:not(.empty)"); return s.length===2;})()', 8000, '两个 AI 入座');

    // 开 2v2
    await pageA.waitFor('(function(){var b=document.querySelector("[data-act=\\"setTeamMode\\"][data-team=\\"2v2\\"]"); return b && !b.disabled;})()', 5000, '2v2 按钮可用');
    await click(pageA, '[data-act="setTeamMode"][data-team="2v2"]');
    await pageA.waitFor('(function(){var b=document.querySelector("[data-act=\\"setTeamMode\\"][data-team=\\"2v2\\"]"); return b && b.classList.contains("active");})()', 5000, '2v2 已选中');
    await pageA.screenshot(path.join(SHOTS, '02-room-2v2.png'));

    // 开始游戏
    await click(pageA, '[data-act="start"]');
    await pageA.waitFor('document.getElementById("screen-game").classList.contains("active")', 10000, 'A 进入对局');
    await pageB.waitFor('document.getElementById("screen-game").classList.contains("active")', 10000, 'B 进入对局');
    await pageA.waitFor('(function(){var g=document.getElementById("screen-game"); return g.classList.contains("active") && !document.getElementById("countdownText").classList.contains("show");})()', 15000, '开局倒数结束');

    // 自己的座位必须在下方
    const bottomCheckA = await pageA.evaluate(`(function(){
        var down=document.getElementById('seatDown');
        return { hasYou: !!down.querySelector('.tag.you'), pos: (down.querySelector('.seat-pos')||{}).textContent || '' };
    })()`);
    assert.ok(bottomCheckA.hasYou, 'A 自己的座位应在下方');
    const bottomCheckB = await pageB.evaluate(`(function(){
        var down=document.getElementById('seatDown');
        return { hasYou: !!down.querySelector('.tag.you'), pos: (down.querySelector('.seat-pos')||{}).textContent || '' };
    })()`);
    assert.ok(bottomCheckB.hasYou, 'B 自己的座位应在下方');

    // 注入自动操作脚本
    const botScript = `(function(){
        if (window.__unoBotTimer) return true;
        window.__unoBotErrors = 0;
        window.__unoBotTimer = setInterval(function(){
            try {
                if (document.getElementById('resultOverlay').classList.contains('show')) return;
                var modal = document.getElementById('modalOverlay');
                if (modal.classList.contains('show')) {
                    var btn = modal.querySelector('[data-act]');
                    if (btn) { btn.click(); return; }
                }
                var card = document.querySelector('#myHand .card.playable');
                if (card) { card.click(); return; }
                var draw = document.getElementById('drawPile');
                if (draw && draw.classList.contains('can-draw')) { draw.click(); return; }
            } catch (e) { window.__unoBotErrors += 1; }
        }, 120);
        return true;
    })()`;
    await pageA.evaluate(botScript);
    await pageB.evaluate(botScript);

    // 等待对局进行中截图（有指示环）
    await pageA.waitFor('document.getElementById("turnRing").classList.contains("on")', 10000, '指示环出现');
    await sleep(600);
    await pageA.screenshot(path.join(SHOTS, '03-game.png'));

    // 校验指示环：角度对应当前行动者相对位置，颜色对应当前颜色
    const ringCheck = await pageA.evaluate(`(function(){
        var ring=document.getElementById('turnRing');
        var active=document.querySelector('#seatDown .game-seat.active, #seatLeft .game-seat.active, #seatUp .game-seat.active, #seatRight .game-seat.active');
        if (!active) return { ok:false, reason:'没有高亮的当前玩家' };
        var slot=active.parentNode.id;
        var map={seatDown:0,seatLeft:1,seatUp:2,seatRight:3};
        var rel=map[slot];
        var expect=[180,270,0,90][rel];
        var raw=getComputedStyle(ring).getPropertyValue('--ring-angle').trim();
        var angle=parseFloat(raw);
        var norm=((angle%360)+360)%360;
        var colorHex=getComputedStyle(ring).getPropertyValue('--ring-color').trim();
        var colorName=(document.getElementById('gameColorName')||{}).textContent||'';
        var colorMap={'红色':'rgb(255, 85, 85)','黄色':'rgb(255, 170, 0)','绿色':'rgb(85, 170, 85)','蓝色':'rgb(85, 85, 255)'};
        return { ok:true, rel:rel, expect:expect, raw:raw, norm:norm, angleOk:Math.abs(norm-expect)<0.6,
                 colorHex:colorHex, colorName:colorName, colorOk: !colorMap[colorName] || colorHex.replace(/\\s/g,'')===colorMap[colorName].replace(/\\s/g,''),
                 activeName:(active.querySelector('.seat-name')||{}).textContent||'' };
    })()`);
    assert.ok(ringCheck.ok, '指示环检查失败：' + JSON.stringify(ringCheck));
    assert.ok(ringCheck.angleOk, '指示环角度应指向当前行动者：' + JSON.stringify(ringCheck));
    assert.ok(ringCheck.colorOk, '指示环颜色应跟随当前颜色：' + JSON.stringify(ringCheck));

    // 等待结算
    await pageA.waitFor('document.getElementById("resultOverlay").classList.contains("show")', 120000, 'A 结算弹窗');
    await pageB.waitFor('document.getElementById("resultOverlay").classList.contains("show")', 120000, 'B 结算弹窗');
    await sleep(400);
    const resultA = await pageA.evaluate(`(function(){
        var t=(document.getElementById('resultTitle')||{}).textContent||'';
        var scores=(document.getElementById('resultScores')||{}).innerText||'';
        var actions=document.getElementById('resultActions');
        return { title:t, scores:scores, canRestart: !!(actions && actions.querySelector('[data-act="restartFromResult"]')) };
    })()`);
    assert.ok(resultA.title.length > 0, '结算标题存在');
    assert.ok(resultA.canRestart, '房主结算弹窗应有“再来一局”');
    await pageA.screenshot(path.join(SHOTS, '04-result.png'));

    // 关闭结算回到房间
    await click(pageA, '[data-act="closeResult"]');
    await pageA.waitFor('document.getElementById("screen-room").classList.contains("active")', 8000, 'A 回到房间');
    const lastResultShown = await pageA.evaluate(`!!document.querySelector('#roomCenter .last-result')`);
    assert.ok(lastResultShown, '房间内应展示上一局结算摘要');

    // 页面错误检查
    const errors = [...pageA.pageErrors, ...pageB.pageErrors].filter(Boolean);
    assert.strictEqual(errors.length, 0, '页面不应有未捕获异常：' + JSON.stringify(errors).slice(0, 1500));

    console.log('\n浏览器端到端验收通过 ✓');
    console.log('截图输出：' + SHOTS);
}

main()
    .then(() => {
        setTimeout(() => process.exit(0), 300);
    })
    .catch(err => {
        console.error('\n浏览器端到端验收失败:', err && err.stack ? err.stack : err);
        setTimeout(() => process.exit(1), 300);
    })
    .finally(() => {
        for (const proc of chromeProcesses) {
            try { proc.kill(); } catch (err) { /* ignore */ }
        }
        try { fs.unlinkSync(process.env.ACCOUNTS_FILE); } catch (err) { /* ignore */ }
    });
