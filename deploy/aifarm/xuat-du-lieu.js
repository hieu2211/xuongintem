// Xuất toàn bộ dữ liệu của Xưởng tem trên máy chủ CŨ ra 1 file. CHỈ ĐỌC, không sửa gì trong DB.
// Chạy trong thư mục dự án (cần .env và node_modules):  node xuat-du-lieu.js
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { createRequire } = require('module');
const req = createRequire(path.join(process.cwd(), 'server.js'));
req('dotenv').config({ path: path.join(process.cwd(), '.env') });
const { Client } = req('pg');
const FILE = 'xuongtem-du-lieu.json.gz';
const q = s => '"' + s.replace(/"/g, '""') + '"';

(async () => {
  const c = new Client({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'password', database: process.env.DB_NAME || 'sakuko_tem',
  });
  await c.connect();
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const bang = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT LIKE '%\\_moi' ORDER BY 1")).rows.map(r => r.tablename);
  const out = { luc: new Date().toISOString(), bang: [] };
  for (const t of bang) {
    const cot = (await c.query(`SELECT attname AS ten, format_type(atttypid, atttypmod) AS kieu FROM pg_attribute
      WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`, ['public.' + q(t)])).rows;
    // Giờ không kèm múi giờ: quy về giờ VN, vì DB mới chạy theo giờ VN
    const sel = cot.map(k => k.kieu.startsWith('timestamp') && k.kieu.endsWith('without time zone')
      ? `(${q(k.ten)} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'Asia/Ho_Chi_Minh' AS ${q(k.ten)}` : q(k.ten)).join(', ');
    // Lấy dạng chữ để số và ngày không bị JavaScript làm tròn hay đổi giờ
    const dong = (await c.query(`SELECT row_to_json(x)::text AS j FROM (SELECT ${sel} FROM public.${q(t)}) x`)).rows.map(r => r.j);
    out.bang.push({ ten: t, cot, dong });
    console.log(`  ${t}: ${dong.length} dòng`);
  }
  await c.query('COMMIT');
  await c.end();
  fs.writeFileSync(FILE, zlib.gzipSync(JSON.stringify(out)), { mode: 0o600 });
  console.log(`Đã ghi ${FILE} (${(fs.statSync(FILE).size / 1e6).toFixed(1)} MB)`);
})().catch(e => { console.error('LỖI:', e.message); process.exit(1); });
