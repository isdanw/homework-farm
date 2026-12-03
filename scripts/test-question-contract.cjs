#!/usr/bin/env node
/**
 * test-question-contract.cjs —— 题目契约巡检的「真实性」验收（2026-12-03）
 *
 * 【它锁住什么】只测 audit 自己能抓错是不够的 —— audit 和真实判分链路可能各说各话。
 * 本文件做**交叉验证**：把脏 JSON 先喂给云函数里真实的 parseExam()，再拿 audit 巡检，
 * 最后用真实的 judgeChoice() 判一次「照抄正确答案」的作答：
 *   · audit 说合格的选择题  → judgeChoice 必须判 correct:true
 *   · audit 报 choice_answer_missing 的题 → judgeChoice 必须判 correct:false（证明这个坑真的会扣分）
 * 这样「巡检通过」才等价于「这题真的判得了分」，而不是脚本自娱自乐。
 *
 * 另一层：audit 必须**不误报**。干净卷子出现 0 error 0 warning，
 * 否则接进巡检流水线后全是假警报，最后没人看。
 *
 * 退出码非 0 即失败。
 */
'use strict';

const path = require('path');
const REPO = path.resolve(__dirname, '..');

process.env.EXAM_TEST = '1';
const M = require(path.join(REPO, 'cloudfunctions', 'examService', 'index.js'));
const { auditExam, auditMany } = require('./question-contract.cjs');

let fails = 0, passes = 0;
function ok(cond, msg, extra) {
  if (cond === true) { passes++; console.log('  ✓ ' + msg); }
  else { fails++; console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
function group(n) { console.log('\n' + n); }

/* ---------------- A 交叉验证：audit 与 judgeChoice 对齐 ---------------- */
group('A 交叉验证：audit 说合格 = judgeChoice 真的判对');

// 模拟模型返回的原始 JSON（脏的：选项带前缀、answer 写法不规范）
const rawOk = {
  name: '交叉验证卷',
  examType: 'unit_test',
  suggestedDuration: 20,
  knowledgePoints: ['20以内加法'],
  questions: [
    { id: 'q1', type: 'choice', stem: '8+5 等于多少？', options: ['A. 12', 'B. 13', 'C. 14', 'D. 15'], answer: 'B. 13', points: 5, difficulty: 1 },
    { id: 'q2', type: 'choice', stem: '比 15 大比 18 小的数是？', options: ['A. 14', 'B. 17', 'C. 19', 'D. 20'], answer: '选B', points: 5, difficulty: 2 },
    { id: 'q3', type: 'fill', stem: '1 个十和 7 个一是（）', answer: '17', points: 5, difficulty: 1 },
    { id: 'q4', type: 'essay', stem: '小明有 5 个苹果，吃了 2 个，还剩几个？', answer: '5-2=3，还剩 3 个', points: 10, difficulty: 2 }
  ]
};

const parsedOk = M.parseExam(JSON.stringify(rawOk));
ok(!!parsedOk && parsedOk.questions.length === 4, 'parseExam 正常解析 4 题', parsedOk && parsedOk.questions.length);

const rOk = auditExam(parsedOk);
ok(rOk.ok === true, 'parseExam 出来的卷子 audit 判合格（无 error）', rOk.errors);
ok(rOk.errors.length === 0, '零 error', rOk.errors);
// parseExam 不产 subject/grade（由 genExam 外层补），所以只该有「半成品缺项」类 warning，不该有题目级 warning
const qLevelWarn = rOk.warnings.filter(w => w.qid !== '?');
ok(qLevelWarn.length === 0, '题目级零 warning（半成品缺 subject/grade 只算整卷级提示）', qLevelWarn);
// parseExam 会把「A. 12」的前缀剥掉，所以不该报 prefixed
ok(rOk.warnings.filter(w => w.code === 'choice_option_prefixed').length === 0,
  '解析后选项前缀已被 cleanChoiceOption 剥净（不误报 prefixed）',
  rOk.warnings);

// 关键断言：audit 认可的选择题，照抄 answer 作答必须判对
const choiceQs = parsedOk.questions.filter(q => q.type === 'choice');
ok(choiceQs.length === 2, '有 2 道选择题参与交叉验证', choiceQs.length);
let judgeMismatch = [];
choiceQs.forEach(q => {
  const r = M.judgeChoice(q, { text: q.answer });
  if (r.correct !== true) judgeMismatch.push({ qid: q.id, answer: q.answer, got: r.correct });
});
ok(judgeMismatch.length === 0, 'audit 合格的选择题：照抄答案 judgeChoice 全部判对', judgeMismatch);

/* ---------------- B 反证：audit 报的坑，judgeChoice 真的会扣分 ---------------- */
group('B 反证：audit 报的坑，judgeChoice 真的判错');

const rawBad = {
  name: '缺答案卷',
  questions: [
    { id: 'b1', type: 'choice', stem: '这题模型没给答案', options: ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'], answer: '', points: 5, difficulty: 1 },
    { id: 'b2', type: 'choice', stem: '这题答案越界', options: ['A. 甲', 'B. 乙'], answer: 'D', points: 5, difficulty: 1 }
  ]
};
const parsedBad = M.parseExam(JSON.stringify(rawBad));
ok(!!parsedBad && parsedBad.questions.length === 2, 'parseExam 不会因为缺答案就丢题（脏数据能落库）', parsedBad && parsedBad.questions.length);

const rBad = auditExam(parsedBad);
ok(rBad.ok === false, 'audit 判不合格');
const badCodes = rBad.errors.map(e => e.code);
ok(badCodes.indexOf('choice_answer_missing') >= 0, '抓到 choice_answer_missing', badCodes);
ok(badCodes.indexOf('choice_answer_oob') >= 0, '抓到 choice_answer_oob', badCodes);

// 缺答案的题：孩子选对任意一项都判错 —— 这就是为什么巡检必须报 error
const qMissing = parsedBad.questions[0];
const guessAll = ['A', 'B', 'C', 'D'].map(L => M.judgeChoice(qMissing, { text: L }).correct);
ok(guessAll.every(c => c === false), '缺答案的选择题：四个选项全判错（真会让孩子白丢分）', guessAll);

/* ---------------- C 不误报：真实出卷 prompt 形态的最小卷 ---------------- */
group('C 不误报：常见写法都不该被报警');

const rawNormal = {
  name: '常见写法卷',
  questions: [
    { id: 'q1', type: 'choice', stem: '下列哪个是偶数？', options: ['1', '2', '3', '5'], answer: 'B', points: 3, difficulty: 1 },
    { id: 'q2', type: 'calc', stem: '12-5=', answer: '7', points: 2, difficulty: 1 },
    { id: 'q3', type: 'draw', stem: '在下面的钟面上画出 7 点整', answer: '时针指向 7，分针指向 12', points: 4, difficulty: 2 },
    { id: 'q4', type: 'choice', stem: '9+0 和 9-0 哪个大？', options: ['9+0 大', '9-0 大', '一样大', '无法比较'], answer: 'C', points: 3, difficulty: 2 }
  ]
};
const parsedNormal = M.parseExam(JSON.stringify(rawNormal));
const rNormal = auditExam(parsedNormal);
ok(rNormal.ok === true, '常见写法：零 error', rNormal.errors);
ok(rNormal.warnings.filter(w => w.qid !== '?').length === 0, '常见写法：题目级零 warning（draw/calc/essay 的答案形式都不误报）',
  rNormal.warnings.filter(w => w.qid !== '?'));
ok(rNormal.totalPoints === 12, '总分 12（3+2+4+3）', rNormal.totalPoints);
ok(rNormal.typeDist.choice === 2 && rNormal.typeDist.calc === 1 && rNormal.typeDist.draw === 1, '题型分布正确', rNormal.typeDist);

/* ---------------- D 批量汇总 ---------------- */
group('D 批量巡检汇总');

const sum = auditMany([parsedOk, parsedBad, parsedNormal]);
ok(sum.exams === 3, '巡检 3 份');
ok(sum.badExams === 1, '其中 1 份不合格', sum.badExams);
ok(sum.totalErrors === rBad.errors.length, 'error 总数与单份一致', sum.totalErrors);
ok(sum.byCode.choice_answer_missing >= 1, '汇总按 code 计数', sum.byCode);

/* ---------------- E 真实落库文档形态（含 openid/_id 等额外字段） ---------------- */
group('E 兼容真实文档结构');

const docLike = Object.assign({}, parsedOk, { _id: 'abc123', openid: 'oXXX', childId: 'c1', origin: 'ai', createdAt: 1 });
const rDoc = auditExam(docLike);
ok(rDoc.ok === true && rDoc.errors.length === 0, '带 _id/openid 的落库文档照样零 error', rDoc.errors);
ok(auditExam(null).ok === false, 'null 输入不抛异常、按空卷报错');

/* ---------------- F 答案字母归一（2026-12-03 修的线上 bug） ---------------- */
group('F choiceAnswerLetter 各种写法（旧实现 ' + "'选B'" + ' → ' + "'选'" + '，判分必错）');

const letterCases = [
  ['B', 'B', '纯字母'],
  ['b', 'B', '小写字母'],
  ['B. 13', 'B', '「字母. 文本」'],
  ['选B', 'B', '「选B」（旧实现返回「选」）'],
  ['选 b', 'B', '「选 空格 小写字母」'],
  ['答案是：C', 'C', '「答案是：C」（旧实现返回「答」）'],
  ['答案为D', 'D', '「答案为D」'],
  ['B项', 'B', '「B项」'],
  ['（C）', 'C', '括号包住'],
  ['13', '', '纯数字：不猜，返回空串（旧实现返回「1」）'],
  ['选', '', '只有「选」没有字母：返回空串，不塞毒值']
];
let letterBad = [];
letterCases.forEach(c => {
  const got = M.choiceAnswerLetter(c[0]);
  if (got !== c[1]) letterBad.push({ input: c[0], expect: c[1], got: got, why: c[2] });
});
ok(letterBad.length === 0, letterCases.length + ' 种答案写法全部归一正确', letterBad);

// 幂等：已归一的单字母再过一遍不变
ok(M.choiceAnswerLetter(M.choiceAnswerLetter('选B')) === 'B', '归一函数幂等（B → B）');

group('G judgeChoice 两侧同源归一');

const qB = { id: 'x1', type: 'choice', stem: '题干', options: ['甲', '乙', '丙', '丁'], answer: 'B', points: 5 };
ok(M.judgeChoice(qB, { text: 'B' }).correct === true, '孩子答 B → 判对');
ok(M.judgeChoice(qB, { text: '选B' }).correct === true, '孩子答「选B」→ 判对（旧版必错）');
ok(M.judgeChoice(qB, { text: 'b' }).correct === true, '孩子答小写 b → 判对');
ok(M.judgeChoice(qB, { text: 'C' }).correct === false, '孩子答 C → 判错');
ok(M.judgeChoice(qB, { text: '' }).correct === false, '空作答 → 判错（不抛异常）');
ok(M.judgeChoice({ answer: '选C', options: ['甲', '乙', '丙'], points: 5 }, { text: 'C' }).correct === true,
  '历史脏数据 answer="选C" 与作答 C 也能判对（向后兼容）');
ok(M.judgeChoice(qB, { text: 'B' }).score === 5, '判对时得分 = points');

console.log('\n通过 ' + passes + ' 项，失败 ' + fails + ' 项');
if (fails) { console.log('❌ 题目契约巡检验收未全过'); process.exit(1); }
console.log('✅ 题目契约巡检验收 全通过');
