// Chat page logic: sends questions, shows tool calls live, renders answers.
const $ = (s) => document.querySelector(s);
const chat = $('#chat');
const form = $('#ask');
const input = $('#question');
const sendBtn = $('#send');
let conversationId = newId();

function newId() { return 'c-' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36); }

fetch('/api/info').then((r) => r.json()).then((info) => {
  $('#footer').textContent = `Model: ${info.model} · Sentry tracing ${info.sentry ? 'on' : 'off (set SENTRY_DSN)'}`;
}).catch(() => {});

// --- tiny, safe markdown renderer (escapes HTML first) ---
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s)<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
}
function markdown(md) {
  const out = [];
  const blocks = esc(md).split(/```/);
  blocks.forEach((block, i) => {
    if (i % 2 === 1) {
      const code = block.replace(/^[\w-]*\n/, '');
      out.push(`<pre><code>${code}</code></pre>`);
      return;
    }
    let list = null;
    for (const raw of block.split('\n')) {
      const line = raw.trimEnd();
      const li = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
      if (li) {
        if (!list) { list = /^\s*\d/.test(line) ? 'ol' : 'ul'; out.push(`<${list}>`); }
        out.push(`<li>${inline(li[1])}</li>`);
        continue;
      }
      if (list) { out.push(`</${list}>`); list = null; }
      const h = /^#{1,4}\s+(.*)$/.exec(line);
      if (h) out.push(`<p><b>${inline(h[1])}</b></p>`);
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
    if (list) out.push(`</${list}>`);
  });
  return out.join('');
}

function addMessage(role, html) {
  $('#welcome')?.remove();
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  wrap.innerHTML = `<div class="bubble">${html}</div>`;
  chat.appendChild(wrap);
  chat.scrollTop = chat.scrollHeight;
  return wrap.querySelector('.bubble');
}

const TOOL_LABELS = {
  search_docs: (a) => `🔎 search_docs "${a.query || ''}"`,
  get_quickstart: (a) => `📦 get_quickstart ${a.platform || ''}`,
  recommend_plan: () => '💳 recommend_plan',
  check_service_status: () => '📡 check_service_status',
  get_docs: () => '📚 get_docs (full guide)',
};

async function ask(question) {
  addMessage('user', esc(question));
  const bubble = addMessage('agent', '<div class="steps"><span class="step live">thinking</span></div><div class="body"></div>');
  const steps = bubble.querySelector('.steps');
  const body = bubble.querySelector('.body');
  sendBtn.disabled = true;
  const setLive = (label, cls = '') => {
    steps.querySelector('.live')?.classList.remove('live');
    const el = document.createElement('span');
    el.className = `step live ${cls}`;
    el.textContent = label;
    steps.appendChild(el);
  };
  steps.innerHTML = '';
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, conversationId, mode: $('#mode').value }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === 'start') conversationId = ev.conversationId;
        if (ev.type === 'thinking') setLive(ev.step === 1 ? 'thinking' : `thinking (step ${ev.step})`);
        if (ev.type === 'tool') setLive((TOOL_LABELS[ev.name] || ((x) => x))(ev.args), 'tool');
        if (ev.type === 'answer') {
          steps.querySelector('.live')?.classList.remove('live');
          body.innerHTML = markdown(ev.answer);
          const s = ev.stats;
          const stats = document.createElement('div');
          stats.className = 'stats';
          stats.innerHTML = `<b>${(s.ms / 1000).toFixed(1)}s</b> · <b>${(s.input + s.output).toLocaleString()}</b> tokens · ${s.modelCalls} model call${s.modelCalls === 1 ? '' : 's'} · ${s.toolCalls} tool call${s.toolCalls === 1 ? '' : 's'} · agent ${s.mode}`;
          bubble.appendChild(stats);
        }
        if (ev.type === 'error') {
          steps.querySelector('.live')?.classList.remove('live');
          body.innerHTML = `<p class="error">${esc(ev.message)}</p>`;
        }
        chat.scrollTop = chat.scrollHeight;
      }
    }
  } catch (err) {
    body.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  } finally {
    sendBtn.disabled = false;
    input.focus();
  }
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = input.value.trim();
  if (!q || sendBtn.disabled) return;
  input.value = '';
  input.style.height = 'auto';
  ask(q);
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
});
input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${input.scrollHeight}px`; });
for (const chip of document.querySelectorAll('.chip')) chip.addEventListener('click', () => ask(chip.textContent));
$('#new-chat').addEventListener('click', () => {
  conversationId = newId();
  chat.innerHTML = '';
  location.reload();
});
$('#mode').addEventListener('change', () => { conversationId = newId(); });
