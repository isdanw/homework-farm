#!/usr/bin/env node
/**
 * test-type-scope.cjs —— 题型库作用域（六态）与出卷回执（2026-12-03）
 *
 * 【它锁住什么】QUESTION_TYPES 只覆盖 math/chinese 的「一年级」。在此之前：
 *   · buildTypeLibBlock 无命中就返回 ''，出卷 prompt 里什么都不说；
 *   · genExam / genUnitReview 的返回和落库 doc 里没有任何字段能区分
 *     「用了本年级真实题型」和「什么都没有、AI 自由发挥」。
 * 结果是二年级数学卷与一年级卷在家长眼里一样，质量却差一档，且无法追溯。
 *
 * 本测试锁三条：
 *   ① 六态判定正确（exact / neighbor / generic / missing，外加配比命中 mix）；
 *   ② **零回归**：默认不启用回退注入，buildTypeLibBlock 的输出与改动前完全一致
 *      （只有 exact 才非空，其余一律空串）；
 *   ③ 回退必须显式 opt-in（{fallback:true}），且回退后 block 文案要写明「邻近年级」，
 *      不能让模型误以为那是本年级题型。
 *
 * 退出码非 0 即失败。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
process.env.EXAM_TEST = '1';
const M = require(path.join(REPO, 'cloudfunctions', 'examService', 'index.js'));
const SRC = fs.readFileSync(path.join(REPO, 'cloudfunctions', 'examService', 'index.js'), 'utf8');

let fails = 0, passes = 0;
function ok(cond, msg, extra) {
  if (cond === true) { passes++; console.log('  ✓ ' + msg); }
  else { fails++; console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
function group(n) { console.log('\n' + n); }

/* ---------------- A 六态判定 ---------------- */
group('A 六态判定');

const c1 = M.typeLibScope('math', '一年级');
ok(c1.state === 'exact', '数学·一年级 → exact（库里有）', c1.state);
ok(c1.count === 10, 'exact 时题型数 10', c1.count);
ok(c1.fallbackGrade === '', 'exact 无 fallbackGrade');

const c2 = M.typeLibScope('chinese', '一年级');
ok(c2.state === 'exact' && c2.count === 13, '语文·一年级 → exact / 13 种题型', c2);

const c3 = M.typeLibScope('math', '二年级');
ok(c3.state === 'neighbor', '数学·二年级 → neighbor（邻近一年级有库）', c3.state);
ok(c3.fallbackGrade === '一年级', 'neighbor 指向一年级', c3.fallbackGrade);

ok(M.typeLibScope('math', '九年级').state === 'generic', '数学·九年级 → generic（一年级库差太远，不硬凑）',
  M.typeLibScope('math', '九年级').state);
ok(M.typeLibScope('english', '一年级').state === 'generic', '英语·一年级 → generic（英语全科无题型库）');
ok(M.typeLibScope('physics', '一年级').state === 'generic', '物理 → generic（学科支持但无题型库）');
ok(M.typeLibScope('bads', '一年级').state === 'missing', '未支持学科 → missing');
ok(M.typeLibScope('math', '').state === 'generic', 'grade 为空 → generic（不猜年级）');
ok(M.typeLibScope(null, null).state === 'missing', 'null 入参不抛异常');

// 文案齐全（前端要直接显示）
const states = ['exact', 'neighbor', 'generic', 'mix', 'missing'];
ok(states.every(s => typeof M.TYPE_SCOPE_TEXT[s] === 'string' && M.TYPE_SCOPE_TEXT[s].length > 4),
  '五态文案齐全', M.TYPE_SCOPE_TEXT);

/* ---------------- B 零回归：默认输出与改动前一致 ---------------- */
group('B 零回归（默认不启用回退）');

const allSubj = Object.keys(M.QUESTION_TYPES);
let drift = [];
['math', 'chinese', 'english', 'physics'].forEach(s => {
  ['一年级', '二年级', '三年级', '六年级', '九年级', ''].forEach(g => {
    const block = M.buildTypeLibBlock(s, g);
    const legacy = ((M.QUESTION_TYPES[s] || {})[g] || []).length > 0;   // 旧实现的判据
    if (legacy && !block) drift.push({ s, g, why: '旧实现有库却返回空' });
    if (!legacy && block) drift.push({ s, g, why: '旧实现无库却返回非空（会改变出卷内容）' });
  });
});
ok(drift.length === 0, '28 组 subject×grade：buildTypeLibBlock 输出与旧实现逐一致', drift);

ok(M.buildTypeLibBlock('math', '一年级').indexOf('本年级真实题型') >= 0, 'exact 时文案是「本年级真实题型」');
ok(M.buildTypeLibBlock('math', '一年级').indexOf('口算') >= 0, '题型库内容真的注入了（含口算）');
ok(M.buildTypeLibBlock('math', '二年级') === '', 'neighbor 但未开启回退 → 空串（零回归）');
ok(M.buildTypeLibBlock('english', '一年级') === '', 'generic → 空串（零回归）');

const skipped = M.buildTypeLibBlockEx('math', '二年级', null);
ok(skipped.block === '' && skipped.scope.used === false, 'Ex 不带 opts：不回退、used=false', skipped.scope);

/* ---------------- C 显式回退 ---------------- */
group('C 回退必须显式 opt-in');

const fb = M.buildTypeLibBlockEx('math', '二年级', { fallback: true });
ok(fb.block.length > 0, '开启回退后拿到题型块', fb.block.length);
ok(fb.block.indexOf('邻近年级真实题型') >= 0, '文案明确写「邻近年级」（不许让模型以为是本年级）', fb.block.slice(0, 40));
ok(fb.scope.used === true && fb.scope.usedGrade === '一年级', 'scope 记录实际用了哪个年级', fb.scope);
ok(fb.scope.state === 'neighbor', 'scope.state 仍如实报 neighbor', fb.scope.state);

const fbBad = M.buildTypeLibBlockEx('math', '九年级', { fallback: true });
ok(fbBad.block === '', '差太远（九年级）即使开回退也不硬凑题库', fbBad.block.length);
const fbMiss = M.buildTypeLibBlockEx('english', '一年级', { fallback: true });
ok(fbMiss.block === '', '无题库学科开回退也无块', fbMiss.block.length);

/* ---------------- D 配比优先于题型库 ---------------- */
group('D 配比命中 → mix');

const mixOk = M.examTypeScope('math', '一年级', [{ name: '口算', count: 3 }]);
ok(mixOk.state === 'mix', '有效配比 → state=mix', mixOk.state);
ok(M.TYPE_SCOPE_TEXT[mixOk.state].indexOf('配比') >= 0, 'mix 文案讲配比');

const mixBad = M.examTypeScope('math', '一年级', [{ name: '自创题型', count: 3 }]);
ok(mixBad.state === 'exact', '配比里全是不存在的题型 → 不算 mix，回落 exact', mixBad.state);

ok(M.examTypeScope('math', '二年级', null).state === 'neighbor', '无配比时按题型库判定');
ok(M.examTypeScope('math', '一年级', []).state === 'exact', '空配比不算 mix');

/* ---------------- E 出卷侧真的回执了 ---------------- */
group('E 回执字段真的写进链路');

ok(/typeScope:\s*examTypeScope\(input\.subject, input\.grade,/.test(SRC),
  'genExam 的 doc 带 typeScope（落库 + 返回都能读到）');
const scopeHits = SRC.match(/typeScope:\s*examTypeScope\(/g) || [];
ok(scopeHits.length === 2, 'genExam 与 genUnitReview 各一处（实际 ' + scopeHits.length + ' 处）', scopeHits.length);
ok(/case 'listQuestionTypes'[\s\S]{0,400}scope:\s*typeLibScope\(s, g\)/.test(SRC),
  'listQuestionTypes 一并返回 scope（端上可提示「本年级暂无题型库」）');

/* ---------------- F 键名与文档一致 ---------------- */
group('F 边界与一致性');

ok(Object.keys(M.GRADE_NUM).length >= 12, '年级字典覆盖小初高常见写法', Object.keys(M.GRADE_NUM).length);
ok(M.GRADE_NUM['初二'] === 8 && M.GRADE_NUM['七年级'] === 7, '「初二」「七年级」都能映射成数字（判邻近的前提）',
  { 初二: M.GRADE_NUM['初二'], 七年级: M.GRADE_NUM['七年级'] });
ok(M.typeLibScope('math', '初二').state === 'generic', '初二 vs 一年级差 7 → 判 generic，不硬凑', M.typeLibScope('math', '初二').state);
ok(M.typeLibScope('math', '二年级').count === 10, 'neighbor 时 count 报的是邻近年级题型数（供 UI 说明）');

console.log('\n通过 ' + passes + ' 项，失败 ' + fails + ' 项');
if (fails) { console.log('❌ 题型库作用域未全过'); process.exit(1); }
console.log('✅ 题型库作用域 全通过');
