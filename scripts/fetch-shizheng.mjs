#!/usr/bin/env node
/**
 * 备考基座 · 公开时政多源自动抓取与精炼脚本（零依赖 Node 20 ESM）
 * ------------------------------------------------------------------
 * 支持模式：
 *   1. 无 LLM_API_KEY：零成本直接抓取权威源标题、日期、来源、原文摘要与直链入库
 *   2. 有 LLM_API_KEY：把抓取到的「真实原文」发给 OpenAI 兼容大模型提炼要点并命制 1-2 道单选题
 *      （硬防幻觉：仅接收 url 精确匹配本次真实候选链接的条目）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SOURCES_FILE = path.join(ROOT, 'sources.json');
const PUB_DIR = path.join(ROOT, 'public');
const FEED_FILE = path.join(PUB_DIR, 'shizheng-feed.json');
const INDEX_FILE = path.join(PUB_DIR, 'index.html');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  zwnj: '',
  zwj: '',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  bull: '•',
  copy: '©',
  deg: '°',
  times: '×',
  divide: '÷'
};

const BOILERPLATE_RE = /版权所有|ICP备|京公网安备|公网安备|网站标识码|联系我们|关于我们|主办单位|承办单位|技术支持|废止，失效|宣布失效|分享到|打印本页|扫一扫|微信扫一扫|推荐阅读|相关阅读|延伸阅读|^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}\s*(?:来源|发布)[:：]?/;
const META_PREFIX_RE = /^(?:来源|发布时间|作者|编辑|责任编辑)[:：]/;
const HTML_ENTITY_RE = /&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i;
const HTML_LEAK_RE = /[<>]|class\s*=|style\s*=|ms-if\s*=|display\s*:\s*none/i;
const TAG_RE = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g;

function decodeHtml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&([a-z]+|#\d+|#x[0-9a-f]+);/gi, (m, ent) => {
      const low = ent.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, low)) return NAMED_ENTITIES[low];
      if (low.startsWith('#x')) {
        const cp = parseInt(low.slice(2), 16);
        try { return Number.isFinite(cp) ? String.fromCodePoint(cp) : m; } catch { return ''; }
      }
      if (low.startsWith('#')) {
        const cp = Number(low.slice(1));
        try { return Number.isFinite(cp) ? String.fromCodePoint(cp) : m; } catch { return ''; }
      }
      return m;
    })
    .replace(/[\uFFFD\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html) {
  return decodeHtml(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<textarea[\s\S]*?<\/textarea>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(TAG_RE, ' ')
  );
}

function inferDate(rawDate, url) {
  const s = String(rawDate || '');
  let m = s.match(/(202\d)[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const d = new Date(s);
  if (rawDate && !Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  m = String(url || '').match(/t?(202\d)(\d{2})(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return new Date().toISOString().slice(0, 10);
}

function countReplacementChars(str) {
  const m = String(str || '').match(/\uFFFD/g);
  return m ? m.length : 0;
}

function detectGbCharset(contentType, buf) {
  const gbRe = /charset\s*=\s*["']?\s*(?:gbk|gb2312|gb18030)\b/i;
  if (gbRe.test(String(contentType || ''))) return true;
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
  const metaMatch = head.match(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi) || [];
  return metaMatch.some((tag) => gbRe.test(tag));
}

async function fetchText(url, timeoutMs = 12000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/json,application/xml,*/*' },
      signal: ac.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (detectGbCharset(res.headers.get('content-type'), buf)) {
      return new TextDecoder('gb18030').decode(buf);
    }
    const utf8 = new TextDecoder('utf-8').decode(buf);
    const badUtf8 = countReplacementChars(utf8);
    if (badUtf8 > 0) {
      const gb = new TextDecoder('gb18030').decode(buf);
      if (countReplacementChars(gb) < badUtf8) return gb;
    }
    return utf8;
  } finally {
    clearTimeout(timer);
  }
}

function parseGovJson(txt, src) {
  const arr = JSON.parse(txt);
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, src.limit || 20).map((it) => ({
    date: inferDate(it.pubDate, it.link),
    title: decodeHtml(it.title),
    summary: decodeHtml(it.description || ''),
    url: String(it.link || '').trim(),
    source: src.source || it.author || '中国政府网',
    tags: Array.isArray(src.tags) ? src.tags.slice() : ['全国']
  })).filter((x) => x.title && /^https?:\/\//.test(x.url));
}

function parseGovPolicyJson(txt, src) {
  const arr = JSON.parse(txt);
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, src.limit || 15).map((it) => ({
    date: inferDate(it.DOCRELPUBTIME, it.URL),
    title: decodeHtml(it.TITLE),
    summary: decodeHtml(it.SUB_TITLE || ''),
    url: String(it.URL || '').trim(),
    source: src.source || '中国政府网',
    tags: Array.isArray(src.tags) ? src.tags.slice() : ['全国', '政策']
  })).filter((x) => x.title && /^https?:\/\//.test(x.url));
}

function parseHtmlLinks(txt, src) {
  const re = new RegExp(src.pattern, 'i');
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = anchorRe.exec(txt)) !== null) {
    const attrs = m[1];
    const inner = m[2];
    const hrefMatch = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeHtml(hrefMatch[1]), src.url).href;
    } catch {
      continue;
    }
    if (!re.test(absUrl) || seen.has(absUrl)) continue;
    const titleAttr = attrs.match(/title\s*=\s*["']([^"']+)["']/i);
    const title = decodeHtml(titleAttr ? titleAttr[1] : stripTags(inner));
    if (!title || title.length < 6) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(title)) continue;
    seen.add(absUrl);
    out.push({
      date: inferDate('', absUrl),
      title,
      summary: '',
      url: absUrl,
      source: src.source || '官方发布',
      tags: Array.isArray(src.tags) ? src.tags.slice() : ['全国']
    });
    if (out.length >= (src.limit || 10)) break;
  }
  return out;
}

function parseRssXml(txt, src) {
  const blocks = txt.match(/<item>[\s\S]*?<\/item>/gi) || [];
  return blocks.slice(0, src.limit || 15).map((blk) => {
    const pick = (tag) => {
      const m = blk.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? m[1] : '';
    };
    const url = decodeHtml(pick('link'));
    return {
      date: inferDate(decodeHtml(pick('pubDate')), url),
      title: stripTags(pick('title')),
      summary: stripTags(pick('description')).slice(0, 180),
      url,
      source: src.source || decodeHtml(pick('author')) || 'RSS',
      tags: Array.isArray(src.tags) ? src.tags.slice() : ['全国']
    };
  }).filter((x) => x.title && /^https?:\/\//.test(x.url));
}

function stripHiddenBlocks(html) {
  return String(html || '')
    .replace(/<(p|div|span)\b(?:[^>"']|"[^"]*"|'[^']*')*(?:display\s*:\s*none|\bfzwj\b)(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1>/gi, ' ');
}

function filterValidParagraphs(rawBlocks) {
  const out = [];
  const seen = new Set();
  for (const blk of rawBlocks) {
    const p = stripTags(blk);
    if (p.length < 16) continue;
    if (BOILERPLATE_RE.test(p) || META_PREFIX_RE.test(p)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

function extractArticleExcerpt(html) {
  // 优先截取常见官方正文容器，剥离隐藏块与页脚噪音
  let body = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<textarea[\s\S]*?<\/textarea>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  body = stripHiddenBlocks(body);

  const containerMatch = body.match(/<(?:div|article)\b(?:[^>"']|"[^"]*"|'[^']*')*(?:TRS_Editor|Custom_UnionStyle|view_TRS_UEDITOR|article[-_]content|xl_con|content[-_]body|art[-_]con|detail[-_]con)(?:[^>"']|"[^"]*"|'[^']*')*>|<article\b(?:[^>"']|"[^"]*"|'[^']*')*>/i);
  let scope = body;
  if (containerMatch) {
    scope = body.slice(containerMatch.index + containerMatch[0].length, containerMatch.index + containerMatch[0].length + 24000);
  } else {
    scope = body.slice(0, 24000);
  }
  const footerIdx = scope.search(/版权所有|网站标识码|class\s*=\s*["'][^"']*\bfooter\b|id\s*=\s*["']footer["']/i);
  if (footerIdx > 0) scope = scope.slice(0, footerIdx);

  const pMatches = [];
  const pRe = /<p\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = pRe.exec(scope)) !== null) pMatches.push(m[1]);
  let paras = filterValidParagraphs(pMatches);

  // 生态环境部等站点使用 <div> 排版而非 <p>
  if (paras.length < 2) {
    const dMatches = [];
    const divRe = /<div\b(?:[^>"']|"[^"]*"|'[^']*')*>((?:(?!<div\b)[\s\S])*?)<\/div>/gi;
    while ((m = divRe.exec(scope)) !== null) dMatches.push(m[1]);
    const divParas = filterValidParagraphs(dMatches);
    const seen = new Set(paras);
    for (const dp of divParas) {
      if (!seen.has(dp)) {
        seen.add(dp);
        paras.push(dp);
      }
    }
  }
  return paras.join(' ').slice(0, 1200);
}

function isDirtySummary(it) {
  const s = String(it?.summary || '');
  if (!s.trim() || s.trim().length < 20) return Boolean(it?.url && /^https?:\/\//.test(it.url));
  if (HTML_LEAK_RE.test(s)) return true;
  if (HTML_ENTITY_RE.test(s)) return true;
  if (BOILERPLATE_RE.test(s)) return true;
  if (s.includes('\uFFFD')) return true;
  return false;
}

async function repairDirtyItems(feed) {
  let repaired = 0;
  let refetched = 0;
  const maxRefetch = 20;
  for (const it of feed.items || []) {
    if (!it) continue;
    const rawTitle = String(it.title || '');
    if (HTML_ENTITY_RE.test(rawTitle) || /[\uFFFD\x00-\x08\x0B\x0C\x0E-\x1F]/.test(rawTitle)) {
      const cleanedTitle = decodeHtml(rawTitle);
      if (cleanedTitle && cleanedTitle !== rawTitle) {
        it.title = cleanedTitle;
        repaired++;
      }
    }
    if (!isDirtySummary(it)) continue;
    const rawSum = String(it.summary || '');
    const onlyEntity = rawSum.trim().length >= 20
      && HTML_ENTITY_RE.test(rawSum)
      && !HTML_LEAK_RE.test(rawSum)
      && !BOILERPLATE_RE.test(rawSum)
      && !rawSum.includes('\uFFFD');
    if (onlyEntity) {
      const cleaned = decodeHtml(rawSum);
      if (cleaned !== rawSum) {
        it.summary = cleaned;
        repaired++;
      }
      continue;
    }
    if (refetched < maxRefetch && it.url && /^https?:\/\//.test(it.url)) {
      refetched++;
      try {
        const html = await fetchText(it.url, 10000);
        const ex = extractArticleExcerpt(html);
        if (ex && ex.length >= 20) {
          it.summary = ex.slice(0, 180);
          repaired++;
          console.log(`[REPAIR] refetched ${it.url} -> ${it.summary.slice(0, 60)}...`);
          continue;
        }
      } catch (e) {
        console.warn(`[REPAIR-WARN] ${it.url}: ${e.message}`);
      }
    }
    // 兜底清洗：去残余标签与噪音句，若仍脏则置空
    const fallback = stripTags(rawSum)
      .split(/(?<=[。！？；])/)
      .map((s) => s.trim())
      .filter((s) => s && !BOILERPLATE_RE.test(s) && !HTML_LEAK_RE.test(s))
      .join(' ')
      .trim();
    const nextSum = (!fallback || fallback.length < 8 || BOILERPLATE_RE.test(fallback) || HTML_LEAK_RE.test(fallback) || fallback.includes('\uFFFD'))
      ? ''
      : fallback.slice(0, 180);
    if (nextSum !== rawSum) {
      it.summary = nextSum;
      repaired++;
    }
  }
  console.log(`[REPAIR] repaired=${repaired} (refetched=${refetched})`);
  return repaired;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

async function callLlm(candidates, focusProvince) {
  const apiKey = (process.env.LLM_API_KEY || '').trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');
  const model = (process.env.LLM_MODEL || 'deepseek-chat').trim();
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;

  const sys = [
    '你是严谨的公考时政编辑。你只能基于我提供的「真实抓取候选原文」进行筛选、摘要和出题，严禁编造日期、数字或外部链接。',
    '每条入选 item 的 url 必须原样复制候选条目中的 url。',
    '仅返回合法 JSON，不要输出任何额外说明或 Markdown 代码块。格式：',
    '{"items":[{"date":"YYYY-MM-DD","title":"","summary":"80-160字摘要","points":["关键要点/数字1","要点2"],"tags":["全国或地方-XX","会议/政策/数据/生态"],"source":"","url":"原样复制候选url"}],"questions":[{"id":"唯一短id","topic":"时政要闻","stem":"","options":["A内容","B内容","C内容","D内容"],"answer":"A","explanation":"引用原文解释","source":"","url":"原样复制候选url"}]}'
  ].join('\n');

  const usr = `请从以下权威官媒最新抓取条目中筛选 3-8 条最适合公考（重点关注全国及「${focusProvince}」）命题的时政，并就其中最硬核的 1-2 条命制高质量单选题：\n\n${JSON.stringify(candidates, null, 2)}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: usr }
      ]
    })
  });
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
  }
  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content || '';
  const cleaned = raw.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  return JSON.parse(match ? match[0] : cleaned);
}

function buildLandingHtml(feed, focusProvince, sourceCount) {
  const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const latest = (feed.items || []).slice(0, 12).map((it) =>
    `<li><span class="meta">${esc(it.date)} · ${esc(it.source)}</span><a href="${esc(it.url)}" target="_blank" rel="noopener">${esc(it.title)}</a></li>`
  ).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>备考基座 · 公开时政订阅源</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;max-width:760px;margin:32px auto;padding:0 16px;color:#0f172a;background:#f8fafc;line-height:1.6}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px 20px;margin-bottom:16px}
  h1{font-size:1.35rem;margin:0 0 6px}
  .sub{color:#475569;font-size:.88rem;margin:0}
  code{background:#f1f5f9;padding:2px 6px;border-radius:5px;font-size:.84rem;word-break:break-all}
  ul{list-style:none;padding:0;margin:0}
  li{padding:10px 0;border-bottom:1px solid #e2e8f0}
  li:last-child{border-bottom:none}
  .meta{display:block;font-size:.76rem;color:#64748b;font-variant-numeric:tabular-nums}
  a{color:#2563eb;text-decoration:none}
  a:hover{text-decoration:underline}
</style>
</head>
<body>
  <div class="card">
    <h1>备考基座 · 公开时政订阅源</h1>
    <p class="sub">最近更新：${esc(feed.updatedAt)} · 共 ${feed.count.items} 条时政 / ${feed.count.questions} 道自测题 · 监听 ${sourceCount} 个权威源（重点省情：${esc(focusProvince)}）</p>
    <p class="sub" style="margin-top:8px">订阅直链：<code><a href="./shizheng-feed.json">./shizheng-feed.json</a></code>（仅含公开官媒要闻与自编题，不含任何真题版权内容）</p>
  </div>
  <div class="card">
    <h2 style="font-size:1rem;margin:0 0 8px">最新 12 条</h2>
    <ul>${latest}</ul>
  </div>
</body>
</html>
`;
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const meta = cfg.meta || {};
  const focusProvince = (process.env.FOCUS_PROVINCE || meta.focusProvince || '福建').trim();
  const maxItems = meta.maxItems || 400;
  const maxQuestions = meta.maxQuestions || 200;
  const maxCandidatesForAi = meta.maxCandidatesForAi || 12;
  const maxFallback = meta.maxFallbackItemsPerRun || 5;

  fs.mkdirSync(PUB_DIR, { recursive: true });
  let feed = { schemaVersion: 1, updatedAt: new Date().toISOString(), count: { items: 0, questions: 0 }, items: [], questions: [] };
  if (fs.existsSync(FEED_FILE)) {
    feed = JSON.parse(fs.readFileSync(FEED_FILE, 'utf8'));
    feed.items = Array.isArray(feed.items) ? feed.items : [];
    feed.questions = Array.isArray(feed.questions) ? feed.questions : [];
  }

  // 0) 存量历史条目自检修复（脏 HTML / 未解码实体 / 页脚噪音 / 空摘要）
  await repairDirtyItems(feed);

  const seenItems = new Set(feed.items.map((x) => x.url || x.title));
  const seenTitles = new Set(feed.items.map((x) => x.title));
  const seenQs = new Set(feed.questions.map((x) => x.id));

  // 1) 并发抓取所有启用源
  const rawCandidates = [];
  const enabledSources = (cfg.sources || []).filter((s) => s.enabled !== false);
  for (const src of enabledSources) {
    try {
      const txt = await fetchText(src.url);
      let list = [];
      if (src.type === 'gov_json') list = parseGovJson(txt, src);
      else if (src.type === 'gov_policy_json') list = parseGovPolicyJson(txt, src);
      else if (src.type === 'html_links') list = parseHtmlLinks(txt, src);
      else if (src.type === 'rss_xml') list = parseRssXml(txt, src);
      else throw new Error(`未知 source type: ${src.type}`);
      const fresh = list.filter((x) => !seenItems.has(x.url) && !seenTitles.has(x.title));
      console.log(`[OK] ${src.id} (${src.source}): total=${list.length}, new=${fresh.length}`);
      rawCandidates.push(...fresh);
    } catch (e) {
      console.warn(`[WARN] ${src.id} skipped: ${e.message}`);
    }
  }

  // 按源轮询交错挑选候选（避免单个更新频繁的省站挤满所有名额）
  const bySource = new Map();
  for (const c of rawCandidates) {
    const arr = bySource.get(c.source) || [];
    arr.push(c);
    bySource.set(c.source, arr);
  }
  for (const arr of bySource.values()) {
    arr.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  }
  const candMap = new Map();
  let round = 0;
  while (candMap.size < maxCandidatesForAi) {
    let addedInRound = false;
    for (const arr of bySource.values()) {
      if (round < arr.length) {
        const c = arr[round];
        if (!candMap.has(c.url)) candMap.set(c.url, c);
        addedInRound = true;
        if (candMap.size >= maxCandidatesForAi) break;
      }
    }
    if (!addedInRound) break;
    round++;
  }
  const candidates = Array.from(candMap.values());

  const today = new Date().toISOString().slice(0, 10);
  let addedItems = 0;
  let addedQs = 0;

  if (candidates.length > 0) {
    // 2) 为候选抓取正文摘要（提升 AI 精炼准确率 & 零幻觉）
    for (const c of candidates) {
      if (c.summary && c.summary.length >= 60) continue;
      try {
        const html = await fetchText(c.url, 9000);
        const ex = extractArticleExcerpt(html);
        if (ex) c.excerpt = ex;
      } catch {
        // 单篇详情抓取失败不影响流程
      }
    }

    const candByUrl = new Map(candidates.map((c) => [c.url, c]));
    let llmOut = null;
    if (process.env.LLM_API_KEY) {
      try {
        llmOut = await callLlm(candidates, focusProvince);
        console.log('[LLM] structured response received.');
      } catch (e) {
        console.warn(`[WARN] LLM step failed, falling back to direct official items: ${e.message}`);
      }
    } else {
      console.log('[INFO] LLM_API_KEY not set; using direct official headline/excerpt mode.');
    }

    if (llmOut && Array.isArray(llmOut.items)) {
      for (const it of llmOut.items) {
        if (!it || !it.url || !candByUrl.has(it.url)) continue; // 硬防幻觉校验
        const base = candByUrl.get(it.url);
        if (seenItems.has(it.url) || seenTitles.has(base.title)) continue;
        seenItems.add(it.url);
        seenTitles.add(it.title || base.title);
        feed.items.push({
          added: today,
          date: inferDate(it.date || base.date, it.url),
          title: String(it.title || base.title).trim(),
          summary: String(it.summary || base.summary || (base.excerpt || '').slice(0, 160)).trim(),
          points: Array.isArray(it.points) ? it.points.map(String).slice(0, 4) : [],
          tags: Array.isArray(it.tags) && it.tags.length ? it.tags.map(String) : base.tags,
          source: String(it.source || base.source).trim(),
          url: it.url
        });
        addedItems++;
      }
      if (Array.isArray(llmOut.questions)) {
        for (const q of llmOut.questions) {
          if (!q || !q.stem || !Array.isArray(q.options) || q.options.length < 4 || !q.answer) continue;
          if (!q.url || !candByUrl.has(q.url)) continue; // 硬防幻觉校验
          const id = `sz-gh-${fnv1a(q.url + q.stem)}`;
          if (seenQs.has(id)) continue;
          seenQs.add(id);
          feed.questions.push({
            id,
            bank: '时政',
            type: 'single',
            topic: String(q.topic || '时政要闻'),
            stem: String(q.stem).trim(),
            options: q.options.slice(0, 4).map(String),
            answer: String(q.answer).toUpperCase().slice(0, 1),
            explanation: String(q.explanation || '').trim(),
            source: String(q.source || candByUrl.get(q.url).source || '权威官媒'),
            url: q.url,
            verified: false,
            origin: 'ai'
          });
          addedQs++;
        }
      }
    } else {
      // 无 Key 或 LLM 异常时的零成本官方源直入兜底
      for (const base of candidates.slice(0, maxFallback)) {
        if (seenItems.has(base.url) || seenTitles.has(base.title)) continue;
        seenItems.add(base.url);
        seenTitles.add(base.title);
        feed.items.push({
          added: today,
          date: base.date,
          title: base.title,
          summary: (base.summary || base.excerpt || '').slice(0, 180),
          points: [],
          tags: base.tags,
          source: base.source,
          url: base.url
        });
        addedItems++;
      }
    }
  } else {
    console.log('[INFO] No new unseen items found across sources.');
  }

  feed.items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  feed.items = feed.items.slice(0, maxItems);
  feed.questions = feed.questions.slice(-maxQuestions);
  feed.count = { items: feed.items.length, questions: feed.questions.length };
  feed.updatedAt = new Date().toISOString();

  fs.writeFileSync(FEED_FILE, JSON.stringify(feed, null, 2) + '\n', 'utf8');
  fs.writeFileSync(INDEX_FILE, buildLandingHtml(feed, focusProvince, enabledSources.length), 'utf8');
  console.log(`[DONE] added items=${addedItems}, questions=${addedQs} | total items=${feed.count.items}, questions=${feed.count.questions}`);
}

main().catch((e) => {
  console.error('[FATAL]', e);
  process.exit(1);
});
