// knowledge.js — the agent's knowledge of RTCExpress.
//
// Source: knowledge/rtcexpress-docs.md, a copy of the public
// https://rtc.devsquarelabs.com/llms-full.txt integration guide.
//
// The doc is split into sections at its markdown headings, then searched with
// BM25 (a classic keyword-ranking formula). No embeddings or vector database
// needed: the guide is small and full of exact SDK names, so keyword ranking
// works well and costs zero tokens.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const DOCS_PATH = join(here, '..', 'knowledge', 'rtcexpress-docs.md');
export const FULL_DOCS = readFileSync(DOCS_PATH, 'utf8');

// ---------------------------------------------------------------------------
// Sections
function splitSections(md) {
  const lines = md.split('\n');
  const sections = [];
  let h2 = '';
  let current = null;
  let inCode = false;
  for (const line of lines) {
    if (line.startsWith('```')) inCode = !inCode;
    const m = !inCode && /^(#{1,3})\s+(.*)$/.exec(line);
    if (m) {
      if (current) sections.push(current);
      const level = m[1].length;
      if (level <= 2) h2 = m[2].trim();
      const title = level === 3 ? `${h2} > ${m[2].trim()}` : m[2].trim();
      current = { title, level, body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(current);
  return sections
    .map((s, i) => ({ id: i, title: s.title, text: s.body.join('\n').trim() }))
    .filter((s) => s.text.length > 0);
}

export const SECTIONS = splitSections(FULL_DOCS);

// Long sections are split into parts of about CHUNK_CHARS, at blank lines
// outside code blocks. Fix found with Sentry traces: search used to return
// whole sections cut at 1,500 chars, so details near the end of a long section
// (e.g. the React Native steps in the push section) were unreachable and the
// agent re-searched again and again.
const CHUNK_CHARS = 1200;
function chunkSection(s) {
  if (s.text.length <= CHUNK_CHARS * 1.25) return [{ ...s, part: 1, parts: 1 }];
  const blocks = [];
  let buf = [];
  let inCode = false;
  for (const line of s.text.split('\n')) {
    if (line.startsWith('```')) inCode = !inCode;
    buf.push(line);
    if (!inCode && line.trim() === '') { blocks.push(buf.join('\n')); buf = []; }
  }
  if (buf.length) blocks.push(buf.join('\n'));
  const parts = [];
  let cur = '';
  for (const b of blocks) {
    if (cur && cur.length + b.length > CHUNK_CHARS) { parts.push(cur.trim()); cur = ''; }
    cur += `${b}\n`;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.map((text, i) => ({ ...s, text, part: i + 1, parts: parts.length }));
}
export const CHUNKS = SECTIONS.flatMap(chunkSection);

// ---------------------------------------------------------------------------
// BM25 search
const STOP = new Set('a an and are as at be by can do does for from how i in is it my of on or the to use what when with you your'.split(' '));
const tokenize = (s) => (s.toLowerCase().match(/[a-z0-9_.-]+/g) || [])
  .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
  .filter((t) => t.length > 1 && !STOP.has(t));

function buildIndex(units) {
  const docs = units.map((s) => {
    // Titles matter most, so they are counted three times.
    const tokens = tokenize(`${s.title} ${s.title} ${s.title} ${s.text}`);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    return { tf, len: tokens.length };
  });
  const avgLen = docs.reduce((a, d) => a + d.len, 0) / docs.length;
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  return { units, docs, avgLen, df };
}
const SECTION_INDEX = buildIndex(SECTIONS); // v2: whole sections
const CHUNK_INDEX = buildIndex(CHUNKS); // v3: long sections split into parts

// chunked=false is how v2 searched (whole sections cut at 1,500 chars).
export function searchDocs(query, limit = 3, { chunked = true, maxChars = chunked ? 2000 : 1500 } = {}) {
  const { units, docs, avgLen, df } = chunked ? CHUNK_INDEX : SECTION_INDEX;
  const q = [...new Set(tokenize(query))];
  const k1 = 1.4;
  const b = 0.75;
  const N = docs.length;
  const scored = docs.map((d, i) => {
    let score = 0;
    for (const t of q) {
      const f = d.tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgLen)));
    }
    return { i, score };
  }).filter((r) => r.score > 0).sort((a, b2) => b2.score - a.score).slice(0, limit);
  return scored.map(({ i, score }) => {
    const s = units[i];
    const truncated = s.text.length > maxChars;
    return {
      section: s.parts > 1 ? `${s.title} (part ${s.part} of ${s.parts})` : s.title,
      score: Number(score.toFixed(2)),
      text: truncated ? `${s.text.slice(0, maxChars)}\n…[truncated]` : s.text,
    };
  });
}

// ---------------------------------------------------------------------------
// Quickstarts: the exact section per platform, no searching needed.
const PLATFORM_SECTIONS = {
  web: /Web \(JavaScript/i,
  'react-native': /React Native:/i,
  flutter: /Flutter:/i,
  android: /Android \(Kotlin\)/i,
  'node-backend': /Node\.js \(recommended\)/i,
  'python-backend': /Python:/i,
  'http-backend': /Any other backend/i,
};
export const PLATFORMS = Object.keys(PLATFORM_SECTIONS);

export function getQuickstart(platform, maxChars = 4000) {
  const re = PLATFORM_SECTIONS[platform];
  if (!re) return { error: `Unknown platform "${platform}". Use one of: ${PLATFORMS.join(', ')}` };
  const s = SECTIONS.find((x) => re.test(x.title));
  if (!s) return { error: `No quickstart found for ${platform}` };
  return {
    platform,
    section: s.title,
    text: s.text.length > maxChars ? `${s.text.slice(0, maxChars)}\n…[truncated]` : s.text,
    docs: `https://rtc.devsquarelabs.com/sdk/${platform.replace('-backend', '').replace('http', 'node')}`,
  };
}

// ---------------------------------------------------------------------------
// Plans: structured, so the agent never has to guess numbers.
export const PLANS = [
  { name: 'Free trial', priceUsdMonth: 0, oneTime: true, voiceMinutes: 2000, videoMinutes: 0, messages: 10000, features: ['chat', '1:1 voice'] },
  { name: 'Starter', priceUsdMonth: 9, priceUsdYear: 90, voiceMinutes: 30000, videoMinutes: 0, messages: 100000, features: ['chat', '1:1 voice', 'group voice'] },
  { name: 'Pro', priceUsdMonth: 29, priceUsdYear: 290, voiceMinutes: 50000, videoMinutes: 10000, messages: 500000, features: ['chat', '1:1 voice', 'group voice', 'video', 'screen share'] },
];

export function recommendPlan({ needsVideo = false, needsScreenShare = false, needsGroupVoice = false, voiceMinutesPerMonth = 0, videoMinutesPerMonth = 0, messagesPerMonth = 0 } = {}) {
  const need = [];
  if (needsVideo || videoMinutesPerMonth > 0) need.push('video');
  if (needsScreenShare) need.push('screen share');
  if (needsGroupVoice) need.push('group voice');
  const fits = PLANS.filter((p) => !p.oneTime || (voiceMinutesPerMonth <= p.voiceMinutes && messagesPerMonth <= p.messages))
    .filter((p) => need.every((f) => p.features.includes(f)));
  const pick = fits.find((p) => voiceMinutesPerMonth <= p.voiceMinutes && videoMinutesPerMonth <= p.videoMinutes && messagesPerMonth <= p.messages);
  const packs = [];
  let plan = pick;
  if (!plan) {
    // Biggest feature-compatible plan plus minute packs.
    plan = fits[fits.length - 1] || PLANS[2];
    const extraVoice = Math.max(0, voiceMinutesPerMonth - plan.voiceMinutes);
    const extraVideo = Math.max(0, videoMinutesPerMonth - plan.videoMinutes);
    if (extraVoice) packs.push({ pack: '+20,000 voice minutes', priceUsd: 6, count: Math.ceil(extraVoice / 20000) });
    if (extraVideo) packs.push({ pack: '+5,000 video minutes', priceUsd: 8, count: Math.ceil(extraVideo / 5000) });
  }
  const packCost = packs.reduce((a, p) => a + p.priceUsd * p.count, 0);
  return {
    plan: plan.name,
    monthlyUsd: plan.priceUsdMonth + packCost,
    minutePacks: packs,
    includes: plan,
    note: 'Prices in USD; checkout adds local taxes where they apply (e.g. 18% GST in India). Free is a one-time trial.',
    pricingPage: 'https://rtc.devsquarelabs.com/pricing',
  };
}
