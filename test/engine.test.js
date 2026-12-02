'use strict';

/**
 * 规则引擎测试：node test/engine.test.js
 * 使用极小的 speed 让所有动画延迟快速完成。
 */

const assert = require('assert');
const { UNOGame, Card, CARD_TYPES } = require('../uno-engine');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeGame({ mode = 'classic', teamMode = 'solo', players = 4, speed = 0.01, ids = true } = {}) {
    const seats = [null, null, null, null];
    for (let i = 0; i < players; i++) {
        seats[i] = { kind: 'human', id: `p${i}`, name: `P${i}` };
    }
    const updates = [];
    const game = new UNOGame({
        mode,
        teamMode,
        seats,
        speed,
        onUpdate: g => updates.push({ phase: g.phase, currentSeat: g.currentSeat })
    });
    game.phase = 'playing';
    game.players.forEach(p => { p.hand = []; });
    game.deck = Array.from({ length: 80 }, (_, i) => new Card(['red', 'blue', 'green', 'yellow'][i % 4], CARD_TYPES.NUMBER, i % 10));
    return game;
}

function startWith(game, { hands, top, color = 'red', seat = 0, direction = 1 }) {
    hands.forEach((hand, index) => {
        const player = game.players[index];
        if (!player) return;
        player.hand = hand.map(card => card instanceof Card ? card : new Card(card.color, card.type, card.value));
    });
    const topCard = top instanceof Card ? top : new Card(top.color, top.type, top.value);
    game.discardPile = [topCard];
    game.currentColor = color || topCard.color;
    game.currentPlayerIndex = seat;
    game.direction = direction;
    game.awaiting = null;
    game.settlePenalty ? null : null;
    game.beginTurn();
}

const card = (color, type, value = null) => new Card(color, type, value);

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

// ---------------------------------------------------------------------------

test('牌堆数量：经典 108 / 欢乐场 120', () => {
    const classic = new UNOGame({ mode: 'classic', seats: [{ kind: 'ai', name: 'A' }] });
    classic.buildDeck();
    assert.strictEqual(classic.deck.length, 108);
    const happy = new UNOGame({ mode: 'happy', seats: [{ kind: 'ai', name: 'A' }] });
    happy.buildDeck();
    assert.strictEqual(happy.deck.length, 120);
});

test('经典模式可出牌判断', () => {
    const game = makeGame();
    const hand = [card('red', CARD_TYPES.NUMBER, 9), card('blue', CARD_TYPES.NUMBER, 2), card('black', CARD_TYPES.WILD), card('black', CARD_TYPES.WILD_DRAW_FOUR)];
    game.players[0].hand = hand;
    game.currentPlayerIndex = 0;
    game.discardPile = [card('red', CARD_TYPES.NUMBER, 5)];
    game.currentColor = 'red';
    game.awaiting = 'play';
    const playable = game.getPlayableCards(game.players[0]).map(c => c.id);
    assert.deepStrictEqual(playable.sort(), [hand[0].id, hand[2].id, hand[3].id].sort());
});

test('跳过：下家被跳过，回合到再下家', async () => {
    const game = makeGame();
    const skip = card('red', CARD_TYPES.SKIP);
    startWith(game, {
        hands: [[skip, card('red', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    const result = game.playCard('p0', skip.id);
    assert.ok(result.ok, result.error);
    // 播放瞬间指针指向被跳过的下家
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 1);
    assert.strictEqual(game.stateFor({ seat: 0 }).skippedSeat, 1);
    await sleep(80);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 2);
});

test('反转：方向翻转并轮到上家', async () => {
    const game = makeGame();
    const reverse = card('red', CARD_TYPES.REVERSE);
    startWith(game, {
        hands: [[reverse, card('red', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', reverse.id).ok);
    await sleep(80);
    assert.strictEqual(game.direction, -1);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 3);
});

test('经典 +2：下家摸 2 张并跳过', async () => {
    const game = makeGame();
    const draw2 = card('red', CARD_TYPES.DRAW_TWO);
    startWith(game, {
        hands: [[draw2, card('red', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', draw2.id).ok);
    await sleep(120);
    assert.strictEqual(game.players[1].hand.length, 3, '下家应摸到 2 张');
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 2, '下家被跳过');
});

test('+4 质疑成功：出牌者自摸 4 张，质疑者正常出牌', async () => {
    const game = makeGame();
    const wild4 = card('black', CARD_TYPES.WILD_DRAW_FOUR);
    startWith(game, {
        hands: [[wild4, card('red', CARD_TYPES.NUMBER, 3)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'green', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', wild4.id).ok);
    assert.strictEqual(game.awaiting, 'color');
    assert.ok(game.chooseColor('p0', 'blue').ok);
    await sleep(40);
    assert.strictEqual(game.awaiting, 'challenge');
    assert.strictEqual(game.stateFor({ seat: 1 }).currentSeat, 1);
    const p0Before = game.players[0].hand.length;
    assert.ok(game.challenge('p1', true).ok);
    assert.strictEqual(game.players[0].hand.length, p0Before + 4, '出牌者摸 4 张');
    assert.strictEqual(game.stateFor({ seat: 1 }).currentSeat, 1);
    assert.strictEqual(game.awaiting, 'play');
});

test('+4 质疑失败：质疑者摸 6 张并跳过', async () => {
    const game = makeGame();
    const wild4 = card('black', CARD_TYPES.WILD_DRAW_FOUR);
    startWith(game, {
        hands: [[wild4, card('blue', CARD_TYPES.NUMBER, 3)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'green', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', wild4.id).ok);
    assert.ok(game.chooseColor('p0', 'blue').ok);
    await sleep(40);
    assert.ok(game.challenge('p1', true).ok);
    assert.strictEqual(game.players[1].hand.length, 7, '质疑者摸 6 张');
    await sleep(120);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 2);
});

test('欢乐场：+2 惩罚池自动结算', async () => {
    const game = makeGame({ mode: 'happy' });
    const draw2 = card('red', CARD_TYPES.DRAW_TWO);
    startWith(game, {
        hands: [[draw2, card('red', CARD_TYPES.NUMBER, 2)], [card('blue', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', draw2.id).ok);
    await sleep(200);
    assert.strictEqual(game.players[1].hand.length, 3, '下家承担 2 张惩罚');
    assert.strictEqual(game.basePenalty, 0);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 2);
});

test('欢乐场：+2 可以叠加，无人接时结算', async () => {
    const game = makeGame({ mode: 'happy' });
    const draw2 = card('red', CARD_TYPES.DRAW_TWO);
    startWith(game, {
        hands: [[draw2, card('red', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.DRAW_TWO), card('blue', CARD_TYPES.NUMBER, 5)], [card('blue', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', draw2.id).ok);
    await sleep(80);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 1);
    assert.strictEqual(game.basePenalty, 2);
    assert.strictEqual(game.awaiting, 'play');
    assert.ok(game.playCard('p1', game.players[1].hand[0].id).ok);
    assert.strictEqual(game.basePenalty, 4);
    await sleep(250);
    assert.strictEqual(game.players[2].hand.length, 5, '第三家承担 4 张惩罚');
    assert.strictEqual(game.basePenalty, 0);
});

test('欢乐场：同色全出', async () => {
    const game = makeGame({ mode: 'happy' });
    const dump = card('red', CARD_TYPES.SAME_COLOR_DUMP);
    startWith(game, {
        hands: [[card('red', CARD_TYPES.NUMBER, 3), card('red', CARD_TYPES.NUMBER, 7), dump, card('blue', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', dump.id).ok);
    assert.strictEqual(game.awaiting, 'dump');
    assert.strictEqual(game.stateFor({ seat: 0 }).prompt.type, 'dump');
    assert.strictEqual(game.pendingDumpCards.length, 3);
    assert.ok(game.dumpDecision('p0', true).ok);
    assert.strictEqual(game.players[0].hand.length, 1, '打出 3 张红牌');
    assert.strictEqual(game.players[0].hand[0].color, 'blue');
    assert.strictEqual(game.stateFor({ seat: 0 }).discard.type, CARD_TYPES.SAME_COLOR_DUMP);
    await sleep(100);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 1);
});

test('2v2：队伍按座位 0/2 与 1/3 划分，队友出完即获胜', async () => {
    const game = makeGame({ teamMode: '2v2' });
    assert.deepStrictEqual(game.players.map(p => p.team), ['A', 'B', 'A', 'B']);
    const last = card('red', CARD_TYPES.NUMBER, 9);
    startWith(game, {
        hands: [[last], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', last.id).ok);
    assert.strictEqual(game.phase, 'scoring');
    await sleep(120);
    assert.strictEqual(game.phase, 'over');
    assert.strictEqual(game.result.winningTeam, 'A');
    assert.strictEqual(game.result.winnerSeat, 0);
    assert.ok(game.result.scores.length >= 1);
});

test('经典：最后一张 +2 下家先补牌再结算', async () => {
    const game = makeGame();
    const draw2 = card('red', CARD_TYPES.DRAW_TWO);
    startWith(game, {
        hands: [[draw2], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', draw2.id).ok);
    await sleep(300);
    assert.strictEqual(game.players[1].hand.length, 3, '下家补 2 张');
    assert.strictEqual(game.phase, 'over');
    assert.strictEqual(game.result.winnerSeat, 0);
});

test('摸牌：摸到可出的牌时给出选择，保留则结束回合', async () => {
    const game = makeGame();
    game.deck = [card('red', CARD_TYPES.NUMBER, 8)];
    startWith(game, {
        hands: [[], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.draw('p0').ok);
    assert.strictEqual(game.awaiting, 'drawn');
    assert.strictEqual(game.stateFor({ seat: 0 }).prompt.type, 'drawn');
    assert.ok(game.drawnDecision('p0', false).ok);
    await sleep(80);
    assert.strictEqual(game.players[0].hand.length, 1);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 1);
});

test('观战者收到全场明牌，普通玩家看不到别人手牌', () => {
    const game = makeGame();
    startWith(game, {
        hands: [[card('red', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    const spectatorView = game.stateFor({ seat: null });
    assert.strictEqual(spectatorView.hand, null, '观战者自己没有手牌区');
    assert.ok(Array.isArray(spectatorView.revealAll), '观战者应收到全场手牌');
    assert.strictEqual(spectatorView.revealAll.length, 4);
    assert.ok(spectatorView.revealAll.every(item => item.hand.length === 1), '观战者应看到每个人的手牌');
    assert.strictEqual(spectatorView.prompt, null);
    assert.strictEqual(game.stateFor({ seat: 1 }).hand.length, 1);
    assert.strictEqual(game.stateFor({ seat: 1 }).revealAll, null, '普通玩家对局中不应看到别人手牌');
    assert.strictEqual(game.stateFor({ seat: 0 }).canDraw, true);
});

test('缺人版：2 人也能正常进行（反转/跳过按 2 人规则）', async () => {
    const game = makeGame({ players: 2 });
    const skip = card('red', CARD_TYPES.SKIP);
    startWith(game, {
        hands: [[skip, card('red', CARD_TYPES.NUMBER, 2)], [card('red', CARD_TYPES.NUMBER, 4)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 5 }
    });
    assert.ok(game.playCard('p0', skip.id).ok);
    await sleep(80);
    assert.strictEqual(game.stateFor({ seat: 0 }).currentSeat, 0, '2 人时跳过等于自己再行动');
});

test('AI 托管：掉线玩家由 AI 接管并继续行动', async () => {
    const game = makeGame();
    startWith(game, {
        hands: [[card('red', CARD_TYPES.NUMBER, 3)], [card('red', CARD_TYPES.NUMBER, 4)], [card('red', CARD_TYPES.NUMBER, 6)], [card('red', CARD_TYPES.NUMBER, 7)]],
        top: { color: 'red', type: CARD_TYPES.NUMBER, value: 2 }
    });
    game.takeoverWithAI(0);
    assert.strictEqual(game.players[0].kind, 'ai');
    await sleep(150);
    assert.notStrictEqual(game.stateFor({ seat: 0 }).currentSeat, 0, 'AI 已自动出牌');
});

test('AI 自动打完整局（经典 / 欢乐场 / 2v2）', async () => {
    for (const mode of ['classic', 'happy']) {
        for (const teamMode of ['solo', '2v2']) {
            if (teamMode === '2v2' && mode === 'happy') {
                // 也一起测
            }
            const seats = [
                { kind: 'ai', name: 'AI1' },
                { kind: 'ai', name: 'AI2' },
                { kind: 'ai', name: 'AI3' },
                { kind: 'ai', name: 'AI4' }
            ];
            const game = new UNOGame({ mode, teamMode, seats, speed: 0.03, aiDelay: 30 });
            game.start();
            const deadline = Date.now() + 30000;
            while (game.phase !== 'over' && Date.now() < deadline) {
                await sleep(50);
            }
            assert.strictEqual(game.phase, 'over', `${mode}/${teamMode} 对局应在 30 秒内结束`);
            assert.ok(game.result, '应有结算结果');
            assert.ok(game.result.winnerSeat !== undefined);
            game.destroy();
        }
    }
});

// ---------------------------------------------------------------------------

(async () => {
    let passed = 0;
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            passed += 1;
            console.log(`  ✓ ${name}`);
        } catch (err) {
            failed += 1;
            console.error(`  ✗ ${name}`);
            console.error(err && err.stack ? err.stack : err);
        }
    }
    console.log(`\n引擎测试：${passed} 通过，${failed} 失败`);
    process.exit(failed ? 1 : 0);
})();
