// Focus Notes 同期サーバー
// Cloudflare Worker + Durable Object（SQLite）。依存ライブラリなし。
//
// GET  /state    書き込みトークンのみ。最新の状態を返す（If-None-Match 対応）
// PUT  /state    書き込みトークンのみ。{ baseRev, state }。baseRev が最新でなければ 409 と最新状態を返す
// GET  /summary  どのトークンでも可。Muse向けの要約（メモ本文は含めない）
// POST /tasks    Muse用・書き込み用トークン。新しいタスクを1件「次にやる」に追加するだけ
//
// トークン（Worker のシークレット。コードやリポジトリには置かない）
//   SYNC_WRITE_TOKEN  アプリ用。すべて
//   SYNC_READ_TOKEN   読み取り専用。GET /summary だけ
//   SYNC_MUSE_TOKEN   Muse用。GET /summary と POST /tasks だけ（任意。未設定ならこの役割は無効）

export const KEEP_GENERATIONS = 20;      // 直近20世代を残す
export const MAX_STATE_BYTES = 1_900_000; // SQLiteの1行の上限（2MB）より少し小さく
export const SUMMARY_SCHEMA = 1;          // /summary の形式を変えたら上げる
export const TASKS_PER_DAY = 20;          // POST /tasks で1日に追加できる件数（日本時間の日付ごと）
export const TITLE_MAX = 200;
export const IDEM_KEY_MAX = 200;
export const IDEM_KEEP_DAYS = 30;         // 再送の判定に使う記録を残す日数
const MAX_TASK_BODY = 10_000;

/* ---------------- Worker（入口）：認証・CORS・振り分け ---------------- */
export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    let res;
    try {
      if (!env.SYNC_WRITE_TOKEN || !env.SYNC_READ_TOKEN) {
        res = json({ error: 'not_configured', message: 'サーバーのトークンが設定されていません' }, 503);
      } else {
        const role = await authorize(request, env);
        res = await route(request, env, path, role);
      }
    } catch (e) {
      res = json({ error: 'server_error', message: 'サーバーでエラーが起きました' }, 500);
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }
};

async function route(request, env, path, role) {
  if (!role) return json({ error: 'unauthorized', message: 'トークンが正しくありません' }, 401);
  const m = request.method;
  // Muse用トークン：GET /summary と POST /tasks 以外はすべて 403（編集・完了・削除・/state など）
  if (role === 'muse' && !((path === '/summary' && m === 'GET') || (path === '/tasks' && m === 'POST'))) {
    return json({ error: 'forbidden', message: 'Muse用トークンで使えるのは GET /summary と POST /tasks だけです' }, 403);
  }
  if (path === '/tasks' || path.startsWith('/tasks/')) {
    if (role === 'read') return json({ error: 'forbidden', message: '読み取り専用トークンで使えるのは /summary だけです' }, 403);
    if (path !== '/tasks' || m !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
    return forward(request, env, '/tasks');
  }
  if (path === '/summary') {
    if (m !== 'GET') return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    return forward(request, env, '/summary');
  }
  if (path === '/state') {
    if (role !== 'write') return json({ error: 'forbidden', message: '読み取り専用トークンで使えるのは /summary だけです' }, 403);
    if (m !== 'GET' && m !== 'PUT') return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET, PUT' });
    return forward(request, env, '/state');
  }
  return json({ error: 'not_found' }, 404);
}

function forward(request, env, path) {
  const stub = env.STORE.get(env.STORE.idFromName('main'));
  const headers = new Headers();
  for (const h of ['Content-Type', 'If-None-Match']) { const v = request.headers.get(h); if (v) headers.set(h, v); }
  return stub.fetch(new Request('https://store' + path, { method: request.method, headers, body: ['PUT', 'POST'].includes(request.method) ? request.body : undefined, duplex: 'half' }));
}

/* Bearer トークンを照合して 'write' / 'read' / null を返す（長さの違い以外は比較時間が一定） */
export async function authorize(request, env) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const given = m[1].trim();
  if (await safeEqual(given, env.SYNC_WRITE_TOKEN)) return 'write';
  if (await safeEqual(given, env.SYNC_READ_TOKEN)) return 'read';
  if (env.SYNC_MUSE_TOKEN && await safeEqual(given, env.SYNC_MUSE_TOKEN)) return 'muse';
  return null;
}
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(String(b)))]);
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let d = 0; for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
  return d === 0;
}

export function corsHeaders(request, env) {
  const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin');
  const h = { Vary: 'Origin' };
  if (origin && allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, PUT, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, If-None-Match';
    h['Access-Control-Expose-Headers'] = 'ETag';
    h['Access-Control-Max-Age'] = '600';
  }
  return h;
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
}

/* ---------------- Durable Object：状態の保存（版番号はここで採番） ---------------- */
export class SyncStore {
  constructor(state, env) {
    this.env = env;
    this.sql = state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS states (rev INTEGER PRIMARY KEY, saved_at INTEGER NOT NULL, body TEXT NOT NULL)');
    // POST /tasks の再送判定と1日の件数。created=1 は実際に追加したもの
    this.sql.exec('CREATE TABLE IF NOT EXISTS task_requests (idem_key TEXT PRIMARY KEY, at INTEGER NOT NULL, day TEXT NOT NULL, created INTEGER NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL)');
  }

  latest() {
    const rows = this.sql.exec('SELECT rev, saved_at, body FROM states ORDER BY rev DESC LIMIT 1').toArray();
    return rows.length ? { rev: Number(rows[0].rev), savedAt: Number(rows[0].saved_at), body: rows[0].body } : { rev: 0, savedAt: null, body: null };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'PUT' && path === '/state') return this.put(await request.text());
    if (request.method === 'POST' && path === '/tasks') return this.addTask(await request.text());
    const cur = this.latest();
    const etag = `"r${cur.rev}"`;
    if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-store' } });
    if (path === '/state') {
      const body = `{"rev":${cur.rev},"savedAt":${cur.savedAt === null ? 'null' : cur.savedAt},"state":${cur.body ?? 'null'}}`;
      return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: etag } });
    }
    if (path === '/summary') {
      const state = cur.body ? JSON.parse(cur.body) : null;
      return json(buildSummary(state, cur.rev, Date.now(), Number(this.env.TZ_OFFSET_MINUTES ?? 540)), 200, { ETag: etag });
    }
    return json({ error: 'not_found' }, 404);
  }

  // 本文を読み終えてから、比較と書き込みを await を挟まずに行う（Durable Object 内で一度に処理される）
  put(text) {
    if (new TextEncoder().encode(text).length > MAX_STATE_BYTES) return json({ error: 'too_large', message: 'データが大きすぎます' }, 413);
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return json({ error: 'bad_json', message: 'JSONとして読めません' }, 400); }
    const problem = validate(msg);
    if (problem) return json({ error: 'bad_request', message: problem }, 400);
    const stateText = JSON.stringify(msg.state);
    if (new TextEncoder().encode(stateText).length > MAX_STATE_BYTES) return json({ error: 'too_large', message: 'データが大きすぎます' }, 413);

    const cur = this.latest();
    if (msg.baseRev !== cur.rev) {
      const body = `{"error":"conflict","rev":${cur.rev},"savedAt":${cur.savedAt === null ? 'null' : cur.savedAt},"state":${cur.body ?? 'null'}}`;
      return new Response(body, { status: 409, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: `"r${cur.rev}"` } });
    }
    const { rev, savedAt } = this.commit(cur.rev, stateText);
    return json({ rev, savedAt }, 200, { ETag: `"r${rev}"` });
  }

  commit(curRev, stateText) {
    const rev = curRev + 1, savedAt = Date.now();
    this.sql.exec('INSERT INTO states (rev, saved_at, body) VALUES (?, ?, ?)', rev, savedAt, stateText);
    this.sql.exec('DELETE FROM states WHERE rev <= ?', rev - KEEP_GENERATIONS);
    return { rev, savedAt };
  }

  // POST /tasks：本文を読み終えてから、判定と書き込みを await を挟まずに行う
  addTask(text) {
    if (new TextEncoder().encode(text).length > MAX_TASK_BODY) return json({ error: 'too_large', message: 'リクエストが大きすぎます' }, 413);
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return json({ error: 'bad_json', message: 'JSONとして読めません' }, 400); }
    const v = validateTask(msg);
    if (v.error) return json({ error: 'bad_request', message: v.error }, 400);
    const { title, due, key } = v;
    const now = Date.now(), tz = Number(this.env.TZ_OFFSET_MINUTES ?? 540), day = isoWithOffset(now, tz).slice(0, 10);

    // 1) 同じ idempotencyKey の再送：初回の結果をそのまま返す
    this.sql.exec('DELETE FROM task_requests WHERE at < ?', now - IDEM_KEEP_DAYS * 864e5);
    const prev = this.sql.exec('SELECT status, body FROM task_requests WHERE idem_key = ?', key).toArray();
    if (prev.length) return new Response(prev[0].body, { status: Number(prev[0].status), headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Idempotent-Replayed': 'true' } });

    const cur = this.latest();
    const state = cur.body ? JSON.parse(cur.body) : { v: 2, t: 0, notes: [], tasks: [], events: [], trash: [], tomb: {} };
    for (const k of ['notes', 'tasks', 'events', 'trash']) if (!Array.isArray(state[k])) state[k] = [];
    if (!state.tomb || typeof state.tomb !== 'object') state.tomb = {};
    const remember = (status, obj, created) => {
      const body = JSON.stringify(obj);
      this.sql.exec('INSERT INTO task_requests (idem_key, at, day, created, status, body) VALUES (?, ?, ?, ?, ?, ?)', key, now, day, created ? 1 : 0, status, body);
      return new Response(body, { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    };

    // 2) 同じタイトル＋同じ期限の未完了タスクがあれば、作らずにそれを返す
    const same = state.tasks.find(t => t && t.status !== 'DONE' && String(t.title || '').trim() === title && (isDate(t.due) ? t.due : null) === due);
    if (same) return remember(200, { id: String(same.id), title: same.title, status: same.status, due: isDate(same.due) ? same.due : null, rev: cur.rev, duplicate: true }, false);

    // 3) 1日の上限（実際に追加した件数で数える）
    const count = Number(this.sql.exec('SELECT COUNT(*) AS n FROM task_requests WHERE day = ? AND created = 1', day).toArray()[0].n);
    if (count >= TASKS_PER_DAY) return json({ error: 'rate_limited', message: `1日に追加できるのは${TASKS_PER_DAY}件までです` }, 429, { 'Retry-After': String(secondsUntilNextDay(now, tz)) });

    // 4) 追加：常に「次にやる」。id・日付・並び順・更新時刻はサーバーで決める
    const iso = new Date(now).toISOString();
    const id = 'm' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const order = Math.max(0, ...state.tasks.map(t => (Number.isFinite(t && t.order) ? t.order : 0))) + 1;
    state.tasks.push({ id, date: day, title, goal: '', due: due || '', excl: '', resume: '', work: '', status: 'NEXT', order, createdAt: iso, source: 'muse', src: 'muse', u: now });
    state.events = [{ id: 'e' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), taskId: id, type: 'create', ts: iso, reason: '', meta: { source: 'muse', title } }, ...state.events].slice(0, 500);
    state.t = now;
    state.v = Math.max(2, Number(state.v) || 0);
    const stateText = JSON.stringify(state);
    if (new TextEncoder().encode(stateText).length > MAX_STATE_BYTES) return json({ error: 'too_large', message: 'データが大きすぎます' }, 413);
    const { rev } = this.commit(cur.rev, stateText);
    return remember(201, { id, title, status: 'NEXT', due, rev }, true);
  }
}

/* POST /tasks の入力チェック。title・due・idempotencyKey 以外のフィールドは拒否 */
export function validateTask(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { error: 'JSONオブジェクトを送ってください' };
  const extra = Object.keys(msg).filter(k => !['title', 'due', 'idempotencyKey'].includes(k));
  if (extra.length) return { error: '使えないフィールドがあります：' + extra.join(', ') };
  if (typeof msg.title !== 'string') return { error: 'title は必須です' };
  const title = msg.title.trim();
  const len = [...title].length;
  if (len < 1 || len > TITLE_MAX) return { error: `title は1〜${TITLE_MAX}文字にしてください` };
  let due = null;
  if (msg.due !== undefined && msg.due !== null) {
    if (typeof msg.due !== 'string' || !isRealDate(msg.due)) return { error: 'due は YYYY-MM-DD の正しい日付か null にしてください' };
    due = msg.due;
  }
  if (typeof msg.idempotencyKey !== 'string' || !msg.idempotencyKey.trim() || msg.idempotencyKey.length > IDEM_KEY_MAX) return { error: `idempotencyKey は必須です（1〜${IDEM_KEY_MAX}文字）` };
  return { title, due, key: msg.idempotencyKey };
}
function isRealDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
function secondsUntilNextDay(nowMs, tzMin) {
  const local = nowMs + tzMin * 60000;
  return Math.max(1, Math.ceil((Math.floor(local / 864e5 + 1) * 864e5 - local) / 1000));
}

export function validate(msg) {
  if (!msg || typeof msg !== 'object') return '形式が違います';
  if (!Number.isInteger(msg.baseRev) || msg.baseRev < 0) return 'baseRev が必要です';
  const s = msg.state;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'state が必要です';
  for (const k of ['notes', 'tasks', 'events', 'trash']) if (!Array.isArray(s[k])) return `state.${k} が配列ではありません`;
  if (s.tasks.filter(t => t && t.status === 'NOW').length > 1) return '実行中のタスクが2件以上あります';
  return null;
}

/* ---------------- /summary（Muse向け。メモ本文・作業メモ・今回やらないこと・ゴミ箱の中身は含めない） ---------------- */
export function buildSummary(state, rev, nowMs, tzMin = 540) {
  const fmt = ms => (Number.isFinite(ms) ? isoWithOffset(ms, tzMin) : null);
  const toMs = v => (typeof v === 'number' ? v : v ? Date.parse(v) : NaN);
  const day = ms => isoWithOffset(ms, tzMin).slice(0, 10);
  const today = day(nowMs);
  const s = state || { tasks: [], notes: [], events: [], trash: [] };
  const tasks = (s.tasks || []).filter(t => t && ['NEXT', 'NOW', 'PAUSE'].includes(t.status));
  const notes = s.notes || [];
  const done = (s.trash || []).filter(x => x && x.reason === 'done' && x.item).map(x => toMs(x.item.completedAt || x.deletedAt)).filter(Number.isFinite);
  const acts = (s.events || []).filter(e => e && ['start', 'pause', 'resume', 'done'].includes(e.type)).map(e => ({ at: toMs(e.ts), type: e.type })).filter(e => Number.isFinite(e.at)).sort((a, b) => b.at - a.at);
  const inbox = notes.filter(n => n && n.kind === 'inbox');
  const oldestInbox = inbox.map(n => n.date).filter(Boolean).sort()[0] || null;
  const rank = { NOW: 0, PAUSE: 1, NEXT: 2 };
  return {
    schema: SUMMARY_SCHEMA,
    rev,
    generatedAt: fmt(nowMs),
    updatedAt: fmt(toMs(s.t)),
    timezone: offsetLabel(tzMin),
    tasks: tasks
      .slice().sort((a, b) => rank[a.status] - rank[b.status] || (a.order ?? 1e9) - (b.order ?? 1e9))
      .map(t => ({
        id: String(t.id),
        title: String(t.title || ''),
        status: t.status,
        due: isDate(t.due) ? t.due : null,
        date: isDate(t.date) ? t.date : null,
        order: Number.isFinite(t.order) ? t.order : null,
        startedAt: t.status === 'NOW' ? fmt(toMs(t.startedAt)) : null,
        resume: t.status === 'PAUSE' ? (t.resume || null) : null,
        updatedAt: fmt(toMs(t.u ?? t.updatedAt ?? t.createdAt))
      })),
    counts: {
      tasks: { next: tasks.filter(t => t.status === 'NEXT').length, now: tasks.filter(t => t.status === 'NOW').length, pause: tasks.filter(t => t.status === 'PAUSE').length },
      notes: { inbox: inbox.length, memo: notes.filter(n => n && n.kind === 'memo').length, hold: notes.filter(n => n && n.kind === 'hold').length },
      oldestInboxDate: oldestInbox
    },
    progress: { completedToday: done.filter(ms => day(ms) === today).length, lastCompletedAt: done.length ? fmt(Math.max(...done)) : null },
    lastActivity: acts.length ? { at: fmt(acts[0].at), type: acts[0].type } : null
  };
}
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
function isoWithOffset(ms, tzMin) {
  const d = new Date(ms + tzMin * 60000);
  return d.toISOString().slice(0, 19) + offsetLabel(tzMin);
}
function offsetLabel(tzMin) {
  const sign = tzMin >= 0 ? '+' : '-', a = Math.abs(tzMin);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
