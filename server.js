// 知乎过来人 — 纠结的时候，问问走过这条路的人
// 零依赖 Node 服务：静态页面 + /api/analyze（知乎搜索 + 知乎直答）
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const API_BASE = process.env.ZHIHU_API_BASE || 'https://developer.zhihu.com';

// ---------- 配置 ----------
function loadSecret() {
  if (process.env.ZHIHU_ACCESS_SECRET) return process.env.ZHIHU_ACCESS_SECRET.trim();
  for (const f of ['zhihu-secret.local', '.zhihu-secret']) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) {
      const s = fs.readFileSync(p, 'utf8').trim();
      if (s) return s;
    }
  }
  // macOS：从钥匙串读取（服务名 zhihu-access-secret，由 AI共用工具/双击设置知乎密钥.command 写入）
  if (process.platform === 'darwin') {
    try {
      const s = require('child_process').execFileSync('security', ['find-generic-password', '-s', 'zhihu-access-secret', '-w'], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (s) return s;
    } catch (_) { /* 钥匙串里没有 */ }
  }
  return '';
}
// 密钥文件可在服务运行中放入，无需重启（每 5 秒最多重读一次）
let SECRET = loadSecret();
let secretCheckedAt = Date.now();
function currentSecret() {
  if (Date.now() - secretCheckedAt > 5000) { SECRET = loadSecret(); secretCheckedAt = Date.now(); }
  return SECRET;
}
const isMock = () => !currentSecret() || process.env.MOCK === '1';
const PLAN_MODEL = process.env.PLAN_MODEL || 'zhida-fast-1p5';
const USE_ZHIDA_PLAN = process.env.USE_ZHIDA_PLAN === '1'; // 直答额度紧张时默认用规则拆选项
const SYNTH_MODEL = process.env.SYNTH_MODEL || 'zhida-thinking-1p5';
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR) || 20;

// ---------- 知乎开放平台调用 ----------
function zhHeaders() {
  return {
    Authorization: `Bearer ${currentSecret()}`,
    'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
    'Content-Type': 'application/json',
  };
}

// 开放平台对并发很敏感（并发调用会返回 30001），所以搜索一律串行、两次之间至少隔 SEARCH_GAP_MS
const SEARCH_GAP_MS = Number(process.env.SEARCH_GAP_MS) || 1500;
let searchChain = Promise.resolve();
let lastSearchAt = 0;
function zhihuSearch(query, count = 10) {
  const run = async () => {
    const wait = lastSearchAt + SEARCH_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try { return await zhihuSearchOnce(query, count); } finally { lastSearchAt = Date.now(); }
  };
  const p = searchChain.then(run, run);
  searchChain = p.catch(() => {});
  return p;
}
// 遇到 30001 时先查额度：还有余量说明只是频率限制，等几秒重试一次；没有余量就直接报错，不浪费
async function zhihuSearchWithRetry(query, count = 10) {
  try { return await zhihuSearch(query, count); } catch (e) {
    if (e.code !== 30001) throw e;
    quotaCache.at = 0;
    const left = await remainingQuota();
    if (!left || !(left.zhihu_search > 0)) throw e;
    await new Promise((r) => setTimeout(r, 4000));
    return zhihuSearch(query, count);
  }
}

async function zhihuSearchOnce(query, count = 10) {
  const url = new URL('/api/v1/content/zhihu_search', API_BASE);
  url.searchParams.set('Query', query);
  url.searchParams.set('Count', String(count));
  const res = await fetch(url, { headers: zhHeaders(), signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => ({}));
  if (body.Code !== 0) throw apiError('知乎搜索', body.Code ?? res.status, body.Message);
  return (body.Data && body.Data.Items) || [];
}

function apiError(name, code, msg) {
  const map = {
    20001: '知乎开放平台鉴权失败（Access Secret 无效或已过期）',
    30001: '知乎接口今天的额度用完了，或请求太频繁，请稍后再试',
    30002: '知乎接口额度已用完，请明天再来',
    30003: '请求被知乎风控拒绝，请稍后再试',
  };
  const e = new Error(map[code] || `${name}暂时不可用（${code}）${msg ? '：' + msg : ''}`);
  e.code = code;
  return e;
}

async function hotList(limit = 30) {
  const url = new URL('/api/v1/content/hot_list', API_BASE);
  url.searchParams.set('Limit', String(limit));
  const res = await fetch(url, { headers: zhHeaders(), signal: AbortSignal.timeout(15000) });
  const body = await res.json().catch(() => ({}));
  if (body.Code !== 0) throw apiError('知乎热榜', body.Code ?? res.status, body.Message);
  return (body.Data && body.Data.Items) || [];
}

async function zhida(model, prompt, timeoutMs = 120000) {
  const res = await fetch(new URL('/v1/chat/completions', API_BASE), {
    method: 'POST',
    headers: zhHeaders(),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: false }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (body.error) {
    const c = body.error.code || '';
    if (/quota|limit|rate/i.test(c + body.error.message)) throw apiError('知乎直答', 30001);
    throw new Error(`知乎直答暂时不可用：${body.error.message || c}`);
  }
  const content = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  if (!content) throw new Error(`直答无返回内容(${res.status})`);
  return content;
}

async function quota() {
  const url = new URL('/api/v1/quota', API_BASE);
  const res = await fetch(url, { headers: zhHeaders(), signal: AbortSignal.timeout(10000) });
  return res.json();
}

// ---------- 调试日志：保存大模型原始返回（logs/ 已被 .gitignore 忽略），便于排查又不浪费额度 ----------
function saveRaw(tag, text) {
  try {
    const dir = path.join(ROOT, 'logs'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}.txt`), String(text || ''));
  } catch (_) { /* ignore */ }
}

// ---------- 归纳用的大模型：优先 Gemini（额度宽裕），没有就用知乎直答 ----------
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
function loadGeminiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  if (process.platform === 'darwin') {
    try {
      return require('child_process').execFileSync('security', ['find-generic-password', '-s', 'gemini-api-key', '-w'], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch (_) { /* none */ }
  }
  const f = path.join(ROOT, 'gemini-key.local');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '';
}
let GEMINI_KEY = loadGeminiKey();
// 依次尝试的 Gemini 模型：主模型繁忙或超时就换下一个（GEMINI_MODEL 可覆盖第一个）
const GEMINI_CHAIN = [...new Set([GEMINI_MODEL, ...(process.env.GEMINI_FALLBACKS || 'gemini-flash-lite-latest,gemini-3.5-flash').split(',').map((x) => x.trim()).filter(Boolean)])];
async function gemini(prompt, model, timeoutMs = 60000) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4, thinkingConfig: { thinkingLevel: 'low' } } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await res.json().catch(() => ({}));
  if (j.error) throw new Error(`Gemini 暂时不可用：${j.error.message || j.error.status}`);
  const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw new Error('Gemini 没有返回内容');
  return text;
}
async function synthLLM(prompt) {
  if (GEMINI_KEY) {
    for (const model of GEMINI_CHAIN) {
      try { const t = await gemini(prompt, model); saveRaw('gemini', t); return { text: t, engine: 'gemini:' + model }; }
      catch (e) { console.warn('[synth]', model, e.message); }
    }
  }
  const t = await zhida(SYNTH_MODEL, prompt, 150000); saveRaw('zhida', t); return { text: t, engine: 'zhida' };
}

// 搜索结果缓存（内存 + logs/materials/，logs 已被 .gitignore 忽略）：归纳失败后重试不再重复消耗搜索额度
const MATERIALS_TTL = 24 * 3600 * 1000;
const materialsMem = new Map();
function materialsFile(key) { return path.join(ROOT, 'logs', 'materials', crypto.createHash('md5').update(key).digest('hex').slice(0, 12) + '.json'); }
function getMaterials(key) {
  const m = materialsMem.get(key);
  if (m && Date.now() - m.at < MATERIALS_TTL) return m;
  try { const d = JSON.parse(fs.readFileSync(materialsFile(key), 'utf8')); if (Date.now() - d.at < MATERIALS_TTL) { materialsMem.set(key, d); return d; } } catch (_) { /* none */ }
  return null;
}
function putMaterials(key, d) {
  materialsMem.set(key, d);
  try { const f = materialsFile(key); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); } catch (_) { /* ignore */ }
}

// ---------- 工具 ----------
function extractJSON(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a !== -1 && b > a) candidates.push(text.slice(a, b + 1));
  for (const c of candidates) {
    try { return JSON.parse(c); } catch (_) { /* try next */ }
    try { return JSON.parse(c.replace(/,\s*([}\]])/g, '$1')); } catch (_) { /* next */ }
  }
  return null;
}

const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

function heuristicPlan(question) {
  const q = question.replace(/[？?。！!]/g, ' ').replace(/\s+/g, ' ').trim();
  let parts = q.split(/还是|vs\.?|VS|或者|\bor\b|\/|，/).map((s) => s.trim()).filter(Boolean);
  let queries;
  if (parts.length >= 2) {
    // “毕业去大厂还是考公”：去掉第一个选项前的公共前缀（如“毕业”“我该”）
    parts[0] = parts[0].replace(/^(我|毕业后?|现在|到底|该|应该|要|是)+/, '').trim() || parts[0];
    // “出国读研去英国还是香港”：给过短的后一个选项补上共同的前半句
    for (let i = 1; i < parts.length; i++) {
      const k = parts[0].lastIndexOf('去');
      if (parts[i].length <= 4 && k > 0 && !parts[i].includes('去')) parts[i] = parts[0].slice(0, k + 1) + parts[i];
    }
    parts = parts.slice(0, 3);
    queries = parts.map((p) => `${p} 后悔吗`);
  } else {
    const m = q.match(/^(?:我)?(?:该不该|要不要|是否应该|应不应该|值不值得|是否|该)(.+?)(?:呢|吗)?$/);
    const core = (m ? m[1] : q).replace(/(还来得及吗|来得及吗|值得吗|好吗|吗)$/, '').trim();
    parts = [core, '维持现状'];
    queries = [`${core} 后悔吗`, `没有${core.replace(/^(去|继续)/, '')} 后悔吗`];
  }
  return { topic: clip(q, 30), options: parts.map((p, i) => ({ name: clip(p, 16), queries: [queries[i]] })) };
}

// 额度保护：开始分析前先查当日额度（查询本身不耗额度），不够就提前告诉用户
let quotaCache = { at: 0, data: null };
async function remainingQuota() {
  if (Date.now() - quotaCache.at < 60 * 1000 && quotaCache.data) return quotaCache.data;
  try {
    const j = await quota();
    if (j.Code === 0) {
      const m = Object.fromEntries((j.Data || []).map((d) => [d.APIID, d.RemainingQuota]));
      quotaCache = { at: Date.now(), data: m };
      return m;
    }
  } catch (_) { /* 查不到就不拦 */ }
  return null;
}

// ---------- 核心流程 ----------
const PLAN_PROMPT = (q) => `你是一个搜索规划助手。用户正在纠结一个选择：「${q}」
请把它拆成 2~3 个互斥的选项，并为每个选项写 2 个适合在知乎站内搜索“过来人亲身经历”的搜索词（每个不超过 12 个字，偏向“XX 后悔吗”“XX 是什么体验”“XX 几年后”这类能搜到亲历回答的说法）。
如果用户只给了一个选项（如“要不要辞职”），就拆成“做”和“不做”两个选项。
只输出 JSON，不要任何解释，格式：
{"topic":"10字以内概括","options":[{"name":"选项名(8字以内)","queries":["搜索词1","搜索词2"]}]}`;

function buildSynthPrompt(question, options, materials) {
  const lines = materials.map((m) =>
    `[${m.id}] (相关选项:${m.option}｜${m.votes}赞) 标题:${m.title}\n摘要:${m.text}${m.comments.length ? `\n热评:${m.comments.join(' / ')}` : ''}`
  ).join('\n\n');
  return `你是“过来人”分析师。用户正在纠结：「${question}」，选项为：${options.map((o) => o.name).join('、')}。
下面是从知乎搜到的真实回答摘要，每条有编号。请只依据这些材料，归纳“真正走过这条路的人”的经验。
要求：
1. 每一条结论都必须标注来源编号 src（来自下面的编号），没有材料支撑的不要写，不要编造。
2. 不替用户做决定，而是讲清楚“取决于什么”。语气像一位靠谱的学长学姐，具体、直接、不说空话。
3. quote 字段必须是材料原文里的短句摘录（不超过 40 字），不要改写。
4. 只输出 JSON，不要任何解释或 Markdown。

材料：
${lines}

输出格式：
{
 "verdict": "一句话结论，30字以内，点出最关键的取决因素",
 "options": [
   {"name": "选项名（与上面一致）",
    "good": [{"point": "过来人说的好处，25字以内", "src": [1]}],
    "regret": [{"point": "过来人后悔/踩坑的点，25字以内", "src": [2]}],
    "fits": "什么样的人更适合这个选项，30字以内"}
 ],
 "factors": [{"factor": "决定性因素，10字以内", "explain": "为什么关键，40字以内", "src": [3]}],
 "voices": [{"quote": "原文短句", "src": 4}],
 "ask_yourself": ["做决定前该问自己的问题，3条"],
 "timeline": [{"src": 1, "option": "该材料对应的选项名", "years": "作者做出这个选择后已经过了几年（数字，可为小数；材料里看不出就填 null）", "feeling": "作者现在对这个选择的感受：2=很满意 1=比较满意 0=说不清 -1=有些后悔 -2=很后悔"}],
 "blind_spot": "很多人忽略但材料里有人提到的点，40字以内"
}
每个选项 good 和 regret 各 2~3 条，factors 2~4 条，voices 3~5 条；timeline 对每条材料都给一项（看不出年数的 years 填 null）。`;
}

function sanitizeResult(raw, materials, options) {
  const ids = new Set(materials.map((m) => m.id));
  const srcList = (s) => (Array.isArray(s) ? s : [s]).map(Number).filter((n) => ids.has(n)).slice(0, 4);
  const pts = (arr) => (Array.isArray(arr) ? arr : [])
    .map((x) => ({ point: stripTags(x && x.point), src: srcList(x && x.src) }))
    .filter((x) => x.point && x.src.length).slice(0, 4);
  const out = {
    verdict: stripTags(raw.verdict) || '',
    options: (Array.isArray(raw.options) ? raw.options : []).slice(0, 3).map((o, i) => ({
      name: stripTags(o && o.name) || (options[i] && options[i].name) || `选项${i + 1}`,
      good: pts(o && o.good),
      regret: pts(o && o.regret),
      fits: stripTags(o && o.fits),
    })),
    factors: (Array.isArray(raw.factors) ? raw.factors : [])
      .map((f) => ({ factor: stripTags(f && f.factor), explain: stripTags(f && f.explain), src: srcList(f && f.src) }))
      .filter((f) => f.factor && f.src.length).slice(0, 4),
    voices: (Array.isArray(raw.voices) ? raw.voices : [])
      .map((v) => ({ quote: clip(stripTags(v && v.quote), 60), src: srcList(v && v.src)[0] }))
      .filter((v) => v.quote && v.src).slice(0, 5),
    ask_yourself: (Array.isArray(raw.ask_yourself) ? raw.ask_yourself : []).map(stripTags).filter(Boolean).slice(0, 4),
    blind_spot: stripTags(raw.blind_spot),
    timeline: (Array.isArray(raw.timeline) ? raw.timeline : []).map((t) => ({
      src: Number(t && t.src), option: stripTags(t && t.option),
      years: t && t.years !== null && t.years !== '' && !isNaN(Number(t.years)) ? Math.max(0, Math.min(40, Number(t.years))) : null,
      feeling: Math.max(-2, Math.min(2, Math.round(Number(t && t.feeling)) || 0)),
    })).filter((t) => ids.has(t.src)),
  };
  return out;
}

function pickMaterials(itemsByOption, maxPerOption = 8) {
  const seen = new Set();
  const materials = [];
  let id = 1;
  for (const { option, items } of itemsByOption) {
    const ranked = items
      .filter((it) => it && it.Url && it.ContentText)
      .sort((a, b) => (b.VoteUpCount || 0) - (a.VoteUpCount || 0));
    let n = 0;
    for (const it of ranked) {
      const key = it.ContentID || it.Url;
      if (seen.has(key)) continue;
      seen.add(key);
      materials.push({
        id: id++,
        option,
        title: clip(stripTags(it.Title).replace(/\s*-\s*知乎$/, ''), 60),
        text: clip(stripTags(it.ContentText), 360),
        url: it.Url,
        votes: it.VoteUpCount || 0,
        comments_count: it.CommentCount || 0,
        author: stripTags(it.AuthorName) || '知乎用户',
        type: it.ContentType,
        comments: (it.CommentInfoList || []).map((c) => clip(stripTags(c.Content), 50)).filter(Boolean).slice(0, 2),
      });
      if (++n >= maxPerOption) break;
    }
  }
  return materials;
}

async function analyze(question, emit) {
  const mkey = normKey(question);
  const saved = getMaterials(mkey);
  const left = saved ? null : await remainingQuota();
  if (left && ((left.zhihu_search ?? 99) < 2 || (!GEMINI_KEY && (left.zhida_openai ?? 99) < 1))) {
    const e = new Error('今天的知乎开放平台免费额度用完了（每天北京时间 0 点重置）。先看看上面的示例吧，明天再来问～');
    e.code = 'QUOTA'; throw e;
  }
  // 1. 规划
  emit({ stage: 'plan', message: '正在理解你的纠结…' });
  let plan = saved ? saved.plan : null;
  if (!saved && USE_ZHIDA_PLAN) {
    try { plan = extractJSON(await zhida(PLAN_MODEL, PLAN_PROMPT(question), 45000)); } catch (e) { console.warn('[plan]', e.message); }
  }
  if (!plan || !Array.isArray(plan.options) || plan.options.length < 1) plan = heuristicPlan(question);
  const options = plan.options.slice(0, 3).map((o) => ({
    name: clip(stripTags(o.name), 16),
    queries: (Array.isArray(o.queries) ? o.queries : []).map(stripTags).filter(Boolean).slice(0, USE_ZHIDA_PLAN ? 2 : 1),
  })).filter((o) => o.name);
  for (const o of options) if (!o.queries.length) o.queries = [`${o.name} 后悔吗`];
  emit({ stage: 'plan_done', options: options.map((o) => o.name), queries: options.flatMap((o) => o.queries) });

  // 2. 搜索过来人
  emit({ stage: 'search', message: '正在知乎上寻找走过这条路的人…' });
  const itemsByOption = saved ? saved.itemsByOption : await Promise.all(options.map(async (o) => {
    const results = await Promise.allSettled(o.queries.map((q) => zhihuSearchWithRetry(q, 10)));
    const items = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    const errs = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    errs.forEach((e) => console.warn('[search]', e.message));
    if (!items.length && errs.length && errs.every((e) => e.code)) throw errs[0];
    return { option: o.name, items };
  }));
  if (!saved && itemsByOption.some((x) => x.items.length)) putMaterials(mkey, { at: Date.now(), plan, itemsByOption });
  const materials = pickMaterials(itemsByOption);
  if (materials.length < 3) {
    const failed = itemsByOption.length === 0;
    throw new Error(failed ? '知乎搜索暂时不可用，请稍后再试' : '知乎上相关的亲历回答太少了，换个更具体的说法试试？');
  }
  emit({
    stage: 'search_done', count: materials.length, votes: materials.reduce((s, m) => s + m.votes, 0),
    preview: [...materials].sort((a, b) => b.votes - a.votes).slice(0, 6).map((m) => ({ title: m.title, votes: m.votes, author: m.author, option: m.option })),
  });

  // 3. 归纳
  quotaCache.at = 0;
  emit({ stage: 'synth', message: `读完 ${materials.length} 位过来人的回答，正在整理…` });
  let raw = null;
  let engine = '';
  try {
    const out = await synthLLM(buildSynthPrompt(question, options, materials));
    engine = out.engine;
    raw = extractJSON(out.text);
    if (!raw || !Array.isArray(raw.options)) { console.warn('[synth] 返回不是预期的 JSON，原文已存 logs/'); raw = null; }
  } catch (e) { console.warn('[synth]', e.message); throw e; }
  if (!raw) throw new Error('归纳没有成功（模型没按格式回答），请稍后再试');
  const result = sanitizeResult(raw, materials, options);
  return {
    question,
    topic: stripTags(plan.topic) || clip(question, 20),
    created_at: new Date().toISOString(),
    stats: { answers: materials.length, votes: materials.reduce((s, m) => s + m.votes, 0) },
    engine,
    result,
    sources: materials.map(({ id, title, url, votes, author, option, text }) => ({ id, title, url, votes, author, option, text: clip(text, 140) })),
  };
}

// ---------- 演示模式（未配置 Access Secret 时） ----------
function mockAnalyze(question) {
  const demo = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'mock.json'), 'utf8'));
  return { ...demo, question, mock: true, created_at: new Date().toISOString() };
}

// ---------- 缓存与限流（内存） ----------
const cache = new Map(); // key -> {at, data}
const CACHE_TTL = 6 * 3600 * 1000;
const normKey = (q) => q.replace(/[\s？?。！!，,]/g, '').toLowerCase();
const hits = new Map(); // ip -> [timestamps]
const ANON_LIMIT_PER_HOUR = Number(process.env.ANON_LIMIT_PER_HOUR) || 6;
function rateLimited(key, limit) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 3600 * 1000);
  if (arr.length >= limit) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}


// ---------- 热榜里的纠结（缓存 30 分钟） ----------
let hotCache = { at: 0, items: [] };
const CHOICE_RE = /还是|要不要|该不该|值不值|值得|后悔|怎么选|如何选|选哪|是否应该|应不应该|会不会后悔|vs|VS/;
async function hotDilemmas() {
  if (Date.now() - hotCache.at < 12 * 3600 * 1000) return hotCache.items; // 热榜额度很少，缓存 12 小时
  try {
    const items = await hotList(30);
    hotCache = { at: Date.now(), items: items.filter((i) => CHOICE_RE.test(i.Title || '')).slice(0, 6).map((i) => ({ title: stripTags(i.Title), url: i.Url })) };
  } catch (e) {
    console.warn('[hot]', e.message);
    hotCache = { at: Date.now() - 25 * 60 * 1000, items: hotCache.items }; // 5 分钟后重试
  }
  return hotCache.items;
}

// ---------- 预生成示例（data/examples/*.json，首页秒开、不耗额度） ----------
function loadExamples() {
  const dir = path.join(ROOT, 'data', 'examples');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { return null; }
  }).filter(Boolean);
}
const EXAMPLES = loadExamples();
// 没有密钥、也没有强制 MOCK=1、但有真实示例：作为“在线展示版”运行（知乎 AI Works 部署时就是这种情况）
const isShowcase = () => !currentSecret() && process.env.MOCK !== '1' && EXAMPLES.length > 0;
const SHOWCASE_MSG = '在线展示版没有接入知乎开放平台密钥，只能查看上面用真实知乎回答预生成的示例（标着“秒看”）。想问自己的纠结，可以下载开源代码，配上自己的知乎开放平台 Access Secret 在本地运行。';
for (const ex of EXAMPLES) cache.set(normKey(ex.question), { at: Date.now() + 3650 * 86400e3, data: ex });

// ---------- 知乎 OAuth 登录（可选：配置了 App ID / Key 才启用） ----------
function loadOAuth() {
  const env = { app_id: process.env.ZHIHU_OAUTH_APP_ID, app_key: process.env.ZHIHU_OAUTH_APP_KEY, redirect_uri: process.env.ZHIHU_OAUTH_REDIRECT_URI };
  if (env.app_id && env.app_key && env.redirect_uri) return env;
  const p = path.join(ROOT, 'oauth.local.json');
  if (fs.existsSync(p)) {
    try { const j = JSON.parse(fs.readFileSync(p, 'utf8')); if (j.app_id && j.app_key && j.redirect_uri) return j; } catch (_) { /* ignore */ }
  }
  return null;
}
const OAUTH = loadOAuth();
const OAUTH_BASE = process.env.ZHIHU_OAUTH_BASE || 'https://openapi.zhihu.com';
const sessions = new Map(); // sid -> {user, token, exp}
function parseCookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
function currentUser(req) {
  const sid = parseCookies(req).glr_sid;
  const s = sid && sessions.get(sid);
  if (!s) return null;
  if (Date.now() > s.exp) { sessions.delete(sid); return null; }
  return s.user;
}
function isHttps(req) { return (req.headers['x-forwarded-proto'] || '').includes('https') || (OAUTH && OAUTH.redirect_uri.startsWith('https')); }

async function handleOAuth(req, res, pathname, query) {
  if (!OAUTH) return sendJSON(res, 404, { error: '未启用知乎登录' });
  if (pathname === '/auth/login') {
    const u = new URL('/authorize', OAUTH_BASE);
    u.searchParams.set('redirect_uri', OAUTH.redirect_uri);
    u.searchParams.set('app_id', OAUTH.app_id);
    u.searchParams.set('response_type', 'code');
    res.writeHead(302, { Location: u.toString() });
    return res.end();
  }
  if (pathname === '/auth/callback') {
    const code = query.get('authorization_code') || query.get('code');
    if (!code) { res.writeHead(302, { Location: '/?login=cancel' }); return res.end(); }
    try {
      const form = new URLSearchParams({ app_id: OAUTH.app_id, app_key: OAUTH.app_key, grant_type: 'authorization_code', redirect_uri: OAUTH.redirect_uri, code });
      const tr = await fetch(new URL('/access_token', OAUTH_BASE), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(15000) });
      const tok = await tr.json().catch(() => ({}));
      const token = tok.access_token || (tok.data && tok.data.access_token);
      if (!token) throw new Error('换取 token 失败');
      const ur = await fetch(new URL('/user', OAUTH_BASE), { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      const raw = (await ur.text()).replace(/"uid"\s*:\s*(\d+)/, '"uid":"$1"'); // uid 可能超出 JS 安全整数，转字符串保存
      const u = JSON.parse(raw);
      const user = u && (u.hash_id || u.uid) ? u : (u && u.data && (u.data.hash_id || u.data.uid) ? u.data : null);
      if (!user) throw new Error('读取用户信息失败');
      const sid = crypto.randomBytes(24).toString('hex');
      const ttl = Math.min(Number(tok.expires_in) || 3600, 7 * 86400) * 1000;
      sessions.set(sid, { user: { id: String(user.hash_id || user.uid), name: user.fullname || '知友', avatar: user.avatar_path || '', headline: user.headline || '' }, exp: Date.now() + ttl });
      res.writeHead(302, { Location: '/?login=ok', 'Set-Cookie': `glr_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttl / 1000)}${isHttps(req) ? '; Secure' : ''}` });
      return res.end();
    } catch (e) {
      console.warn('[oauth]', e.message);
      res.writeHead(302, { Location: '/?login=fail' }); return res.end();
    }
  }
  if (pathname === '/auth/logout') {
    const sid = parseCookies(req).glr_sid; if (sid) sessions.delete(sid);
    res.writeHead(302, { Location: '/', 'Set-Cookie': 'glr_sid=; Path=/; HttpOnly; Max-Age=0' }); return res.end();
  }
  return sendJSON(res, 404, { error: 'not found' });
}


// ---------- 本机密钥设置页（仅 macOS 本机访问；密钥直接存进钥匙串，不经过任何 AI） ----------
const SETUP_HTML = `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>设置知乎开放平台密钥</title>
<style>body{font:16px/1.7 -apple-system,"PingFang SC",sans-serif;background:#f5f4f0;color:#1d1d1f;max-width:560px;margin:60px auto;padding:0 20px}
.card{background:#fff;border:1px solid #e7e5df;border-radius:16px;padding:24px}input{width:100%;box-sizing:border-box;font-size:15px;padding:12px;border:1px solid #ccc;border-radius:10px;margin:10px 0}
button{background:#1d1d1f;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:16px;cursor:pointer}#msg{margin-top:14px;white-space:pre-wrap}a{color:#1772f6}</style>
<div class="card"><h2 style="margin-top:0">设置知乎开放平台 Access Secret</h2>
<p>1. 打开 <a href="https://developer.zhihu.com/profile" target="_blank">developer.zhihu.com/profile</a>，登录后点「申请新 Access Secret」，复制生成的那一串。<br>2. 粘贴到下面，点保存。<br><small style="color:#888">它不是你的知乎登录密码。密钥只会存进这台 Mac 的钥匙串，不会发给任何 AI。</small></p>
<input id="s" type="password" placeholder="粘贴 Access Secret" autocomplete="off"><button id="b">验证并保存</button><div id="msg"></div></div>
<div class="card" style="margin-top:18px"><h2 style="margin-top:0">设置 Gemini API Key（用于归纳，额度更宽裕）</h2>
<p>1. 打开 <a href="https://aistudio.google.com/apikey" target="_blank">aistudio.google.com/apikey</a>，用 Google 账号登录，点「Create API key」，复制。<br>2. 粘贴到下面，点保存。<br><small style="color:#888">只存进这台 Mac 的钥匙串（gemini-api-key），不会发给任何 AI。</small></p>
<input id="g" type="password" placeholder="粘贴 Gemini API Key" autocomplete="off"><button id="gb">验证并保存</button><div id="gmsg"></div></div>
<script>b.onclick=async()=>{msg.textContent='验证中…';const r=await fetch('/setup/secret',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({secret:s.value.trim()})});const j=await r.json();s.value='';msg.textContent=j.ok?'✅ 验证成功，已保存到钥匙串。\\n'+(j.quota||''):'❌ '+(j.error||'失败');};
gb.onclick=async()=>{gmsg.textContent='验证中…';const r=await fetch('/setup/gemini',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:g.value.trim()})});const j=await r.json();g.value='';gmsg.textContent=j.ok?'✅ 验证成功，已保存到钥匙串。':'❌ '+(j.error||'失败');}</script></html>`;
function isLocal(req) {
  const ra = req.socket.remoteAddress || '';
  return !req.headers['x-forwarded-for'] && (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1');
}
async function handleSetup(req, res, pathname) {
  if (process.platform !== 'darwin' || !isLocal(req)) return sendJSON(res, 404, { error: 'not found' });
  if (pathname === '/setup' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(SETUP_HTML); }
  if (pathname === '/setup/secret' && req.method === 'POST') {
    let secret = '';
    try { secret = String(JSON.parse((await readBody(req)) || '{}').secret || '').trim(); } catch (_) { /* ignore */ }
    if (!secret || secret.length > 500 || /\s/.test(secret)) return sendJSON(res, 400, { ok: false, error: '内容为空或格式不对' });
    const url = new URL('/api/v1/quota', API_BASE);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${secret}`, 'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)) }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    if (j.Code !== 0) return sendJSON(res, 200, { ok: false, error: j.Code === 20001 ? '鉴权失败：这不是有效的 Access Secret（注意不是知乎密码）' : `验证失败（${j.Code ?? '网络错误'}）` });
    try {
      require('child_process').execFileSync('security', ['add-generic-password', '-U', '-a', require('os').userInfo().username, '-s', 'zhihu-access-secret', '-l', '知乎开放平台 Access Secret', '-w', secret], { stdio: 'ignore', timeout: 5000 });
    } catch (e) { return sendJSON(res, 200, { ok: false, error: '验证通过，但写入钥匙串失败' }); }
    SECRET = secret; secretCheckedAt = Date.now();
    const quotaText = (j.Data || []).map((q) => `${q.APIName}：今日剩余 ${q.RemainingQuota} / ${q.TotalQuota}`).join('\n');
    return sendJSON(res, 200, { ok: true, quota: quotaText });
  }
  if (pathname === '/setup/gemini' && req.method === 'POST') {
    let key = '';
    try { key = String(JSON.parse((await readBody(req)) || '{}').key || '').trim(); } catch (_) { /* ignore */ }
    if (!key || key.length > 200 || /\s/.test(key)) return sendJSON(res, 400, { ok: false, error: '内容为空或格式不对' });
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!r || !r.ok) return sendJSON(res, 200, { ok: false, error: `验证失败（${r ? r.status : '网络错误'}）` });
    try {
      require('child_process').execFileSync('security', ['add-generic-password', '-U', '-a', require('os').userInfo().username, '-s', 'gemini-api-key', '-l', 'Gemini API Key', '-w', key], { stdio: 'ignore', timeout: 5000 });
    } catch (e) { return sendJSON(res, 200, { ok: false, error: '验证通过，但写入钥匙串失败' }); }
    GEMINI_KEY = key;
    return sendJSON(res, 200, { ok: true });
  }
  return sendJSON(res, 404, { error: 'not found' });
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg' };

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 10000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let p = decodeURIComponent(pathname);
  if (p === '/' || !path.extname(p)) p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) return sendJSON(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': p === '/index.html' ? 'no-cache' : 'public, max-age=3600' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  try {
    if (pathname === '/api/health') return sendJSON(res, 200, { ok: true, mock: isMock(), showcase: isShowcase(), oauth: !!OAUTH });
    if (pathname.startsWith('/auth/')) return handleOAuth(req, res, pathname, searchParams);
    if (pathname === '/setup' || pathname.startsWith('/setup/')) return handleSetup(req, res, pathname);
    if (pathname === '/api/me') return sendJSON(res, 200, { user: currentUser(req), oauth: !!OAUTH });
    if (pathname === '/api/home') {
      const hot = isMock() ? [] : await hotDilemmas();
      return sendJSON(res, 200, { hot, examples: EXAMPLES.map((e) => ({ question: e.question, topic: e.topic, answers: e.stats && e.stats.answers })) });
    }
    if (pathname === '/api/example') {
      const q = searchParams.get('q') || '';
      const ex = EXAMPLES.find((e) => normKey(e.question) === normKey(q));
      return ex ? sendJSON(res, 200, ex) : sendJSON(res, 404, { error: 'not found' });
    }

    if (pathname === '/api/quota' && req.method === 'GET') {
      if (isMock()) return sendJSON(res, 200, { mock: true });
      return sendJSON(res, 200, await quota());
    }

    if (pathname === '/api/analyze' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const question = stripTags(body.question).slice(0, 120);
      if (question.length < 4) return sendJSON(res, 400, { error: '把你的纠结说具体一点吧（至少 4 个字）' });

      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      const emit = (o) => res.write(JSON.stringify(o) + '\n');
      const key = normKey(question);
      const cached = cache.get(key);
      if (cached && Date.now() - cached.at < CACHE_TTL) { emit({ stage: 'done', data: cached.data, cached: true }); return res.end(); }

      // 在线展示版：没有配置密钥、但带有预生成的真实示例时，新问题如实告知，不拿演示数据冒充
      if (isShowcase()) {
        emit({ stage: 'error', error: SHOWCASE_MSG });
        return res.end();
      }

      if (isMock()) {
        for (const s of [{ stage: 'plan', message: '正在理解你的纠结…' }, { stage: 'search', message: '正在知乎上寻找走过这条路的人…' }, { stage: 'synth', message: '正在整理过来人的经验…' }]) {
          emit(s); await new Promise((r) => setTimeout(r, 600));
        }
        emit({ stage: 'done', data: mockAnalyze(question) });
        return res.end();
      }

      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const user = currentUser(req);
      const limit = user || !OAUTH ? RATE_LIMIT_PER_HOUR : ANON_LIMIT_PER_HOUR;
      if (rateLimited(user ? 'u:' + user.id : 'ip:' + ip, limit)) {
        emit({ stage: 'error', error: `你问得太快啦，休息一下再来～（每小时限 ${limit} 次${!user && OAUTH ? '，用知乎登录后可提高到 ' + RATE_LIMIT_PER_HOUR + ' 次' : ''}）` });
        return res.end();
      }

      const keepAlive = setInterval(() => res.write('\n'), 10000);
      try {
        const data = await analyze(question, emit);
        data.id = crypto.createHash('md5').update(key).digest('hex').slice(0, 10);
        cache.set(key, { at: Date.now(), data });
        emit({ stage: 'done', data });
      } catch (e) {
        console.error('[analyze]', e);
        emit({ stage: 'error', error: e.message || '出错了，请稍后再试' });
      } finally {
        clearInterval(keepAlive);
        res.end();
      }
      return;
    }

    if (req.method === 'GET') return serveStatic(req, res, pathname);
    sendJSON(res, 405, { error: 'method not allowed' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { error: '服务器开小差了' });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`知乎过来人 running on http://localhost:${PORT}  ${isMock() ? '[演示模式：未配置 Access Secret；放入 zhihu-secret.local 后自动切换，无需重启]' : '[已连接知乎开放平台]'}`);
});
