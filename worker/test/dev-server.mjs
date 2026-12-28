// ローカル確認用：Worker を Node の HTTP サーバーで動かす（Durable Object の SQL は Node 内蔵 SQLite で代用）
// 使い方: node worker/test/dev-server.mjs <port> <許可するオリジン>
// トークンは環境変数 SYNC_WRITE_TOKEN / SYNC_READ_TOKEN / SYNC_MUSE_TOKEN で渡す（テスト用の値だけを使うこと）
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import worker, { SyncStore } from '../src/index.js';

const port = Number(process.argv[2] || 8790), origin = process.argv[3] || 'http://localhost:8771';
const db = new DatabaseSync(':memory:');
const sql = { exec(q, ...b) { const st = db.prepare(q); const rows = /^\s*select/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
const env = { SYNC_WRITE_TOKEN: process.env.SYNC_WRITE_TOKEN, SYNC_READ_TOKEN: process.env.SYNC_READ_TOKEN, SYNC_MUSE_TOKEN: process.env.SYNC_MUSE_TOKEN, ALLOWED_ORIGIN: origin, TZ_OFFSET_MINUTES: '540' };
const obj = new SyncStore({ storage: { sql } }, env);
env.STORE = { idFromName: () => 'main', get: () => ({ fetch: r => obj.fetch(r) }) };
let offline = false;
http.createServer(async (req, res) => {
  if (req.url === '/__offline') { offline = true; res.end('ok'); return; }
  if (req.url === '/__online') { offline = false; res.end('ok'); return; }
  if (offline) { req.socket.destroy(); return; }
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const r = await worker.fetch(new Request('http://localhost:' + port + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? undefined : body }), env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log('sync dev server on', port));
