// Worker のテスト（依存なし）。実行: node --test worker/test/
// Durable Object の ctx.storage.sql を Node 内蔵の SQLite で模して、Worker 全体を通しで確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { SyncStore, buildSummary, KEEP_GENERATIONS, TASKS_PER_DAY } from '../src/index.js';

const WRITE = 'test-write-token', READ = 'test-read-token', MUSE = 'test-muse-token', ORIGIN = 'https://p1rl02111-glitch.github.io';

function fakeEnv(extra = {}) {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(q, ...binds) {
      const st = db.prepare(q);
      const rows = /^\s*select/i.test(q) ? st.all(...binds) : (st.run(...binds), []);
      return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error('not one'); return rows[0]; }, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    }
  };
  const env = { SYNC_WRITE_TOKEN: WRITE, SYNC_READ_TOKEN: READ, SYNC_MUSE_TOKEN: MUSE, ALLOWED_ORIGIN: ORIGIN, TZ_OFFSET_MINUTES: '540', ...extra };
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

/* ================= POST /tasks（Issue #5） ================= */
const post = (env, body, token = MUSE) => call(env, 'POST', '/tasks', { token, body });
const getState = async env => (await (await call(env, 'GET', '/state', { token: WRITE })).json());
let keyN = 0; const k = () => 'key-' + (++keyN);

test('#5 Muse用トークンでタスクを追加できる：常にNEXT・id/日付/並び順はサーバーが決める・source=muse・revが進む', async () => {
  const { env } = fakeEnv();
  await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ tasks: [{ id: 'a', title: '既存', status: 'NEXT', order: 7 }], notes: [{ id: 'n', kind: 'memo', body: '本文' }] }) } });
  const r = await post(env, { title: '  資料を送る（12/29までに）  ', due: '2026-12-29', idempotencyKey: k() });
  assert.equal(r.status, 201);
  const j = await r.json();
  assert.deepEqual(Object.keys(j).sort(), ['due', 'id', 'rev', 'status', 'title'], 'レスポンスは追加したタスクとrevだけ');
  assert.equal(j.title, '資料を送る（12/29までに）', '前後の空白を除く');
  assert.equal(j.status, 'NEXT'); assert.equal(j.due, '2026-12-29'); assert.equal(j.rev, 2);
  const g = await getState(env);
  assert.equal(g.rev, 2);
  const t = g.state.tasks.find(x => x.id === j.id);
  assert.equal(t.status, 'NEXT'); assert.equal(t.source, 'muse'); assert.equal(t.order, 8);
  assert.match(t.date, /^\d{4}-\d{2}-\d{2}$/); assert.ok(t.u > 0, '更新時刻があり、端末側のマージで扱える');
  assert.equal(g.state.notes[0].body, '本文', '既存データはそのまま');
  assert.equal(g.state.events[0].type, 'create'); assert.equal(g.state.events[0].taskId, j.id);
});

test('#5 データがまだ無いサーバーにも追加できる', async () => {
  const { env } = fakeEnv();
  const r = await post(env, { title: '最初のタスク', idempotencyKey: k() });
  assert.equal(r.status, 201); const j = await r.json();
  assert.equal(j.rev, 1); assert.equal(j.due, null);
  const g = await getState(env);
  assert.equal(g.state.tasks.length, 1); assert.deepEqual(g.state.notes, []); assert.equal(g.state.v, 2);
});

test('#5 Muse用トークンでは GET/PUT /state・編集・完了・削除などはすべて403。/summary は読める', async () => {
  const { env } = fakeEnv();
  const id = (await (await post(env, { title: 'x', idempotencyKey: k() })).json()).id;
  const cases = [
    ['GET', '/state'], ['PUT', '/state', { baseRev: 1, state: state() }],
    ['GET', '/tasks'], ['PUT', '/tasks'], ['DELETE', '/tasks'],
    ['PATCH', '/tasks/' + id, { title: '編集' }], ['PUT', '/tasks/' + id, { title: '編集' }],
    ['POST', '/tasks/' + id + '/complete'], ['DELETE', '/tasks/' + id], ['GET', '/'], ['GET', '/notes']
  ];
  for (const [m, path, body] of cases) {
    const r = await call(env, m, path, { token: MUSE, body });
    assert.equal(r.status, 403, `${m} ${path}`);
  }
  assert.equal((await call(env, 'GET', '/summary', { token: MUSE })).status, 200);
  const g = await getState(env);
  assert.equal(g.rev, 1, '403のあいだに何も書き込まれていない'); assert.equal(g.state.tasks[0].title, 'x');
});

test('#5 読み取り専用トークンは従来どおり /summary だけ（POST /tasks も403）', async () => {
  const { env } = fakeEnv();
  assert.equal((await post(env, { title: 'x', idempotencyKey: k() }, READ)).status, 403);
  assert.equal((await getState(env)).rev, 0);
});

test('#5 Muse用トークンが未設定なら、その役割は無効（ほかのトークンは普通に使える）', async () => {
  const { env } = fakeEnv({ SYNC_MUSE_TOKEN: '' });
  assert.equal((await post(env, { title: 'x', idempotencyKey: k() })).status, 401);
  assert.equal((await call(env, 'GET', '/summary', { token: READ })).status, 200);
});

test('#5 同じ idempotencyKey の再送は1件だけ。初回と同じ結果を返す', async () => {
  const { env } = fakeEnv();
  const key = k();
  const r1 = await post(env, { title: '再送テスト', idempotencyKey: key }); const j1 = await r1.json();
  const r2 = await post(env, { title: '再送テスト', idempotencyKey: key }); const j2 = await r2.json();
  assert.equal(r1.status, 201); assert.equal(r2.status, 201); assert.deepEqual(j2, j1);
  assert.equal(r2.headers.get('Idempotent-Replayed'), 'true');
  const g = await getState(env);
  assert.equal(g.state.tasks.filter(t => t.title === '再送テスト').length, 1); assert.equal(g.rev, 1);
});

test('#5 同じタイトル＋同じ期限の未完了タスクがあれば作らずに200で返す（期限が違えば別）', async () => {
  const { env } = fakeEnv();
  const a = await (await post(env, { title: '重複', due: '2026-12-29', idempotencyKey: k() })).json();
  const r = await post(env, { title: ' 重複 ', due: '2026-12-29', idempotencyKey: k() });
  assert.equal(r.status, 200); const j = await r.json();
  assert.equal(j.id, a.id); assert.equal(j.duplicate, true);
  assert.equal((await post(env, { title: '重複', due: '2026-12-30', idempotencyKey: k() })).status, 201);
  assert.equal((await post(env, { title: '重複', idempotencyKey: k() })).status, 201, '期限なしも別');
  const g = await getState(env);
  assert.equal(g.state.tasks.filter(t => t.title === '重複').length, 3);
});

test('#5 不正な入力は400（空・空白だけ・長すぎ・不正な日付・余分なフィールド・キーなし など）', async () => {
  const { env } = fakeEnv();
  const bad = [
    { title: '', idempotencyKey: k() }, { title: '   ', idempotencyKey: k() }, { title: 'あ'.repeat(201), idempotencyKey: k() },
    { title: 'x', due: '2026-02-30', idempotencyKey: k() }, { title: 'x', due: '2026/12/29', idempotencyKey: k() }, { title: 'x', due: '2026-13-01', idempotencyKey: k() },
    { title: 'x', due: 20261229, idempotencyKey: k() }, { title: 'x', idempotencyKey: k(), status: 'NOW' }, { title: 'x', idempotencyKey: k(), id: 'z' },
    { title: 'x' }, { title: 'x', idempotencyKey: '' }, { title: 'x', idempotencyKey: 'k'.repeat(201) }, { title: 123, idempotencyKey: k() }, [1, 2]
  ];
  for (const b of bad) assert.equal((await post(env, b)).status, 400, JSON.stringify(b).slice(0, 60));
  const raw = await worker.fetch(new Request('https://sync.example/tasks', { method: 'POST', headers: { Authorization: 'Bearer ' + MUSE, Origin: ORIGIN }, body: '{not json' }), env);
  assert.equal(raw.status, 400);
  assert.equal((await getState(env)).rev, 0, '何も追加されていない');
  assert.equal((await post(env, { title: 'あ'.repeat(200), due: '2028-02-29', idempotencyKey: k() })).status, 201, '200文字・うるう日はOK');
});

test('#5 1日20件まで。21件目は429。重複・再送は数えない。日付が変われば再び追加できる', async () => {
  const { env } = fakeEnv();
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse('2026-12-18T03:00:00Z'); // 日本時間 12:00
    const key0 = k();
    for (let i = 0; i < TASKS_PER_DAY; i++) assert.equal((await post(env, { title: 'T' + i, idempotencyKey: i === 0 ? key0 : k() })).status, 201, 'i=' + i);
    assert.equal((await post(env, { title: 'T0', idempotencyKey: k() })).status, 200, '重複は上限後でも200');
    assert.equal((await post(env, { title: 'T0', idempotencyKey: key0 })).status, 201, '再送は初回の結果');
    const over = await post(env, { title: '21件目', idempotencyKey: k() });
    assert.equal(over.status, 429); assert.ok(Number(over.headers.get('Retry-After')) > 0);
    assert.equal((await getState(env)).state.tasks.length, TASKS_PER_DAY);
    Date.now = () => Date.parse('2026-12-18T15:00:01Z'); // 日本時間 翌日 0:00:01
    assert.equal((await post(env, { title: '翌日', idempotencyKey: k() })).status, 201);
  } finally { Date.now = realNow; }
});

test('#5 /summary の形は変わらない（本文なし・追加したタスクも同じ項目で出る）', async () => {
  const { env } = fakeEnv();
  await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ notes: [{ id: 'n', kind: 'memo', body: '本文秘密' }] }) } });
  await post(env, { title: 'Museから', due: '2026-12-29', idempotencyKey: k() });
  const sum = await (await call(env, 'GET', '/summary', { token: MUSE })).json();
  assert.deepEqual(Object.keys(sum), ['schema', 'rev', 'generatedAt', 'updatedAt', 'timezone', 'tasks', 'counts', 'progress', 'lastActivity']);
  assert.equal(sum.schema, 1);
  assert.deepEqual(Object.keys(sum.tasks[0]), ['id', 'title', 'status', 'due', 'date', 'order', 'startedAt', 'resume', 'updatedAt']);
  assert.equal(sum.tasks[0].title, 'Museから'); assert.equal(sum.tasks[0].status, 'NEXT');
  assert.ok(!JSON.stringify(sum).includes('本文秘密')); assert.ok(!JSON.stringify(sum).includes('muse'), 'sourceなど新しい項目は出さない');
});

test('#5 端末が古い版のまま送ると409になり、Museの追加は上書きされない', async () => {
  const { env } = fakeEnv();
  const p1 = await (await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: 0, state: state({ notes: [{ id: 'n1', body: '端末のメモ' }] }) } })).json();
  await post(env, { title: 'Museの追加', idempotencyKey: k() });
  const r = await call(env, 'PUT', '/state', { token: WRITE, body: { baseRev: p1.rev, state: state({ notes: [{ id: 'n1', body: '端末のメモ' }, { id: 'n2', body: 'オフラインで追加' }] }) } });
  assert.equal(r.status, 409);
  const j = await r.json();
  assert.ok(j.state.tasks.some(t => t.title === 'Museの追加'), '409で返る最新状態にMuseのタスクが入っている（端末はこれとマージして再送する）');
});
