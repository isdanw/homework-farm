/**
 * ============================================================================
 *  store.js —— 统一数据层（多用户版）
 *  ---------------------------------------------------------------------------
 *  【核心联动点 ③：数据互通】
 *  每个孩子（用户）拥有「独立」的一份数据：打卡 homework + 农场 farm + 连续打卡
 *  profile，全部保存在各自的用户切片里。所有页面调用 save() 后通过 emit('change')
 *  事件总线广播，其它已打开的页面会立刻拿到「当前孩子」的最新数据。
 *
 *  存储结构（v2）：
 *  {
 *    version: 2,
 *    users: [            // 所有孩子
 *      {
 *        id, nickname, avatar, grade, createdAt,
 *        lastActiveDate, settledDates,
 *        profile, homework, plans, learn, farm
 *      }, ...
 *    ],
 *    currentUserId: 'u_xxx',
 *    coop: { plants: [] },            // 家庭合种（root 级共享，不属于某个孩子）
 *    wxProfile: { nickname, avatarUrl } // 微信昵称/头像（root 级共享，随整份镜像上云）
 *  }
 *
 *  store.get() 永远返回「当前孩子」的切片；引擎（farmEngine）全部基于这个切片工作，
 *  因此无需改动引擎代码即可天然支持多用户隔离。
 *
 *  存储策略：
 *    1) 本地 wx.setStorageSync 主存（离线可用、秒开）
 *    2) 本地存储按「微信 openid」命名空间隔离（wb_hwfarm_data_v2_<openid>），
 *       同一台手机切换不同微信号也不会串数据
 *    3) 若开通了云开发，则异步写入云数据库集合 hw_farm_user（按 openid 一人一条，
 *       服务端用 cloud.getWXContext().OPENID 隔离，天然「跟微信绑定」）
 *
 *  【数据可靠性契约·2026-09-18 定案，改本文件前必读】
 *    R1 本地落盘与上云必须解耦：save() **永远**先落盘；上云是「尽力而为 + 可补偿」的第二步。
 *       任何情况下都不得因为「拿不到身份 / 云不可用」而放弃本地落盘。
 *    R2 上云不可静默放弃：失败写脏标记（wb_hwfarm_sync_tag_<openid>）并按 1s/4s/15s/60s
 *       退避重试；save() / 启动 / 切前台 / 切后台都会再试。
 *    R3 下拉（云端→本地）只允许「补缺」，禁止整片替换本地切片、禁止跨副本合并 settledDates。
 *       本地是本机权威；云端是留档与换机恢复。
 *    R4 字段只增不改不删：新增字段必须同步写进 defaultData()，由 ensureUserFields 补默认值。
 *       上云走整份镜像（syncData 不做字段白名单），所以加字段天然向后兼容。
 *    R5 占位 / 演示数据必须打标记（__placeholder）并隔离，永不落盘、永不上云。
 *    R6 禁止用日期串、布尔量当「新旧判据」，只用毫秒时间戳或显式脏标记。
 *    R7 共享数据一律挂 root（users 之外的字段），禁止另开「与 openid 解耦的独立 storage key」。
 *       独立 key 既不随整份镜像上云（换手机即丢），也不按 openid 隔离（同机多账号串味）。
 *       root 级内容天然随镜像上云 —— coop 与 wxProfile 都按这条走。
 *    R8 多设备写必须走乐观锁，禁止无条件覆盖（F10）：每次 upload 都带 `base`
 *       = 本设备最后一次见到的云端 updatedAt；服务端 base 不匹配就回 conflict 且**不写库**。
 *       收到 conflict 只允许「加法式调和 + 采纳新基线 + 有上限重推」——绝不整片覆盖本地，
 *       也绝不通用深合并（farm/settledDates 非单调，合并有害）。base 存在 sync tag 里，
 *       清脏时**必须保留**，清零 = 静默退回无保护 LWW。
 *
 *  【微信绑定】数据已经跟微信账号绑定：服务端按 openid 一人一条；客户端在启动时
 *  通过 syncData(whoami) 拿到自己的 openid，缓存并用于本地命名空间隔离，同时在
 *  「我的」页展示「已绑定微信」。换手机 / 重装后登录同一微信号会自动从云端恢复。
 * ============================================================================
 */
const util = require('./util.js');
const CFG = require('./config.js');

const BASE_KEY = 'wb_hwfarm_data_v2';      // 未拿到 openid 前的兜底存储 key（也用于首启迁移）
const OPENID_KEY = 'wb_hwfarm_openid';     // 缓存上一次使用的 openid（无云时瞬时判断账号）
const OLD_KEY = 'wb_hwfarm_data_v1';       // 旧版单用户数据，首次启动自动迁移
const STORAGE_KEY = BASE_KEY;              // 兼容导出（实际读写走 storageKey()）
const WXPROFILE_KEY = 'wb_hwfarm_wxprofile'; // 【遗留·只读】旧版独立的微信昵称头像存储，仅用于一次性迁移
const SYNCTAG_KEY = 'wb_hwfarm_sync_tag';  // 上云状态：脏标记 + 重试计数（按 openid 隔离）
const PLACEHOLDER_ID = 'guest';            // 尚未创建孩子时的内存占位切片 id（只活在内存里）

/* --------------------------- 默认（单个孩子）数据 --------------------------- */
function defaultData() {
  return {
    id: '',
    nickname: '小小农场主',
    avatar: '🐯',
    grade: '',                            // 年级（如「一年级」），可为空
    createdAt: Date.now(),

    lastActiveDate: util.today(),         // 上次打开小程序的日期（用于凌晨自动重置）
    settledDates: [],                     // 已完成夜间惩罚结算的日期，避免重复扣

    /* F14：字段级时间戳（LWW 仲裁用，详见 reconcileWithCloud / mergeRemote 与文件底部 F14 段）。
       形如 { farm: 1234567890, profile: 1234567891 }，仅覆盖白名单孩子级字段；
       老数据无此字段 → 该字段退化为本地优先（向后兼容，不破坏 R4 契约）。 */
    _ts: {},

    profile: {
      nickname: '小小农场主',
      streak: 0,                          // 连续全科打卡天数
      lastFullCheckinDate: '',            // 上一次三科全完成的日期
      equipped: { frame: '', skin: '' }
    },

    /* 儿童全局画像（参考导学画像：学段 / 每周可学习时间 / 常用时段 / 讲解偏好 / 期望 / 自我感受 / 学校进度）
       年级(grade)沿用顶层字段，不在此重复；教材版本按学科存于 subjectProfiles */
    learner: {
      stage: '',                          // 学段：幼儿园/小学/初中/高中/其他
      weeklyMinutes: 0,                   // 每周可学习时间（分钟）
      timeSlots: [],                      // 常用时段：['放学后','晚饭后']
      teachStyle: '',                     // 讲解偏好：先提示后讲解/直接讲解/引导式探究/示范模仿
      replyLength: '',                    // 讲解长度偏好：简短些/适中/详细些（只影响「怎么说」）
      expectations: [],                   // 期望内容：概念理解/方法训练/错题复盘/复测巩固...
      coachNote: '',                      // 家长辅导备忘：可观察的习惯与提醒；只作导学方式参考，不算学习成果
      selfFeeling: '',                    // 自我感受：很好/一般/吃力/抗拒
      schoolProgress: '',                 // 学校进度：如「一年级上学期开学」
      schemaVersion: 'v1'
    },

    /* 每种打卡类型各自的学科画像，key = 类型 key（chinese/math/english/ct_xxx）
       { subject, textbook, progress, learnerNo, dimensions:[{name,level}], errors:[...] } */
    subjectProfiles: {},

    /* 作业打卡：{ 'YYYY-MM-DD': { chinese:{done,minutes,note,doneAt}, math:{...}, english:{...} } } */
    homework: {},

    /* 自定义打卡类型：家长在「打卡类型管理」里增删的类型，与内置 SUBJECTS 合并成可用类型列表 */
    checkinTypes: [],

    /* 课程表（一学期一张固定表，小学阶段不做单双周）：
       { termName, updatedAt, photoPath, rows, cols, slotTimes, cells }
       cells 以 '行-列' 为键，值为科目名字符串，如 { '0-0': '语文' } */
    schedule: null,

    /* 每日计划：{ 'YYYY-MM-DD': [ {id, subject, title, done} ] } */
    plans: {},

    /* 精力条 / 节奏护盾（P1）：energy/todayUsedMin/… 形状由 utils/pace.js defaultPace() 唯一定义
       参数（单节上限 / 每日精力池）不落盘，一律由 learner 档案实时推导，见 pace.derivePaceConfig */
    pace: require('./pace.js').defaultPace(),

    /* 学科情境（P2）：{ [subject]: {subject,progress,chapter,unlocked,updatedAt} }
       形状由 utils/scenario.js defaultScenario() 唯一定义；框架/剧情碎片不落盘（现取） */
    scenarios: {},

    /* 成长乐园：累计获得的小星星（做题正确即 +1，用于首页展示与激励） */
    learn: { stars: 0 },

    /* 老师评语分析记录：{ id, date, subject, comment, analysis, createdAt } */
    comments: [],

    /* 农场数据 */
    farm: {
      coins: 20,
      suns: 1,
      seeds: { chinese: 1, math: 1, english: 0 },
      pesticide: 0,
      shields: 0,
      plots: new Array(CFG.GROWTH.PLOT_COUNT).fill(null),
      bears: [],                          // 夜间刷新的小狗熊
      lockHarvestDate: '',                // 该日期禁止收获（三科全没写的惩罚）
      shieldExchangeDate: '',             // 今天已兑换护盾的日期（每日限量）
      harvestLog: [],                     // 仓库：收获记录
      owned: [],                          // 金币商城已购买的奖励 id
      logs: []                            // 农场大事记（结算报告）
    }
  };
}

/* --------------------------- 生成一株植物对象 --------------------------- */
function makePlant(subject, stage, health, plantedAt, plantedDate) {
  return {
    id: util.uid('pt'),
    subject: subject,
    stage: stage,                                  // 0播种 1发芽 2开花 3成熟
    health: health,                                // 健康度格数
    withered: false,                               // 是否已枯萎（灰色特效）
    plantedAt: plantedAt || Date.now(),
    plantedDate: plantedDate || util.today(),      // 「当天种下」判定用（惩罚等级1只啃当天的）
    lastGrowAt: plantedAt || Date.now(),
    bitten: false                                  // 是否正在被啃（触发啃咬动画）
  };
}

/* --------------------------- 事件总线（实时同步核心） --------------------------- */
const listeners = [];
function on(fn) {
  if (typeof fn === 'function' && listeners.indexOf(fn) < 0) listeners.push(fn);
}
function off(fn) {
  const i = listeners.indexOf(fn);
  if (i >= 0) listeners.splice(i, 1);
}
function emit(data) {
  listeners.forEach(fn => {
    try { fn(data); } catch (e) { console.warn('[store] listener error', e); }
  });
}

/* --------------------------- 读写 --------------------------- */
let _root = null;
let _openid = '';        // 当前绑定的微信 openid（空 = 尚未确认 / 离线兜底）
let _cloudBlocked = false;   // 云端下载失败保护期：只禁止「上云」，不影响本地落盘
let _accountDegraded = false; // 身份/网络异常导致降级：本地已存，但暂未上云（需给用户提示）

/** 本地存储 key：已确认 openid 则用命名空间隔离，否则用兜底 base key */
function storageKey() {
  return _openid ? `${BASE_KEY}_${_openid}` : BASE_KEY;
}

/** 当前绑定的微信 openid（可能为空） */
function getOpenid() { return _openid; }

/** 绑定信息，给「我的」页展示：是否已绑定微信 + 脱敏后的 openid + 微信昵称/头像 */
function getBindInfo() {
  const o = _openid;
  const p = getWxProfile();
  if (!o) return { bound: false, openid: '', masked: '', wxName: p.nickname, wxAvatar: p.avatarUrl };
  const masked = o.length > 10 ? `${o.slice(0, 6)}****${o.slice(-4)}` : o;
  return { bound: true, openid: o, masked, wxName: p.nickname, wxAvatar: p.avatarUrl };
}

/** 是否处于「游客模式」（尚未绑定微信 = openid 为空）：此模式下操作不落盘、不上云 */
function isGuest() { return !_openid; }

/**
 * 读取用户手动同步的微信昵称/头像。
 *
 * 【2026-09-18 迁入 root，修 P1-3/R7】旧实现存在独立的 `wb_hwfarm_wxprofile` key 里，
 * 两个后果：① 它不属于 syncData 的整份镜像 → 换手机就丢；② key 不带 openid →
 * 同机切换不同微信号会读到上一个人的昵称头像。
 * 现在主存 `root.wxProfile`（随整份镜像上云、按 openid 命名空间隔离）；
 * 旧 key 只作一次性迁移来源，读到时搬进 root 并删除。
 */
function getWxProfile() {
  const root = getRoot();
  const p = root.wxProfile;
  if (p && (p.nickname || p.avatarUrl)) {
    return { nickname: p.nickname || '', avatarUrl: p.avatarUrl || '' };
  }
  // 旧 key 一次性迁移
  let legacy = null;
  try { legacy = wx.getStorageSync(WXPROFILE_KEY); } catch (e) {}
  if (legacy && typeof legacy === 'object' && (legacy.nickname || legacy.avatarUrl)) {
    root.wxProfile = { nickname: legacy.nickname || '', avatarUrl: legacy.avatarUrl || '' };
    try { wx.setStorageSync(storageKey(), root); } catch (e) {}
    try { wx.removeStorageSync(WXPROFILE_KEY); } catch (e) {}
    markDirty();          // 让紧接着的那次上云把它一起带走（此时不主动发请求）
    return { nickname: root.wxProfile.nickname, avatarUrl: root.wxProfile.avatarUrl };
  }
  return { nickname: '', avatarUrl: '' };
}

/** 写入微信 nickname / avatarUrl（二者可单独更新，未传则沿用旧值）
 *  走 save()：本地必然落盘，并随整份镜像上云。
 *  注：用户尚未创建任何孩子时（root 只有 __placeholder 切片），按 R5 不产生云端档案，
 *      微信资料会等第一个孩子建档后一起上云 —— 这是有意的，避免幽灵档案污染结算与看板。 */
function setWxProfile(patch) {
  const cur = getWxProfile();
  const next = {
    nickname: patch.nickname !== undefined ? patch.nickname : cur.nickname,
    avatarUrl: patch.avatarUrl !== undefined ? patch.avatarUrl : cur.avatarUrl
  };
  getRoot().wxProfile = next;
  save();
  return next;
}

/** 补齐单个孩子缺失的字段（兼容旧数据 / 配置变更） */
function ensureUserFields(u) {
  const def = defaultData();
  Object.keys(def).forEach(k => { if (u[k] === undefined) u[k] = def[k]; });
  Object.keys(def.farm).forEach(k => { if (u.farm[k] === undefined) u.farm[k] = def.farm[k]; });
  // 字段改名兼容：旧 profile.nickname 同步到顶层 nickname
  if (u.profile && u.profile.nickname && !u.nickname) u.nickname = u.profile.nickname;
  if (!u.avatar) u.avatar = '🐯';
  // 精力条（P1）：逐字段补齐（顶层循环只会整体拷贝引用，缺字段的老数据不会被填上）
  if (!u.pace || typeof u.pace !== 'object') u.pace = def.pace;
  else {
    const pd = require('./pace.js').defaultPace();
    Object.keys(pd).forEach(k => { if (u.pace[k] === undefined) u.pace[k] = pd[k]; });
  }
  // 学科情境（P2）：补齐缺失的学科切片（形状由 scenario.js 唯一定义）
  if (!u.scenarios || typeof u.scenarios !== 'object' || Array.isArray(u.scenarios)) u.scenarios = {};
  // F14：补齐 _ts（字段级时间戳，LWW 仲裁用）；老数据缺则补空对象，不影响既有本地优先行为
  if (!u._ts || typeof u._ts !== 'object' || Array.isArray(u._ts)) u._ts = {};
  return u;
}

/**
 * 该孩子切片是否已产生「真实用户数据」。
 * 用途：判断内存占位切片（未创建孩子前的体验用切片）是否还处于「未启用」状态，
 *       从而决定要不要把它上云 —— 装了但从没用过的用户不该在云端留下一条幽灵档案
 *       （会污染 dailyReset 结算遍历与家长看板统计）。
 *
 * ⚠️ 判定必须刻意宽松：宁可误判为 true（多传一次，无害），
 *    也绝不能误判为 false（漏传用户真实数据）。
 */
function hasRealActivity(u) {
  if (!u) return false;
  const hw = u.homework || {};
  const hwDone = Object.keys(hw).some(day => {
    const d = hw[day] || {};
    return Object.keys(d).some(k => d[k] && d[k].done);
  });
  const farm = u.farm || {};
  const farmTouched = (farm.plots || []).some(Boolean) ||
    (farm.harvestLog || []).length > 0 || (farm.logs || []).length > 0 ||
    (farm.bears || []).length > 0 || (farm.pesticide || 0) > 0 || (farm.shields || 0) > 0 ||
    (farm.coins || 0) !== 20 || (farm.suns || 0) !== 1;
  const ln = u.learner || {};
  return hwDone || farmTouched ||
    (u.checkinTypes || []).length > 0 ||
    (u.comments || []).length > 0 ||
    Object.keys(u.plans || {}).length > 0 ||
    Object.keys(u.subjectProfiles || {}).length > 0 ||
    !!u.schedule || !!u.grade || !!u.studyPlans ||
    (u.nickname && u.nickname !== '小小农场主') ||
    ((u.learn || {}).stars || 0) > 0 ||
    ((u.profile || {}).streak || 0) > 0 ||
    !!(ln.stage || ln.weeklyMinutes || (ln.timeSlots || []).length || ln.teachStyle ||
       (ln.expectations || []).length || ln.selfFeeling || ln.schoolProgress);
}

/**
 * 整份数据是否「只有一个从未启用的占位切片」。
 * 真实用户在第一轮循环就 `return false`（占位标记不存在），成本为零；
 * 只有占位根才会付出 hasRealActivity 的开销。
 */
function isBarePlaceholderOnly(root) {
  const us = (root && Array.isArray(root.users)) ? root.users : [];
  if (!us.length) return true;
  for (let i = 0; i < us.length; i++) {
    const u = us[i];
    if (!u || !u.__placeholder) return false;
  }
  return us.every(u => !hasRealActivity(u));
}

/** 规范化根结构，保证可用（允许「空根」：全新用户尚未创建孩子） */
function normalizeRoot(root) {
  if (!root || typeof root !== 'object') root = { version: 2, users: [] };
  if (!Array.isArray(root.users)) root.users = [];
  root.users.forEach(ensureUserFields);
  if (root.users.length) {
    if (!root.users.find(u => u.id === root.currentUserId)) {
      root.currentUserId = root.users[0].id;
    }
  } else {
    // 空根：currentUserId 置空，等登录门创建第一个孩子
    root.currentUserId = '';
  }
  // 家庭内合种（阶段 0）：root 级共享作物，与「孩子切片」隔离
  if (!root.coop || !Array.isArray(root.coop.plants)) root.coop = { plants: [] };
  // 微信昵称/头像（R7）：root 级共享，随整份镜像上云；云端有值则原样保留
  if (!root.wxProfile || typeof root.wxProfile !== 'object') {
    root.wxProfile = { nickname: '', avatarUrl: '' };
  }
  return root;
}

/** 从 v1 单用户数据迁移到 v2 多用户根结构（首个孩子） */
function migrateFromV1() {
  let old = null;
  try { old = wx.getStorageSync(OLD_KEY); } catch (e) {}
  if (!old || !old.farm) return null;
  const u = Object.assign(defaultData(), old);    // 旧 homework/farm/profile 覆盖默认
  u.id = util.uid('u');
  u.nickname = (old.profile && old.profile.nickname) || '小小农场主';
  u.avatar = '🐯';
  u.grade = '';
  u.createdAt = Date.now();
  const root = { version: 2, users: [u], currentUserId: u.id, __isDemo: !!old.__isDemo };
  // 迁移完成后清掉旧 key，避免重复迁移
  try { wx.removeStorageSync(OLD_KEY); } catch (e) {}
  return root;
}

function getRoot() {
  if (_root) return _root;
  let root = null;
  try { root = wx.getStorageSync(storageKey()); } catch (e) { console.warn('[store] read fail', e); }

  if (!root || !root.users || !root.users.length) {
    root = migrateFromV1();                        // 尝试迁移旧数据（老用户直接带入一个孩子）
  }
  if (!root) {
    // 全新用户：返回「内存占位切片」用于浏览 / 体验。
    // ⚠️ 该切片只活在内存里：打 __placeholder 标记，不参与 isOnboarded() 判定、
    //    不产生云端档案（见 isBarePlaceholderOnly）。用户一旦建档或产生真实数据，
    //    标记即失去意义（hasRealActivity 放行上云），数据照常落盘 + 上云。
    const u = defaultData();
    u.id = PLACEHOLDER_ID;
    u.__placeholder = true;
    root = { version: 2, users: [u], currentUserId: PLACEHOLDER_ID };
  }
  _root = normalizeRoot(root);
  return _root;
}

/** 返回「当前孩子」的切片（引擎 / 页面都基于它工作） */
function get() {
  const root = getRoot();
  return root.users.find(u => u.id === root.currentUserId) || root.users[0];
}

/**
 * 可用打卡类型列表 = 内置预设(SUBJECTS) + 当前孩子的自定义类型(checkinTypes)
 * 引擎与所有页面都通过它获取「当前有哪些打卡项」，从而实现类型可配置。
 */
function getTypeList() {
  const u = get();
  const custom = (u && Array.isArray(u.checkinTypes)) ? u.checkinTypes : [];
  return CFG.SUBJECTS.concat(custom);
}

/** 按 key 取类型配置（内置或自定义）；找不到回退到第一个内置类型 */
function getType(key) {
  const list = getTypeList();
  return list.find(t => t.key === key) || list[0] || CFG.SUBJECTS[0];
}

/** 是否已完成「微信登录 + 创建首个孩子」——决定启动登录门是否展示 */
function isOnboarded() {
  // 只认真实孩子：内存占位切片（__placeholder）不算「已创建孩子」。
  // 旧实现用 users.length > 0 判定，而 getRoot() 的空数据兜底一定会造一个占位切片，
  // 于是 isOnboarded() 恒为 true → 历史上独立的「登录/建档」页（pkgTools/login）已被删除，
  // 建档入口统一走「我的」页 addUser（mine.js:198），此处恒为真，不再驱动任何启动门。
  return getRoot().users.some(u => u && !u.__placeholder);
}

function getById(id) {
  return getRoot().users.find(u => u.id === id);
}

/** 切换当前孩子（会触发全局重渲染） */
function setCurrentUser(id) {
  const root = getRoot();
  if (root.users.find(u => u.id === id) && id !== root.currentUserId) {
    root.currentUserId = id;
    save();
  }
}

/** 新增一个孩子（默认全新数据，不带示例） */
function addUser(info) {
  const root = getRoot();
  // 顺手清掉「从未启用」的内存占位切片：它不该出现在孩子列表里，也不该被上云。
  // ⚠️ 只清带 __placeholder 标记的（新逻辑产生）。老版本遗留的 id='guest' 用户
  //    没有该标记，里面可能存着真实数据 → 一律保留（数据优先于整洁）。
  root.users = (root.users || []).filter(x => !(x && x.__placeholder && !hasRealActivity(x)));
  if (!root.users.find(x => x.id === root.currentUserId)) root.currentUserId = '';

  const u = defaultData();
  u.id = util.uid('u');
  u.nickname = (info && info.nickname) ? info.nickname : '新朋友';
  u.avatar = (info && info.avatar) || '🐯';
  u.grade = (info && info.grade) || '';
  u.createdAt = Date.now();
  root.users.push(u);
  root.currentUserId = u.id;                       // 新建后自动切到新孩子
  save();
  return u.id;
}

/** 修改某个孩子的资料（昵称 / 头像 / 年级） */
function updateUser(id, patch) {
  const u = getById(id);
  if (!u) return;
  if (patch) Object.assign(u, patch);
  save();
}

/** 删除一个孩子（至少保留 1 个） */
function removeUser(id) {
  const root = getRoot();
  if (root.users.length <= 1) return false;        // 不能删光
  const i = root.users.findIndex(u => u.id === id);
  if (i < 0) return false;
  root.users.splice(i, 1);
  if (root.currentUserId === id) root.currentUserId = root.users[0].id;
  save();
  return true;
}

/* ==========================================================================
 *  家庭内合种（阶段 0 · 群体动力狗粮验证）
 *  ---------------------------------------------------------------------------
 *  设计：合种是「家庭级共享作物」，挂在 root.coop 上，不归属某个孩子切片。
 *  单设备 + 多个孩子档案时，任一孩子的打卡都会推进同一棵合种作物的进度，
 *  从而模拟「一群人一起完成一个目标更有动力」的体验。
 *  注意：单家庭、单孩无法真正验证群体动力，这只是手感与基线采集，
 *        真正的实验主载体是后续「跨家庭群组」(见 growth-project.md)。
 * ========================================================================== */

/** 取 root 级合种数据 */
function getCoop() { return getRoot().coop; }

/** 当前进行中的合种（未完成的第一株） */
function getActiveCoop() {
  const coop = getCoop();
  return (coop && coop.plants && coop.plants.find(p => !p.done)) || null;
}

/**
 * 发起一株家庭合种（若已有进行中的则直接返回它）
 * @param {Object} opts { name, emoji, color, colorDeep }
 * @returns {Object} 合种植物对象
 */
function createCoop(opts) {
  const root = getRoot();
  if (!root.coop) root.coop = { plants: [] };
  const active = getActiveCoop();
  if (active) return active;

  // 目标进度 = 孩子数 × 内置学科数（忽略自定义类型，保证目标直观可达）
  const goal = (root.users.length || 1) * CFG.SUBJECTS.length;
  const plant = {
    id: util.uid('coop'),
    name: (opts && opts.name) || '家庭合种树',
    emoji: (opts && opts.emoji) || '🌳',
    color: (opts && opts.color) || '#6FCF7C',
    colorDeep: (opts && opts.colorDeep) || '#3B6D11',
    progress: 0,
    goal: goal,
    contributors: {},                 // childId -> 贡献次数
    createdAt: Date.now(),
    done: false,
    doneAt: 0
  };
  root.coop.plants.push(plant);
  save(root);
  try { require('./analytics.js').trackFarm('coop_create', { coopId: plant.id }); } catch (e) {}
  return plant;
}

/**
 * 某个孩子完成一次打卡 → 推进当前合种进度
 * @returns {Object|null} { plant, justDone } 或 null（无进行中合种）
 */
function contributeCoop(childId, subName) {
  const root = getRoot();
  if (!root.coop) root.coop = { plants: [] };
  const plant = getActiveCoop();
  if (!plant) return null;

  plant.progress += 1;
  plant.contributors[childId] = (plant.contributors[childId] || 0) + 1;

  let justDone = false;
  if (plant.progress >= plant.goal) {
    plant.done = true;
    plant.doneAt = Date.now();
    justDone = true;
  }
  save(root);
  try {
    const A = require('./analytics.js');
    A.trackFarm('coop_contribute', { coopId: plant.id, childId: childId, subName: subName });
    if (justDone) A.trackFarm('coop_done', { coopId: plant.id });
  } catch (e) {}
  return { plant: plant, justDone: justDone };
}

/**
 * 读取当前孩子的老师评语记录（按时间倒序）
 * @returns {Array} [{ id, date, subject, comment, analysis, createdAt }]
 */
function getComments() {
  const u = get();
  return (u && u.comments) ? u.comments.slice().sort((a, b) => b.createdAt - a.createdAt) : [];
}

/**
 * 新增一条老师评语分析记录（自动归属到当前孩子）
 * @param {Object} rec { date, subject, comment, analysis }
 * @returns {Object} 新增的记录
 */
function addComment(rec) {
  const u = get();
  if (!u.comments) u.comments = [];
  const item = {
    id: util.uid('cm'),
    date: rec.date || util.today(),
    subject: rec.subject || '综合',
    comment: (rec.comment || '').trim(),
    analysis: rec.analysis || '',
    createdAt: Date.now()
  };
  u.comments.unshift(item);              // 最新在前
  save();
  return item;
}

/* ==========================================================================
 *  用户画像（全局儿童画像 + 每种打卡类型的学科画像）
 * ========================================================================== */

/** 取当前孩子的全局儿童画像（确保存在） */
function getLearner() {
  const u = get();
  if (!u.learner) u.learner = defaultData().learner;
  return u.learner;
}

/** 年级识别词表（与「我的」GRADES 对齐，另覆盖初高中） */
const GRADE_RE = /小班|中班|大班|一年级|二年级|三年级|四年级|五年级|六年级|初一|初二|初三|高一|高二|高三/;

/** 从文本解析年级（如「一年级上学期开学」→「一年级」）；识别不到返回空串 */
function parseGrade(text) {
  if (!text) return '';
  const m = String(text).match(GRADE_RE);
  return m ? m[0] : '';
}

/**
 * 当前孩子的年级（成长计划 / 导学等场景统一从这里取，打通「画像 → 计划」）：
 *   1) 优先顶层 grade（「我的 → 编辑资料」显式设置）
 *   2) 兜底从「儿童画像 → 学校进度」解析（如填了「一年级上学期」即识别「一年级」）
 */
function resolveGrade() {
  const u = get();
  if (u.grade && String(u.grade).trim()) return String(u.grade).trim();
  return parseGrade(u.learner && u.learner.schoolProgress);
}

/** 保存全局儿童画像（patch 合并） */
function saveLearner(patch) {
  const u = get();
  if (!u.learner) u.learner = defaultData().learner;
  Object.assign(u.learner, patch);
  save(u);
  return u.learner;
}

/** 取某打卡类型的学科画像（确保存在，内置学科按预设填充能力维度初值） */
function getSubjectProfile(key) {
  const u = get();
  if (!u.subjectProfiles) u.subjectProfiles = {};
  if (!u.subjectProfiles[key]) u.subjectProfiles[key] = defaultSubjectProfile(key);
  return u.subjectProfiles[key];
}

/** 保存某打卡类型的学科画像（patch 合并） */
function saveSubjectProfile(key, patch) {
  const u = get();
  if (!u.subjectProfiles) u.subjectProfiles = {};
  const base = u.subjectProfiles[key] || defaultSubjectProfile(key);
  u.subjectProfiles[key] = Object.assign({}, base, patch);
  save(u);
  return u.subjectProfiles[key];
}

/** 学科画像默认结构（内置学科按 CFG.PROFILE.SUBJECT_DIMS 预设能力维度初值 2 分） */
function defaultSubjectProfile(key) {
  const t = getType(key);
  const name = t ? t.name : key;
  const dims = (CFG.PROFILE && CFG.PROFILE.SUBJECT_DIMS && CFG.PROFILE.SUBJECT_DIMS[key]) || [];
  return {
    subject: name,
    textbook: '',                 // 教材版本（如人教版）
    textbookId: '',               // 教材库条目锚点（选用后计划生成按单元目录编排；空=旧行为）
    progress: '',                 // 进度（如「一年级上学期 准备课」）
    learnerNo: '',                // 学习者编号（如 JY-001）
    teachingPlan: null,           // 教学计划（md/html 导入）：{title,format,raw,outline,updatedAt}；null=未导入
    dimensions: dims.map(n => ({ name: n, level: 2 })),  // 能力维度 + 1-5 掌握度初值
    errors: []                    // 常见错误模式
  };
}

/**
 * 保存并广播（页面之间实时同步就靠它）
 * @param {Object} slice 当前孩子切片（不传也行，内部会写整份根结构）
 * @param {Boolean} sync 是否同时写云数据库（false = 只落盘不触发上云，如自然生长）
 *
 * 【铁律·2026-09-18 修订】「能否本地落盘」与「能否上云」是两件事，必须解耦。
 *   · 本地落盘：**永远执行**。身份（openid）没拿到时落到兜底 key，等 openid 恢复后
 *     由 initAccount 第 4 步迁移进账号命名空间。
 *   · 上云：需要 云就绪 + 已确认 openid + 未被阻断 + 不是未启用的占位切片。
 *
 * 旧实现把「_openid 为空」当作游客模式，既不落盘也不上云、只打一行 console.log，
 * 于是 whoami 调用失败（网络抖动 / 云函数未部署 / 超时）这一条路径会让用户
 * 整套操作静默丢失且毫无提示。已废弃该语义。
 */
function save(slice, sync) {
  if (!_root) _root = getRoot();

  // 1) 本地落盘：始终执行，失败只报错不中断（内存态仍然可用并已广播）
  try {
    wx.setStorageSync(storageKey(), _root);
  } catch (e) {
    console.error('[store] save fail（本地落盘失败）', e);
  }

  // 1.5) F14：对白名单字段做「与上次保存快照 diff」，仅本地真改动的字段打上时间戳，
  //      供后续 reconcileWithCloud / mergeRemote 按时间戳做 LWW 仲裁（避免本地永远赢）。
  f14Stamp(_root);

  // 2) 上云：异步、不阻塞 UI；占位切片不产生云端档案
  if (sync !== false && !isBarePlaceholderOnly(_root)) {
    markDirty();
    cloudUpload();
  }

  emit(get());                                     // ← 广播：所有页面立即拿到「当前孩子」最新数据
  return get();
}

/* ==========================================================================
 * 精力条 / 节奏护盾（P1）—— 数据层出口
 * 契约：写操作一律走 save()（落盘 + 登记上云 + 广播），页面不得直接改 u.pace。
 * ========================================================================== */

/** 取当前孩子的节奏参数（由 learner 档案推导，不绑年龄；只读，不落盘） */
function getPaceConfig() {
  const u = get();
  return require('./pace.js').derivePaceConfig(u.learner, u.grade);
}

/**
 * 取精力条视图模型（只读；内部会补齐/规范化 u.pace，但不落盘不广播）
 * @returns {{energy:Number,pool:Number,pct:Number,level:String,emoji:String,tip:String,...}}
 */
function getPaceSnapshot() {
  const u = get();
  return require('./pace.js').snapshot(u, getPaceConfig());
}

/**
 * 消耗精力（按分钟）。**非惩罚**：不阻断任何行为，energy 最低 0。
 * 走 save() → 落盘 + 登记上云 + 广播，各页面自动刷新。
 * @param {Number} minutes 分钟数（<=0 视为无效，不落盘）
 * @returns {{spent:Number,energy:Number,pool:Number,drained:Boolean}|null}
 */
function spendPace(minutes) {
  const pace = require('./pace.js');
  const u = get();
  const cfg = getPaceConfig();
  const res = pace.spend(u, minutes, cfg);
  if (!res.spent) return null;              // 无效时长：不产生写操作
  save(u);
  return res;
}

/** 标记一次学习行为开始（幂等；已有未结算起点时不覆盖） */
function markPaceSession() {
  const u = get();
  const pace = require('./pace.js');
  const at = pace.markSessionStart(u, getPaceConfig());
  save(u);
  return at;
}

/**
 * 切后台 / 弹窗遮罩 / 息屏 → 停表（只累计前台时长）。
 * 页面 onHide 调用；不调也不会崩，只是会把后台时间也算进去（旧行为）。
 */
function pausePaceSession() {
  const u = get();
  const pace = require('./pace.js');
  const fgMs = pace.pauseSession(u, getPaceConfig());
  save(u);
  return fgMs;
}

/** 回到前台 → 重新起算（页面 onShow 调用；幂等） */
function resumePaceSession() {
  const u = get();
  const pace = require('./pace.js');
  const at = pace.resumeSession(u, getPaceConfig());
  save(u);
  return at;
}

/**
 * 结算本次学习行为并扣减精力（按实际时长）。
 * @returns {{spent:Number,energy:Number,pool:Number,drained:Boolean}|null} 无起点时返回 null
 */
function settlePaceSession() {
  const pace = require('./pace.js');
  const u = get();
  const cfg = getPaceConfig();
  const min = pace.settleSession(u, cfg);
  if (!min) return null;                    // 没记录起点：不动数据
  const res = pace.spend(u, min, cfg);
  save(u);
  return res;
}

/** 单节是否超过建议上限（只读；页面据此弹**非阻断**轻提示） */
function checkPaceCap(minutes) {
  return require('./pace.js').checkSessionCap(minutes, getPaceConfig());
}

/* ==========================================================================
 * 学科情境（P2）—— 数据层出口
 * 契约：写操作一律走 save()，页面不得直接改 u.scenarios。
 * ========================================================================== */

/** 取某学科情境横幅视图模型（只读，不落盘） */
function getScenarioBanner(subject) {
  return require('./scenario.js').banner(get(), subject);
}

/** 取某学科情境状态（只读，自动归一化但不落盘） */
function getScenario(subject) {
  return require('./scenario.js').getScenario(get(), subject);
}

/**
 * 推进学科情境进度（累积制，只增不减）。走 save() → 落盘 + 上云 + 广播。
 * @param {String} subject 学科 key
 * @returns {{unlocked:Array,chapter:Number,progress:Number}|null}
 */
function advanceScenario(subject) {
  if (!subject) return null;
  const sc = require('./scenario.js');
  const u = get();
  const res = sc.advance(u, subject);
  save(u);
  return res;
}

/** 重置当前孩子的数据（保留昵称 / 头像 / 年级 / 创建时间） */
function reset(keepProfile) {
  const u = get();
  const id = u.id, nick = u.nickname, avatar = u.avatar, grade = u.grade, createdAt = u.createdAt;
  const fresh = defaultData();
  Object.assign(u, fresh, { id, nickname: nick, avatar, grade, createdAt });
  u.__isDemo = false;
  save(u);
  return u;
}

/* --------------------------- 云数据库同步 --------------------------- */
let cloudReady = false;
function setCloudReady(v) { cloudReady = v; }

/* ---- 上云状态：脏标记 + 重试计数（按 openid 隔离，避免同设备多账号串味） ---- */
function syncTagKey() { return _openid ? `${SYNCTAG_KEY}_${_openid}` : SYNCTAG_KEY; }
function readSyncTag() {
  try {
    const v = wx.getStorageSync(syncTagKey());
    return (v && typeof v === 'object') ? v : {};
  } catch (e) { return {}; }
}
function writeSyncTag(t) { try { wx.setStorageSync(syncTagKey(), t); } catch (e) {} }

/** 本地有改动尚未成功上云 */
function isDirty() { return !!readSyncTag().dirty; }

/* ---- F10：云端版本基线（乐观锁用） ----
 * cloudUpdatedAt = 本设备「最后一次见到的云端 updatedAt」。
 * 它必须跨多次同步存活：不能因为一次上传成功就被抹掉，否则每轮上传都会退化成无基线的 LWW。
 * 0 表示还没有基线（首装 / 从未下载过 / 老版本升级上来），此时服务端走兼容路径并回传版本，
 * 存下后从下一刻起自动进入 CAS 模式 —— 自举，不需要任何一次性迁移。 */
function getCloudBase() {
  const v = readSyncTag().cloudUpdatedAt;
  return (typeof v === 'number' && v > 0) ? v : 0;
}
function setCloudBase(v) {
  if (!(typeof v === 'number' && v > 0)) return;
  const t = readSyncTag();
  t.cloudUpdatedAt = v;
  writeSyncTag(t);
}

/** 标记「有改动待上云」；已有待推改动时不重置 pendingSince（保留首次积压时间）
 *  _rev 是「本地改动代数」：上传在途期间若又有新改动，成功后不能误清脏标记。 */
let _rev = 0;
function markDirty() {
  _rev++;
  const t = readSyncTag();
  if (!t.dirty) { t.dirty = true; t.pendingSince = Date.now(); t.attempts = 0; }
  writeSyncTag(t);
}

/** 上云成功 → 清脏。
 *  ⚠️ 只重置「本次同步的进度」字段，cloudUpdatedAt / conflicts 必须原样带过去 ——
 *     早期写法直接 writeSyncTag({dirty:false,...}) 会把基线一起清零，
 *     下一轮上传就变成无基线 LWW，多设备保护静默失效。
 *  @param {Number} serverUpdatedAt 服务端本次落库后返回的云端版本 */
function clearDirty(serverUpdatedAt) {
  const t = readSyncTag();
  writeSyncTag({
    dirty: false,
    pendingSince: 0,
    attempts: 0,
    lastOkAt: Date.now(),
    lastError: '',
    cloudUpdatedAt: (typeof serverUpdatedAt === 'number' && serverUpdatedAt > 0)
      ? serverUpdatedAt : (t.cloudUpdatedAt || 0),
    conflicts: t.conflicts || 0,
    lastConflictAt: t.lastConflictAt || 0
  });
}

/** 对外暴露同步状态：「我的」页 / 排查「云端是否落后」时读它 */
function getSyncState() {
  const t = readSyncTag();
  return {
    ready: cloudReady,
    openid: _openid,
    blocked: _cloudBlocked,
    // 只有「环境已接入云、且身份/网络真的出问题」才算降级，需提示用户。
    //  · 环境本身没接云（cloudReady=false，如纯离线开发）不算降级；
    //  · 用户主动选择「本地模式」（从未绑定微信，_openid 为空）也不算降级 —— 这是 2026-09-22
    //    登录策略调整后的预期状态，不应弹「网络异常」告警（上传本就由 canSync 凭 _openid 拦截）。
    degraded: !!(cloudReady && (_accountDegraded || _cloudBlocked)),
    dirty: !!t.dirty,
    pendingSince: t.pendingSince || 0,
    attempts: t.attempts || 0,
    lastOkAt: t.lastOkAt || 0,
    lastError: t.lastError || '',
    // F10 观测项：本设备认知的云端版本 + 累计遇到的并发冲突次数（>0 说明确实有多设备同时用）
    cloudUpdatedAt: t.cloudUpdatedAt || 0,
    conflicts: t.conflicts || 0,
    lastConflictAt: t.lastConflictAt || 0
  };
}
function isAccountDegraded() { return getSyncState().degraded; }

/** 上行：本地 → 云
 *  · 默认防抖 2 秒（合并连续操作，避免频繁写库）
 *  · immediate=true 立刻发（app.onHide / onShow / 启动补偿用）
 *  · 成功清脏；失败保留脏标记并按退避重试 1s→4s→15s→60s，
 *    下次 save() / 启动 / 切前台还会再试 —— 不再「一次失败即永久放弃」
 *  · 未确认 openid、云端被阻断（下载失败保护期）、或整份数据只是未启用的占位切片时不上云
 */
const RETRY_DELAYS = [1000, 4000, 15000, 60000];
const CONFLICT_RETRY = 1;     // F10：一次上传动作最多因「云端被别人改过」而调和重推几轮
let uploadTimer = null;
let inflight = false;

function canSync() {
  return !!(cloudReady && _openid && !_cloudBlocked);
}

function cloudUpload(immediate) {
  if (!canSync()) return;
  if (isBarePlaceholderOnly(_root)) return;      // 未启用的占位切片不产生云端档案
  clearTimeout(uploadTimer);
  if (immediate) { doUpload(); return; }
  uploadTimer = setTimeout(doUpload, 2000);
}

function doUpload(retryLeft) {
  if (!canSync()) return;
  if (isBarePlaceholderOnly(_root)) return;          // 双重兜底：占位根绝不产生云端幽灵档案（flushSync 直调 doUpload 也拦得住）
  // 已有请求在途：不丢弃，重新排一次防抖（否则这次改动会被在途请求的
  // 成功回调误判为「已同步」而永远推不上去）
  if (inflight) { cloudUpload(); return; }

  if (retryLeft === undefined) retryLeft = CONFLICT_RETRY;   // 每次新的上传动作重置冲突重试额度
  const rev = _rev;                              // 记下本次上传对应的改动代数
  const base = getCloudBase();                   // F10：CAS 基线（0 = 云端还没版本认知）
  inflight = true;
  wx.cloud.callFunction({
    name: 'syncData',
    data: { action: 'upload', payload: sanitizeForCloud(_root), base }
  }).then(res => {
    inflight = false;
    const r = res && res.result;
    if (r && r.ok) {
      // 只有「发出后本地再无新改动」才算真正同步完成
      if (_rev === rev) clearDirty(r.cloudUpdatedAt);
      else { setCloudBase(r.cloudUpdatedAt); cloudUpload(); }   // 期间又有改动 → 再补推一次
      return;
    }
    if (r && r.code === 'conflict') { handleConflict(r, retryLeft); return; }
    scheduleRetry((r && r.msg) || '云端拒绝写入');
  }).catch(err => {
    inflight = false;
    scheduleRetry((err && err.errMsg) || String(err));
    console.warn('[store] 云同步失败，已排队重试', err);
  });
}

/**
 * F10：处理云端乐观锁冲突（同一微信号的**另一台设备**在我们上次同步之后写过云端）。
 *
 * 为什么不能「直接重试」：重试仍是拿本地快照覆盖云端 → 别人的改动照样丢，只是丢得更晚。
 * 为什么不能「通用深合并」：farm.coins 可涨可跌、farm.plots 有位置语义、settledDates 是
 *   「本副本已结算」标记 —— 通用合并会产出「两边都不存在」的第三态，比 LWW 更糟，且会让
 *   惩罚凭空消失（见 mergeRemote 注释里的同类教训）。
 * 所以这里的动作是**加法式调和 + 采纳新基线 + 有上限地重推一次**：
 *   ① 把冲突记进同步状态（不再静默，getSyncState() 可查）；
 *   ② 采纳服务端回传的 cloudUpdatedAt 作为新基线（不采就会无限冲突）；
 *   ③ reconcileWithCloud() 只并入「云端有、本地无」的东西，绝不整片覆盖本地；
 *   ④ 重推一次；再冲突就收手，保留脏标记等下次 save / 启动 / 切前台 —— 云端数据完好无损。
 *
 * ⚠️ 边界（已知且刻意不在此批解决）：两端**都有**的那个孩子，除 homework 完成标记外
 *    其余字段仍以本机为准，所以「A 机收菜、B 机随后上传」这类同字段并发编辑仍可能丢一次。
 *    彻底解决需要逐字段/逐实体时间戳（或以实体为单位做 CRDT），属于独立设计，见审计报告 F14。
 */
function handleConflict(r, retryLeft) {
  const t = readSyncTag();
  t.dirty = true;
  if (!t.pendingSince) t.pendingSince = Date.now();
  t.conflicts = (t.conflicts || 0) + 1;
  t.lastConflictAt = Date.now();
  t.lastError = '云端已被其它设备更新（conflict，本次未覆盖）';
  writeSyncTag(t);

  setCloudBase(r && r.cloudUpdatedAt);           // ② 采纳云端版本为新基线

  let changed = false;
  if (r && r.data && typeof r.data === 'object') changed = reconcileWithCloud(r.data);  // ③ 加法式调和
  else console.warn('[store] 冲突未带回云端数据（体积超出保护或为空），本轮只更新基线');

  if (changed) {
    try { wx.setStorageSync(storageKey(), _root); } catch (e) {}
    emit(get());
  }

  if (retryLeft > 0) {
    console.warn('[store] 检测到多设备并发写，已调和并重推（剩余次数 ' + retryLeft + '）');
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => doUpload(retryLeft - 1), 1200);
  } else {
    console.warn('[store] 冲突重推已达上限，保留脏标记等下次 save/启动再推（云端数据未被破坏）');
  }
}

/**
 * F10：与云端快照的**加法式**调和。只并入「云端有、本地无」，逐项说明为什么安全：
 *   · 云端独有的孩子（users[i].id 本地没有）→ 追加。换设备 / 多孩子场景的兜底，无争议。
 *   · 两端都有的孩子 → 以本地为准，仅 homework 的**单调量**做并集：
 *       - done：false→true 是单调的（做完就是做完）。不并集 → 「孩子确实做了、云端却按
 *         未完成结算」＝ 这个 App 的核心承诺被打破；并集的代价只是极小概率把用户手动
 *         取消的勾恢复，明显轻于误罚。
 *       - minutes / doneAt 取较大值，note 本地为空时取云端。
 *   · 其它孩子级字段（farm / plans / comments / learner / subjectProfiles / checkinTypes /
 *     studyPlans / schedule / profile）一律保持本地 —— 取值空间非单调，通用深合并有害。
 *   · settledDates **刻意不并集**：它是「本副本已结算」的标记，并集会让 farmEngine 的
 *     结算守卫提前命中，本地那笔惩罚就永远不落地（mergeRemote 注释里已记录同类事故）。
 * @param {Object} cloudRoot 云端整份 _root
 * @returns {Boolean} 本地是否被改动（改动过则需要落盘 + 重推）
 */
/* ==========================================================================
 * F14：字段级时间戳 + 选择性 LWW 仲裁
 * --------------------------------------------------------------------------
 * 【解决的问题】reconcileWithCloud / mergeRemote 对「两端都有的孩子」除 homework
 *   单调量外一律本地优先（见上方 946-948 行边界注释），导致多设备同字段并发编辑
 *   会丢一次（如 A 机收菜改 farm、B 机改 profile，本地优先会把 B 的 profile 编辑丢弃）。
 *
 * 【方案：逐实体（顶层孩子级字段）时间戳 + LWW（用户已选 A）】
 *   不改动任何字段形状（保持 R4 契约），不引入 CRDT 寄存器；对一组白名单孩子级字段
 *   记录 last-modified 时间戳（u._ts[field]），云端↔本地合并时按时间戳做「较新者赢」，
 *   较旧的并发编辑不再被整片覆盖。
 *
 * 【机制（关键：避免「每次保存都打戳导致本地永远赢」）】
 *   · 写操作唯一漏斗是 save()：save 时对白名单字段与「上次保存快照」(_f14Shadow) 做 diff，
 *     仅本地真正改动的字段才打上 Date.now() 时间戳 —— _f14Shadow 存上次保存后的快照。
 *   · 合并（reconcileWithCloud / mergeRemote）对白名单字段：云端时间戳更新 → 采纳云端；
 *     否则保留本地；双方都无时间戳 → 维持原本地优先（老数据兼容）。
 *   · _f14Shadow 为内存态（随会话存活）：重启后首轮 save 会整体打戳（短暂本地优先一周期），
 *     下一轮起恢复正常 —— 属可接受的小边界，不引入持久化复杂度。
 *
 * 【粒度说明】以「顶层孩子级字段」为仲裁单元（farm / profile / learner / schedule /
 *   checkinTypes / comments / plans / studyPlans / subjectProfiles），非子字段；
 *   足以解决最常见的「多设备改了不同字段」并发丢失，子字段级并发（如 A 改 coins、B 改
 *   suns）仍按实体级 LWW 取其一 —— 属 F14 的已知边界，必要时再下沉到子字段。
 * ========================================================================== */
const F14_FIELDS = ['farm', 'profile', 'learner', 'schedule', 'checkinTypes', 'comments', 'plans', 'studyPlans', 'subjectProfiles'];
let _f14Shadow = {};   // { [userId]: { [field]: <serialized> } }，上次保存后的快照（内存态）

function _f14Ser(v) { try { return JSON.stringify(v); } catch (e) { return ' '; } }

/** save() 调用：对白名单字段做「与上次快照 diff」，仅本地真改动的字段打时间戳 */
function f14Stamp(root) {
  if (!root || !Array.isArray(root.users)) return;
  root.users.forEach(u => {
    if (!u || !u.id) return;
    if (!u._ts || typeof u._ts !== 'object') u._ts = {};
    const prev = _f14Shadow[u.id] || {};
    const now = Date.now();
    F14_FIELDS.forEach(f => {
      if (!(f in u)) return;
      const cur = _f14Ser(u[f]);
      if (cur !== (f in prev ? prev[f] : ' ')) u._ts[f] = now;   // 仅本地真改动的字段打戳
    });
    const snap = {};
    F14_FIELDS.forEach(f => { if (f in u) snap[f] = _f14Ser(u[f]); });
    _f14Shadow[u.id] = snap;
  });
}

/**
 * 单用户白名单字段 LWW 合并（就地改 lu；云端时间戳一并带回）。
 * @returns {Boolean} 是否发生了合并（用于 mergeRemote 的 changed 判定）
 */
function f14MergeUser(lu, cu) {
  if (!lu || !cu || typeof cu !== 'object') return false;
  if (!lu._ts || typeof lu._ts !== 'object') lu._ts = {};
  let changed = false;
  F14_FIELDS.forEach(f => {
    if (!(f in cu)) return;                       // 云端无该字段 → 不动本地
    if (!(f in lu)) {                             // 本地缺失 → 采纳云端（含其时间戳）
      lu[f] = JSON.parse(_f14Ser(cu[f]));
      lu._ts[f] = (cu._ts && typeof cu._ts[f] === 'number') ? cu._ts[f] : 0;
      changed = true;
      return;
    }
    const cTs = (cu._ts && typeof cu._ts[f] === 'number') ? cu._ts[f] : 0;
    const lTs = (lu._ts && typeof lu._ts[f] === 'number') ? lu._ts[f] : 0;
    if (cTs > lTs) {                              // 云端更新 → 采纳云端（含其时间戳）
      lu[f] = JSON.parse(_f14Ser(cu[f]));
      lu._ts[f] = cTs;
      changed = true;
    }
    // 否则保留本地（本地更新或双方无时间戳 → 维持本地优先，兼容老数据）
  });
  return changed;
}

function reconcileWithCloud(cloudRoot) {
  if (!cloudRoot || !Array.isArray(cloudRoot.users) || !cloudRoot.users.length) return false;
  const local = getRoot();
  if (!local || !Array.isArray(local.users)) return false;

  let changed = false;

  cloudRoot.users.forEach(cu => {
    if (!cu || !cu.id) return;
    const lu = local.users.find(x => x && x.id === cu.id);

    // ① 云端独有 / 云端真实孩子覆盖本地占位（id 撞 'guest'）→ 追加或原地替换
    if (!lu || lu.__placeholder) {
      const adopted = ensureUserFields(Object.assign({}, cu));
      delete adopted.__placeholder;                 // 占位切片永不进入真源（R5）
      if (lu && lu.__placeholder) {
        const idx = local.users.indexOf(lu);
        local.users[idx] = adopted;
      } else {
        local.users.push(adopted);
      }
      changed = true;
      return;
    }

    // ② 两端都有真实孩子 → homework 单调量并集 + F14 白名单字段 LWW 仲裁
    if (f14MergeUser(lu, cu)) changed = true;      // 顶层白名单字段：云端较新者赢
    const chw = cu.homework, lhw = lu.homework;
    if (!chw || typeof chw !== 'object') return;
    if (!lhw || typeof lhw !== 'object') { lu.homework = JSON.parse(JSON.stringify(chw)); changed = true; return; }

    Object.keys(chw).forEach(date => {
      const cDay = chw[date], lDay = lhw[date];
      if (!cDay || typeof cDay !== 'object') return;
      if (!lDay || typeof lDay !== 'object') {          // 本地没有这一天的记录 → 整日并入
        lhw[date] = JSON.parse(JSON.stringify(cDay));
        changed = true;
        return;
      }
      Object.keys(cDay).forEach(sub => {
        const c = cDay[sub], l = lDay[sub];
        if (!c || typeof c !== 'object') return;
        if (!l || typeof l !== 'object') { lDay[sub] = JSON.parse(JSON.stringify(c)); changed = true; return; }
        if (c.done && !l.done) { l.done = true; changed = true; }
        const cDoneAt = Number(c.doneAt) || 0, lDoneAt = Number(l.doneAt) || 0;
        if (cDoneAt > lDoneAt) { l.doneAt = cDoneAt; changed = true; }
        const cMin = Number(c.minutes) || 0, lMin = Number(l.minutes) || 0;
        if (cMin > lMin) { l.minutes = cMin; changed = true; }
        if (!l.note && c.note) { l.note = c.note; changed = true; }
      });
    });
  });

  // 云端独有孩子并入后，currentUserId 可能指向已不存在/仅占位的孩子 → 收敛到第一个真实孩子
  if (changed) {
    const curReal = local.users.find(u => u && u.id === local.currentUserId && !u.__placeholder);
    if (!curReal) {
      const firstReal = local.users.find(u => u && !u.__placeholder);
      local.currentUserId = firstReal ? firstReal.id : (local.users[0] && local.users[0].id);
    }
  }
  return changed;
}

/** 失败退避重试；退避用尽后停手，等下次 save / 启动 / 切前台再试 */
function scheduleRetry(msg) {
  const t = readSyncTag();
  t.dirty = true;
  if (!t.pendingSince) t.pendingSince = Date.now();
  t.attempts = (t.attempts || 0) + 1;
  t.lastError = String(msg || '').slice(0, 200);
  writeSyncTag(t);
  if (t.attempts > RETRY_DELAYS.length) return;
  clearTimeout(uploadTimer);
  uploadTimer = setTimeout(doUpload, RETRY_DELAYS[t.attempts - 1]);
}

/**
 * 立刻把本地改动推上云。用于：
 *   · app.onHide —— 堵住「2 秒防抖窗口内被杀进程 → 该次操作永不上云」
 *   · app.onShow / initAccount —— 补推上次失败积压的改动
 * @param {Boolean} force true = 无视脏标记强制推一次（切后台用）
 */
function flushSync(force) {
  if (!canSync()) return;
  if (!force && !isDirty()) return;
  clearTimeout(uploadTimer);
  doUpload();
}
/**
 * 上云 / 导出前的脱敏（S1 红线：API Key 只允许留在设备本地）
 *  · 现版本已无小程序端 AI 配置页，正常数据里不含 Key；
 *    这里保留兜底，是为了堵住两条残留泄漏路径：
 *      ① 老版本升级上来的 localStorage 里仍有 aiVision.key
 *      ② exportJSON 导出的备份文件会被家长分享出去
 *  · 服务端 syncData 入库前再删一次（纵深防御）。
 */
function sanitizeForCloud(root) {
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(root));
  } catch (e) { return root; }
  if (clone && typeof clone === 'object') {
    ['aiVision', 'visionCfg'].forEach(k => {
      if (clone[k] && typeof clone[k] === 'object') clone[k].key = '';
    });
  }
  return clone;
}

/** 下行：云 → 本地（换手机 / 重装后，按本账号 openid 恢复数据）
 *  @returns Promise<{ok:boolean, empty?:boolean, failed?:boolean}>
 *    ok    ：成功拉到数据并写入本地命名空间
 *    empty ：云端明确无数据（首次用户，允许本地兜底后正常上云）
 *    failed：网络 / 云异常，无法判断云端是否有数据 —— 调用方必须阻断
 *            「已绑定但本地空」状态去覆盖云端真实数据（见 initAccount 第 5 步）
 */
function cloudDownload() {
  return new Promise((resolve) => {
    // 无确定身份（未绑定微信）时，绝不向云端拉取 —— 否则云函数凭自身 openid 上下文
    // 会把该微信账号的数据静默拉回，等效于「首次启动自动登录」。本地模式只认本机。
    if (!cloudReady || !_openid) return resolve({ ok: false, empty: true });
    wx.cloud.callFunction({ name: 'syncData', data: { action: 'download' } })
      .then(res => {
        const result = (res && res.result) || {};
        const remote = result.data;
        // F10：下载即建立起 CAS 基线 —— 接下来第一次上传就是以这一版为基准
        if (typeof result.cloudUpdatedAt === 'number') setCloudBase(result.cloudUpdatedAt);
        if (remote && remote.users && remote.users.length) {
          remote.lastSyncAt = Date.now();
          _root = normalizeRoot(remote);
          try { wx.setStorageSync(storageKey(), _root); } catch (e) {}
          emit(get());
          resolve({ ok: true });
        } else resolve({ ok: false, empty: true });
      })
      .catch(() => resolve({ ok: false, failed: true }));
  });
}

/**
 * 拉取云端数据做「补缺式」合并（2026-09-18 重写，修 P0-4）
 *
 * 【为什么删掉旧的整片覆盖 + settledDates 并集】
 * 旧实现用 lastActiveDate 日期串比大小，云端更新时把整个孩子切片 Object.assign 覆盖掉，
 * 只保留 homework。两个致命后果：
 *   ① 本地尚未上云的改动（farm 金币/植物/仓库、plans、comments、learner、subjectProfiles、
 *      schedule、checkinTypes、studyPlans、profile.streak）被云端旧快照静默抹掉；
 *   ② 并集写回 settledDates 会命中 nightSettle 的「已结算」守卫（farmEngine.js:179），
 *      惩罚不再落到本地 farm，而下次 save() 又把本地 farm 推上云 →
 *      云端的惩罚被反向覆盖，惩罚凭空消失。
 * 更关键的是「云端更新」这个条件每天必然成立：云端 dailyReset 在 00:05 无条件把
 * lastActiveDate 写成当天，本地只在用户打开小程序时才推进，而 app.js 里
 * initAccount 先于 runDailyRollover 执行 —— 于是每天首次打开都会触发一次整片覆盖。
 *
 * 【现在的规则】
 * 只做一件事：云端有、本地没有的孩子 → 追加进来（换设备 / 多孩子场景的兜底）。
 * 已存在的孩子一律以本地为准 —— 本地是本机权威，上云统一由 save() → cloudUpload() 负责。
 * 漏结算的惩罚由 app.js 的 runDailyRollover 在本地按同一份 homework 记录重算一遍，
 * 结果同样只惩罚一次（settledDates 是「本副本已结算」的标记，不可跨副本混用）。
 *
 * @returns {Promise<Boolean>} 是否发生了合并
 */
function mergeRemote() {
  return new Promise((resolve) => {
    if (!cloudReady || !_openid) return resolve(false);
    wx.cloud.callFunction({ name: 'syncData', data: { action: 'download' } })
      .then(res => {
        const result = (res && res.result) || {};
        const remote = result.data;
        // F10：无论是否发生合并，都把这次读到的云端版本记为基线。
        // 合并过则本地会 markDirty → 下一次上传正是以「我刚读的这一版」为基准，天然不冲突。
        if (typeof result.cloudUpdatedAt === 'number') setCloudBase(result.cloudUpdatedAt);
        if (!remote || !Array.isArray(remote.users) || !remote.users.length) return resolve(false);
        const local = getRoot();

        let changed = false;
        remote.users.forEach(r => {
          if (!r || !r.id) return;
          const existing = local.users.find(x => x && x.id === r.id);
          if (existing && !existing.__placeholder) {
            // 本地已有真实同 id 孩子：F14 白名单字段按时间戳 LWW（云端较新者赢），其余保留本地；
            // 不再整片「保留本地、绝不覆盖」—— 那正是多设备同字段并发编辑丢一次的根因。
            if (f14MergeUser(existing, r)) changed = true;
            return;
          }
          const adopted = ensureUserFields(Object.assign({}, r));
          delete adopted.__placeholder;
          if (existing && existing.__placeholder) {
            // 本地占位切片与云端真实孩子 id 撞车（均为 'guest'）：用云端真实孩子原地替换占位，
            // 否则 users 里会残留两条 id='guest'，get() 仍优先命中占位 → 孩子「看起来没显示」。
            const idx = local.users.indexOf(existing);
            local.users[idx] = adopted;
          } else {
            local.users.push(adopted);                       // 云端独有孩子 → 追加
          }
          changed = true;
        });

        if (changed) {
          // 当前指向的孩子若只是占位的「体验切片」（本地本就空、云端补回真实孩子时常见），
          // 必须改指到第一个真实孩子，否则 get() 仍会取到占位切片 → 孩子「看起来没显示」。
          const curReal = local.users.find(u => u && u.id === local.currentUserId && !u.__placeholder);
          if (!curReal) {
            const firstReal = local.users.find(u => u && !u.__placeholder);
            local.currentUserId = firstReal ? firstReal.id : (local.users[0] && local.users[0].id);
          }
          try { wx.setStorageSync(storageKey(), local); } catch (e) {}
          markDirty();                                      // 新并入的孩子需要上云留档
          emit(get());
        }
        resolve(changed);
      })
      .catch(() => resolve(false));
  });
}

/**
 * 启动时的账号初始化（异步）：
 *   1) 读缓存 openid（无云时也能瞬时判断账号）
 *   2) 云可用则向 syncData(whoami) 确认真正的 openid（防同设备多微信串号）
 *   3) 清空内存根，强制从本账号命名空间重新加载
 *   4) 首次把旧 base key 数据搬进当前账号命名空间（仅一次）
 *   5) 加载本账号数据：本地有则用本地；本地空且云可用则下载；都没有则占位切片
 *   6) 缓存 openid；补推积压的未上云改动
 *
 * 【身份解耦·2026-09-18】拿不到 openid（whoami 失败且无缓存）**不再等于「游客模式」**，
 * 只表示「暂不能上云」：本地落盘照常走兜底 key，等 openid 恢复后由第 4 步迁移进
 * 账号命名空间。云端下载失败时只置 _cloudBlocked 阻断上云（保护云端真数据），
 * 同样不阻断本地保存。两种降级都会置 _accountDegraded，由 app.js 弹提示。
 */
async function initAccount() {
  _cloudBlocked = false;
  _accountDegraded = false;

  // 1) 读缓存
  try { _openid = wx.getStorageSync(OPENID_KEY) || ''; } catch (e) {}

  // 2) 仅当用户此前主动绑定过（已缓存 openid）才向服务端确认真正的 openid（防同设备多微信串号）。
  //    ⚠️ 首次进入且从未绑定：默认**不自动登录微信**，保持本地模式，
  //       直到用户在「我的 → 去绑定」手动触发（见 bindWechat）。2026-09-22 登录策略调整。
  if (cloudReady && wx.cloud && wx.cloud.callFunction && _openid) {
    try {
      const res = await wx.cloud.callFunction({ name: 'syncData', data: { action: 'whoami' } });
      const oid = res && res.result && res.result.openid;
      if (oid) _openid = oid;
      else _accountDegraded = true;
    } catch (e) {
      _accountDegraded = true;
      console.warn('[store] 获取 openid 失败：本地照常保存，暂不上云', e);
    }
  }
  // ⚠️ 不再因「_openid 为空」置 _accountDegraded：2026-09-22 起首启默认本地模式，
  // 未绑定微信是预期状态（非降级/非网络异常）。真实的身份/网络失败已在上方 whoami 的
  // catch / 空 oid 分支置位，此处再置会把「本地模式」误报成「同步异常」。
  // 3) 切换账号：清空内存根，强制从本账号命名空间重新加载
  _root = null;

  // 4) 命名空间归并（修复「数据在某命名空间、当前读不到」导致的「误判未添加孩子」）
  //    · 已绑定微信（_openid 非空）：当前命名空间空 → 优先用裸 BASE_KEY（whoami 失败期落地），
  //      其次用「其它 openid 命名空间里用户最多的那份」（同机换号 / 开发者工具不同身份兜底）。
  //    · 本地模式（_openid 空）：裸 BASE_KEY 空 → 把任意 openid 命名空间里的真实孩子
  //      合并搬回 BASE_KEY（2026-09-22 登录策略改首启本地模式后，旧版自动登录写下的
  //      命名空间数据读不到，必须搬回兜底 key，否则老用户被误判「未添加孩子」）。
  try {
    const KEY_PREFIX = `${BASE_KEY}_`;
    const nsKeys = (wx.getStorageInfoSync().keys || []).filter(k => k.indexOf(KEY_PREFIX) === 0);
    const readKey = (k) => { try { return wx.getStorageSync(k); } catch (e) { return null; } };
    const realCount = (r) => (r && Array.isArray(r.users)) ? r.users.filter(u => u && !u.__placeholder).length : 0;

    if (!_openid) {
      // 本地模式：BASE_KEY 为空才搬回（已有数据不动，避免覆盖本地真实数据）
      const base = readKey(BASE_KEY);
      if (realCount(base) === 0 && nsKeys.length) {
        const merged = { version: 2, users: [], currentUserId: '' };
        let curOk = false;
        nsKeys.forEach(k => {
          const r = readKey(k);
          if (!r || !Array.isArray(r.users)) return;
          r.users.forEach(u => {
            if (!u || u.__placeholder) return;
            if (!merged.users.find(x => x.id === u.id)) merged.users.push(u);
          });
          if (r.currentUserId && merged.users.find(x => x.id === r.currentUserId) && !curOk) {
            merged.currentUserId = r.currentUserId; curOk = true;
          }
        });
        if (!merged.currentUserId && merged.users[0]) merged.currentUserId = merged.users[0].id;
        if (merged.users.length) {
          wx.setStorageSync(BASE_KEY, merged);
          nsKeys.forEach(k => { try { wx.removeStorageSync(k); } catch (e) {} });
          // 脏标记也搬回兜底 key（保证后续上云不丢积压改动）
          const legacyTag = readKey(SYNCTAG_KEY);
          if (legacyTag && legacyTag.dirty) {
            if (!readSyncTag().dirty) writeSyncTag(legacyTag);
            try { wx.removeStorageSync(SYNCTAG_KEY); } catch (e) {}
          }
        }
      }
    } else {
      // 已绑定：当前命名空间空 → 从裸 BASE_KEY / 其它命名空间补数据（不删源，避免误删其它身份）
      const cur = readKey(storageKey());
      if (realCount(cur) === 0) {
        let src = null;
        const base = readKey(BASE_KEY);
        if (realCount(base) > 0) src = base;
        else {
          let best = 0;
          nsKeys.forEach(k => {
            if (k === storageKey()) return;
            const n = realCount(readKey(k));
            if (n > best) { best = n; src = readKey(k); }
          });
        }
        if (src) {
          wx.setStorageSync(storageKey(), src);
          try { wx.removeStorageSync(BASE_KEY); } catch (e) {}
        }
      }
    }
  } catch (e) { console.warn('[store] 命名空间归并异常', e); }

  // 5) 加载本账号数据
  let root = null;
  try { root = wx.getStorageSync(storageKey()); } catch (e) {}
  if (!root || !root.users || !root.users.length) {
    // 仅在有确定身份时才尝试从云端恢复（首次本地模式不拉取，避免静默登录）
    if (cloudReady && _openid) {
      const dl = await cloudDownload();   // { ok, empty, failed }
      if (dl.failed) {
        // 云端「可能」有真实数据但没拉下来 → 只阻断「上云」避免本地空态覆盖云端，
        // 本地保存照常（旧实现直接清空 _openid 退化成「不落盘」，用户操作全丢）
        _cloudBlocked = true;
        _accountDegraded = true;
      }
      // dl.ok 已写入 _root / 命名空间；dl.empty 走下面兜底占位切片
    }
  } else if (cloudReady && _openid) {
    await mergeRemote();       // 本地已有数据：只补云端独有孩子，绝不覆盖本地
  }

  // 6) 确保 _root 就绪 + 缓存 openid
  const finalRoot = getRoot();
  if (_openid) {
    try { wx.setStorageSync(storageKey(), finalRoot); } catch (e) {}
    try { wx.setStorageSync(OPENID_KEY, _openid); } catch (e) {}
  }

  // 7) 补推上次失败 / 被杀进程积压的改动
  if (canSync()) flushSync();

  try {
    const app = (typeof getApp === 'function') ? getApp() : null;
    if (app && app.globalData) {
      app.globalData.cloudRestoreFailed = _accountDegraded;
      app.globalData.syncDegraded = _accountDegraded;
    }
  } catch (e2) {}

  return _openid;
}

/**
 * 运行时「绑定 / 重新绑定微信」（供「我的」页点击触发）
 *  · 已绑定且 openid 未变：返回 { ok:true, changed:false }
 *  · 未绑定 / 换号：调用 syncData(whoami) 拿 openid，切换本地命名空间；
 *    若新命名空间为空，而当前（base key 或旧命名空间）已有数据，则把数据迁移过去，避免丢失。
 *  · 无云环境：返回 { ok:false, reason:'cloud' }
 */
async function bindWechat() {
  if (!cloudReady || !wx.cloud || !wx.cloud.callFunction) {
    return { ok: false, reason: 'cloud' };
  }
  let res = null, callErr = null;
  try {
    res = await wx.cloud.callFunction({ name: 'syncData', data: { action: 'whoami' } });
  } catch (e) {
    callErr = e;
    console.warn('[store] whoami 调用失败', e);
  }
  if (callErr) {
    // 云函数调用本身异常：多半是未部署到该环境 / 小程序与云不在同一账号 / 超时
    return { ok: false, reason: 'callfail', err: (callErr && callErr.errMsg) || String(callErr) };
  }
  const oid = res && res.result && res.result.openid;
  if (!oid) {
    // 调用成功但没返回 openid：云端代码不含 whoami 分支（需重新上传部署）
    return { ok: false, reason: 'openid', result: res && res.result };
  }

  // 云函数可达且身份已确认 → 解除降级保护（此前 whoami / 下载失败留下的状态）
  _cloudBlocked = false;
  _accountDegraded = false;

  if (oid === _openid) return { ok: true, changed: false };

  const current = getRoot();                  // 当前内存根（base key 或旧命名空间数据）
  let ns = null;
  try { ns = wx.getStorageSync(`${BASE_KEY}_${oid}`); } catch (e) {}
  if ((!ns || !ns.users || !ns.users.length) && current && current.users && current.users.length) {
    // 首次绑定 / 换号且新号无数据：把现有数据搬进新命名空间，防止丢失
    _root = current;
    _openid = oid;
    try { wx.setStorageSync(storageKey(), _root); } catch (e) {}
    try { wx.removeStorageSync(BASE_KEY); } catch (e2) {}
  } else {
    // 新号已有数据：直接切换命名空间并重新加载
    _openid = oid;
    _root = null;
    getRoot();
  }

  // ⚠️ 重新绑定后补齐云端孩子（2026-09-23 修：「退出→重绑」孩子不显示的根因兜底）
  //  · 本地迁移是「本地→命名空间」单向搬家，不会去云端把该 openid 已同步的孩子拉回来。
  //    若本地本就缺这份数据（如重装/清缓存后只剩云端档案），只做本地搬家会得到空/占位切片，
  //    孩子看起来「没了」。这里补一次合并远程：只并入「云端有、本地无」的孩子，绝不覆盖本地。
  //  · 离线（cloudReady=false）时跳过，避免无谓云调用；本地数据照常保留。
  if (cloudReady && _openid) {
    try { await mergeRemote(); } catch (e) { console.warn('[store] 重绑后合并云端孩子失败', e); }
  }

  try { wx.setStorageSync(OPENID_KEY, oid); } catch (e) {}
  emit(get());
  return { ok: true, changed: true };
}

/**
 * 退出微信登录（2026-09-22 新增；2026-09-22 修订：退出仅解绑微信、保留本地数据）
 *  · 解除与微信账号的绑定，回到「本地模式」：不再上云、不再按 openid 命名空间隔离。
 *  · **保留全部本地数据**（孩子 / 打卡 / 农场 / 计划），仅把当前数据迁回 base key，
 *    并把微信身份资料（wxProfile + 遗留 WXPROFILE_KEY）清空 —— 退出后「我的」页不再
 *    显示微信昵称/头像等登录信息，但本地孩子数据照常保留、本地模式可继续用。
 *  · 之后用户在「我的 → 去绑定」手动触发，才会再次调用 whoami 绑定并上云。
 *  · 与 bindWechat 对称：bind 走 base→openid 命名空间迁移，logout 走反向迁移（保留 users）。
 */
function logout() {
  const root = getRoot();
  // 1) 当前数据迁回本地 base key（保留孩子等本地数据，不清 users）
  //    仅清掉微信身份资料：退出即解除微信关联，避免「我的」页残留旧昵称/头像
  if (root && root.wxProfile) root.wxProfile = { nickname: '', avatarUrl: '' };
  try { wx.setStorageSync(BASE_KEY, root); } catch (e) {}
  // 1b) 清掉遗留的旧微信资料 key（getWxProfile 会回退读它，不删则退出后仍显示旧昵称/头像）
  try { wx.removeStorageSync(WXPROFILE_KEY); } catch (e) {}

  // 2) 清理 openid 命名空间、缓存与同步标记
  //    ⚠️ 以下三行调用时 storageKey()/syncTagKey() 仍指向 openid 命名空间（_openid 尚未清空）
  const nsKey = storageKey();
  try { wx.removeStorageSync(nsKey); } catch (e) {}
  try { wx.removeStorageSync(OPENID_KEY); } catch (e) {}
  try { wx.removeStorageSync(syncTagKey()); } catch (e) {}

  // 3) 重置内存态为本地模式
  _openid = '';
  _cloudBlocked = false;
  _accountDegraded = false;
  _root = null;
  getRoot();                          // 从 BASE_KEY 重新加载，内存态与本地一致

  // 4) 同步 app 全局状态（解除降级提示）
  try {
    const app = (typeof getApp === 'function') ? getApp() : null;
    if (app && app.globalData) {
      app.globalData.cloudRestoreFailed = false;
      app.globalData.syncDegraded = false;
    }
  } catch (e2) {}

  emit(get());
  return true;
}

/* --------------------------- 导出 / 导入备份 --------------------------- */
/** 导出整份数据（含所有孩子）到手机文件（可分享给家长微信保存） */
function exportJSON() {
  const clone = sanitizeForCloud(getRoot());
  const fs = wx.getFileSystemManager();
  const path = `${wx.env.USER_DATA_PATH}/农场成长记录备份_${util.today()}.json`;
  fs.writeFileSync(path, JSON.stringify(clone, null, 2), 'utf8');
  return path;
}

/** 从手机选择 JSON 文件恢复（整份覆盖，含所有孩子） */
function importJSON() {
  return new Promise((resolve, reject) => {
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['json'],
      success(res) {
        try {
          const fs = wx.getFileSystemManager();
          const txt = fs.readFileSync(res.tempFiles[0].path, 'utf8');
          const obj = JSON.parse(txt);
          if (!obj || !obj.users || !obj.users.length) return reject(new Error('文件格式不对'));
          _root = normalizeRoot(obj);
          save(_root);
          resolve(_root);
        } catch (e) { reject(e); }
      },
      fail: reject
    });
  });
}

module.exports = {
  STORAGE_KEY, BASE_KEY, OPENID_KEY, OLD_KEY,
  get, getRoot, getById, setCurrentUser, addUser, updateUser, removeUser,
  getTypeList, getType,
  getCoop, getActiveCoop, createCoop, contributeCoop,
  save, reset,
  on, off, emit,
  makePlant, defaultData,
  setCloudReady, cloudUpload, cloudDownload, initAccount, bindWechat, logout,
  flushSync, isDirty, getSyncState, isAccountDegraded,
  reconcileWithCloud, getCloudBase,
  getOpenid, getBindInfo, getWxProfile, setWxProfile, isOnboarded, isGuest,
  getComments, addComment,
  getLearner, saveLearner, getSubjectProfile, saveSubjectProfile,
  getPaceConfig, getPaceSnapshot, spendPace, markPaceSession, pausePaceSession, resumePaceSession, settlePaceSession, checkPaceCap,
  getScenarioBanner, getScenario, advanceScenario,
  resolveGrade, parseGrade,
  exportJSON, importJSON
};
