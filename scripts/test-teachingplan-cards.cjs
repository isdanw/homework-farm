#!/usr/bin/env node
/**
 * test-teachingplan-cards.cjs —— 卡片化教学计划（format='cards'，2026-12-03）
 *
 * 【它锁住什么】教学计划原本只有 raw 一大段文本，导学时按字数截断引用 ——
 * 经常截到「半张卡」：为什么讲了、怎么讲没了，或者例题被切在中间。
 * 卡片化把「一张卡=一个断点」变成可解析结构（卡号/标题/优先级/为什么/怎么讲/例题/练习），
 * 才能按卡锚定引用、端上显示「共 N 张卡」。
 *
 * 三条红线：
 *   ① **只读**：本模块不得 require store / cloud / 任何写入通道（数据独立性：教学计划不回填 unitKps）；
 *   ② **不误判**：普通 Markdown 教案不能被嗅探成 cards（否则老用户粘贴的计划格式会变）；
 *   ③ **不切半张卡**：引用块按整卡截断，宁可超长也不返回空块。
 *
 * 退出码非 0 即失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const REPO = path.resolve(__dirname, '..');
const SRC_PATH = path.join(REPO, 'miniprogram', 'utils', 'teachingPlan.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const tp = require(SRC_PATH);

let fails = 0, passes = 0;
function ok(cond, msg, extra) {
  if (cond === true) { passes++; console.log('  ✓ ' + msg); }
  else { fails++; console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
function group(n) { console.log('\n' + n); }

const SAMPLE = [
  '## 卡1 有理数的加法',
  '优先级: P0',
  '为什么: 后面整式和方程全靠它',
  '怎么讲: 同号相加取相同符号，绝对值相加',
  '例题: (-3)+(-5)=-8',
  '练习:',
  '- 3+5=',
  '- (-4)+(-6)=',
  '- 0+(-7)=',
  '',
  '## 卡2 有理数的减法',
  '优先级: P1',
  '为什么: 减法要转成加法',
  '怎么讲: 减一个数等于加它的相反数',
  '例题: 5-(-3)=5+3=8'
].join('\n');

/* ---------------- A 基本解析 ---------------- */
group('A 解析字段');

const cards = tp.parseCards(SAMPLE);
ok(cards.length === 2, '解析出 2 张卡', cards.length);
ok(cards[0].title === '有理数的加法', '卡1 标题正确', cards[0].title);
ok(cards[0].priority === 'P0' && cards[1].priority === 'P1', '优先级原样识别', [cards[0].priority, cards[1].priority]);
ok(cards[0].why.indexOf('整式和方程') >= 0, 'why 解析到', cards[0].why);
ok(cards[0].teach.indexOf('同号相加') >= 0, 'teach 解析到', cards[0].teach);
ok(cards[0].worked === '(-3)+(-5)=-8', 'worked 解析到', cards[0].worked);
ok(cards[0].practice.length === 3, '练习 3 条', cards[0].practice);
ok(cards[0].practice[2] === '0+(-7)=', '练习内容正确', cards[0].practice[2]);
ok(cards[0].no === 1 && cards[1].no === 2, '卡片重新编号', [cards[0].no, cards[1].no]);
ok(cards[1].practice.length === 0, '没写练习的卡不硬塞', cards[1].practice);

/* ---------------- B 容错 ---------------- */
group('B 容错（真实教案写法五花八门）');

ok(tp.parseCards('').length === 0, '空文本 → 空数组');
ok(tp.parseCards(null).length === 0, 'null 不抛异常');

const loose = tp.parseCards([
  '## 1. 认识钟表',
  '重点: 整时与半时',
  '就是把时针分针认清楚',
  '优先级：高',
  '- 这是练习还是正文？'
].join('\n'));
ok(loose.length === 1, '「## 1. 标题」形式也识别', loose.length);
ok(loose[0].title === '认识钟表', '去掉编号后的标题', loose[0].title);
ok(loose[0].priority === 'P0', '「优先级：高」归一为 P0', loose[0].priority);
ok(loose[0].teach.indexOf('时针分针') >= 0, '无字段名的散文本并入 teach', loose[0].teach);

const bare = tp.parseCards(['## 第一位', '## 第二位'].join('\n'));
ok(bare.length === 2 && bare[0].title === '第一位', '「## 标题」不带卡号也当卡', bare.map(c => c.title));

ok(tp.parseCards(SAMPLE, { maxCards: 1 }).length === 1, 'maxCards 生效', tp.parseCards(SAMPLE, { maxCards: 1 }).length);

ok(tp.normPriority('中') === 'P1' && tp.normPriority('低') === 'P2', '优先级中文归一', [tp.normPriority('中'), tp.normPriority('低')]);
ok(tp.normPriority('P9') === '', '非法优先级不瞎猜', tp.normPriority('P9'));

/* ---------------- C 不误判（老用户格式不受影响） ---------------- */
group('C 嗅探不误伤普通 Markdown / 纯文本');

const plainMd = '# 本学期计划\n## 第一周\n- 认识数字\n- 比大小\n## 第二周\n- 加法';
ok(tp.detectFormat('plan.txt', plainMd) !== 'cards', '普通 Markdown 不被判成 cards', tp.detectFormat('plan.txt', plainMd));
ok(tp.detectFormat('plan.txt', 'plain text') === 'text', '纯文本仍是 text（旧断言不破）');
ok(tp.detectFormat('plan.md', SAMPLE) === 'md', '有 .md 扩展名时以扩展名为准（内容仍可按 cards 解析）');
ok(tp.detectFormat('plan.txt', SAMPLE) === 'cards', '无扩展名 + 多张卡 → cards');
ok(tp.detectFormat('plan.txt', '## 卡1 只有一张卡') !== 'cards', '只有 1 张卡不判 cards（避免误伤）');
ok(tp.countCardHeads(SAMPLE) === 2, 'countCardHeads 计 2', tp.countCardHeads(SAMPLE));

/* ---------------- D 往返 ---------------- */
group('D cardsToText ↔ parseCards 往返');

const round = tp.parseCards(tp.cardsToText(cards));
ok(round.length === 2, '往返后仍是 2 张卡', round.length);
ok(round[0].title === cards[0].title, '标题不变', [round[0].title, cards[0].title]);
ok(round[0].priority === cards[0].priority, '优先级不变');
ok(round[0].practice.length === 3, '练习条数不变', round[0].practice.length);
ok(round[0].worked === cards[0].worked, '例题不变');
const txt = tp.cleanPlanText(SAMPLE, 'cards');
ok(txt.indexOf('## 卡1') === 0, 'cleanPlanText(cards) 输出规范化文本', txt.slice(0, 12));

/* ---------------- E 引用块：整卡截断 ---------------- */
group('E 引用块整卡截断（绝不切半张卡）');

const full = tp.cardsToRef(cards, 1500);
ok(full.usedCards === 2 && full.truncated === false, '限额够时全量引用', full);
ok(full.text.indexOf('有理数的加法') >= 0 && full.text.indexOf('有理数的减法') >= 0, '两张卡都在', full.text.slice(0, 40));

// 造 12 张卡，限制 400 字 → 只能引用前几张，且必须是完整卡
const many = [];
for (let i = 1; i <= 12; i++) many.push({ no: i, title: '第' + i + '个断点', priority: 'P1', why: '因为它是第 ' + i + ' 步', teach: '讲法是先看再做', worked: '', practice: [] });
const part = tp.cardsToRef(many, 400);
ok(part.truncated === true, '限额不足时标记 truncated', part);
ok(part.usedCards > 0 && part.usedCards < 12, '只引用前几张（' + part.usedCards + '/12）', part.usedCards);
ok(part.text.length < 700, '没有无限膨胀（' + part.text.length + ' 字符）', part.text.length);
// 完整性：被引用的最后一张卡必须有「为什么」，不能停在「· 5. 第5个断点（P1）」
const lastSeg = part.text.split('\n· ').pop();
ok(lastSeg.indexOf('为什么') >= 0, '最后一张卡是完整的（含为什么段）', lastSeg.slice(0, 40));

const tiny = tp.cardsToRef(cards, 100);
ok(tiny.text.length > 0 && tiny.usedCards >= 1, '限额极小时至少保住 1 张完整卡（不返回空块）', tiny.usedCards);

ok(tp.cardsToRef([], 500).text.indexOf('共 0 张') >= 0, '空卡片数组给明确说明', tp.cardsToRef([], 500).text);

/* ---------------- F 摘要 ---------------- */
group('F 摘要');

const sum = tp.summarizeCards(cards);
ok(sum.count === 2, '卡数 2', sum.count);
ok(sum.byPriority.P0 === 1 && sum.byPriority.P1 === 1, '按优先级计数', sum.byPriority);
ok(sum.practiceCount === 3, '练习总数 3', sum.practiceCount);
ok(tp.summarizeCards([{ title: 'x' }]).byPriority['未标'] === 1, '未标优先级计入「未标」', tp.summarizeCards([{ title: 'x' }]).byPriority);

/* ---------------- G 只读纪律 ---------------- */
group('G 只读纪律（数据独立性）');

ok(!/require\(['"]\.\/store/.test(SRC), '不 require store（不写数据层）');
ok(!/require\(['"]\.\/cloud|require\(['"]wx-server-sdk|\.collection\(/.test(SRC), '不碰云端集合');
ok(!/setStorage|setStorageSync|save\(/.test(SRC), '模块内不落盘');
ok(/module\.exports/.test(SRC) && /parseCards/.test(SRC), '导出正常');

console.log('\n通过 ' + passes + ' 项，失败 ' + fails + ' 项');
if (fails) { console.log('❌ 卡片化教学计划未全过'); process.exit(1); }
console.log('✅ 卡片化教学计划 全通过');
