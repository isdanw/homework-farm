#!/usr/bin/env node
/**
 * question-contract.cjs —— 测验卷「题目契约」巡检（离线；不调 AI、不改任何数据）
 *
 * 【为什么要它】题目由 LLM 生成，parseExam 只做**类型兜底**，不校验语义。以下四类坏数据
 * 能一路通过生成→落库→发给家长，直到孩子做题才暴露：
 *   ① answer 与选项对不上：choiceAnswerLetter 只取首字母 A–F，模型给 "E" 而选项只有 4 项，
 *      或 answer 空串 → judgeChoice 拿空串比 → **孩子选对也判错**。
 *   ② 选项重复：cleanChoiceOption 只剥「A.」前缀，两个选项文本一模一样时不做去重。
 *   ③ 卷内 id 重复：gradeByText 用 `qById[q.id] = q` 建索引，后题覆盖前题 → 判分张冠李戴。
 *   ④ points 缺失/为 0 → 满分算成 0，报告页总分恒等于得分。
 *
 * 【契约来源】不是猜的，是读代码得出的：
 *   · cloudfunctions/examService/index.js  parseExam() / judgeChoice() / cleanChoiceOption() / choiceAnswerLetter()
 *   · scripts/test-question-contract.cjs 用真实 parseExam + 真实 judgeChoice 做交叉验证，
 *     保证「巡检说 OK」等价于「这题真的判得了分」。
 *
 * 【用法】
 *   node scripts/question-contract.cjs --selftest          内置样例自检（必红用例，CI 用）
 *   node scripts/question-contract.cjs --file=exams.json  巡检导出的卷子（数组或单对象）
 *   cat exams.json | node scripts/question-contract.cjs   走 stdin
 *   --json                                                 机读输出
 */
'use strict';

const TYPES = ['choice', 'fill', 'calc', 'essay', 'draw'];
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const PLACEHOLDERS = ['', '待补答案', '待补', '略', '-', '—', '/', '无'];

/** 选项归一：剥掉可能残留的「A.」前缀 + 去所有空白，用于重复判定 */
function normOpt(s) {
  return String(s == null ? '' : s)
    .replace(/^[A-Fa-f][.．、)、]\s*/, '')
    .replace(/\s+/g, '')
    .trim();
}

/** Mongo 扩展 JSON 解包：`tcb db nosql execute --json` 导出会把数字包成 $numberInt。
 *  不解包就会把 {  "$numberInt":"10" } 当成「非法 points」误报一片（实测 28 份卷报 201 条假警）。 */
function unwrapExt(v) {
  if (Array.isArray(v)) return v.map(unwrapExt);
  if (v && typeof v === 'object') {
    if (v.$numberInt !== undefined) return Number(v.$numberInt);
    if (v.$numberLong !== undefined) return Number(v.$numberLong);
    if (v.$numberDouble !== undefined) return Number(v.$numberDouble);
    if (v.$numberDecimal !== undefined) return Number(v.$numberDecimal);
    if (v.$oid !== undefined) return String(v.$oid);
    const out = {};
    Object.keys(v).forEach(k => { out[k] = unwrapExt(v[k]); });
    return out;
  }
  return v;
}

function isPlaceholder(a) {
  return PLACEHOLDERS.indexOf(String(a == null ? '' : a).trim()) >= 0;
}

/**
 * 巡检单份卷子。
 * @param {Object} exam 试卷文档（有 questions 数组即可；_id/name 可选）
 * @returns {{ok:Boolean, name:String, questions:Number, totalPoints:Number,
 *            typeDist:Object, answerDist:Object, errors:Array, warnings:Array}}
 */
function auditExam(exam) {
  const e = unwrapExt(exam && typeof exam === 'object' ? exam : {});
  const qs = Array.isArray(e.questions) ? e.questions : [];
  const errors = [];
  const warnings = [];
  const add = (arr, qid, code, detail) => arr.push({ qid: qid || '?', code: code, detail: String(detail || '') });

  if (!qs.length) {
    add(errors, '?', 'no_questions', '整卷没有题目');
  }

  /* 整卷级：学科 / 年级与卷名是否自洽。
   * 真实数据里踩到过「卷名叫『数学·一年级上·20以内加减法』，subject 却是 physics」——
   * subject/grade 是题型库匹配与判卷分流的键，错配会静默降级（正好是「六态回退」要解决的那类问题）。 */
  const SUBJ_CN = { math: '数学', chinese: '语文', english: '英语', physics: '物理', chemistry: '化学', biology: '生物', history: '历史', geography: '地理', politics: '道德与法治', science: '科学' };
  const nameStr = String(e.name || '');
  const subj = String(e.subject || '');
  const cnOf = SUBJ_CN[subj] || '';
  // 注意：parseExam() 的产出只有 questions/name，subject/grade 是 genExam 在外层补的。
  // 所以「没填」只算 warning（半成品可被巡检），「填了但不合法」才算 error。
  if (!subj) add(warnings, '?', 'subject_empty', 'subject 为空（若这是落库文档，说明写入路径漏了学科）');
  else if (!cnOf) add(errors, '?', 'subject_unknown', 'subject=「' + subj + '」不在支持列表');
  else {
    const hit = Object.keys(SUBJ_CN).filter(k => SUBJ_CN[k] !== cnOf && nameStr.indexOf(SUBJ_CN[k]) >= 0);
    if (hit.length) add(errors, '?', 'subject_name_mismatch', '卷名里写的是「' + SUBJ_CN[hit[0]] + '」，但 subject=「' + subj + '」');
  }
  const gradeStr = String(e.grade || '');
  const gInName = (nameStr.match(/[一二三四五六七八九]年级/) || [])[0] || '';
  if (!gradeStr) add(warnings, '?', 'grade_empty', 'grade 为空' + (gInName ? '（卷名里是「' + gInName + '」）' : '') + '，题型库匹配会失效');
  else if (gInName && gInName !== gradeStr) add(warnings, '?', 'grade_mismatch', '卷名写「' + gInName + '」但 grade=「' + gradeStr + '」');

  const seenId = {};
  const typeDist = {};
  const answerDist = { A: 0, B: 0, C: 0, D: 0, E: 0, F: 0, '': 0 };
  let totalPoints = 0;

  qs.forEach((q, i) => {
    const qid = String((q && q.id) || '').trim();
    const label = qid || ('#' + (i + 1));
    if (!qid) add(errors, label, 'qid_empty', '缺少 id（判分靠 id 匹配，空 id 必错）');
    else if (seenId[qid]) add(errors, label, 'qid_dup', '与第 ' + seenId[qid] + ' 题 id 重复（判分会互相覆盖）');
    else seenId[qid] = i + 1;

    const type = String((q && q.type) || '');
    typeDist[type || '(空)'] = (typeDist[type || '(空)'] || 0) + 1;
    if (TYPES.indexOf(type) < 0) add(warnings, label, 'type_unknown', 'type 不在白名单：' + (type || '(空)'));

    const stem = String((q && q.stem) || '').trim();
    if (!stem) add(errors, label, 'stem_empty', '题干为空');
    else if (stem.length < 4) add(warnings, label, 'stem_short', '题干过短：「' + stem + '」');

    const pts = Number(q && q.points);
    if (!(pts > 0)) add(warnings, label, 'points_invalid', 'points=' + JSON.stringify(q && q.points) + '（总分算不出）');
    else totalPoints += pts;

    const diff = Number(q && q.difficulty);
    if (!(diff >= 1 && diff <= 3)) add(warnings, label, 'difficulty_out', 'difficulty=' + JSON.stringify(q && q.difficulty) + '（应为 1–3）');

    if (type === 'choice') {
      const opts = Array.isArray(q.options) ? q.options : [];
      if (opts.length < 2) add(errors, label, 'choice_options_lt2', '选项只有 ' + opts.length + ' 项');
      if (opts.length > 4) add(warnings, label, 'choice_options_gt4', '选项 ' + opts.length + ' 项（排版按 4 项设计）');

      const normed = [];
      opts.forEach((o, oi) => {
        const raw = String(o == null ? '' : o);
        if (/^[A-Fa-f][.．、)、]/.test(raw)) add(warnings, label, 'choice_option_prefixed', '第 ' + (oi + 1) + ' 项仍带字母前缀：「' + raw.slice(0, 16) + '」（排版会出现双字母）');
        const n = normOpt(raw);
        if (!n) add(errors, label, 'choice_option_empty', '第 ' + (oi + 1) + ' 项是空的');
        else if (normed.indexOf(n) >= 0) {
          // ⚠️ 去空白后相同 ≠ 选项重复：乘法/数图形题用「○○○ ○○○」和「○○ ○○ ○○」的空格分组表意，
          //    真实数据里就被误报成重复（2026-12-03 实测踩到）。只有**原文完全相同**才算 error。
          const same = opts.slice(0, oi).some(prev => String(prev == null ? '' : prev).trim() === raw.trim());
          if (same) add(errors, label, 'choice_option_dup', '第 ' + (oi + 1) + ' 项与前面的选项完全相同：「' + raw.trim().slice(0, 16) + '」');
          else add(warnings, label, 'choice_option_similar', '第 ' + (oi + 1) + ' 项去空格后与前面某项相同（若是图形分组可忽略）：「' + raw.trim().slice(0, 16) + '」');
        } else normed.push(n);
      });

      const ans = String((q && q.answer) == null ? '' : q.answer).trim().toUpperCase();
      if (!ans) {
        add(errors, label, 'choice_answer_missing', '选择题没有正确答案（judgeChoice 会把它判成永远错）');
        answerDist['']++;
      } else {
        answerDist[ans] = (answerDist[ans] || 0) + 1;
        const idx = LETTERS.indexOf(ans);
        if (idx < 0) add(errors, label, 'choice_answer_oob', 'answer=' + ans + ' 不是 A–F 字母');
        else if (opts.length && idx >= opts.length) add(errors, label, 'choice_answer_oob', 'answer=' + ans + ' 但只有 ' + opts.length + ' 个选项（永远判错）');
        if (ans.length > 1) add(warnings, label, 'choice_answer_multi', 'answer 是多字母「' + ans + '」（本题按单选判分，只会比首字母）');
      }
    } else {
      const ans = String((q && q.answer) == null ? '' : q.answer);
      if (isPlaceholder(ans)) add(errors, label, 'answer_missing', '非选择题缺参考答案（AI 判分无依据）');
    }
  });

  return {
    ok: errors.length === 0,
    name: String(e.name || e.clientId || e._id || '未命名'),
    questions: qs.length,
    totalPoints: totalPoints,
    typeDist: typeDist,
    answerDist: answerDist,
    errors: errors,
    warnings: warnings
  };
}

/** 批量巡检，汇总按 code 的命中次数 */
function auditMany(exams) {
  const list = (Array.isArray(exams) ? exams : [exams]).filter(Boolean);
  const reports = list.map(auditExam);
  const byCode = {};
  reports.forEach(r => {
    r.errors.concat(r.warnings).forEach(x => { byCode[x.code] = (byCode[x.code] || 0) + 1; });
  });
  return {
    exams: reports.length,
    badExams: reports.filter(r => !r.ok).length,
    totalErrors: reports.reduce((a, r) => a + r.errors.length, 0),
    totalWarnings: reports.reduce((a, r) => a + r.warnings.length, 0),
    byCode: byCode,
    reports: reports
  };
}

/* ============================== CLI ============================== */
function selftest() {
  let pass = 0, fail = 0;
  const ok = (cond, msg) => { if (cond === true) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };

  console.log('A 干净卷子：不应有任何 error');
  const clean = {
    name: '数学·一年级上·20以内加减法 单元测', subject: 'math', grade: '一年级',
    questions: [
      { id: 'q1', type: 'choice', stem: '8+5 等于多少？', options: ['12', '13', '14', '15'], answer: 'B', points: 5, difficulty: 1 },
      { id: 'q2', type: 'fill', stem: '15 里面有（）个十', answer: '1', points: 5, difficulty: 1 },
      { id: 'q3', type: 'essay', stem: '小明有 5 个苹果，吃了 2 个，还剩几个？', answer: '5-2=3，还剩 3 个', points: 10, difficulty: 2 }
    ]
  };
  const r0 = auditExam(clean);
  ok(r0.ok === true, '干净卷子无 error（实际 ' + r0.errors.length + ' 条）');
  ok(r0.warnings.length === 0, '干净卷子无 warning（实际 ' + r0.warnings.length + ' 条）');
  ok(r0.totalPoints === 20, '总分 20（实际 ' + r0.totalPoints + '）');

  console.log('\nB 坏卷子：每条都要被抓到（必红用例）');
  const bad = {
    name: '数学·一年级上·坏样例', subject: 'math', grade: '一年级', questions: [
      { id: 'q1', type: 'choice', stem: '这题答案越界', options: ['甲', '乙'], answer: 'D', points: 5 },
      { id: 'q1', type: 'choice', stem: '这题 id 重复', options: ['甲', '乙'], answer: 'A', points: 5 },
      { id: 'q3', type: 'choice', stem: '这题选项重复', options: ['一样', '一样'], answer: 'A', points: 5 },
      { id: 'q4', type: 'choice', stem: '这题没答案', options: ['甲', '乙'], answer: '', points: 5 },
      { id: 'q5', type: 'fill', stem: '这题没参考答案', answer: '待补答案', points: 0 },
      { id: 'q6', type: 'choice', stem: '短', options: ['', '乙'], answer: 'B', points: 5 }
    ]
  };
  const r1 = auditExam(bad);
  const codes = r1.errors.map(x => x.code).concat(r1.warnings.map(x => x.code));
  const has = c => codes.indexOf(c) >= 0;
  ok(r1.ok === false, '坏卷子有 error');
  ok(has('choice_answer_oob'), '抓到 answer 越界（2 选项却答 D）');
  ok(has('qid_dup'), '抓到 id 重复');
  ok(has('choice_option_dup'), '抓到选项完全相同');
  ok(has('choice_answer_missing'), '抓到选择题缺答案');
  ok(has('answer_missing'), '抓到非选择题缺答案');
  ok(has('points_invalid'), '抓到 points=0');
  ok(has('choice_option_empty'), '抓到空选项');
  ok(has('stem_short'), '抓到题干过短');
  ok(r1.errors.length >= 6, 'error 条数 ≥ 6（实际 ' + r1.errors.length + '）');

  console.log('\nB2 学科/年级自洽（真实数据踩到：卷名数学、subject 却是 physics）');
  const mism = auditExam({
    name: '数学·一年级上·20以内加减法 单元测', subject: 'physics', grade: '',
    questions: [{ id: 'q1', type: 'calc', stem: '8+5=', answer: '13', points: 5, difficulty: 1 }]
  });
  const mcodes = mism.errors.map(x => x.code).concat(mism.warnings.map(x => x.code));
  ok(mcodes.indexOf('subject_name_mismatch') >= 0, '抓到「卷名写数学、subject=physics」', mcodes);
  ok(mcodes.indexOf('grade_empty') >= 0, '抓到 grade 为空', mcodes);
  ok(auditExam({ name: '数学·二年级上·测试', subject: 'math', grade: '一年级', questions: [{ id: 'q1', type: 'calc', stem: '1+1=', answer: '2', points: 5, difficulty: 1 }] }).warnings.some(w => w.code === 'grade_mismatch'),
    '抓到卷名二年级但 grade=一年级');

  console.log('\nB3 图形分组选项不算重复（真实数据误报）');
  const figs = auditExam({
    name: '数学·二年级上·表内乘法 单元测', subject: 'math', grade: '二年级',
    questions: [{ id: 'q1', type: 'choice', stem: '哪幅图能表示 2×3？', options: ['○○○ ○○○', '○○ ○○ ○○', '○○ ○○ ○', '○○○ ○○'], answer: 'B', points: 5, difficulty: 1 }]
  });
  ok(figs.errors.length === 0, '图形分组选项不报 error（空格表意）', figs.errors);
  ok(figs.warnings.some(w => w.code === 'choice_option_similar'), '只给 similar 警告提示人工确认');

  console.log('\nC 空卷');
  const emp = auditExam({ questions: [] });
  ok(emp.ok === false && emp.errors.some(x => x.code === 'no_questions'), '空卷报 no_questions');

  console.log('\nD 答案分布可被统计（防止一水儿选 B）');
  const many = { name: '分布', questions: [] };
  for (let i = 0; i < 10; i++) many.questions.push({ id: 'd' + i, type: 'choice', stem: '第' + i + '题题干', options: ['一', '二', '三', '四'], answer: 'B', points: 2 });
  const r2 = auditExam(many);
  ok(r2.answerDist.B === 10, '10 题全选 B 可统计出来（实际 ' + r2.answerDist.B + '）');

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) { console.log('❌ question-contract 自检未过'); process.exit(1); }
  console.log('✅ question-contract 自检全通过');
}

function readInput(argv) {
  const fileArg = argv.filter(a => /^--file=/.test(a))[0];
  if (fileArg) return JSON.parse(require('fs').readFileSync(fileArg.replace(/^--file=/, ''), 'utf8'));
  const raw = require('fs').readFileSync(0, 'utf8');
  return JSON.parse(raw);
}

function printHuman(sum) {
  console.log('\n巡检 ' + sum.exams + ' 份卷子：' + (sum.exams - sum.badExams) + ' 份合格，' + sum.badExams + ' 份有问题');
  console.log('error ' + sum.totalErrors + ' 条 / warning ' + sum.totalWarnings + ' 条');
  const codes = Object.keys(sum.byCode).sort((a, b) => sum.byCode[b] - sum.byCode[a]);
  if (codes.length) {
    console.log('\n按问题类型：');
    codes.forEach(c => console.log('  ' + c + ' × ' + sum.byCode[c]));
  }
  const bad = sum.reports.filter(r => !r.ok || r.warnings.length);
  bad.slice(0, 10).forEach(r => {
    console.log('\n· ' + r.name + '（' + r.questions + ' 题 / ' + r.totalPoints + ' 分）');
    r.errors.slice(0, 8).forEach(x => console.log('    ✗ [' + x.qid + '] ' + x.code + '：' + x.detail));
    r.warnings.slice(0, 5).forEach(x => console.log('    ! [' + x.qid + '] ' + x.code + '：' + x.detail));
    if (r.errors.length > 8) console.log('    …还有 ' + (r.errors.length - 8) + ' 条 error');
  });
  if (bad.length > 10) console.log('\n…还有 ' + (bad.length - 10) + ' 份未展开');
  const dist = {};
  sum.reports.forEach(r => Object.keys(r.answerDist).forEach(k => { if (r.answerDist[k]) dist[k] = (dist[k] || 0) + r.answerDist[k]; }));
  const tot = Object.keys(dist).reduce((a, k) => a + dist[k], 0);
  if (tot) {
    console.log('\n选择题答案分布：' + Object.keys(dist).sort().map(k => k + ' ' + Math.round(dist[k] / tot * 100) + '%').join('  '));
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.indexOf('--selftest') >= 0) { selftest(); process.exit(0); }
  let input;
  try { input = readInput(argv); }
  catch (e) { console.error('读取输入失败：' + ((e && e.message) || e)); process.exit(2); }
  const sum = auditMany(input);
  if (argv.indexOf('--json') >= 0) console.log(JSON.stringify(sum, null, 2));
  else printHuman(sum);
  process.exit(sum.totalErrors ? 1 : 0);
}

module.exports = { auditExam, auditMany, normOpt, unwrapExt, isPlaceholder, TYPES, LETTERS };
