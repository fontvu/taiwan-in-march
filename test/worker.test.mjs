import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import worker from '../worker.js';

const adminFile = process.env.TAIWAN_ADMIN_KEY_FILE || '/opt/data/.hermes/state/taiwan-admin-key.txt';
const auth = () => ({Authorization: 'Bearer ' + readFileSync(adminFile, 'utf8')});
const origin = 'https://fontvu.github.io';
const evil = 'https://evil.example';
const host = 'https://taiwan-in-march.phoenix-flame93.workers.dev';
const api = '/api/responses';
const now = new Date('2026-12-29T12:00:00Z');
const timestamp = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const insertColumns = ['lang', 'name', 'votes_json', 'votes_text', 'destination', 'idea', 'idea_link'];
const columns = ['id', 'created_at', ...insertColumns];
const insert = `INSERT INTO responses (${insertColumns.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?)`;
const select = new RegExp(`^SELECT ${columns.join(', ')} FROM responses ORDER BY id DESC LIMIT ([0-9]+)$`);
const count = "SELECT COUNT(*) AS n FROM responses WHERE created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute')";
const remove = 'DELETE FROM responses WHERE id = ?';

function table() {
  const rows = [];
  let nextId = 1;
  const db = {
    prepare(sql) {
      function statement(params = []) {
        return {
          bind(...values) { return statement(values); },
          async run() {
            if (sql === insert) {
              assert.equal(params.length, insertColumns.length);
              rows.push({id: nextId++, created_at: timestamp(now), ...Object.fromEntries(insertColumns.map((col, i) => [col, params[i]]))});
              return {meta: {changes: 1}};
            }
            if (sql === remove) {
              assert.equal(params.length, 1);
              const index = rows.findIndex(row => row.id === params[0]);
              if (index === -1) return {meta: {changes: 0}};
              rows.splice(index, 1);
              return {meta: {changes: 1}};
            }
            assert.fail('Unexpected SQL for run: ' + sql);
          },
          async first() {
            assert.equal(sql, count);
            assert.equal(params.length, 0);
            return {n: rows.filter(row => row.created_at > timestamp(now - 60_000)).length};
          },
          async all() {
            const match = select.exec(sql);
            assert.ok(match, 'Unexpected SQL for all: ' + sql);
            assert.equal(params.length, 0);
            return {results: rows.toSorted((a, b) => b.id - a.id).slice(0, Number(match[1])).map(row => ({...row}))};
          }
        };
      }
      return statement();
    }
  };
  return {rows, db};
}

const vote = {id: 'taipei', title: 'Taipei', context: 'Day 1', value: 'yes'};
function fixture(ASSETS) {
  const {rows, db} = table();
  const request = (path, opts) => worker.fetch(new Request(host + path, opts), {DB: db, ASSETS});
  const postRaw = (body, headers = {}) => request(api, {method: 'POST', headers: {'Content-Type': 'application/json', ...headers}, body});
  const post = (body, headers) => postRaw(JSON.stringify(body), headers);
  // Seed the same table through its real INSERT behavior; a timestamp override simulates old rows.
  const seed = async (createdAt = timestamp(now)) => {
    await db.prepare(insert).bind('en', null, '[]', '', null, 'Seed', null).run();
    rows.at(-1).created_at = createdAt;
  };
  return {rows, request, postRaw, post, seed};
}

async function responseIs(response, status, body) {
  assert.equal(response.status, status);
  if (body !== undefined) assert.deepEqual(await response.json(), body);
  return response;
}

test('1. POST stores exactly the schema columns and nulls idea-only fields', async () => {
  const {post, rows} = fixture();
  await responseIs(await post({name: '', lang: 'vi', votes: [vote], destination: 'Taipei', idea_link: 'https://example.com'}), 200, {ok: true});
  assert.deepEqual(rows, [{id: 1, created_at: timestamp(now), lang: 'vi', name: null, votes_json: JSON.stringify([vote]), votes_text: 'YES | Taipei (Day 1)', destination: null, idea: null, idea_link: null}]);
});

test('2. Honeypot silently accepts bot-field and website without inserting', async () => {
  const {post, rows} = fixture();
  for (const field of ['bot-field', 'website']) {
    await responseIs(await post({[field]: '  robot  ', votes: [vote]}), 200, {ok: true});
  }
  assert.equal(rows.length, 0);
});

test('3. Empty or whitespace-only responses are rejected', async () => {
  const {post, rows} = fixture();
  await responseIs(await post({votes: [], idea: ' \t '}), 400, {error: 'empty response'});
  await responseIs(await post({votes: {0: vote}}), 400, {error: 'empty response'});
  assert.equal(rows.length, 0);
});

test('4. Content type, byte limit and malformed JSON are enforced', async () => {
  const {post, postRaw, rows} = fixture();
  await responseIs(await postRaw('{}', {'Content-Type': 'text/plain'}), 415);
  await responseIs(await postRaw('{}', {'Content-Type': 'text/plain; text=application/json'}), 415);
  await responseIs(await post({idea: 'A'.repeat(16384)}), 413);
  await responseIs(await post({idea: 'ế'.repeat(6000)}), 413);
  await responseIs(await postRaw('{broken'), 400);
  await responseIs(await postRaw('null'), 400);
  assert.equal(rows.length, 0);
  const input = '{"idea":"A"}';
  await responseIs(await postRaw(input.padEnd(16384, ' '), {'Content-Type': 'application/json; charset=utf-8'}), 200);
  assert.equal(rows.length, 1);
});

test('5. Link validation is case-insensitive for HTTP(S); fields are bounded', async () => {
  const {post, rows} = fixture();
  await responseIs(await post({idea: 'A plan', idea_link: 'javascript:alert(1)', lang: 'de'}), 200);
  const link = 'HTTPS://example.com/' + 'x'.repeat(2300);
  await responseIs(await post({name: 'n'.repeat(100), destination: 'd'.repeat(100), idea: 'i'.repeat(1500), idea_link: link}), 200);
  assert.deepEqual(rows.map(r => r.idea_link), [null, link.slice(0, 2048)]);
  assert.equal(rows[0].lang, 'en');
  assert.equal(rows[1].name.length, 80);
  assert.equal(rows[1].destination.length, 80);
  assert.equal(rows[1].idea.length, 1200);
});

test('6. Votes are cleaned, bounded and summarized server-side', async () => {
  const {post, rows} = fixture();
  const entry = {id: ' x '.repeat(50), title: 't'.repeat(230), context: 'c'.repeat(230), value: 'no', ignored: true};
  const second = {id: 'y', title: 42, context: ' A\n  B ', value: 'yes'};
  await responseIs(await post({votes: [null, [], {id: 42, value: 'yes'}, {id: 'z', value: 'YES'}, entry, second], votes_text: 'forged'}), 200);
  const expected = [{id: ('x '.repeat(50)).slice(0, 80), title: 't'.repeat(200), context: 'c'.repeat(200), value: 'no'}, {id: 'y', title: '', context: 'A B', value: 'yes'}];
  assert.deepEqual(JSON.parse(rows[0].votes_json), expected);
  assert.equal(rows[0].votes_text, `NO | ${expected[0].title} (${expected[0].context})\nYES |  (A B)`);
  await responseIs(await post({votes: Array.from({length: 70}, () => vote)}), 200);
  assert.equal(JSON.parse(rows[1].votes_json).length, 64);
});

test('7. GET requires the actual configured key and computes ordered results and totals', async () => {
  const {post, request, rows} = fixture();
  await responseIs(await post({votes: [vote]}), 200);
  await responseIs(await post({lang: 'vi', votes: [{...vote, value: 'no'}], idea: 'Another stop'}), 200);
  await responseIs(await request(api), 401);
  await responseIs(await request(api, {headers: {Authorization: 'Bearer ' + 'x'.repeat(32)}}), 401);
  await responseIs(await request(api, {headers: auth()}), 200, {ok: true, responses: [rows[1], rows[0]], totals: {responses: 2, withIdea: 1, votesYes: 1, votesNo: 1}});
});

test('8. DELETE requires auth and a strict ID, then changes stored rows', async () => {
  const {post, request, rows} = fixture();
  await responseIs(await post({votes: [vote]}), 200);
  await responseIs(await request(api + '?id=1', {method: 'DELETE'}), 401);
  for (const query of ['', '?id=0', '?id=abc', '?id=1x', '?id=%201', '?id=1e0', '?id=9007199254740993']) {
    await responseIs(await request(api + query, {method: 'DELETE', headers: auth()}), 400);
    assert.equal(rows.length, 1);
  }
  await responseIs(await request(api + '?id=1', {method: 'DELETE', headers: auth()}), 200, {ok: true, removed: 1});
  assert.equal(rows.length, 0);
  await responseIs(await request(api + '?id=1', {method: 'DELETE', headers: auth()}), 200, {ok: true, removed: 0});
});

test('9. Health and routing return the expected status and body', async () => {
  const {request} = fixture();
  const health = await request('/health');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  assert.equal(health.headers.get('cache-control'), 'no-store');
  await responseIs(await request('/no-such-route'), 404);
  for (const path of [api, '/health', '/admin']) await responseIs(await request(path, {method: 'PUT'}), 405);
});

test('10. CORS is Pages-only on POST and preflight, never on admin responses', async () => {
  const {request, post, postRaw, seed} = fixture();
  const acao = 'access-control-allow-origin';
  const check = async (response, status, expected) => {
    await responseIs(response, status);
    assert.equal(response.headers.get(acao), expected);
    assert.equal(response.headers.get('vary'), 'Origin');
  };
  await check(await post({votes: [vote]}, {Origin: origin}), 200, origin);
  await check(await post({}, {Origin: origin}), 400, origin);
  await check(await post({idea: 'x'.repeat(16400)}, {Origin: origin}), 413, origin);
  await check(await postRaw('{}', {Origin: origin, 'Content-Type': 'text/plain'}), 415, origin);
  await check(await post({votes: [vote]}, {Origin: evil}), 200, null);
  await check(await post({}, {Origin: evil}), 400, null);
  for (let i = 2; i < 40; i++) await seed();
  await check(await post({votes: [vote]}, {Origin: origin}), 429, origin);
  const preflight = await request(api, {method: 'OPTIONS', headers: {Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type'}});
  await check(preflight, 204, origin);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(preflight.headers.get('access-control-allow-headers').toLowerCase(), 'content-type');
  assert.ok(Number(preflight.headers.get('access-control-max-age')) > 0);
  assert.equal(await preflight.text(), '');
  await check(await request(api, {method: 'OPTIONS', headers: {Origin: evil}}), 204, null);
  for (const Origin of [origin, evil]) {
    const admin = await request(api, {headers: {...auth(), Origin}});
    assert.equal(admin.status, 200);
    assert.equal(admin.headers.get(acao), null);
    assert.equal(admin.headers.get('vary'), null);
  }
});

test('11. The rate limit counts the last minute, not the whole table', async () => {
  const {rows, post, seed} = fixture();
  await seed(timestamp(now - 60_000));
  await seed(timestamp(now - 120_000));
  for (let i = 0; i < 39; i++) await seed();
  await responseIs(await post({votes: [vote]}), 200);
  assert.equal(rows.length, 42);
  await responseIs(await post({votes: [vote]}), 429, {error: 'too many requests'});
  assert.equal(rows.length, 42);
});

test('12. Admin wraps the actual asset body with strict HTML headers', async () => {
  const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const {request} = fixture({async fetch(url) {
    assert.equal(url.href, host + '/admin.html');
    return new Response(html, {headers: {'cache-control': 'public', 'access-control-allow-origin': '*'}});
  }});
  const response = await request('/admin');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(await response.text(), html);
});
