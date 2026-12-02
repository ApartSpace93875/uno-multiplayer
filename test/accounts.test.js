'use strict';

/**
 * 账号 / 积分 / 排行榜 / 角色 / 封禁 单元测试：node test/accounts.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AccountStore } = require('../accounts');

const file = path.join(os.tmpdir(), `uno-accounts-test-${Date.now()}.json`);

function cleanup() {
    try { fs.unlinkSync(file); } catch (err) { /* ignore */ }
    try { fs.unlinkSync(file + '.tmp'); } catch (err) { /* ignore */ }
}

function main() {
    cleanup();
    const store = new AccountStore(file);

    // 10 个机器人 + 超级管理员 guzixi
    assert.strictEqual(store.botAccounts().length, 10, '应有 10 个机器人账号');
    const superAdmin = store.getUserByUsername('guzixi');
    assert.ok(superAdmin, '应自动创建 guzixi 账号');
    assert.strictEqual(superAdmin.role, 'superadmin', 'guzixi 应为超级管理员');
    assert.ok(store.verifyLogin('guzixi', 'guzixi123').ok, '超级管理员默认密码可登录');

    // 注册 / 重名 / 非法名 / 保留名 / 密码长度
    const reg = store.register('测试玩家', '123456');
    assert.ok(reg.ok, '正常注册成功');
    const user = reg.user;
    assert.ok(/^[a-f0-9]{16,32}$/i.test(user.id), '账号 id 应为稳定随机 id');
    assert.strictEqual(user.points, 1000);
    assert.strictEqual(user.role, 'user');
    assert.ok(!store.register('测试玩家', 'abcdef').ok, '不能重复注册');
    assert.ok(!store.register('机器人99', '123456').ok, '不能使用机器人保留名');
    assert.ok(!store.register('a', '123456').ok, '用户名过短');
    assert.ok(!store.register('有效玩家', '123').ok, '密码过短');

    // 登录
    assert.ok(store.verifyLogin('测试玩家', '123456').ok);
    assert.ok(!store.verifyLogin('测试玩家', 'wrong').ok);
    assert.ok(!store.verifyLogin('机器人01', '123456').ok, '机器人不能登录');

    // 改名：id 不变、旧用户名失效、新用户名可登录
    const renamed = store.renameUser(user.id, '改名玩家');
    assert.ok(renamed.ok, '允许改名');
    assert.strictEqual(renamed.user.id, user.id, '改名不改变账号 id');
    assert.ok(store.verifyLogin('改名玩家', '123456').ok);
    assert.ok(!store.verifyLogin('测试玩家', '123456').ok);
    assert.ok(!store.renameUser(superAdmin.id, '改名玩家').ok, '新用户名不能和已有用户冲突');

    // 积分
    store.applyDeltas([
        { accountId: user.id, delta: -30 },
        { accountId: store.botAccounts()[0].id, delta: 30 }
    ]);
    assert.strictEqual(store.points(user.id), 970);
    store.setPoints(user.id, 1234);
    assert.strictEqual(store.points(user.id), 1234);

    // 密码管理
    assert.ok(store.changePassword(user.id, 'wrong', 'abcdef').ok === false);
    assert.ok(store.changePassword(user.id, '123456', 'abcdef').ok);
    assert.ok(store.verifyLogin('改名玩家', 'abcdef').ok);
    assert.ok(store.resetPassword(user.id, 'reset99').ok);
    assert.ok(store.verifyLogin('改名玩家', 'reset99').ok);

    // 封禁 / 解封
    assert.ok(store.setBanned(user.id, true).ok);
    assert.ok(!store.verifyLogin('改名玩家', 'reset99').ok, '封禁后不能登录');
    assert.ok(!store.setBanned(superAdmin.id, true).ok, '超级管理员不能被封禁');
    assert.ok(store.setBanned(user.id, false).ok);
    assert.ok(store.verifyLogin('改名玩家', 'reset99').ok);

    // 管理员权限
    assert.ok(store.setRole(user.id, 'admin').ok);
    assert.strictEqual(store.getUser(user.id).role, 'admin');
    const admin = store.getUser(user.id);
    assert.ok(store.canModerate(admin, superAdmin) === false, '普通管理员不能操作超管');
    assert.ok(store.canModerate(admin, admin) === true, '管理员可操作自己');
    const normal = store.register('普通用户', '123456').user;
    assert.ok(store.canModerate(admin, normal) === true, '管理员可操作普通用户');
    assert.ok(store.canModerate(superAdmin, admin) === true, '超管可操作管理员');
    assert.ok(store.canModerate(superAdmin, superAdmin) === true, '超管可操作自己');
    assert.ok(store.canModerate(normal, admin) === false, '普通用户不能管理');
    assert.ok(!store.setRole(superAdmin.id, 'user').ok, '不能修改超管权限');

    // 排行榜
    const leaderboard = store.leaderboard(100);
    assert.ok(leaderboard.length >= 12);
    assert.ok(leaderboard.every((row, i) => i === 0 || leaderboard[i - 1].points >= row.points));
    const me = leaderboard.find(row => row.id === user.id);
    assert.ok(me && me.name === '改名玩家' && me.role === 'admin');
    assert.ok(leaderboard.some(row => row.isBot), '排行榜应包含机器人');

    // 持久化：重新加载后 id/角色/封禁/改名/密码都保持
    const reloaded = new AccountStore(file);
    const reloadedUser = reloaded.getUser(user.id);
    assert.ok(reloadedUser, '按稳定 id 可重新加载');
    assert.strictEqual(reloadedUser.username, '改名玩家');
    assert.strictEqual(reloadedUser.role, 'admin');
    assert.strictEqual(reloadedUser.points, 1234);
    assert.ok(reloaded.verifyLogin('改名玩家', 'reset99').ok, '密码哈希持久化');
    assert.strictEqual(reloaded.botAccounts().length, 10);
    const supers = [...reloaded.byId.values()].filter(u => u.role === 'superadmin');
    assert.strictEqual(supers.length, 1, '重新加载后仍只有一个超级管理员');

    // 机器人可以跨对局重复抽取
    const botsA = reloaded.randomBots(4);
    const botsB = reloaded.randomBots(4);
    assert.strictEqual(botsA.length, 4);
    assert.strictEqual(new Set(botsA.map(b => b.id)).size, 4);
    assert.strictEqual(botsB.length, 4);

    // 注销（普通用户）与限制
    assert.ok(reloaded.deleteAccount(normal.id).ok, '普通用户可以注销');
    assert.strictEqual(reloaded.getUser(normal.id), null);
    assert.ok(!reloaded.deleteAccount(superAdmin.id).ok, '超级管理员不能注销');

    // ---------- IP 注册限制 / 注册审批 / 批量注册 ----------
    const limited = new AccountStore(path.join(os.tmpdir(), `uno-accounts-limit-${Date.now()}.json`), {
        registrationIpLimit: 1,
        registrationIpPrefix: 24
    });
    const limitFile = limited.file;
    try {
        assert.deepStrictEqual(limited.getPolicy(), { registrationIpLimit: 1, registrationIpPrefix: 24 });
        assert.ok(limited.setPolicy({ registrationIpLimit: 2, registrationIpPrefix: 16 }).ok);
        assert.ok(!limited.setPolicy({ registrationIpLimit: 999, registrationIpPrefix: 32 }).ok, '上限不能超过 20');
        assert.ok(!limited.setPolicy({ registrationIpLimit: 1, registrationIpPrefix: 8 }).ok, '分组仅支持 16/24/32');
        // 按注册组统计
        assert.strictEqual(limited.countRegisteredByGroup('192.168.1.0/24'), 0);
        const grouped = limited.register('组内用户', '123456', { ip: '192.168.1.10', group: '192.168.1.0/24' });
        assert.ok(grouped.ok);
        assert.strictEqual(limited.countRegisteredByGroup('192.168.1.0/24'), 1);
        // 待审批注册：验证消息必填 / 用户名冲突 / 审批通过 / 拒绝
        assert.ok(!limited.addPendingRegistration('待审批甲', '123456', { ip: '192.168.1.11', group: '192.168.1.0/24', message: 'x' }).ok, '验证消息过短');
        const pending = limited.addPendingRegistration('待审批甲', '123456', {
            ip: '192.168.1.11', group: '192.168.1.0/24', message: '同一局域网的同学，需要第二个账号'
        });
        assert.ok(pending.ok, '可提交待审批注册');
        assert.ok(!limited.register('待审批甲', '123456').ok, '待审批用户名不能被直接注册');
        assert.ok(!limited.addPendingRegistration('待审批甲', '123456', { ip: '192.168.1.12', group: '192.168.1.0/24', message: '重复用户名申请' }).ok, '不能重复提交同名申请');
        assert.strictEqual(limited.listPendingRegistrations().length, 1);
        const approved = limited.approvePendingRegistration(pending.request.id);
        assert.ok(approved.ok, '管理员可通过审批');
        assert.strictEqual(limited.listPendingRegistrations().length, 0);
        assert.ok(limited.verifyLogin('待审批甲', '123456').ok, '审批通过后的账号可用原密码登录');
        const rejectedPending = limited.addPendingRegistration('待审批乙', '123456', {
            ip: '192.168.1.11', group: '192.168.1.0/24', message: '测试被拒绝的申请流程'
        });
        assert.ok(rejectedPending.ok);
        assert.ok(limited.rejectPendingRegistration(rejectedPending.request.id).ok);
        assert.ok(!limited.verifyLogin('待审批乙', '123456').ok, '被拒绝的申请不会创建账号');
        // 批量注册：随机密码 / 固定密码 / 跳过重复
        const batch = limited.batchRegister({ prefix: '批量', start: 1, count: 3, digits: 2, passwordMode: 'random' });
        assert.ok(batch.ok);
        assert.strictEqual(batch.created.length, 3);
        assert.ok(batch.created.every(u => /^批量\d{2}$/.test(u.username) && u.password.length === 10));
        assert.ok(limited.verifyLogin(batch.created[0].username, batch.created[0].password).ok);
        const batch2 = limited.batchRegister({ prefix: '固定', start: 7, count: 2, digits: 2, passwordMode: 'fixed', password: 'fixed1234' });
        assert.ok(batch2.ok);
        assert.deepStrictEqual(batch2.created.map(u => u.username), ['固定07', '固定08']);
        const batchDup = limited.batchRegister({ prefix: '固定', start: 7, count: 2, digits: 2, passwordMode: 'fixed', password: 'fixed1234' });
        assert.strictEqual(batchDup.created.length, 0);
        assert.strictEqual(batchDup.skipped.length, 2);
        // 持久化待审批/策略
        const pending2 = limited.addPendingRegistration('持久审批', '123456', {
            ip: '10.0.0.1', group: '10.0.0.0/24', message: '持久化测试申请消息'
        });
        assert.ok(pending2.ok);
        const reloadedLimit = new AccountStore(limitFile);
        assert.deepStrictEqual(reloadedLimit.getPolicy(), { registrationIpLimit: 2, registrationIpPrefix: 16 });
        assert.strictEqual(reloadedLimit.listPendingRegistrations().length, 1);
        assert.ok(reloadedLimit.approvePendingRegistration(pending2.request.id).ok, '重启后仍可审批');
    } finally {
        try { fs.unlinkSync(limitFile); } catch (err) { /* ignore */ }
        try { fs.unlinkSync(limitFile + '.tmp'); } catch (err) { /* ignore */ }
    }

    cleanup();
    console.log('账号系统测试通过：10 机器人 / 超管 guzixi / 稳定ID / 登录改名密码 / 封禁 / 管理员权限 / 排行榜 / IP注册审批 / 批量注册 / 持久化');
}

try {
    main();
} catch (err) {
    cleanup();
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
}
