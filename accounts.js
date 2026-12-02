'use strict';

/**
 * 账号 / 积分 / 排行榜 / 角色 / 封禁 持久化存储
 * - 账号文件默认 accounts.json（与 server.js 同目录）
 * - 每个账号有稳定 id（改名不改变 id，积分/对局/会话引用 id）
 * - 密码使用 scrypt + 随机盐保存
 * - 启动时自动注册 10 个机器人账号，并保证 guzixi 为超级管理员
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const START_POINTS = 1000;
const BOT_COUNT = 10;
const BOT_PREFIX = '机器人';
const SUPERADMIN_USERNAME = 'guzixi';

function normalizeUsername(name) {
    return String(name || '').trim().toLowerCase();
}
function newAccountId() {
    return crypto.randomBytes(12).toString('hex');
}
function validateUsername(name) {
    const text = String(name || '').trim();
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_]{2,16}$/.test(text)) {
        return '用户名需为 2~16 位中文、字母、数字或下划线';
    }
    if (text.startsWith(BOT_PREFIX)) return '该用户名保留给机器人账号，请换一个';
    return null;
}
function validatePassword(password) {
    const text = String(password || '');
    if (text.length < 4 || text.length > 32) return '密码需为 4~32 位';
    return null;
}

class AccountStore {
    constructor(file, options = {}) {
        this.file = file || path.join(__dirname, 'accounts.json');
        this.startPoints = typeof options.startPoints === 'number' ? options.startPoints : START_POINTS;
        this.byId = new Map();
        this.byName = new Map();
        this.pending = [];
        this.policy = {
            registrationIpLimit: Number.isFinite(Number(options.registrationIpLimit))
                ? Math.max(0, Math.trunc(Number(options.registrationIpLimit))) : 1,
            registrationIpPrefix: [16, 24, 32].includes(Number(options.registrationIpPrefix))
                ? Number(options.registrationIpPrefix) : 32
        };
        this.load();
        this.ensureBots();
        this.ensureSuperAdmin();
    }

    load() {
        try {
            if (!fs.existsSync(this.file)) return;
            const raw = fs.readFileSync(this.file, 'utf8');
            if (!raw.trim()) return;
            const data = JSON.parse(raw);
            const users = Array.isArray(data) ? data : Array.isArray(data.users) ? data.users : [];
            let migrated = false;
            for (const stored of users) {
                if (!stored || !stored.username) continue;
                const nameLower = normalizeUsername(stored.username);
                let id = stored.id ? String(stored.id) : '';
                if (!/^[a-f0-9]{16,32}$/i.test(id)) {
                    id = newAccountId();
                    migrated = true;
                }
                const user = {
                    id,
                    username: String(stored.username),
                    usernameLower: nameLower,
                    isBot: !!stored.isBot,
                    role: stored.role === 'superadmin' ? 'superadmin'
                        : stored.role === 'admin' ? 'admin' : 'user',
                    banned: !!stored.banned,
                    salt: stored.salt || null,
                    hash: stored.hash || null,
                    points: Number.isFinite(Number(stored.points)) ? Number(stored.points) : this.startPoints,
                    createdAt: Number(stored.createdAt) || Date.now(),
                    registrationIp: stored.registrationIp ? String(stored.registrationIp) : '',
                    registrationGroup: stored.registrationGroup ? String(stored.registrationGroup) : ''
                };
                this.byId.set(user.id, user);
                this.byName.set(nameLower, user);
            }
            if (!Array.isArray(data)) {
                // 兼容旧版只有 users 的文件
            } else {
                // 旧版数组格式，无 pending / policy
            }
            if (Array.isArray(data.pending)) {
                this.pending = data.pending.filter(req => req && req.username && req.id).map(req => ({
                    id: String(req.id),
                    username: String(req.username),
                    usernameLower: normalizeUsername(req.username),
                    salt: req.salt || null,
                    hash: req.hash || null,
                    ip: String(req.ip || ''),
                    group: String(req.group || ''),
                    message: String(req.message || ''),
                    createdAt: Number(req.createdAt) || Date.now()
                }));
            }
            if (data.policy && typeof data.policy === 'object') {
                this.policy = {
                    registrationIpLimit: Number.isFinite(Number(data.policy.registrationIpLimit))
                        ? Math.max(0, Math.trunc(Number(data.policy.registrationIpLimit))) : 1,
                    registrationIpPrefix: [16, 24, 32].includes(Number(data.policy.registrationIpPrefix))
                        ? Number(data.policy.registrationIpPrefix) : 32
                };
            }
            if (migrated) this.save();
        } catch (err) {
            console.error('[accounts] 读取账号文件失败，将使用空账号表：', err.message);
            this.byId = new Map();
            this.byName = new Map();
        }
    }

    save() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const users = [...this.byId.values()].map(u => ({
                id: u.id,
                username: u.username,
                isBot: !!u.isBot,
                role: u.role,
                banned: !!u.banned,
                salt: u.salt,
                hash: u.hash,
                points: u.points,
                createdAt: u.createdAt,
                registrationIp: u.registrationIp || '',
                registrationGroup: u.registrationGroup || ''
            }));
            const data = {
                version: 3,
                users,
                pending: this.pending,
                policy: this.policy
            };
            const tmp = this.file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
            fs.renameSync(tmp, this.file);
        } catch (err) {
            console.error('[accounts] 保存账号文件失败：', err.message);
        }
    }

    ensureBots() {
        let changed = false;
        for (let i = 1; i <= BOT_COUNT; i++) {
            const name = `${BOT_PREFIX}${String(i).padStart(2, '0')}`;
            if (this.byName.has(normalizeUsername(name))) continue;
            const salt = crypto.randomBytes(16).toString('hex');
            const bot = {
                id: newAccountId(),
                username: name,
                usernameLower: normalizeUsername(name),
                isBot: true,
                role: 'user',
                banned: false,
                salt,
                hash: this.hashPassword(crypto.randomBytes(16).toString('hex'), salt),
                points: this.startPoints,
                createdAt: Date.now(),
                registrationIp: '',
                registrationGroup: ''
            };
            this.byId.set(bot.id, bot);
            this.byName.set(bot.usernameLower, bot);
            changed = true;
        }
        if (changed) this.save();
    }

    ensureSuperAdmin() {
        const existing = [...this.byId.values()].find(u => u.role === 'superadmin' && !u.isBot);
        if (existing) return;
        const guzixi = this.byName.get(SUPERADMIN_USERNAME);
        if (guzixi) {
            guzixi.role = 'superadmin';
            guzixi.banned = false;
            this.save();
            return;
        }
        const password = process.env.SUPERADMIN_PASSWORD || 'guzixi123';
        const salt = crypto.randomBytes(16).toString('hex');
        const user = {
            id: newAccountId(),
            username: SUPERADMIN_USERNAME,
            usernameLower: SUPERADMIN_USERNAME,
            isBot: false,
            role: 'superadmin',
            banned: false,
            salt,
            hash: this.hashPassword(password, salt),
            points: this.startPoints,
            createdAt: Date.now(),
            registrationIp: '',
            registrationGroup: ''
        };
        this.byId.set(user.id, user);
        this.byName.set(user.usernameLower, user);
        this.save();
        console.log('[accounts] 已创建超级管理员账号 guzixi（默认密码可通过 SUPERADMIN_PASSWORD 配置）');
    }

    hashPassword(password, salt) {
        return crypto.scryptSync(String(password), salt, 32).toString('hex');
    }

    verifyPassword(user, password) {
        if (!user || !user.salt || !user.hash) return false;
        const hash = Buffer.from(this.hashPassword(password, user.salt), 'hex');
        const expected = Buffer.from(user.hash, 'hex');
        if (hash.length !== expected.length) return false;
        try { return crypto.timingSafeEqual(hash, expected); } catch (err) { return false; }
    }

    getUser(accountId) {
        return this.byId.get(String(accountId || '')) || null;
    }

    getUserByUsername(username) {
        return this.byName.get(normalizeUsername(username)) || null;
    }

    publicUser(user) {
        if (!user) return null;
        return {
            id: user.id,
            name: user.username,
            points: user.points,
            isBot: !!user.isBot,
            role: user.role,
            banned: !!user.banned
        };
    }

    validateRegister(username, password) {
        const nameError = validateUsername(username);
        if (nameError) return nameError;
        const passError = validatePassword(password);
        if (passError) return passError;
        if (this.byName.has(normalizeUsername(username))) return '该用户名已被注册';
        if (this.pending.some(req => req.usernameLower === normalizeUsername(username))) return '该用户名正在审批中';
        return null;
    }

    register(username, password, meta = {}) {
        const error = this.validateRegister(username, password);
        if (error) return { ok: false, error };
        const name = String(username).trim();
        const salt = crypto.randomBytes(16).toString('hex');
        const user = {
            id: newAccountId(),
            username: name,
            usernameLower: normalizeUsername(name),
            isBot: false,
            role: 'user',
            banned: false,
            salt,
            hash: this.hashPassword(password, salt),
            points: this.startPoints,
            createdAt: Date.now(),
            registrationIp: meta.ip ? String(meta.ip) : '',
            registrationGroup: meta.group ? String(meta.group) : ''
        };
        this.byId.set(user.id, user);
        this.byName.set(user.usernameLower, user);
        this.save();
        return { ok: true, user };
    }

    verifyLogin(username, password) {
        const user = this.getUserByUsername(username);
        if (!user) return { ok: false, error: '用户名或密码错误' };
        if (user.isBot) return { ok: false, error: '机器人账号不能登录' };
        if (user.banned) return { ok: false, error: '该账号已被封禁' };
        if (!this.verifyPassword(user, password)) return { ok: false, error: '用户名或密码错误' };
        return { ok: true, user };
    }

    renameUser(accountId, newUsername) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        if (user.isBot) return { ok: false, error: '机器人账号不能改名' };
        const nameError = validateUsername(newUsername);
        if (nameError) return { ok: false, error: nameError };
        const name = String(newUsername).trim();
        const lower = normalizeUsername(name);
        const existing = this.byName.get(lower);
        if (existing && existing.id !== user.id) return { ok: false, error: '该用户名已被占用' };
        this.byName.delete(user.usernameLower);
        user.username = name;
        user.usernameLower = lower;
        this.byName.set(lower, user);
        this.save();
        return { ok: true, user };
    }

    resetPassword(accountId, newPassword) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        if (user.isBot) return { ok: false, error: '机器人账号不能修改密码' };
        const passError = validatePassword(newPassword);
        if (passError) return { ok: false, error: passError };
        user.salt = crypto.randomBytes(16).toString('hex');
        user.hash = this.hashPassword(newPassword, user.salt);
        this.save();
        return { ok: true, user };
    }

    changePassword(accountId, oldPassword, newPassword) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        if (!this.verifyPassword(user, oldPassword)) return { ok: false, error: '当前密码不正确' };
        return this.resetPassword(accountId, newPassword);
    }

    setPoints(accountId, points) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        const value = Math.trunc(Number(points));
        if (!Number.isFinite(value)) return { ok: false, error: '积分必须是整数' };
        user.points = value;
        this.save();
        return { ok: true, user };
    }

    addPoints(accountId, delta) {
        const user = this.getUser(accountId);
        if (!user) return null;
        user.points += Math.trunc(Number(delta) || 0);
        return user;
    }

    setBanned(accountId, banned) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        if (user.isBot) return { ok: false, error: '不能封禁机器人账号' };
        if (user.role === 'superadmin') return { ok: false, error: '不能封禁超级管理员' };
        user.banned = !!banned;
        this.save();
        return { ok: true, user };
    }

    setRole(accountId, role) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        if (user.isBot) return { ok: false, error: '机器人账号不能设置角色' };
        if (user.role === 'superadmin') return { ok: false, error: '不能修改超级管理员权限' };
        if (role !== 'admin' && role !== 'user') return { ok: false, error: '角色不合法' };
        user.role = role;
        this.save();
        return { ok: true, user };
    }

    deleteAccount(accountId) {
        const user = this.getUser(accountId);
        if (!user) return { ok: false, error: '用户不存在' };
        if (user.isBot) return { ok: false, error: '机器人账号不能注销' };
        if (user.role === 'superadmin') return { ok: false, error: '超级管理员账号不能注销' };
        this.byId.delete(user.id);
        this.byName.delete(user.usernameLower);
        this.save();
        return { ok: true, user };
    }

    canModerate(actor, target, { allowSelf = true } = {}) {
        if (!actor || !target) return false;
        if (!allowSelf && actor.id === target.id) return false;
        if (actor.role === 'superadmin') return true;
        if (actor.role !== 'admin') return false;
        if (target.role === 'user') return true;
        return target.id === actor.id;
    }

    listUsers(searchText, limit = 200) {
        const q = normalizeUsername(searchText);
        let list = [...this.byId.values()].filter(u => !u.isBot);
        if (q) list = list.filter(u => u.usernameLower.includes(q));
        list.sort((a, b) => {
            if (a.role !== b.role) {
                const rank = role => role === 'superadmin' ? 0 : role === 'admin' ? 1 : 2;
                return rank(a.role) - rank(b.role);
            }
            return b.points - a.points || a.username.localeCompare(b.username, 'zh-CN');
        });
        return list.slice(0, limit).map(u => this.publicUser(u));
    }

    /** 批量加减积分并保存（单局内由调用方保证零和） */
    applyDeltas(deltas) {
        const touched = [];
        for (const item of deltas || []) {
            const user = this.getUser(item.accountId);
            if (!user) continue;
            const delta = Math.trunc(Number(item.delta) || 0);
            user.points += delta;
            touched.push({ user, delta });
        }
        if (touched.length) this.save();
        return touched;
    }

    points(accountId) {
        const user = this.getUser(accountId);
        return user ? user.points : 0;
    }

    isBot(accountId) {
        const user = this.getUser(accountId);
        return !!(user && user.isBot);
    }

    roleOf(accountId) {
        const user = this.getUser(accountId);
        return user ? user.role : 'user';
    }

    botAccounts() {
        return [...this.byId.values()].filter(u => u.isBot);
    }

    randomBots(count, excludeAccountIds = []) {
        const excluded = new Set((excludeAccountIds || []).map(id => String(id)));
        const pool = this.botAccounts().filter(u => !excluded.has(u.id));
        const result = [];
        const copy = pool.slice();
        for (let i = 0; i < count && copy.length; i++) {
            const index = crypto.randomInt(copy.length);
            result.push(copy.splice(index, 1)[0]);
        }
        return result;
    }

    // ---------- IP 注册限制 / 待审批注册 ----------

    countRegisteredByGroup(group) {
        const key = String(group || '');
        if (!key) return 0;
        let count = 0;
        for (const user of this.byId.values()) {
            if (user.registrationGroup === key) count += 1;
        }
        return count;
    }

    getPolicy() {
        return {
            registrationIpLimit: this.policy.registrationIpLimit,
            registrationIpPrefix: this.policy.registrationIpPrefix
        };
    }

    setPolicy(policy) {
        const limit = Math.trunc(Number(policy.registrationIpLimit));
        if (!Number.isFinite(limit) || limit < 0 || limit > 20) {
            return { ok: false, error: '每 IP/段 注册上限需为 0~20 的整数' };
        }
        const prefix = Number(policy.registrationIpPrefix);
        if (![16, 24, 32].includes(prefix)) {
            return { ok: false, error: 'IP 分组仅支持 /16、/24 或精确 IP' };
        }
        this.policy = { registrationIpLimit: limit, registrationIpPrefix: prefix };
        this.save();
        return { ok: true, policy: this.getPolicy() };
    }

    addPendingRegistration(username, password, meta = {}) {
        const error = this.validateRegister(username, password);
        if (error) return { ok: false, error };
        const name = String(username).trim();
        const lower = normalizeUsername(name);
        if (this.pending.some(req => req.usernameLower === lower)) {
            return { ok: false, error: '该用户名已在审批队列中' };
        }
        const message = String(meta.message || '').trim();
        if (message.length < 2 || message.length > 200) {
            return { ok: false, error: '请填写 2~200 字的验证消息，说明注册原因' };
        }
        const salt = crypto.randomBytes(16).toString('hex');
        const request = {
            id: crypto.randomBytes(8).toString('hex'),
            username: name,
            usernameLower: lower,
            salt,
            hash: this.hashPassword(password, salt),
            ip: String(meta.ip || ''),
            group: String(meta.group || ''),
            message,
            createdAt: Date.now()
        };
        this.pending.push(request);
        this.save();
        return { ok: true, request };
    }

    listPendingRegistrations() {
        return this.pending.slice().sort((a, b) => a.createdAt - b.createdAt).map(req => ({
            id: req.id,
            username: req.username,
            ip: req.ip,
            group: req.group,
            message: req.message,
            createdAt: req.createdAt
        }));
    }

    getPendingRegistration(id) {
        return this.pending.find(req => req.id === String(id || '')) || null;
    }

    approvePendingRegistration(id) {
        const index = this.pending.findIndex(req => req.id === String(id || ''));
        if (index < 0) return { ok: false, error: '审批请求不存在或已处理' };
        const request = this.pending[index];
        if (this.byName.has(request.usernameLower)) return { ok: false, error: '该用户名已被注册' };
        const user = {
            id: newAccountId(),
            username: request.username,
            usernameLower: request.usernameLower,
            isBot: false,
            role: 'user',
            banned: false,
            salt: request.salt,
            hash: request.hash,
            points: this.startPoints,
            createdAt: Date.now(),
            registrationIp: request.ip,
            registrationGroup: request.group
        };
        this.byId.set(user.id, user);
        this.byName.set(user.usernameLower, user);
        this.pending.splice(index, 1);
        this.save();
        return { ok: true, user };
    }

    rejectPendingRegistration(id) {
        const index = this.pending.findIndex(req => req.id === String(id || ''));
        if (index < 0) return { ok: false, error: '审批请求不存在或已处理' };
        const request = this.pending.splice(index, 1)[0];
        this.save();
        return { ok: true, request };
    }

    // ---------- 超级管理员批量注册 ----------

    randomPassword(length = 10) {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
        let out = '';
        for (let i = 0; i < length; i++) out += chars[crypto.randomInt(chars.length)];
        return out;
    }

    batchRegister(options = {}) {
        const prefix = String(options.prefix || '').trim();
        const start = Math.trunc(Number(options.start));
        const count = Math.trunc(Number(options.count));
        const digits = Math.max(1, Math.min(6, Math.trunc(Number(options.digits)) || 3));
        const passwordMode = options.passwordMode === 'random' ? 'random' : 'fixed';
        const fixedPassword = String(options.password || '');
        if (!prefix || prefix.length > 10) return { ok: false, error: '前缀需为 1~10 个字符' };
        if (prefix.startsWith(BOT_PREFIX)) return { ok: false, error: '前缀不能以“机器人”开头' };
        if (!Number.isFinite(start) || start < 0) return { ok: false, error: '起始编号需为非负整数' };
        if (!Number.isFinite(count) || count < 1 || count > 200) return { ok: false, error: '数量需为 1~200' };
        if (passwordMode === 'fixed') {
            const passError = validatePassword(fixedPassword);
            if (passError) return { ok: false, error: passError };
        }
        const created = [];
        const skipped = [];
        for (let i = 0; i < count; i++) {
            const username = prefix + String(start + i).padStart(digits, '0');
            const nameError = validateUsername(username);
            if (nameError) { skipped.push({ username, reason: nameError }); continue; }
            if (this.byName.has(normalizeUsername(username))) {
                skipped.push({ username, reason: '用户名已存在' });
                continue;
            }
            if (this.pending.some(req => req.usernameLower === normalizeUsername(username))) {
                skipped.push({ username, reason: '该用户名正在审批中' });
                continue;
            }
            const password = passwordMode === 'random' ? this.randomPassword(10) : fixedPassword;
            const salt = crypto.randomBytes(16).toString('hex');
            const user = {
                id: newAccountId(),
                username,
                usernameLower: normalizeUsername(username),
                isBot: false,
                role: 'user',
                banned: false,
                salt,
                hash: this.hashPassword(password, salt),
                points: this.startPoints,
                createdAt: Date.now(),
                registrationIp: '',
                registrationGroup: 'batch'
            };
            this.byId.set(user.id, user);
            this.byName.set(user.usernameLower, user);
            created.push({ id: user.id, username, password, points: user.points });
        }
        if (created.length) this.save();
        return { ok: true, created, skipped };
    }

    leaderboard(limit = 100) {
        const users = [...this.byId.values()]
            .filter(u => !u.banned)
            .sort((a, b) => {
                if (b.points !== a.points) return b.points - a.points;
                return a.username.localeCompare(b.username, 'zh-CN');
            });
        return users.slice(0, limit).map((u, index) => ({
            rank: index + 1,
            id: u.id,
            name: u.username,
            points: u.points,
            isBot: !!u.isBot,
            role: u.role
        }));
    }
}

module.exports = {
    AccountStore,
    START_POINTS,
    BOT_COUNT,
    BOT_PREFIX,
    SUPERADMIN_USERNAME,
    normalizeUsername,
    validateUsername,
    validatePassword
};
