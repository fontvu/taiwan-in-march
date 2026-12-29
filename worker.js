// The atlas is served by Workers Static Assets. /health, /api/* and /admin live here.
const ADMIN_HASH = 'ea27cb1a1882b1718bbee97174a3f392b8b7c3878dd2dce758dfee47e2604ddc';
const JSON_HEADERS = {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'};
const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: JSON_HEADERS});
const fail = (error, status) => json({error}, status);

async function digest(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

async function isAdmin(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{16,200})$/.exec(request.headers.get('authorization') || '');
  if (!match) return false;
  const got = await digest(match[1]);
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ ADMIN_HASH.charCodeAt(i);
  return diff === 0;
}

const clean = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const BODY_LIMIT = 16384;
const PAGES_ORIGIN = 'https://fontvu.github.io';
const ADMIN_PAGE_SOURCE = '/admin.html';
const plainObject = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

function cors(request, response, preflight = false) {
  const headers = new Headers(response.headers);
  headers.append('Vary', 'Origin');
  if (request.headers.get('Origin') === PAGES_ORIGIN) {
    headers.set('Access-Control-Allow-Origin', PAGES_ORIGIN);
    if (preflight) {
      headers.set('Access-Control-Allow-Methods', 'POST');
      headers.set('Access-Control-Allow-Headers', 'Content-Type');
      headers.set('Access-Control-Max-Age', '86400');
    }
  }
  return new Response(response.body, {status: response.status, headers});
}

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const bytes = new Uint8Array(BODY_LIMIT);
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (size + value.byteLength > BODY_LIMIT) {
        await reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, size));
}

function cleanVotes(raw) {
  if (!Array.isArray(raw)) return [];
  const votes = [];
  for (const v of raw) {
    if (!plainObject(v) || typeof v.id !== 'string' || (v.value !== 'yes' && v.value !== 'no')) continue;
    votes.push({id: clean(v.id, 80), title: clean(v.title, 200), context: clean(v.context, 200), value: v.value});
    if (votes.length === 64) break;
  }
  return votes;
}

async function saveResponse(request, env) {
  const type = (request.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') return fail('unsupported media type', 415);
  let body;
  try {
    const raw = await readBody(request);
    if (raw === null) return fail('too large', 413);
    body = JSON.parse(raw);
  } catch { return fail('bad json', 400); }
  if (!plainObject(body)) return fail('bad json', 400);
  // Honeypot field: bots fill it, people never see it.
  if ([body['bot-field'], body.website].some(value => typeof value === 'string' && value.trim())) return json({ok: true});

  const votes = cleanVotes(body.votes);
  const idea = clean(body.idea, 1200);
  if (!votes.length && !idea) return fail('empty response', 400);
  const lang = body.lang === 'vi' ? 'vi' : 'en';
  const name = clean(body.name, 80);
  const destination = idea ? clean(body.destination, 80) : '';
  const link = idea ? clean(body.idea_link, 2048) : '';
  const ideaLink = /^https?:\/\//i.test(link) ? link : null;
  const votesText = votes.map(v => `${v.value.toUpperCase()} | ${v.title} (${v.context})`).join('\n');

  // Cheap ceiling so a script cannot flood the table.
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM responses WHERE created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute')").first();
  if (recent && recent.n >= 40) return fail('too many requests', 429);
  await env.DB.prepare('INSERT INTO responses (lang, name, votes_json, votes_text, destination, idea, idea_link) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(lang, name || null, JSON.stringify(votes), votesText, destination || null, idea || null, ideaLink).run();
  return json({ok: true});
}

async function listResponses(env) {
  const rows = (await env.DB.prepare('SELECT id, created_at, lang, name, votes_json, votes_text, destination, idea, idea_link FROM responses ORDER BY id DESC LIMIT 2000').all()).results || [];
  const totals = {responses: rows.length, withIdea: 0, votesYes: 0, votesNo: 0};
  for (const row of rows) {
    if (row.idea) totals.withIdea++;
    for (const vote of JSON.parse(row.votes_json)) {
      if (vote.value === 'yes') totals.votesYes++;
      if (vote.value === 'no') totals.votesNo++;
    }
  }
  return json({ok: true, responses: rows, totals});
}

async function dropRow(url, env) {
  const raw = url.searchParams.get('id') || '';
  const id = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(id) || id < 1) return fail('bad id', 400);
  const out = await env.DB.prepare('DELETE FROM responses WHERE id = ?').bind(id).run();
  return json({ok: true, removed: out.meta ? out.meta.changes : 0});
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === '/health') {
      if (method !== 'GET') return fail('method not allowed', 405);
      return new Response('ok', {headers: {'Cache-Control': 'no-store'}});
    }

    if (path === '/api/responses') {
      if (method === 'OPTIONS') return cors(request, new Response(null, {status: 204, headers: {'cache-control': 'no-store'}}), true);
      if (method === 'POST') {
        let response;
        try { response = await saveResponse(request, env); } catch { response = fail('server error', 500); }
        return cors(request, response);
      }
      if (method !== 'GET' && method !== 'DELETE') return fail('method not allowed', 405);
      try {
        if (!(await isAdmin(request))) return fail('unauthorized', 401);
        return method === 'GET' ? await listResponses(env) : await dropRow(url, env);
      } catch { return fail('server error', 500); }
    }

    if (path === '/admin') {
      if (method !== 'GET') return fail('method not allowed', 405);
      const page = await env.ASSETS.fetch(new URL(ADMIN_PAGE_SOURCE, url));
      return new Response(page.body, {status: page.status, headers: HTML_HEADERS});
    }

    return new Response('Not found', {status: 404});
  }
};
