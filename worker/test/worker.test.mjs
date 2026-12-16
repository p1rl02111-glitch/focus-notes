// Worker のテスト（依存なし）。実行: node --test worker/test/
// Durable Object の ctx.storage.sql を Node 内蔵の SQLite で模して、Worker 全体を通しで確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { SyncStore, buildSummary, KEEP_GENERATIONS } from '../src/index.js';

const WRITE = 'test-write-token', READ = 'test-read-token', ORIGIN = 'https://p1rl02111-glitch.github.io';

function fakeEnv(extra = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(q, ...binds) {
      const st = db.prepare(q);
      const rows = /^\s*select/i.test(q) ? st.all(...binds) : (st.run(...binds), []);
      return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error('not one'); return rows[0]; }, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    }
  };
  const env = { SYNC_WRITE_TOKEN: WRITE, SYNC_READ_TOKEN: READ, ALLOWED_ORIGIN: ORIGIN, TZ_OFFSET_MINUTES: '540', ...extra };
  const obj = new SyncStore({ storage: { sql } }, env);
  env.STORE = { idFromName: () => 'main', get: () => ({ fetch: req => obj.fetch(req) }) };
  return { env, db };
}
const call = (env, method, path, { token, body, headers = {} } = {}) => worker.fetch(new Request('https://sync.example' + path, {
  method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), Origin: ORIGIN, ...headers },
  body: body ? JSON.stringify(body) : undefined
}), env);
const state = (over = {}) => ({ v: 2, t: Date.now(), notes: [], tasks: [], events: [], trash: [], ...over });

test('トークンなし・間違いは 401', async () => {
  const { env } = fakeEnv();
  assert.equal((await call(env, 'GET', '/state')).status, 401);
  assert.equal((await call(env, 'GET', '/summary', { token: 'nope' })).status, 401);
});

test('読み取り専用トークンは /summary だけ。/state の読み書きは 403', async () => {
  const { env } = fakeEnv();
  assert.equal((await call(env, 'GET', '/summary', { token: READ })).status, 200);
  assert.equal((await call(env, 'GET', '/state', { token: READ })).status, 403);
  const r = await call(env, 'PUT', '/state', { token: READ, body: { baseRev: 0, state: state() } });
  assert.equal(r.status, 403);
  const g = await (await call(env, 'GET', '/state', { token: WRITE })).json();
  assert.equal(g.rev, 0, '読み取りトークンでは何も書かれていない');
});

test('サーバーにトークン未設定なら 503（誰も通さない）', async () => {
  const { env } = fakeEnv({ SYNC_READ_TOKEN: '' });
  assert.equal((await call(env, 'GET', '/summary', { token: READ })).status, 503);
});

test('書き込み→読み出し。版番号はサーバーが採番', async () => {
  const { env } = fakeEnv();
  const empty = await (await call(env, 'GET', '/state', { token: WRITE })).json();
  assert.deepEqual(empty, { rev: 0, savedAt: null, state: null });
  const p = await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ tasks: [{ id: 'a', title: 'A', status: 'NEXT' }] }) } });
  assert.equal(p.status, 200);
  assert.equal((await p.json()).rev, 1);
  const g = await call(env, 'GET', '/state', { token: WRITE });
  assert.equal(g.headers.get('ETag'), '"r1"');
  const j = await g.json();
  assert.equal(j.rev, 1); assert.equal(j.state.tasks[0].title, 'A');
  assert.equal((await call(env, 'GET', '/state', { token: WRITE, headers: { 'If-None-Match': '"r1"' } })).status, 304);
});

test('古い版を元にした書き込みは 409 と最新状態を返し、上書きしない', async () => {
  const { env } = fakeEnv();
  await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ notes: [{ id: 'm', body: 'Macのメモ' }] }) } });
  const r = await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ tasks: [{ id: 'i', title: 'iPhone', status: 'NEXT' }] }) } });
  assert.equal(r.status, 409);
  const j = await r.json();
  assert.equal(j.rev, 1); assert.equal(j.state.notes[0].body, 'Macのメモ');
  const g = await (await call(env, 'GET', '/state', { token: WRITE })).json();
  assert.equal(g.state.notes.length, 1, '上書きされていない');
});

test('直近20世代だけ残す', async () => {
  const { env, db } = fakeEnv();
  for (let i = 0; i < 25; i++) assert.equal((await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: i, state: state() } })).status, 200);
  const rows = db.prepare('SELECT rev FROM states ORDER BY rev').all().map(r => r.rev);
  assert.equal(rows.length, KEEP_GENERATIONS); assert.equal(rows[0], 6); assert.equal(rows.at(-1), 25);
});

test('不正な内容・大きすぎる内容は拒否', async () => {
  const { env } = fakeEnv();
  assert.equal((await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: { tasks: [] } } })).status, 400);
  assert.equal((await call(env, 'PUT', '/state', { token: WRITE, body: { state: state() } })).status, 400);
  assert.equal((await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ tasks: [{ id: 1, status: 'NOW' }, { id: 2, status: 'NOW' }] }) } })).status, 400);
  const big = state({ notes: [{ id: 'x', body: 'あ'.repeat(700_000) }] });
  assert.equal((await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: big } })).status, 413);
});

test('CORS：許可したオリジンだけに返す。preflight も通る', async () => {
  const { env } = fakeEnv();
  const ok = await call(env, 'OPTIONS', '/state');
  assert.equal(ok.status, 204); assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(ok.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  const bad = await worker.fetch(new Request('https://sync.example/summary', { headers: { Origin: 'https://evil.example', Authorization: 'Bearer ' + READ } }), env);
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
});

test('/summary：Museに必要な項目だけ。本文・作業メモ・今回やらないこと・ゴミ箱は出さない', async () => {
  const now = Date.parse('2026-12-16T03:00:00Z'); // 日本時間 12:00
  const s = state({
    t: now - 60000,
    tasks: [
      { id: 'n1', title: '次1', status: 'NEXT', order: 2, due: '2026-12-15', date: '2026-12-14', work: '作業メモ秘密', excl: 'やらない秘密', u: now - 5000 },
      { id: 'w', title: '実行中', status: 'NOW', order: 1, startedAt: '2026-12-16T02:00:00.000Z', excl: 'やらない秘密' },
      { id: 'p', title: '中断中', status: 'PAUSE', order: 3, resume: '比較表の3社目から' }
    ],
    notes: [{ id: 'a', kind: 'inbox', date: '2026-12-10', body: '本文秘密' }, { id: 'b', kind: 'inbox', date: '2026-12-12', body: '本文秘密' }, { id: 'c', kind: 'memo', body: '本文秘密' }, { id: 'd', kind: 'hold', body: '本文秘密' }],
    trash: [
      { type: 'task', reason: 'done', deletedAt: '2026-12-16T01:00:00.000Z', item: { id: 'x', title: 'ゴミ箱秘密', completedAt: '2026-12-16T01:00:00.000Z' } },
      { type: 'task', reason: 'done', deletedAt: '2026-12-15T01:00:00.000Z', item: { id: 'y', title: 'ゴミ箱秘密', completedAt: '2026-12-15T01:00:00.000Z' } },
      { type: 'note', item: { id: 'z', body: 'ゴミ箱秘密' }, deletedAt: '2026-12-16T00:00:00.000Z' }
    ],
    events: [{ id: 'e1', type: 'start', ts: '2026-12-16T02:00:00.000Z', reason: '理由秘密' }, { id: 'e0', type: 'create', ts: '2026-12-16T02:30:00.000Z' }]
  });
  const sum = buildSummary(s, 7, now, 540);
  const text = JSON.stringify(sum);
  for (const secret of ['秘密']) assert.ok(!text.includes(secret), '本文などが含まれていない');
  assert.equal(sum.schema, 1); assert.equal(sum.rev, 7);
  assert.equal(sum.generatedAt, '2026-12-16T12:00:00+09:00');
  assert.equal(sum.updatedAt, '2026-12-16T11:59:00+09:00');
  assert.deepEqual(sum.tasks.map(t => t.id), ['w', 'p', 'n1'], '実行中→中断中→次にやる（並び順）');
  assert.equal(sum.tasks[0].startedAt, '2026-12-16T11:00:00+09:00');
  assert.equal(sum.tasks[1].resume, '比較表の3社目から');
  assert.equal(sum.tasks[2].due, '2026-12-15'); assert.equal(sum.tasks[2].date, '2026-12-14'); assert.equal(sum.tasks[2].order, 2);
  assert.ok(sum.tasks[2].updatedAt.endsWith('+09:00'));
  assert.deepEqual(sum.counts, { tasks: { next: 1, now: 1, pause: 1 }, notes: { inbox: 2, memo: 1, hold: 1 }, oldestInboxDate: '2026-12-10' });
  assert.deepEqual(sum.progress, { completedToday: 1, lastCompletedAt: '2026-12-16T10:00:00+09:00' });
  assert.deepEqual(sum.lastActivity, { at: '2026-12-16T11:00:00+09:00', type: 'start' });
});

test('/summary は HTTP 経由でも読める（ETag 付き、空でも壊れない）', async () => {
  const { env } = fakeEnv();
  const r0 = await call(env, 'GET', '/summary', { token: READ });
  const e = await r0.json();
  assert.equal(e.rev, 0); assert.deepEqual(e.tasks, []);
  await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ tasks: [{ id: 'a', title: 'A', status: 'NEXT' }] }) } });
  const r = await call(env, 'GET', '/summary', { token: READ });
  assert.equal(r.headers.get('ETag'), '"r1"');
  assert.equal((await r.json()).tasks[0].title, 'A');
  assert.equal((await call(env, 'GET', '/summary', { token: READ, headers: { 'If-None-Match': '"r1"' } })).status, 304);
});
