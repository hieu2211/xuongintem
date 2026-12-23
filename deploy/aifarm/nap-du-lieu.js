// Nạp file của xuat-du-lieu.js vào DB mới, đọc từ stdin. Tất cả trong 1 transaction: lỗi thì không đổi gì.
//   node deploy/aifarm/nap-du-lieu.js [--ghi-de] < xuongtem-du-lieu.json.gz
// Không có --ghi-de thì từ chối nếu DB đã có người dùng.
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { CREATE_SQL } = require('../../bot/sync-cvs-promotions');
const q = s => '"' + s.replace(/"/g, '""') + '"';
const KIEU = /^[a-z0-9 _(),[\]]+$/i;

const DDL = {
  items: fs.readFileSync(path.join(__dirname, '../../db/schema.sql'), 'utf8'),
  cvs_promotions: CREATE_SQL,
  users: `CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, open_id VARCHAR(128) UNIQUE NOT NULL, union_id VARCHAR(128),
    name VARCHAR(255) NOT NULL, avatar_url TEXT, email VARCHAR(255), mobile VARCHAR(64), first_login_at TIMESTAMP DEFAULT NOW(),
    last_login_at TIMESTAMP DEFAULT NOW(), login_count INT DEFAULT 1, created_at TIMESTAMP DEFAULT NOW(), role VARCHAR(32) DEFAULT 'user')`,
  user_access_logs: `CREATE TABLE IF NOT EXISTS user_access_logs (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE SET NULL,
    open_id VARCHAR(128), user_name VARCHAR(255), ip_address VARCHAR(128), user_agent TEXT, action VARCHAR(64) NOT NULL, details JSONB,
    created_at TIMESTAMP DEFAULT NOW())`,
  whitelist_users: `CREATE TABLE IF NOT EXISTS whitelist_users (id SERIAL PRIMARY KEY, email VARCHAR(255) UNIQUE NOT NULL, note VARCHAR(255),
    added_by INT REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMP DEFAULT NOW())`,
};
const chiCoId = t => `CREATE TABLE IF NOT EXISTS ${q(t)} (id SERIAL PRIMARY KEY)`;

(async () => {
  const goi = [];
  for await (const x of process.stdin) goi.push(x);
  const d = JSON.parse(zlib.gunzipSync(Buffer.concat(goi)));
  // users trước, vì bảng khác trỏ tới nó
  const bang = d.bang.sort((a, b) => (b.ten === 'users') - (a.ten === 'users'));
  for (const b of bang) for (const k of b.cot) if (!KIEU.test(k.kieu)) throw new Error(`Kiểu cột lạ: ${b.ten}.${k.ten}`);
  for (const t of ['items', 'users', 'promotions', 'stores']) if (!bang.some(b => b.ten === t)) throw new Error(`File thiếu bảng ${t}`);

  const c = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432), user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD, database: process.env.DB_NAME || 'sakuko_tem' });
  await c.connect();
  await c.query('BEGIN');
  await c.query(DDL.users);
  if (!process.argv.includes('--ghi-de') && (await c.query('SELECT 1 FROM users LIMIT 1')).rowCount) throw new Error('DB mới đã có người dùng, không nạp đè');
  for (const b of bang) {
    const coId = b.cot.some(k => k.ten === 'id' && k.kieu === 'integer');
    await c.query(DDL[b.ten] || (coId ? chiCoId(b.ten) : `CREATE TABLE IF NOT EXISTS ${q(b.ten)} ()`));
    const co = new Map((await c.query(`SELECT attname, format_type(atttypid, atttypmod) AS kieu FROM pg_attribute
      WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`, [q(b.ten)])).rows.map(r => [r.attname, r.kieu]));
    for (const k of b.cot) {
      if (!co.has(k.ten)) await c.query(`ALTER TABLE ${q(b.ten)} ADD COLUMN ${q(k.ten)} ${k.kieu}`);
      else if (co.get(k.ten) !== k.kieu) await c.query(`ALTER TABLE ${q(b.ten)} ALTER COLUMN ${q(k.ten)} TYPE ${k.kieu} USING ${q(k.ten)}::${k.kieu}`);
    }
  }
  await c.query(`TRUNCATE ${bang.map(b => q(b.ten)).join(', ')} CASCADE`);
  for (const b of bang) {
    const cot = b.cot.map(k => q(k.ten)).join(', ');
    for (let i = 0; i < b.dong.length; i += 1000) {
      await c.query(`INSERT INTO ${q(b.ten)} (${cot}) SELECT ${cot} FROM json_populate_recordset(NULL::${q(b.ten)}, $1::json)`, ['[' + b.dong.slice(i, i + 1000).join(',') + ']']);
    }
    if (b.cot.some(k => k.ten === 'id')) {
      const seq = (await c.query('SELECT pg_get_serial_sequence($1, $2) AS s', [q(b.ten), 'id'])).rows[0].s;
      if (seq) await c.query(`SELECT setval($1, COALESCE((SELECT MAX(id) FROM ${q(b.ten)}), 0) + 1, false)`, [seq]);
    }
    const n = (await c.query(`SELECT COUNT(*)::int AS n FROM ${q(b.ten)}`)).rows[0].n;
    if (n !== b.dong.length) throw new Error(`${b.ten}: nạp ${n}/${b.dong.length} dòng`);
    console.log(`  ${b.ten}: ${n}/${b.dong.length} dòng`);
  }
  await c.query('COMMIT');
  await c.end();
  console.log(`Nạp xong. File được xuất lúc ${d.luc}`);
})().catch(e => { console.error('LỖI, chưa đổi gì trong DB:', e.message); process.exit(1); });
