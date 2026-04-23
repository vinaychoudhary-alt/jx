const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const urlModule = require('url');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const INTEL_FILE = path.join(__dirname, 'intel.json');

// ── AI PROVIDER CONFIG ──────────────────────────────────────────────────────
const GROQ_API_KEY = process.env.GROQ_API_KEY || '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';
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || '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';

const PROVIDERS = {
  groq: {
    hostname: 'api.groq.com',
    path: '/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile',
    auth: () => 'Bearer ' + GROQ_API_KEY
  },
  nvidia: {
    hostname: 'integrate.api.nvidia.com',
    path: '/v1/chat/completions',
    model: 'meta/llama-3.3-70b-instruct',
    auth: () => 'Bearer ' + NVIDIA_API_KEY
  }
};

// ── DATA HELPERS ─────────────────────────────────────────────────────────────
function readData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch { return { team: [], gaps: [] }; }
}
function writeData(d) {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2)); }
  catch(e) { console.error('Write error:', e); }
}
function readIntel() {
  try { return JSON.parse(fs.readFileSync(INTEL_FILE, 'utf8')); }
  catch { return { successfulSubjectLines: [], bestSendTimes: {}, publisherTypeInsights: {}, responsePatterns: [] }; }
}
function writeIntel(d) {
  try { fs.writeFileSync(INTEL_FILE, JSON.stringify(d, null, 2)); }
  catch(e) { console.error('Intel write error:', e); }
}
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// ── AI CALL WITH GROQ → NVIDIA FALLBACK ──────────────────────────────────────
function callProvider(name, messages, maxTokens) {
  return new Promise((resolve, reject) => {
    const p = PROVIDERS[name];
    const body = JSON.stringify({ model: p.model, max_tokens: maxTokens, messages, temperature: 0.7 });
    const options = {
      hostname: p.hostname, path: p.path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': p.auth(), 'Content-Length': Buffer.byteLength(body) }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`${name} HTTP ${res.statusCode}: ${data.slice(0, 300)}`)); return; }
        try {
          const j = JSON.parse(data);
          resolve({ text: j.choices?.[0]?.message?.content || '', provider: name });
        } catch(e) { reject(new Error(`${name} parse: ${e.message}`)); }
      });
    });
    req.setTimeout(35000, () => { req.destroy(); reject(new Error(`${name} timeout`)); });
    req.on('error', e => reject(new Error(`${name} net: ${e.message}`)));
    req.write(body); req.end();
  });
}

async function callAI(messages, maxTokens = 2000) {
  try {
    console.log('→ Groq...');
    const r = await callProvider('groq', messages, maxTokens);
    console.log('← Groq OK'); return r;
  } catch(e1) {
    console.warn('Groq failed:', e1.message.slice(0, 80), '→ NVIDIA fallback');
    try {
      const r = await callProvider('nvidia', messages, maxTokens);
      console.log('← NVIDIA OK (fallback)'); return r;
    } catch(e2) {
      throw new Error(`Groq: ${e1.message.slice(0,100)} | NVIDIA: ${e2.message.slice(0,100)}`);
    }
  }
}

// ── EMAIL DISCOVERY ───────────────────────────────────────────────────────────
function fetchPage(targetUrl, ms = 8000) {
  return new Promise(resolve => {
    try {
      const parsed = new URL(targetUrl);
      const lib = parsed.protocol === 'https:' ? https : http;
      const opts = {
        hostname: parsed.hostname,
        path: (parsed.pathname || '/') + (parsed.search || ''),
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Joveo-Partnerships/1.0)', 'Accept': 'text/html' }
      };
      const r = lib.request(opts, resp => {
        if ([301,302,303,307,308].includes(resp.statusCode) && resp.headers.location) {
          const next = resp.headers.location.startsWith('http') ? resp.headers.location : parsed.origin + resp.headers.location;
          fetchPage(next, ms).then(resolve).catch(() => resolve(''));
          return;
        }
        let data = '';
        resp.on('data', c => { data += c; if (data.length > 150000) r.destroy(); });
        resp.on('end', () => resolve(data));
      });
      r.setTimeout(ms, () => { r.destroy(); resolve(''); });
      r.on('error', () => resolve(''));
      r.end();
    } catch { resolve(''); }
  });
}

function extractEmails(html) {
  const re = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
  const all = [...new Set(html.match(re) || [])];
  const noise = ['example.com', 'sentry.io', 'wixpress.com', 'cloudflare.com', 'google.com', 'facebook.com', 'w3.org', 'schema.org', 'jquery.com', 'gravatar.com'];
  return all.filter(e => !noise.some(n => e.toLowerCase().includes(n)));
}

function rankEmails(emails) {
  const top = ['partner', 'partnership', 'advertis', 'media', 'sales', 'business', 'bd', 'commercial', 'publisher'];
  const ok = ['contact', 'info', 'hello', 'team', 'support', 'general'];
  return emails.sort((a, b) => {
    const al = a.toLowerCase(), bl = b.toLowerCase();
    const as = top.some(k => al.includes(k)) ? 0 : ok.some(k => al.includes(k)) ? 1 : 2;
    const bs = top.some(k => bl.includes(k)) ? 0 : ok.some(k => bl.includes(k)) ? 1 : 2;
    return as - bs;
  });
}

async function discoverEmails(pubUrl) {
  if (!pubUrl) return [];
  const base = new URL(pubUrl.startsWith('http') ? pubUrl : 'https://' + pubUrl).origin;
  const pages = ['/advertise', '/advertisers', '/partnerships', '/partners', '/contact', '/contact-us', '/media-kit', '/about', '/about-us', ''];
  const found = new Set();
  for (const p of pages.slice(0, 6)) {
    try {
      const html = await fetchPage(base + p, 6000);
      extractEmails(html).forEach(e => found.add(e));
      if (found.size >= 10) break;
    } catch {}
  }
  return rankEmails([...found]).slice(0, 8);
}

// ── PUBLISHER CLASSIFICATION ──────────────────────────────────────────────────
// posting = has pricing page / listed rates / "contact us for pricing"
// programmatic = feed-based, CPC/CPA, no listed pricing
function classifyPublisher(pub) {
  const model = (pub.model || '').toLowerCase();
  if (model === 'posting' || model === 'subscription') return 'posting';
  if (model === 'cpc' || model === 'cpa') return 'programmatic';
  const text = ((pub.name || '') + ' ' + (pub.why || '')).toLowerCase();
  const postingKw = ['post a job', 'job posting', 'per post', 'monthly plan', 'subscription', 'pricing page', 'contact us for pricing', 'request quote', 'get a quote', 'listed price'];
  if (postingKw.some(k => text.includes(k))) return 'posting';
  return 'programmatic';
}

// ── FOLLOW-UP SCHEDULER ───────────────────────────────────────────────────────
function checkFollowUps() {
  const data = readData();
  const week = 7 * 24 * 60 * 60 * 1000;
  let changed = false;
  (data.gaps || []).forEach(g => {
    if (g.stage === 'Email Sent' && g.lastEmailedAt && !g.followUpDue) {
      if (Date.now() - new Date(g.lastEmailedAt).getTime() >= week) {
        g.followUpDue = true; changed = true;
        console.log('Follow-up due:', g.name);
      }
    }
    // Clear followUpDue when stage advances
    if (g.followUpDue && g.stage !== 'Email Sent') { g.followUpDue = false; changed = true; }
  });
  if (changed) writeData(data);
}
setInterval(checkFollowUps, 60 * 60 * 1000);

// ── SERVER ────────────────────────────────────────────────────────────────────
http.createServer(async (req, res) => {
  setCORS(res);
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }
  const pathname = urlModule.parse(req.url).pathname;

  // API status
  if (req.method === 'GET' && pathname === '/api/status') {
    let groqOk = false, nvidiaOk = false;
    try { await callProvider('groq', [{ role: 'user', content: 'hi' }], 10); groqOk = true; } catch {}
    if (!groqOk) { try { await callProvider('nvidia', [{ role: 'user', content: 'hi' }], 10); nvidiaOk = true; } catch {} }
    const ok = groqOk || nvidiaOk;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok, groqOk, nvidiaOk, activeProvider: groqOk ? 'groq' : nvidiaOk ? 'nvidia' : 'none', message: ok ? `AI ready via ${groqOk ? 'Groq' : 'NVIDIA'}` : 'Both AI providers unavailable' }));
    return;
  }

  // Data CRUD
  if (req.method === 'GET' && pathname === '/api/data') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(readData())); return;
  }
  if (req.method === 'POST' && pathname === '/api/data') {
    const body = await parseBody(req);
    writeData({ ...readData(), ...body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true })); return;
  }

  // Intelligence
  if (req.method === 'GET' && pathname === '/api/intel') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(readIntel())); return;
  }
  if (req.method === 'POST' && pathname === '/api/intel') {
    const body = await parseBody(req);
    const intel = readIntel();
    if (body.outcome) {
      const isSuccess = body.outcome === 'replied' || body.outcome === 'meeting';
      if (body.subjectLine && isSuccess) intel.successfulSubjectLines = [...intel.successfulSubjectLines, body.subjectLine].slice(-50);
      if (body.publisherType) {
        if (!intel.publisherTypeInsights[body.publisherType]) intel.publisherTypeInsights[body.publisherType] = { replied: 0, total: 0 };
        if (isSuccess) intel.publisherTypeInsights[body.publisherType].replied++;
        intel.publisherTypeInsights[body.publisherType].total++;
      }
      if (body.sentHour !== undefined) {
        const h = String(body.sentHour);
        if (!intel.bestSendTimes[h]) intel.bestSendTimes[h] = { success: 0, total: 0 };
        if (isSuccess) intel.bestSendTimes[h].success++;
        intel.bestSendTimes[h].total++;
      }
      if (isSuccess) intel.responsePatterns = [...intel.responsePatterns, { ...body, ts: new Date().toISOString() }].slice(-200);
      writeIntel(intel);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true })); return;
  }

  // Email discovery
  if (req.method === 'POST' && pathname === '/api/discover-emails') {
    const body = await parseBody(req);
    if (!body.publisherUrl) { res.writeHead(400); res.end(JSON.stringify({ error: 'publisherUrl required' })); return; }
    try {
      console.log('Discovering emails:', body.publisherUrl);
      const emails = await discoverEmails(body.publisherUrl);
      if (body.publisherId && emails.length > 0) {
        const data = readData();
        const gap = (data.gaps || []).find(g => g.id === body.publisherId);
        if (gap) { if (!gap.contactEmail) gap.contactEmail = emails[0]; gap.allDiscoveredEmails = emails; writeData(data); }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, emails }));
    } catch(e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, emails: [], error: e.message }));
    }
    return;
  }

  // Follow-ups
  if (req.method === 'GET' && pathname === '/api/followups') {
    checkFollowUps();
    const data = readData();
    const due = (data.gaps || []).filter(g => g.followUpDue === true);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ due, count: due.length })); return;
  }

  // Classify publisher
  if (req.method === 'POST' && pathname === '/api/classify') {
    const body = await parseBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: classifyPublisher(body) })); return;
  }

  // AI proxy (Anthropic-compatible response format for frontend)
  if (req.method === 'POST' && pathname === '/api/claude') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(raw);
        const messages = parsed.messages || [];
        const maxTokens = Math.min(parsed.max_tokens || 2000, 4096);
        const result = await callAI(messages, maxTokens);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: result.text }], provider: result.provider }));
      } catch(e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Static files
  if (pathname === '/network.js') {
    fs.readFile(path.join(__dirname, 'network.js'), (err, d) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'application/javascript' }); res.end(d);
    });
    return;
  }

  // Catch-all: index.html
  fs.readFile(path.join(__dirname, 'index.html'), (err, d) => {
    if (err) { res.writeHead(500); res.end('Error loading app'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(d);
  });

}).listen(PORT, () => {
  console.log(`\nJoveo Supply Gap Agent → port ${PORT}`);
  console.log(`Groq:   ${GROQ_API_KEY ? GROQ_API_KEY.slice(0, 15) + '...' : 'NOT SET'}`);
  console.log(`NVIDIA: ${NVIDIA_API_KEY ? NVIDIA_API_KEY.slice(0, 15) + '...' : 'NOT SET'}\n`);
  checkFollowUps();
});
