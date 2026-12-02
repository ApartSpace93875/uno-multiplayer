'use strict';

/**
 * UNO 多人版规则引擎（服务端权威）
 * 规则移植自 uno-complete-danji.html，并扩展为 2~4 人混战 / 4 人 2v2。
 * 引擎不依赖任何 DOM / 网络，通过 onUpdate 回调通知外部广播状态。
 */

const CARD_TYPES = {
    NUMBER: 'number',
    SKIP: 'skip',
    REVERSE: 'reverse',
    DRAW_TWO: 'draw2',
    WILD: 'wild',
    WILD_DRAW_FOUR: 'wild4',
    JOKER_BOX: 'jokerBox',
    SAME_COLOR_DUMP: 'sameColorDump'
};

const COLORS = ['red', 'yellow', 'green', 'blue'];
const COLOR_NAMES = { red: '红', yellow: '黄', green: '绿', blue: '蓝', black: '黑' };

let cardSeq = 0;
function nextCardId() {
    cardSeq += 1;
    return 'c' + cardSeq.toString(36) + Math.random().toString(36).slice(2, 6);
}

function colorName(color) {
    return COLOR_NAMES[color] || color;
}

class Card {
    constructor(color, type, value = null) {
        this.id = nextCardId();
        this.color = color;
        this.type = type;
        this.value = value;
        this.displayColor = color;
    }

    getDisplayText() {
        switch (this.type) {
            case CARD_TYPES.NUMBER: return String(this.value);
            case CARD_TYPES.SKIP: return '⊘';
            case CARD_TYPES.REVERSE: return '⇄';
            case CARD_TYPES.DRAW_TWO: return '+2';
            case CARD_TYPES.WILD: return '★';
            case CARD_TYPES.WILD_DRAW_FOUR: return '+4';
            case CARD_TYPES.JOKER_BOX: return '🤡';
            case CARD_TYPES.SAME_COLOR_DUMP: return '⇊';
            default: return '';
        }
    }

    isPlayable(topCard, currentColor, gameMode, basePenalty = 0, jokerStack = 0) {
        if (!topCard) return false;
        if (gameMode === 'happy') {
            if (this.type === CARD_TYPES.JOKER_BOX) {
                if (basePenalty > 0) return false;
                return true;
            }
            if (this.type === CARD_TYPES.SAME_COLOR_DUMP) {
                if (basePenalty > 0) return false;
                return this.color === currentColor;
            }
            if (this.color === 'black' && this.type !== CARD_TYPES.JOKER_BOX) return true;

            if (basePenalty > 0) {
                if (topCard.type === CARD_TYPES.DRAW_TWO) {
                    return this.type === CARD_TYPES.DRAW_TWO || this.type === CARD_TYPES.WILD_DRAW_FOUR;
                }
                if (topCard.type === CARD_TYPES.WILD_DRAW_FOUR) {
                    return this.type === CARD_TYPES.WILD_DRAW_FOUR;
                }
                if (topCard.type === CARD_TYPES.JOKER_BOX) {
                    return this.type === CARD_TYPES.DRAW_TWO ||
                        this.type === CARD_TYPES.WILD_DRAW_FOUR ||
                        this.type === CARD_TYPES.JOKER_BOX;
                }
                if (topCard.type === CARD_TYPES.SAME_COLOR_DUMP) {
                    return this.color === currentColor || this.type === CARD_TYPES.SAME_COLOR_DUMP;
                }
            }
        } else if (this.color === 'black') {
            return true;
        }

        if (this.color === currentColor) return true;
        if (this.type === CARD_TYPES.NUMBER && topCard.type === CARD_TYPES.NUMBER && this.value === topCard.value) return true;
        if (this.type === topCard.type && this.type !== CARD_TYPES.NUMBER && this.type !== CARD_TYPES.SAME_COLOR_DUMP) return true;
        return false;
    }

    isPenaltyCard() {
        return this.type === CARD_TYPES.DRAW_TWO || this.type === CARD_TYPES.WILD_DRAW_FOUR;
    }

    toView() {
        return {
            id: this.id,
            color: this.color,
            displayColor: this.displayColor || this.color,
            type: this.type,
            value: this.value,
            label: this.displayLabel()
        };
    }

    displayLabel() {
        const c = colorName(this.color === 'black' ? (this.displayColor || 'black') : this.color);
        switch (this.type) {
            case CARD_TYPES.NUMBER: return `${c}${this.value}`;
            case CARD_TYPES.SKIP: return `${c}跳过`;
            case CARD_TYPES.REVERSE: return `${c}反转`;
            case CARD_TYPES.DRAW_TWO: return `${c}+2`;
            case CARD_TYPES.WILD: return '变色';
            case CARD_TYPES.WILD_DRAW_FOUR: return '+4';
            case CARD_TYPES.JOKER_BOX: return '小丑盒';
            case CARD_TYPES.SAME_COLOR_DUMP: return '同色全出';
            default: return this.type;
        }
    }
}

class Player {
    constructor({ seat, name, kind = 'human', id = null, accountId = null, online = true }) {
        this.seat = seat;
        this.name = name;
        this.kind = kind; // 'human' | 'ai'
        this.id = id;     // 人类玩家 = client session id；AI = null
        this.accountId = accountId; // 账号 id：人类账号或机器人账号
        this.online = online;
        this.hand = [];
        this.team = null;
    }

    addCard(card) {
        if (card) this.hand.push(card);
    }

    removeCard(cardId) {
        const index = this.hand.findIndex(c => c.id === cardId);
        if (index > -1) return this.hand.splice(index, 1)[0];
        return null;
    }

    getCardCount() {
        return this.hand.length;
    }

    hasColor(color) {
        return this.hand.some(c => c.color === color && c.color !== 'black');
    }

    getCardsByColor(color) {
        return this.hand.filter(c => c.color === color && c.color !== 'black' && c.type !== CARD_TYPES.SAME_COLOR_DUMP);
    }
}

class UNOGame {
    /**
     * @param {Object} options
     * @param {'classic'|'happy'} options.mode
     * @param {'solo'|'2v2'} options.teamMode
     * @param {Array<null|{kind:'human'|'ai', id?:string, name:string}>} options.seats 长度 4
     * @param {(game:UNOGame)=>void} options.onUpdate
     * @param {number} [options.aiDelay] AI 思考时间
     * @param {Array<{color:string,type:string,value?:number|null}>} [options.fixedDeck] 测试用固定牌堆（从数组末尾摸）
     */
    constructor(options) {
        this.mode = options.mode === 'happy' ? 'happy' : 'classic';
        this.teamMode = options.teamMode === '2v2' ? '2v2' : 'solo';
        this.onUpdate = options.onUpdate || null;
        this.aiDelay = typeof options.aiDelay === 'number' ? options.aiDelay : 1200;
        this.speed = typeof options.speed === 'number' && options.speed > 0 ? options.speed : 1;
        this.fixedDeck = options.fixedDeck || null;

        this.players = [];
        (options.seats || []).forEach((seat, index) => {
            if (!seat) return;
            this.players.push(new Player({
                seat: index,
                name: seat.name,
                kind: seat.kind === 'ai' ? 'ai' : 'human',
                id: seat.id || null,
                accountId: seat.accountId || null,
                online: seat.kind === 'ai' ? true : seat.online !== false
            }));
        });
        if (this.teamMode === '2v2') {
            if (this.players.length !== 4) {
                this.teamMode = 'solo';
            } else {
                this.players.forEach(p => { p.team = p.seat % 2 === 0 ? 'A' : 'B'; });
            }
        }

        this.deck = [];
        this.discardPile = [];
        this.currentPlayerIndex = 0;
        this.currentColor = 'red';
        this.direction = 1;
        this.phase = 'waiting'; // waiting | countdown | playing | scoring | over
        this.countdown = null;

        this.basePenalty = 0;
        this.jokerStack = 0;
        this.canChallenge = false;
        this.challengeColor = null;
        this.pendingDraw = 0;

        this.awaiting = null; // null | play | color | challenge | dump | drawn
        this.promptFor = null;
        this.pendingCard = null;
        this.pendingDumpCards = [];
        this.drawnCard = null;
        this.skippedSeat = null;

        this.logs = [];
        this.lastAction = '';
        this.result = null;
        this.revision = 0;
        this.destroyed = false;
        this.timers = new Set();
        this.startedAt = null;
    }

    // ---------- 生命周期 ----------

    start() {
        if (this.phase !== 'waiting' || this.destroyed) return;
        this.phase = 'countdown';
        this.countdown = 3;
        this.log('发牌准备中…', 'info');
        this.update();
        this.schedule(() => {
            if (this.destroyed || this.phase !== 'countdown') return;
            this.countdown = 2;
            this.update();
        }, 1000);
        this.schedule(() => {
            if (this.destroyed || this.phase !== 'countdown') return;
            this.countdown = 1;
            this.update();
        }, 2000);
        this.schedule(() => {
            if (this.destroyed || this.phase !== 'countdown') return;
            this.beginGame();
        }, 3000);
    }

    beginGame() {
        if (this.destroyed) return;
        this.countdown = null;
        this.phase = 'playing';
        this.startedAt = Date.now();
        this.buildDeck();
        this.shuffle();
        for (let round = 0; round < 7; round++) {
            for (const player of this.players) player.addCard(this.drawOne());
        }
        let firstCard = this.deck.pop();
        while (firstCard && firstCard.color === 'black') {
            this.deck.unshift(firstCard);
            firstCard = this.deck.pop();
        }
        if (firstCard) {
            this.discardPile.push(firstCard);
            this.currentColor = firstCard.color;
        }
        this.currentPlayerIndex = 0;
        this.lastAction = '游戏开始';
        this.log('游戏开始，每人 7 张牌', 'success');
        this.beginTurn();
    }

    destroy() {
        this.destroyed = true;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        this.onUpdate = null;
    }

    schedule(fn, ms) {
        if (this.destroyed) return null;
        const delay = Math.max(1, Math.round(ms * this.speed));
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (this.destroyed) return;
            try {
                fn();
            } catch (err) {
                console.error('[uno-engine] timer error:', err);
            }
        }, delay);
        this.timers.add(timer);
        return timer;
    }

    update() {
        if (this.destroyed) return;
        this.revision += 1;
        if (this.onUpdate) this.onUpdate(this);
    }

    log(text, kind = 'info') {
        this.logs.push({ text, kind, time: Date.now() });
        if (this.logs.length > 60) this.logs.splice(0, this.logs.length - 60);
    }

    // ---------- 牌堆 ----------

    buildDeck() {
        this.deck = [];
        this.discardPile = [];
        if (this.fixedDeck) {
            this.deck = this.fixedDeck.map(spec => new Card(spec.color, spec.type, spec.value == null ? null : spec.value));
            return;
        }
        for (const color of COLORS) {
            this.deck.push(new Card(color, CARD_TYPES.NUMBER, 0));
            for (let i = 1; i <= 9; i++) {
                this.deck.push(new Card(color, CARD_TYPES.NUMBER, i));
                this.deck.push(new Card(color, CARD_TYPES.NUMBER, i));
            }
            for (let i = 0; i < 2; i++) {
                this.deck.push(new Card(color, CARD_TYPES.SKIP));
                this.deck.push(new Card(color, CARD_TYPES.REVERSE));
                this.deck.push(new Card(color, CARD_TYPES.DRAW_TWO));
            }
            if (this.mode === 'happy') {
                for (let i = 0; i < 2; i++) this.deck.push(new Card(color, CARD_TYPES.SAME_COLOR_DUMP));
            }
        }
        for (let i = 0; i < 4; i++) {
            this.deck.push(new Card('black', CARD_TYPES.WILD));
            this.deck.push(new Card('black', CARD_TYPES.WILD_DRAW_FOUR));
            if (this.mode === 'happy') this.deck.push(new Card('black', CARD_TYPES.JOKER_BOX));
        }
    }

    shuffle() {
        for (let i = this.deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [this.deck[i], this.deck[j]] = [this.deck[j], this.deck[i]];
        }
    }

    drawOne() {
        if (!this.deck.length) {
            if (this.discardPile.length <= 1) return null;
            const topCard = this.discardPile.pop();
            this.deck = this.discardPile;
            this.discardPile = [topCard];
            this.shuffle();
        }
        return this.deck.pop() || null;
    }

    drawCards(player, count) {
        for (let i = 0; i < count; i++) {
            const card = this.drawOne();
            if (!card) break;
            player.addCard(card);
        }
    }

    topCard() {
        return this.discardPile[this.discardPile.length - 1] || null;
    }

    currentPlayer() {
        return this.players[this.currentPlayerIndex] || null;
    }

    // ---------- 出牌判断（服务端权威） ----------

    isCardPlayable(player, card) {
        const top = this.topCard();
        if (!top || !card) return false;
        if (this.mode === 'happy') {
            return card.isPlayable(top, this.currentColor, 'happy', this.basePenalty, this.jokerStack);
        }
        return card.isPlayable(top, this.currentColor, 'classic');
    }

    getPlayableCards(player) {
        return player.hand.filter(card => this.isCardPlayable(player, card));
    }

    hasPlayablePenaltyCard(player) {
        return this.getPlayableCards(player).some(card => card.isPenaltyCard());
    }

    // ---------- 回合流程 ----------

    beginTurn() {
        if (this.destroyed || this.phase !== 'playing') return;
        this.awaiting = null;
        this.clearPrompt();
        const player = this.currentPlayer();
        if (!player) return;

        if (this.mode === 'happy') {
            if (this.basePenalty === 4 && this.canChallenge) {
                this.promptChallenge();
                return;
            }
            if (this.basePenalty > 0 && !this.hasPlayablePenaltyCard(player)) {
                this.settlePenalty(player);
                return;
            }
            if (this.jokerStack > 0 && this.getPlayableCards(player).length === 0) {
                this.settlePenalty(player);
                return;
            }
        } else {
            if (this.pendingDraw > 0 && this.canChallenge) {
                this.promptChallenge();
                return;
            }
            if (this.pendingDraw > 0) {
                const count = this.pendingDraw;
                this.pendingDraw = 0;
                this.canChallenge = false;
                this.drawCards(player, count);
                this.lastAction = `${player.name} 抽了 ${count} 张牌`;
                this.log(`${player.name} 抽了 ${count} 张牌并跳过回合`, 'warning');
                this.update();
                this.schedule(() => this.advance(), 1300);
                return;
            }
        }

        this.awaiting = 'play';
        this.update();
        if (player.kind === 'ai') {
            this.schedule(() => this.aiTurn(), this.aiDelay);
        }
    }

    advance() {
        if (this.destroyed || this.phase !== 'playing') return;
        this.awaiting = null;
        this.clearPrompt();
        const n = this.players.length;
        if (!n) return;
        this.currentPlayerIndex = ((this.currentPlayerIndex + this.direction) % n + n) % n;
        this.beginTurn();
    }

    clearPrompt() {
        this.promptFor = null;
        this.pendingCard = null;
        this.pendingDumpCards = [];
        this.drawnCard = null;
    }

    promptChallenge() {
        const challenger = this.currentPlayer();
        const n = this.players.length;
        const fourPlayer = this.players[((this.currentPlayerIndex - this.direction) % n + n) % n];
        this.awaiting = 'challenge';
        this.promptFor = this.currentPlayerIndex;
        this.challengeText = `${fourPlayer ? fourPlayer.name : '上家'} 对你使用了 +4！`;
        this.update();
        if (challenger.kind === 'ai') {
            this.schedule(() => this.aiChallenge(), Math.max(600, this.aiDelay));
        }
    }

    settlePenalty(player) {
        const index = this.players.indexOf(player);
        if (index < 0) return;
        const total = this.basePenalty + this.jokerStack * 3;
        this.currentPlayerIndex = index;
        this.basePenalty = 0;
        this.jokerStack = 0;
        this.canChallenge = false;
        this.awaiting = null;
        this.clearPrompt();
        if (total > 0) {
            this.skippedSeat = player.seat;
            this.drawCards(player, total);
            this.lastAction = `${player.name} 受到惩罚，抽 ${total} 张牌`;
            this.log(`${player.name} 受到惩罚，抽 ${total} 张牌！`, 'error');
        }
        this.update();
        this.schedule(() => {
            this.skippedSeat = null;
            this.advance();
        }, 1400);
    }

    // ---------- 玩家动作 ----------

    resolveActor(actorId) {
        // AI 内部动作不传 actorId，直接使用当前行动者
        if (actorId === null || actorId === undefined) {
            return this.players.length ? this.currentPlayerIndex : -1;
        }
        return this.players.findIndex(p => p.kind === 'human' && p.id === actorId);
    }

    playCard(actorId, cardId) {
        if (this.destroyed) return { ok: false, error: '游戏已结束' };
        if (this.phase !== 'playing') return { ok: false, error: '游戏不在进行中' };
        const index = this.resolveActor(actorId);
        if (index < 0) return { ok: false, error: '你不是本局玩家' };
        if (index !== this.currentPlayerIndex) return { ok: false, error: '还没轮到你出牌' };
        if (this.awaiting !== 'play') return { ok: false, error: '现在不能出牌' };
        const player = this.players[index];
        const card = player.hand.find(c => c.id === cardId);
        if (!card) return { ok: false, error: '没有这张牌' };
        if (!this.isCardPlayable(player, card)) return { ok: false, error: '这张牌现在不能出！' };
        return this.requestPlay(player, card);
    }

    requestPlay(player, card) {
        const index = this.players.indexOf(player);
        if (this.mode === 'happy' && card.type === CARD_TYPES.SAME_COLOR_DUMP) {
            const cards = this.computeDumpCards(player, card);
            if (player.kind === 'ai') {
                this.pendingDumpCards = cards;
                this.executeDump();
                return { ok: true };
            }
            this.awaiting = 'dump';
            this.promptFor = index;
            this.pendingDumpCards = cards;
            this.update();
            return { ok: true };
        }
        if (card.color === 'black') {
            if (player.kind === 'ai') {
                this.executePlay(player, card, this.aiChooseColor(player));
                return { ok: true };
            }
            this.awaiting = 'color';
            this.promptFor = index;
            this.pendingCard = card;
            this.update();
            return { ok: true };
        }
        this.executePlay(player, card, null);
        return { ok: true };
    }

    chooseColor(actorId, color) {
        if (this.phase !== 'playing' || this.awaiting !== 'color') return { ok: false, error: '现在不能选颜色' };
        const index = this.resolveActor(actorId);
        if (index < 0 || index !== this.currentPlayerIndex || index !== this.promptFor) {
            return { ok: false, error: '现在不能选颜色' };
        }
        if (!COLORS.includes(color)) return { ok: false, error: '颜色不合法' };
        const card = this.pendingCard;
        const player = this.players[index];
        this.awaiting = null;
        this.clearPrompt();
        if (!card) return { ok: false, error: '没有待出的牌' };
        this.executePlay(player, card, color);
        return { ok: true };
    }

    draw(actorId) {
        if (this.phase !== 'playing') return { ok: false, error: '游戏不在进行中' };
        const index = this.resolveActor(actorId);
        if (index < 0) return { ok: false, error: '你不是本局玩家' };
        if (index !== this.currentPlayerIndex) return { ok: false, error: '还没轮到你摸牌' };
        if (this.awaiting !== 'play') return { ok: false, error: '现在不能摸牌' };
        const player = this.players[index];

        if (this.mode === 'happy' && (this.basePenalty > 0 || this.jokerStack > 0)) {
            this.settlePenalty(player);
            return { ok: true };
        }

        const card = this.drawOne();
        if (!card) return { ok: false, error: '牌堆已空' };
        player.addCard(card);
        this.lastAction = `${player.name} 摸了一张牌`;
        this.log(`${player.name} 摸了一张牌`);

        if (this.isCardPlayable(player, card)) {
            this.awaiting = 'drawn';
            this.promptFor = index;
            this.drawnCard = card;
            this.update();
        } else {
            this.update();
            this.schedule(() => this.advance(), 900);
        }
        return { ok: true };
    }

    drawnDecision(actorId, play) {
        if (this.phase !== 'playing' || this.awaiting !== 'drawn') return { ok: false, error: '现在没有待决定的牌' };
        const index = this.resolveActor(actorId);
        if (index < 0 || index !== this.currentPlayerIndex || index !== this.promptFor) {
            return { ok: false, error: '现在没有待决定的牌' };
        }
        const player = this.players[index];
        const card = this.drawnCard;
        this.awaiting = null;
        this.clearPrompt();
        if (!card) return { ok: false, error: '没有待决定的牌' };
        if (play) {
            return this.requestPlay(player, card);
        }
        this.lastAction = `${player.name} 保留了摸到的牌`;
        this.log(`${player.name} 保留了摸到的牌`);
        this.update();
        this.schedule(() => this.advance(), 700);
        return { ok: true };
    }

    dumpDecision(actorId, confirm) {
        if (this.phase !== 'playing' || this.awaiting !== 'dump') return { ok: false, error: '现在没有待确认的同色全出' };
        const index = this.resolveActor(actorId);
        if (index < 0 || index !== this.currentPlayerIndex || index !== this.promptFor) {
            return { ok: false, error: '现在没有待确认的同色全出' };
        }
        if (!confirm) {
            this.awaiting = 'play';
            this.clearPrompt();
            this.update();
            return { ok: true };
        }
        this.executeDump();
        return { ok: true };
    }

    challenge(actorId, accept) {
        if (this.phase !== 'playing' || this.awaiting !== 'challenge') return { ok: false, error: '现在不能质疑' };
        const index = this.resolveActor(actorId);
        if (index < 0 || index !== this.currentPlayerIndex || index !== this.promptFor) {
            return { ok: false, error: '现在不能质疑' };
        }
        const challenger = this.players[index];
        const n = this.players.length;
        const fourPlayer = this.players[((this.currentPlayerIndex - this.direction) % n + n) % n];
        this.awaiting = null;
        this.clearPrompt();

        if (accept) {
            const cheated = fourPlayer && fourPlayer.hasColor(this.challengeColor);
            if (this.mode === 'happy') {
                if (cheated) {
                    this.drawCards(fourPlayer, 4);
                    this.basePenalty = 0;
                    this.jokerStack = 0;
                    this.canChallenge = false;
                    this.lastAction = `质疑成功！${fourPlayer.name} 自摸 4 张`;
                    this.log(`质疑成功！${fourPlayer.name} 作弊，自摸 4 张！`, 'success');
                    this.update();
                    this.afterChallengeContinue(challenger);
                } else {
                    this.drawCards(challenger, 6);
                    this.basePenalty = 0;
                    this.jokerStack = 0;
                    this.canChallenge = false;
                    this.lastAction = `质疑失败！${challenger.name} 摸 6 张并跳过`;
                    this.log(`质疑失败！${challenger.name} 摸 6 张并跳过`, 'error');
                    this.update();
                    this.schedule(() => this.advance(), 1500);
                }
            } else {
                if (cheated) {
                    this.drawCards(fourPlayer, 4);
                    this.pendingDraw = 0;
                    this.canChallenge = false;
                    this.lastAction = `质疑成功！${fourPlayer.name} 自摸 4 张`;
                    this.log(`质疑成功！${fourPlayer.name} 自摸 4 张！`, 'success');
                    this.update();
                    this.afterChallengeContinue(challenger);
                } else {
                    this.drawCards(challenger, 6);
                    this.pendingDraw = 0;
                    this.canChallenge = false;
                    this.lastAction = `质疑失败！${challenger.name} 摸 6 张并跳过`;
                    this.log(`质疑失败！${challenger.name} 摸 6 张并跳过`, 'error');
                    this.update();
                    this.schedule(() => this.advance(), 1500);
                }
            }
        } else {
            if (this.mode === 'happy') {
                this.settlePenalty(challenger);
            } else {
                const count = this.pendingDraw;
                this.drawCards(challenger, count);
                this.pendingDraw = 0;
                this.canChallenge = false;
                this.lastAction = `${challenger.name} 接受惩罚，摸 ${count} 张牌`;
                this.log(`${challenger.name} 接受惩罚，摸 ${count} 张牌`);
                this.update();
                this.schedule(() => this.advance(), 1300);
            }
        }
        return { ok: true };
    }

    afterChallengeContinue(challenger) {
        this.awaiting = 'play';
        this.update();
        if (challenger.kind === 'ai') {
            this.schedule(() => this.aiTurn(), Math.max(600, this.aiDelay));
        }
    }

    // ---------- 执行出牌 ----------

    executePlay(player, card, chosenColor) {
        const index = this.players.indexOf(player);
        if (index < 0) return;
        const colorBeforePlay = this.currentColor;
        player.removeCard(card.id);
        if (card.color === 'black' && chosenColor) card.displayColor = chosenColor;
        this.discardPile.push(card);
        this.lastAction = `${player.name} 出了 ${card.displayLabel()}`;

        if (this.mode === 'happy') {
            if (card.type === CARD_TYPES.DRAW_TWO) {
                this.basePenalty += 2;
                this.canChallenge = false;
                this.log(`+2！基础惩罚 +2（当前 +${this.basePenalty}，小丑×${this.jokerStack}）`, 'warning');
            } else if (card.type === CARD_TYPES.WILD_DRAW_FOUR) {
                this.canChallenge = this.basePenalty === 0;
                this.basePenalty += 4;
                this.log(this.canChallenge
                    ? '+4！下家可选择质疑'
                    : `+4！基础惩罚 +4（当前 +${this.basePenalty}，小丑×${this.jokerStack}）`, 'warning');
            } else if (card.type === CARD_TYPES.JOKER_BOX) {
                this.jokerStack += 1;
                this.log(`小丑盒！层数 +1（当前小丑×${this.jokerStack}，结算额外 +${this.jokerStack * 3} 张）`, 'warning');
            }
        } else {
            if (card.type === CARD_TYPES.DRAW_TWO) {
                this.pendingDraw += 2;
            } else if (card.type === CARD_TYPES.WILD_DRAW_FOUR) {
                this.pendingDraw += 4;
                this.canChallenge = true;
            }
        }

        if (card.color === 'black') {
            this.currentColor = chosenColor || this.currentColor;
        } else {
            this.currentColor = card.color;
        }
        if (card.type === CARD_TYPES.WILD_DRAW_FOUR) this.challengeColor = colorBeforePlay;

        this.awaiting = null;
        this.clearPrompt();

        if (player.hand.length === 0) {
            this.handleWin(player, card);
            return;
        }

        switch (card.type) {
            case CARD_TYPES.SKIP: {
                const n = this.players.length;
                const nextIndex = ((index + this.direction) % n + n) % n;
                this.skippedSeat = this.players[nextIndex].seat;
                this.currentPlayerIndex = nextIndex;
                this.lastAction = `${this.players[nextIndex].name} 被跳过！`;
                this.log(`${this.players[nextIndex].name} 被跳过！`);
                this.update();
                this.schedule(() => {
                    this.skippedSeat = null;
                    this.advance();
                }, 1200);
                break;
            }
            case CARD_TYPES.REVERSE:
                this.direction *= -1;
                this.log(`方向反转！现在${this.direction === 1 ? '顺时针' : '逆时针'}出牌`);
                this.update();
                this.schedule(() => this.advance(), 1000);
                break;
            case CARD_TYPES.DRAW_TWO:
            case CARD_TYPES.WILD_DRAW_FOUR:
            case CARD_TYPES.JOKER_BOX:
                this.update();
                this.schedule(() => this.advance(), 1100);
                break;
            default:
                this.update();
                this.schedule(() => this.advance(), 550);
                break;
        }
    }

    computeDumpCards(player, dumpCard) {
        return [...player.getCardsByColor(dumpCard.color), dumpCard];
    }

    executeDump() {
        const player = this.currentPlayer();
        if (!player) return;
        const cards = this.pendingDumpCards.slice();
        if (!cards.length) return;
        for (const card of cards) {
            if (player.removeCard(card.id)) this.discardPile.push(card);
        }
        const dumpCard = cards[cards.length - 1];
        this.currentColor = dumpCard.color;
        this.pendingDumpCards = [];
        this.awaiting = null;
        this.clearPrompt();
        this.lastAction = `${player.name} 同色全出 ${cards.length} 张！`;
        this.log(`${player.name} 同色全出！打出 ${cards.length} 张${colorName(dumpCard.color)}牌`, 'warning');

        if (player.hand.length === 0) {
            this.handleWin(player, dumpCard);
            return;
        }
        this.update();
        this.schedule(() => this.advance(), 800);
    }

    handleWin(player, card) {
        if (this.teamMode === '2v2') {
            this.startScoring(player, player.team);
            return;
        }
        if (card.type === CARD_TYPES.DRAW_TWO || card.type === CARD_TYPES.WILD_DRAW_FOUR) {
            const index = this.players.indexOf(player);
            const n = this.players.length;
            const nextIndex = ((index + this.direction) % n + n) % n;
            const nextPlayer = this.players[nextIndex];
            const count = card.type === CARD_TYPES.DRAW_TWO ? 2 : 4;
            this.drawCards(nextPlayer, count);
            this.lastAction = `${nextPlayer.name} 被加 ${count} 张牌（不可叠加）`;
            this.log(`${nextPlayer.name} 被加 ${count} 张牌（不可叠加）`, 'warning');
            this.update();
            this.schedule(() => this.startScoring(player, null), 1500);
            return;
        }
        this.startScoring(player, null);
    }

    startScoring(winner, winningTeam) {
        if (this.destroyed) return;
        this.phase = 'scoring';
        this.countdown = null;
        this.awaiting = null;
        this.clearPrompt();
        this.skippedSeat = null;
        this.currentSeat = winner ? winner.seat : null;
        const teamLabel = winningTeam === 'A' ? '队伍A' : winningTeam === 'B' ? '队伍B' : '';
        this.log(`${winner.name} 出完所有牌！${teamLabel ? teamLabel + ' 获胜！' : ''}`, 'success');
        this.lastAction = `${winner.name} 出完所有牌！`;
        this.update();
        this.schedule(() => this.finishScoring(winner, winningTeam), 3000);
    }

    finishScoring(winner, winningTeam) {
        if (this.destroyed) return;
        const scores = [];
        for (const player of this.players) {
            if (player === winner || player.hand.length === 0) continue;
            scores.push({
                seat: player.seat,
                name: player.name,
                team: player.team || null,
                score: this.calculateHandScore(player)
            });
        }
        this.result = {
            winnerSeat: winner.seat,
            winnerName: winner.name,
            winningTeam: winningTeam || null,
            scores,
            reason: winningTeam ? '队伍获胜' : '出完所有牌'
        };
        this.phase = 'over';
        this.update();
    }

    calculateHandScore(player) {
        let score = 0;
        for (const card of player.hand) {
            if (card.type === CARD_TYPES.NUMBER) score += card.value;
            else if (card.color === 'black') score += 50;
            else score += 20;
        }
        return score;
    }

    // ---------- AI ----------

    aiChooseColor(player) {
        const colorCount = {};
        for (const card of player.hand) {
            if (card.color !== 'black') colorCount[card.color] = (colorCount[card.color] || 0) + 1;
        }
        let maxColor = 'red';
        let maxCount = 0;
        for (const [color, count] of Object.entries(colorCount)) {
            if (count > maxCount) {
                maxCount = count;
                maxColor = color;
            }
        }
        return maxColor;
    }

    aiChooseCard(playableCards) {
        const find = type => playableCards.find(c => c.type === type);
        let selected = null;
        if (this.mode === 'happy') {
            if (this.basePenalty > 0) {
                selected = find(CARD_TYPES.WILD_DRAW_FOUR) || find(CARD_TYPES.DRAW_TWO);
            } else if (this.jokerStack > 0) {
                selected = find(CARD_TYPES.WILD_DRAW_FOUR) || find(CARD_TYPES.DRAW_TWO) || find(CARD_TYPES.JOKER_BOX);
            }
            if (!selected) selected = find(CARD_TYPES.JOKER_BOX);
            if (!selected) {
                selected = find(CARD_TYPES.SAME_COLOR_DUMP) ||
                    find(CARD_TYPES.SKIP) ||
                    find(CARD_TYPES.REVERSE) ||
                    find(CARD_TYPES.DRAW_TWO) ||
                    find(CARD_TYPES.WILD_DRAW_FOUR);
            }
        } else {
            selected = find(CARD_TYPES.WILD_DRAW_FOUR) ||
                find(CARD_TYPES.DRAW_TWO) ||
                find(CARD_TYPES.SKIP) ||
                find(CARD_TYPES.REVERSE);
        }
        if (!selected) selected = find(CARD_TYPES.NUMBER) || playableCards[0];
        return selected;
    }

    aiTurn() {
        if (this.destroyed || this.phase !== 'playing') return;
        const player = this.currentPlayer();
        if (!player || player.kind !== 'ai') return;
        if (this.awaiting !== 'play') return;

        const playableCards = this.getPlayableCards(player);
        if (playableCards.length === 0) {
            if (this.mode === 'happy' && (this.basePenalty > 0 || this.jokerStack > 0)) {
                this.settlePenalty(player);
                return;
            }
            const card = this.drawOne();
            player.addCard(card);
            this.lastAction = `${player.name} 摸了一张牌`;
            this.log(`${player.name} 摸了一张牌`);
            this.update();
            this.schedule(() => this.advance(), 800);
            return;
        }
        const selected = this.aiChooseCard(playableCards);
        this.requestPlay(player, selected);
    }

    aiChallenge() {
        if (this.destroyed || this.phase !== 'playing') return;
        if (this.awaiting !== 'challenge') return;
        const player = this.currentPlayer();
        if (!player || player.kind !== 'ai') return;
        this.challenge(null, Math.random() < 0.3);
    }

    // ---------- 玩家进出/AI 托管 ----------

    findPlayerBySeat(seat) {
        return this.players.find(p => p.seat === seat) || null;
    }

    findPlayerById(id) {
        return this.players.find(p => p.kind === 'human' && p.id === id) || null;
    }

    /** 人类掉线：该座位交给 AI 托管 */
    takeoverWithAI(seat) {
        const player = this.findPlayerBySeat(seat);
        if (!player || player.kind === 'ai') return;
        player.kind = 'ai';
        player.online = false;
        this.log(`${player.name} 掉线，由 AI 托管`, 'warning');
        const index = this.players.indexOf(player);
        if (this.promptFor === index) {
            if (this.awaiting === 'color' && this.pendingCard) {
                const card = this.pendingCard;
                this.awaiting = null;
                this.clearPrompt();
                this.executePlay(player, card, this.aiChooseColor(player));
                return;
            }
            if (this.awaiting === 'challenge') {
                this.schedule(() => this.aiChallenge(), 800);
                return;
            }
            if (this.awaiting === 'dump') {
                this.executeDump();
                return;
            }
            if (this.awaiting === 'drawn') {
                this.drawnDecision(null, true);
                return;
            }
        }
        if (index === this.currentPlayerIndex && this.awaiting === 'play') {
            this.schedule(() => this.aiTurn(), 900);
        }
        this.update();
    }

    /** 人类彻底离开/被踢：座位由随机机器人账号永久接管（参与本局积分结算） */
    replaceWithBot(seat, bot) {
        const player = this.findPlayerBySeat(seat);
        if (!player) return false;
        if (!(player.kind === 'ai' && player.accountId === (bot && bot.accountId))) {
            player.accountId = bot && bot.accountId ? bot.accountId : player.accountId;
            player.name = bot && bot.name ? bot.name : player.name;
            player.online = true;
            if (player.kind === 'human') {
                player.kind = 'ai';
                player.id = null;
                this.log(`${player.name} 由机器人接管`, 'warning');
            }
            const index = this.players.indexOf(player);
            if (this.promptFor === index) {
                if (this.awaiting === 'color' && this.pendingCard) {
                    const card = this.pendingCard;
                    this.awaiting = null;
                    this.clearPrompt();
                    this.executePlay(player, card, this.aiChooseColor(player));
                    return true;
                }
                if (this.awaiting === 'challenge') { this.schedule(() => this.aiChallenge(), 800); this.update(); return true; }
                if (this.awaiting === 'dump') { this.executeDump(); return true; }
                if (this.awaiting === 'drawn') { this.drawnDecision(null, true); return true; }
            }
            if (index === this.currentPlayerIndex && this.awaiting === 'play') {
                this.schedule(() => this.aiTurn(), 900);
            }
            this.update();
        }
        return true;
    }

    /** 人类重连：AI 托管归还给人类 */
    reclaimByHuman(seat, id, name) {
        const player = this.findPlayerBySeat(seat);
        if (!player) return false;
        if (player.kind === 'human' && player.id && player.id !== id) return false;
        player.kind = 'human';
        player.id = id;
        player.online = true;
        if (name) player.name = name;
        this.log(`${player.name} 已重新连接`, 'info');
        this.update();
        return true;
    }

    setPlayerOffline(seat) {
        const player = this.findPlayerBySeat(seat);
        if (player) {
            player.online = false;
            this.update();
        }
    }

    // ---------- 视图 ----------

    stateFor(viewer) {
        const view = viewer || {};
        const ownIndex = view.seat != null ? this.players.findIndex(p => p.seat === view.seat) : -1;
        const own = ownIndex >= 0 ? this.players[ownIndex] : null;
        const current = this.currentPlayerIndex;
        const isMyTurn = ownIndex >= 0 && ownIndex === current && this.phase === 'playing';
        const canAct = isMyTurn && this.awaiting === 'play';

        let hand = null;
        let playableCardIds = [];
        if (own && this.phase !== 'waiting') {
            hand = own.hand.map(c => c.toView());
            if (canAct) playableCardIds = this.getPlayableCards(own).map(c => c.id);
        }

        let prompt = null;
        if (ownIndex >= 0 && this.promptFor === ownIndex) {
            if (this.awaiting === 'color') {
                prompt = { type: 'color' };
            } else if (this.awaiting === 'challenge') {
                prompt = { type: 'challenge', text: this.challengeText || '上家对你使用了 +4！' };
            } else if (this.awaiting === 'dump') {
                prompt = {
                    type: 'dump',
                    cards: this.pendingDumpCards.map(c => c.toView()),
                    colorName: colorName(this.currentColor)
                };
            } else if (this.awaiting === 'drawn' && this.drawnCard) {
                prompt = { type: 'drawn', card: this.drawnCard.toView() };
            }
        }

        let teammateSeat = null;
        let teammateHand = null;
        if (this.teamMode === '2v2' && own && own.team) {
            const teammate = this.players.find(p => p !== own && p.team === own.team);
            if (teammate) {
                teammateSeat = teammate.seat;
                teammateHand = teammate.hand.map(c => c.toView());
            }
        }

        let revealAll = null;
        // 观战者始终可以看到所有人的手牌；对局结算阶段向所有人亮牌
        const isSpectatorView = view.seat === null || view.seat === undefined;
        if (this.phase === 'scoring' || this.phase === 'over' || isSpectatorView) {
            revealAll = this.players.map(p => ({
                seat: p.seat,
                hand: p.hand.map(c => c.toView())
            }));
        }

        const top = this.topCard();
        return {
            revision: this.revision,
            phase: this.phase,
            mode: this.mode,
            teamMode: this.teamMode,
            players: this.players.map(p => ({
                seat: p.seat,
                id: p.id,
                name: p.name,
                kind: p.kind,
                online: p.online,
                team: p.team || null,
                cardCount: p.hand.length,
                isYou: p === own
            })),
            currentSeat: this.phase === 'playing' ? (this.currentPlayer() ? this.currentPlayer().seat : null) : null,
            direction: this.direction,
            currentColor: this.currentColor,
            discard: top ? top.toView() : null,
            deckCount: this.deck.length,
            basePenalty: this.basePenalty,
            jokerStack: this.jokerStack,
            pendingDraw: this.pendingDraw,
            skippedSeat: this.skippedSeat,
            hand,
            playableCardIds,
            canDraw: !!(own && canAct),
            prompt,
            teammateSeat,
            teammateHand,
            revealAll,
            countdown: this.countdown,
            log: this.logs.slice(-30),
            lastAction: this.lastAction,
            result: this.phase === 'over' ? this.result : null,
            startedAt: this.startedAt
        };
    }
}

module.exports = {
    CARD_TYPES,
    COLORS,
    Card,
    Player,
    UNOGame
};
