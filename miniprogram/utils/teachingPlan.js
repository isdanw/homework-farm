/**
 * teachingPlan.js —— 教学计划（Markdown / HTML）导入的纯文本清洗（小程序端，不依赖云）。
 * 只产出「可被引用的纯文本」；结构化大纲（outline）提取留作二期（可在 studyPlanGen 内联或端上一次性提取）。
 *
 * 设计要点（见《教学计划导入功能设计.md》修订版）：
 *   · 教学计划折叠进「学科画像 → 成长计划(studyPlanGen) → 导学(tutorChat)」链路，不新建集合/模块；
 *   · 文本存于 subjectProfiles[key].teachingPlan.raw（用户级、随画像同步云端）；
 *   · 导入走本地读文本（粘贴 / chooseMessageFile），纯文本不走 COS。
 */

/** 剥 script/style/注释 + 块级标签转行 + 标题层级保留 + 标签剥空格 + 实体还原 + 空白折叠 */
function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<h1[^>]*>/gi, '\n# ')
    .replace(/<h2[^>]*>/gi, '\n## ')
    .replace(/<h3[^>]*>/gi, '\n### ')
    .replace(/<h4[^>]*>/gi, '\n#### ')
    .replace(/<h5[^>]*>/gi, '\n##### ')
    .replace(/<h6[^>]*>/gi, '\n###### ')
    .replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<(p|div|br|tr|table|thead|tbody)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Markdown → 纯文本：去代码围栏 / 图片语法，保留标题层级与列表，折叠空白 */
function mdToText(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 由文件名/内容推断格式。
 * @param {string} name 文件名（含扩展名）
 * @param {string} content 文本内容
 */
function detectFormat(name, content) {
  const ext = (name || '').toLowerCase().split('.').pop();
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'md' || ext === 'markdown') return 'md';
  // 无扩展名时按内容嗅探
  const c = String(content || '');
  if (/<(h[1-6]|p|div|table|style|script)\b/i.test(c)) return 'html';
  // 卡片化计划：≥2 个「## 卡N」标题才判 cards，避免把普通 Markdown 误判
  if (countCardHeads(c) >= 2) return 'cards';
  if (/^#{1,6}\s|^[-*]\s|\*\*[^*]+\*\*/m.test(c)) return 'md';
  return 'text';
}

/**
 * 清洗入口：按格式选 htmlToText / mdToText / cardsToText。
 * @returns string 清洗后的纯文本
 */
function cleanPlanText(content, format) {
  if (format === 'html') return htmlToText(content);
  if (format === 'md') return mdToText(content);
  if (format === 'cards') return cardsToText(parseCards(content));
  return String(content || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/* ==========================================================================
 * 卡片化教学计划（format='cards'）—— 只读解析，不写任何集合
 *
 * 【为什么加这个格式】教学计划现在是一大段 raw 文本，导学时只能按字数截断引用，
 * 「讲到哪里、这页该讲什么」全靠模型自己找。卡片化把计划切成「一张卡=一个断点」：
 *   卡号 / 标题 / 优先级 / 为什么现在讲 / 怎么讲 / 例题 / 3 道练习
 * 有了结构才能：① 按卡锚定引用（不截半张卡）② 端上显示「共 N 张卡」 ③ 出卷按卡取材。
 *
 * 【边界】纯函数、只读：不读云端、不写 subjectProfiles、不回填 unitKps
 *   （教材库 / 教学计划 / unitKps 三者互不回填是拍板过的纪律）。
 * ========================================================================== */

/** 数「## 卡N」这类标题个数（用于嗅探，不解析） */
function countCardHeads(text) {
  const m = String(text || '').match(/^#{2,4}\s*(?:卡|card)?\s*[0-9一二三四五六七八九十]+/gim);
  return m ? m.length : 0;
}

/** 字段别名 → 内部字段 */
const FIELD_ALIAS = {
  '优先级': 'priority', 'priority': 'priority', 'p': 'priority',
  '为什么': 'why', '为什么现在讲': 'why', 'why': 'why', '缘由': 'why',
  '怎么讲': 'teach', '怎么教': 'teach', '讲法': 'teach', 'teach': 'teach', '讲解': 'teach',
  '例题': 'worked', '例子': 'worked', 'worked': 'worked', '示例': 'worked',
  '练习': 'practice', '题目': 'practice', 'practice': 'practice',
  '重点': 'extra', '易错': 'extra', '提醒': 'extra'
};

function normPriority(v) {
  const s = String(v || '').toUpperCase().replace(/\s/g, '');
  if (/^P[012]$/.test(s)) return s;
  if (/^(高|最高|必会|核心)/.test(s)) return 'P0';
  if (/^(中|重要)/.test(s)) return 'P1';
  if (/^(低|一般|选学|拓展)/.test(s)) return 'P2';
  return '';
}

function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/**
 * 解析卡片化教学计划。容错：缺字段留空、字段顺序随意、练习条数不限（最多保留 5 条）。
 * @param {String} text
 * @param {{maxCards?:Number}} [opts]
 * @returns {Array<{no:Number,title:String,priority:String,why:String,teach:String,worked:String,practice:String[],extra:String}>}
 */
function parseCards(text, opts) {
  const maxCards = Math.min(Math.max(Number((opts && opts.maxCards)) || 30, 1), 60);
  const lines = String(text || '').split(/\r?\n/);
  const cards = [];
  let cur = null;
  let inPractice = false;

  const push = () => {
    if (!cur) return;
    if (!cur.title && !cur.teach && !cur.why) { cur = null; return; }   // 空卡丢弃
    cur.no = cards.length + 1;
    cards.push(cur);
    cur = null;
  };

  lines.forEach(raw => {
    const line = String(raw || '');
    const head = line.match(/^#{1,4}\s+(.*)$/);
    if (head) {
      const inner = head[1].trim();
      const m = inner.match(/^(?:卡|card)?\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})?\s*[.、:：]?\s*(.*)$/i);
      const title = (m && m[2] ? m[2] : inner).trim();
      // 只有「卡N」或「N. 标题」或已存在的字段块才当新卡；普通 ## 小节标题也当卡（贴近真实教案）
      push();
      if (cards.length >= maxCards) { cur = null; return; }
      cur = { title: clip(title, 60), priority: '', why: '', teach: '', worked: '', practice: [], extra: '' };
      inPractice = false;
      return;
    }
    if (!cur) return;

    const fm = line.match(/^\s*(?:[-*]\s*)?([^\s:：]{1,8})\s*[:：]\s*(.*)$/);
    if (fm) {
      const key = FIELD_ALIAS[fm[1].trim().toLowerCase()] || FIELD_ALIAS[fm[1].trim()];
      const val = fm[2].trim();
      if (key === 'priority') { cur.priority = normPriority(val) || clip(val, 6); inPractice = false; return; }
      if (key === 'why') { cur.why = clip(val, 200); inPractice = false; return; }
      if (key === 'teach') { cur.teach = clip(val, 400); inPractice = false; return; }
      if (key === 'worked') { cur.worked = clip(val, 200); inPractice = false; return; }
      if (key === 'extra') { cur.extra = clip((cur.extra ? cur.extra + '；' : '') + val, 200); inPractice = false; return; }
      if (key === 'practice') { inPractice = true; if (val) cur.practice.push(clip(val, 120)); return; }
    }
    // 练习区的 - 列表项
    const li = line.match(/^\s*[-*]\s+(.+)$/);
    if (inPractice && li) {
      if (cur.practice.length < 5) cur.practice.push(clip(li[1], 120));
      return;
    }
    // 其它文本：并入 teach（教案常写成整段）
    if (line.trim()) cur.teach = clip((cur.teach ? cur.teach + ' ' : '') + line.trim(), 400);
  });
  push();

  return cards.slice(0, maxCards);
}

/** 卡片数组 → 规范化纯文本（回写 raw 用；保持原字段顺序，便于人读） */
function cardsToText(cards) {
  const list = Array.isArray(cards) ? cards : [];
  return list.map(c => {
    const out = ['## 卡' + (c.no || '') + ' ' + (c.title || '')];
    if (c.priority) out.push('优先级: ' + c.priority);
    if (c.why) out.push('为什么: ' + c.why);
    if (c.teach) out.push('怎么讲: ' + c.teach);
    if (c.worked) out.push('例题: ' + c.worked);
    if (c.extra) out.push('重点: ' + c.extra);
    if (c.practice && c.practice.length) {
      out.push('练习:');
      c.practice.forEach(p => out.push('- ' + p));
    }
    return out.join('\n');
  }).join('\n\n');
}

/**
 * 卡片 → 导学/出卷引用块（整卡截断，绝不切半张卡）。
 * 注意：宁可超出 maxLen 也要保住第一张完整卡 —— 返回空块等于让模型裸奔。
 * @returns {{text:String, usedCards:Number, totalCards:Number, truncated:Boolean}}
 */
function cardsToRef(cards, maxLen) {
  const list = Array.isArray(cards) ? cards : [];
  const limit = Math.max(200, Number(maxLen) || 1500);
  const head = '【教学计划卡片·共 ' + list.length + ' 张】';
  const parts = [];
  let used = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    let seg = '· ' + (c.no || i + 1) + '. ' + (c.title || '(无标题)') + (c.priority ? '（' + c.priority + '）' : '');
    if (c.why) seg += '\n  为什么：' + c.why;
    if (c.teach) seg += '\n  怎么讲：' + c.teach;
    if (c.worked) seg += '\n  例题：' + c.worked;
    if (c.practice && c.practice.length) seg += '\n  练习：' + c.practice.join(' / ');
    const nextLen = head.length + 1 + parts.join('\n').length + 1 + seg.length;
    if (nextLen > limit && parts.length) break;
    parts.push(seg);
    used++;
  }
  return {
    text: parts.length ? head + '\n' + parts.join('\n') : head,
    usedCards: used,
    totalCards: list.length,
    truncated: used < list.length
  };
}

/** 卡片摘要（供 UI 显示「共 N 张卡 / P0 x 张」） */
function summarizeCards(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const by = { P0: 0, P1: 0, P2: 0, 未标: 0 };
  let practiceCount = 0;
  list.forEach(c => {
    const k = (c && c.priority) || '未标';
    by[by[k] === undefined ? '未标' : k]++;
    practiceCount += ((c && c.practice) || []).length;
  });
  return { count: list.length, byPriority: by, practiceCount: practiceCount };
}

module.exports = {
  htmlToText, mdToText, detectFormat, cleanPlanText,
  countCardHeads, parseCards, cardsToText, cardsToRef, summarizeCards, normPriority
};
