// Focus Notes 同期サーバー
// Cloudflare Worker + Durable Object（SQLite）。依存ライブラリなし。
//
// GET  /state    書き込みトークンのみ。最新の状態を返す（If-None-Match 対応）
// PUT  /state    書き込みトークンのみ。{ baseRev, state }。baseRev が最新でなければ 409 と最新状態を返す
// GET  /summary  読み取り・書き込みどちらのトークンでも可。Muse向けの要約（メモ本文は含めない）
//
// トークンは Worker のシークレット SYNC_WRITE_TOKEN / SYNC_READ_TOKEN に置く。コードやリポジトリには置かない。

export const KEEP_GENERATIONS = 20;      // 直近20世代を残す
export const MAX_STATE_BYTES = 1_900_000; // SQLiteの1行の上限（2MB）より少し小さく
export const SUMMARY_SCHEMA = 1;          // /summary の形式を変えたら上げる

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
  return stub.fetch(new Request('https://store' + path, { method: request.method, headers, body: request.method === 'PUT' ? request.body : undefined, duplex: 'half' }));
}

/* Bearer トークンを照合して 'write' / 'read' / null を返す（長さの違い以外は比較時間が一定） */
export async function authorize(request, env) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const given = m[1].trim();
  if (await safeEqual(given, env.SYNC_WRITE_TOKEN)) return 'write';
  if (await safeEqual(given, env.SYNC_READ_TOKEN)) return 'read';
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
    h['Access-Control-Allow-Methods'] = 'GET, PUT, OPTIONS';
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
  }

  latest() {
    const rows = this.sql.exec('SELECT rev, saved_at, body FROM states ORDER BY rev DESC LIMIT 1').toArray();
    return rows.length ? { rev: Number(rows[0].rev), savedAt: Number(rows[0].saved_at), body: rows[0].body } : { rev: 0, savedAt: null, body: null };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'PUT' && path === '/state') return this.put(await request.text());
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
    const rev = cur.rev + 1, savedAt = Date.now();
    this.sql.exec('INSERT INTO states (rev, saved_at, body) VALUES (?, ?, ?)', rev, savedAt, stateText);
    this.sql.exec('DELETE FROM states WHERE rev <= ?', rev - KEEP_GENERATIONS);
    return json({ rev, savedAt }, 200, { ETag: `"r${rev}"` });
  }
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
