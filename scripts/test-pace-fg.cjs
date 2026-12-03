#!/usr/bin/env node
/**
 * test-pace-fg.cjs —— 精力条「只算前台时长」（2026-12-03）
 *
 * 【它锁住什么】旧 settleSession 用 wall clock：(now - sessionStartAt) / 60000，
 * 单节封顶 cap*1.5 是**向上**兜底（防忘结算）。于是出现反向问题：
 * 孩子打开导学页 → 去吃饭 2 小时 → 回来结算，精力按 2 小时扣（封顶 38 分钟），
 * 而真实学习可能只有 5 分钟。精力条本意是反映投入，结果惩罚了「忘了关页面」。
 *
 * 现在的口径：只累计**前台**毫秒。切后台/弹窗要调 pauseSession 停表，
 * 回前台调 resumeSession 续算；settleSession 按累计前台时长折算分钟。
 *
 * 本测试用假时钟覆盖四类场景：
 *   A 旧行为不变（不 pause 直接 settle = 旧 wall clock）
 *   B 切后台（pause/resume 配对）→ 只算前台
 *   C 挂机未 pause                 → 仍按封顶（与旧行为一致，不改变算法边界）
 *   D 边界：幂等 pause、无会话 resume、时钟回拨、spend 后清零、老数据兼容
 *
 * 退出码非 0 即失败。
 */
'use strict';

const path = require('path');
const REPO = path.resolve(__dirname, '..');
const pace = require(path.join(REPO, 'miniprogram', 'utils', 'pace.js'));

let fails = 0, passes = 0;
function ok(cond, msg, extra) {
  if (cond === true) { passes++; console.log('  ✓ ' + msg); }
  else { fails++; console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
function group(n) { console.log('\n' + n); }

/* ---- 假时钟：pace 内部用 Date.now()，全局打桩即可精确控制 ---- */
const realNow = Date.now;
let FAKE = 1793000000000;
Date.now = () => FAKE;
const adv = min => { FAKE += min * 60000; };

function mkUser() {
  return { learner: { stage: '小学', weeklyMinutes: 300 }, grade: '一年级', pace: pace.defaultPace() };
}
const CFG = pace.derivePaceConfig({ stage: '小学', weeklyMinutes: 300 }, '一年级');
const CAP = CFG.singleSessionCapMin;
const CEIL = Math.ceil(CAP * 1.5);

/* ---------------- A 旧行为不变 ---------------- */
group('A 不调 pause 时与旧算法一致（零回归）');

let u = mkUser();
pace.markSessionStart(u, CFG);
adv(5);
ok(pace.settleSession(u, CFG) === 5, '前台 5 分钟 → 结算 5 分钟');
ok(u.pace.sessionStartAt === 0 && u.pace.sessionFgMs === 0, '结算后起点与累计都清零');

u = mkUser();
pace.markSessionStart(u, CFG);
adv(0.4);
ok(pace.settleSession(u, CFG) === 1, '不足 1 分钟 → 至少记 1 分钟（不产生 0 分钟白学）');

/* ---------------- B 切后台：核心修复 ---------------- */
group('B 切后台后不再把挂机时间算进去');

u = mkUser();
pace.markSessionStart(u, CFG);
adv(5);                                  // 真学了 5 分钟
const fg1 = pace.pauseSession(u, CFG);
ok(fg1 === 5 * 60000, '暂停时累计到 5 分钟（' + fg1 + ' ms）', fg1);
ok(u.pace.sessionStartAt === 0, '暂停后起点清零（不再走表）');

adv(120);                                // 挂机 2 小时
ok(pace.resumeSession(u, CFG) > 0, '回前台重新起算');
adv(2);                                  // 再学 2 分钟
const min = pace.settleSession(u, CFG);
ok(min === 7, '结算 7 分钟（5 + 2），旧算法会算到封顶 ' + CEIL + ' 分钟', min);
ok(min < CEIL, '没有被挂机时间顶到封顶', { min, CEIL });

// 对照：同样的时间线但**不调 pause** → 必须落回封顶（证明差异来自 pause，不是别的原因）
u = mkUser();
pace.markSessionStart(u, CFG);
adv(5 + 120 + 2);
const minNoPause = pace.settleSession(u, CFG);
ok(minNoPause === CEIL, '同时间线不调 pause → 封顶 ' + CEIL + '（旧行为可复现）', minNoPause);
ok(min < minNoPause, '两种口径差异真实存在（' + min + ' vs ' + minNoPause + '）', { min, minNoPause });

/* ---------------- C 挂机未 pause 仍按封顶 ---------------- */
group('C 挂机但页面一直开着：与旧行为一致');

u = mkUser();
pace.markSessionStart(u, CFG);
adv(600);
ok(pace.settleSession(u, CFG) === CEIL, '10 小时 → 封顶 ' + CEIL + ' 分钟（防一次掏空一天）');

/* ---------------- D 边界 ---------------- */
group('D 边界');

u = mkUser();
pace.markSessionStart(u, CFG);
adv(3);
pace.pauseSession(u, CFG);
adv(10);
const again = pace.pauseSession(u, CFG);
ok(again === 3 * 60000, '连续两次 pause：第二次不重复累计（幂等）', again);

u = mkUser();
ok(pace.resumeSession(u, CFG) === 0, '没有待恢复会话时 resume 返回 0（不凭空开表）');
adv(30);
ok(pace.settleSession(u, CFG) === 0, '凭空 resume 后 settle 仍是 0（不会平白扣 30 分钟）');

u = mkUser();
pace.markSessionStart(u, CFG);
adv(4);
pace.pauseSession(u, CFG);
FAKE -= 60 * 60000;                       // 系统时间被回拨 1 小时
const back = pace.resumeSession(u, CFG);
ok(pace.settleSession(u, CFG) === 4, '时钟回拨不会抵消已累计的 4 分钟', back);

u = mkUser();
pace.markSessionStart(u, CFG);
adv(6);
pace.spend(u, 6, CFG);                    // 按次扣减的路径
ok(u.pace.sessionFgMs === 0 && u.pace.sessionStartAt === 0, 'spend 之后会话清零');
ok(pace.settleSession(u, CFG) === 0, 'spend 之后再 settle 不会重复扣（0 分钟）');

// 老数据：只有 sessionStartAt、没有 sessionFgMs
const legacy = { learner: { stage: '小学' }, grade: '一年级', pace: { energy: 80, sessionStartAt: FAKE - 5 * 60000 } };
ok(pace.normalizePace(legacy, CFG).sessionFgMs === 0, '老数据 normalize 自动补 sessionFgMs=0');
ok(pace.settleSession(legacy, CFG) === 5, '老数据按 wall clock 结算（与改动前一致）');

// 没有 pace 对象 / null 用户
ok(pace.settleSession(null, CFG) === 0 && pace.pauseSession(null, CFG) === 0, 'null 用户不抛异常');

Date.now = realNow;
console.log('\n通过 ' + passes + ' 项，失败 ' + fails + ' 项');
if (fails) { console.log('❌ 精力条前台计时未全过'); process.exit(1); }
console.log('✅ 精力条前台计时 全通过');
