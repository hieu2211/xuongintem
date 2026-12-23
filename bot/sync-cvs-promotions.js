// Đồng bộ CTKM riêng cho chuỗi cửa hàng CVS (cửa hàng có tên bắt đầu bằng "CVS")
// Nguồn: Lark Base "CTKM CVS" (wiki GnCUwDmoXiH2Xzk6EwtlWDAXgYe → base Lpr8bnM3SaMiPksYh8RlOF3kgJb)
//
// Chọn bảng nào để đồng bộ:
//   - Mặc định: tự lấy MỌI bảng CTKM có tháng + năm 4 số trong tên, ví dụ:
//       "2026.12 CTKM CVS .", "2026.12 CTKM bổ sung CVS", "1.2027 CTKM CVS", "T1.2027 CTKM CVS",
//       "CTKM CVS 01/2027" ...
//     Bảng riêng từng cửa hàng dùng năm 2 số ("7.26 - CTKM CVS KHAI TRƯƠNG VPM", "11.26 - CTKM Xuân Thủy")
//     và bảng "Item list" KHÔNG bị lấy.
//     → Tháng mới (vd 1.2027) chỉ cần tạo bảng trên Lark, lần đồng bộ sau tự thêm vào.
//   - Ghi đè: CVS_PROMO_TABLES=tblxxx,tblyyy trong .env
//
// Nhãn tháng theo đúng format bảng CTKM chung: "CTKM T12.2026", "CTKM T1.2027".
// Nhiều bảng cùng tháng (bảng chính + bảng bổ sung) gộp chung 1 tháng.
//
// Ghi vào bảng cvs_promotions (cấu trúc riêng, KHÔNG đụng bảng promotions của chuỗi khác).
// Chỉ thay dữ liệu của các tháng đang có trên Lark; tháng cũ đã nạp trước đó được GIỮ NGUYÊN
// (kể cả khi bảng tháng cũ bị xoá trên Lark). Lấy hết dữ liệu từ Lark trước rồi mới ghi trong
// 1 transaction → Lark lỗi giữa chừng thì dữ liệu cũ vẫn còn nguyên, cửa hàng vẫn in được.
//
// Chạy:  npm run sync:cvs                           (đồng bộ vào DB)
//        npm run sync:cvs -- --dry-run              (chỉ đọc Lark, in danh sách bảng/tháng, không ghi DB)
// Hằng ngày: đặt CVS_SYNC_DAILY_AT=06:00 trong .env, server.js tự chạy lệnh này mỗi ngày.

const { Client } = require('pg');
const { fetchLark } = require('./lark-fetch');
const { baoKetQua } = require('./nhat-ky');
require('dotenv').config({ path: __dirname + '/../.env' });

const LARK_API = 'https://open.larksuite.com/open-apis';
const CVS_BASE_TOKEN = process.env.CVS_BASE_TOKEN || 'Lpr8bnM3SaMiPksYh8RlOF3kgJb';
// Tháng + năm 4 số trong tên bảng: "2026.12" / "2027-1" (năm trước) hoặc "1.2027" / "T01/2027" (tháng trước)
const YEAR_FIRST_RE = /(?:^|[^\d])(20\d{2})[./-](\d{1,2})(?!\d)/;
const MONTH_FIRST_RE = /(?:^|[^\d])(\d{1,2})[./-](20\d{2})(?!\d)/;

// ---------- Chuyển đổi giá trị ô Lark → giá trị DB ----------

// Ô text của Lark API có thể là chuỗi, số, hoặc mảng đoạn [{text,type}]
function toText(val) {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) {
    const s = val.map(v => (v && typeof v === 'object' ? (v.text ?? v.name ?? '') : String(v))).join('');
    return s.trim() || null;
  }
  if (typeof val === 'object') {
    if (val.text !== undefined) return String(val.text).trim() || null;
    if (val.name !== undefined) return String(val.name).trim() || null;
    if (Array.isArray(val.value)) return toText(val.value);
    return null;
  }
  const s = String(val).trim();
  return s || null;
}

function toNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const t = toText(val);
  if (t === null) return null;
  const n = parseFloat(t.replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

// Ngày Lark: số mili-giây (API HTTP) hoặc chuỗi ISO (lark-cli). Trả 'YYYY-MM-DD' theo giờ VN.
function toDate(val) {
  if (val === null || val === undefined || val === '') return null;
  let d;
  if (typeof val === 'number' || /^\d{10,13}$/.test(String(val))) {
    d = new Date(Number(val));
  } else {
    d = new Date(String(val));
  }
  if (Number.isNaN(d.getTime())) return null;
  const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  return vn.toISOString().slice(0, 10);
}

// Barcode: bỏ khoảng trắng, bỏ đuôi ".0" nếu bị lưu dạng số
function toBarcode(val) {
  const t = toText(typeof val === 'number' ? String(Math.round(val)) : val);
  if (!t) return null;
  return t.replace(/\s+/g, '').replace(/\.0+$/, '') || null;
}

function pick(fields, names) {
  for (const n of names) {
    if (fields[n] !== undefined && fields[n] !== null && fields[n] !== '') return fields[n];
  }
  return null;
}

// % chiết khấu ở Lark là tỉ lệ (0.15). Tem dùng số nguyên phần trăm (15).
function toPercent(val) {
  const n = toNumber(val);
  if (n === null) return null;
  return Math.round((n <= 1 ? n * 100 : n) * 100) / 100;
}

// Bảng chính ("2026.12 CTKM CVS .") và bảng bổ sung ("2026.12 CTKM bổ sung CVS") đặt tên cột khác nhau,
// nên mỗi trường liệt kê mọi tên cột có thể gặp.
function mapCvsRecord(fields, table) {
  const barcode = toBarcode(pick(fields, ['Mã SP2', 'Trim', 'Mã hàng', 'Barcode']));
  if (!barcode) return null;

  const retail = toNumber(pick(fields, ['Giá bán lẻ', 'Giá BL']));
  let promoPrice = toNumber(pick(fields, ['Giá KM']));
  let discountAmount = toNumber(pick(fields, ['Tiền giảm']));
  let discountPercent = toPercent(pick(fields, ['% Chiết khấu', '% Giảm giá']));
  if (promoPrice === null && retail !== null && discountAmount !== null) promoPrice = retail - discountAmount;
  if (discountAmount === null && retail !== null && promoPrice !== null) discountAmount = retail - promoPrice;
  if (discountPercent === null && retail && promoPrice !== null && promoPrice < retail) {
    discountPercent = Math.round(((retail - promoPrice) / retail) * 100);
  }

  return {
    month_table: table.month,
    month_key: table.monthKey,
    source_table_id: table.id,
    source_table_name: table.name,
    record_id: fields.record_id || null,
    item_no: toText(pick(fields, ['Mã SP', 'Items'])),
    barcode,
    item_name: toText(pick(fields, ['Tên SP', 'Tên sản phẩm'])),
    business_status: toText(pick(fields, ['Trạng thái kinh doanh', 'Trạng thái KD'])),
    promo_type: toText(pick(fields, ['Hình thức KM', 'Hình thức khuyến mại'])),
    retail_price: retail,
    promo_price: promoPrice,
    discount_percent: discountPercent,
    discount_amount: discountAmount,
    promo_content: toText(pick(fields, ['Nội dung KM CVS', 'COMBO Khuyến mại', 'Nội dung CTKM'])),
    start_date: toDate(pick(fields, ['Thời gian bắt đầu'])),
    end_date: toDate(pick(fields, ['Thời gian kết thúc', 'Thời gian KT'])),
    note: toText(pick(fields, ['Yêu cầu'])),
  };
}

// Tên bảng → { month: "CTKM T1.2027", key: "2027-01" } ; không có tháng/năm 4 số → null
function monthFromTableName(name) {
  const s = String(name || '').trim();
  if (!/CTKM|CVS/i.test(s)) return null;
  let y, m;
  let r = YEAR_FIRST_RE.exec(s);
  if (r) { y = +r[1]; m = +r[2]; } else if ((r = MONTH_FIRST_RE.exec(s))) { m = +r[1]; y = +r[2]; }
  if (!y || !m || m < 1 || m > 12) return null;
  return { month: `CTKM T${m}.${y}`, key: `${y}-${String(m).padStart(2, '0')}` };
}

function selectCvsTables(allTables, overrideIds) {
  const withMonth = t => {
    const id = t.table_id || t.id;
    const mm = monthFromTableName(t.name);
    return mm ? { id, name: t.name, month: mm.month, monthKey: mm.key } : null;
  };
  if (overrideIds && overrideIds.length) {
    return overrideIds.map(id => {
      const t = allTables.find(x => x.table_id === id || x.id === id) || { id, name: id };
      const r = withMonth(t);
      if (!r) throw new Error(`Bảng ${id} ("${t.name}") không có tháng/năm trong tên`);
      return r;
    });
  }
  return allTables.map(withMonth).filter(Boolean)
    .sort((a, b) => a.monthKey.localeCompare(b.monthKey) || a.name.localeCompare(b.name));
}

// ---------- Lark API ----------

async function getTenantAccessToken(appId, appSecret) {
  const res = await fetchLark(`${LARK_API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error('Lỗi lấy Token: ' + data.msg);
  return data.tenant_access_token;
}

async function larkGet(token, path) {
  const res = await fetchLark(`${LARK_API}${path}`, { headers: { Authorization: 'Bearer ' + token } });
  const data = await res.json();
  if (data.code !== 0) throw new Error(`Lỗi Lark ${path}: ${data.msg} (code ${data.code})`);
  return data.data;
}

async function listTables(token) {
  const out = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ page_size: '100' });
    if (pageToken) q.set('page_token', pageToken);
    const d = await larkGet(token, `/bitable/v1/apps/${CVS_BASE_TOKEN}/tables?${q}`);
    out.push(...(d.items || []));
    pageToken = d.has_more ? d.page_token : '';
  } while (pageToken);
  return out;
}

async function listRecords(token, tableId) {
  const out = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ page_size: '500' });
    if (pageToken) q.set('page_token', pageToken);
    const d = await larkGet(token, `/bitable/v1/apps/${CVS_BASE_TOKEN}/tables/${tableId}/records?${q}`);
    for (const it of d.items || []) out.push({ ...(it.fields || {}), record_id: it.record_id });
    pageToken = d.has_more ? d.page_token : '';
  } while (pageToken);
  return out;
}

// ---------- DB ----------

const CREATE_SQL = `
  CREATE TABLE IF NOT EXISTS cvs_promotions (
    id SERIAL PRIMARY KEY,
    month_table VARCHAR(30) NOT NULL,
    month_key VARCHAR(7),
    source_table_id VARCHAR(32),
    source_table_name VARCHAR(255),
    record_id VARCHAR(32),
    item_no VARCHAR(30),
    barcode VARCHAR(50) NOT NULL,
    item_name VARCHAR(255),
    business_status VARCHAR(100),
    promo_type VARCHAR(100),
    retail_price NUMERIC(18,2),
    promo_price NUMERIC(18,2),
    discount_percent NUMERIC(6,2),
    discount_amount NUMERIC(18,2),
    promo_content TEXT,
    start_date DATE,
    end_date DATE,
    note TEXT,
    synced_at TIMESTAMP DEFAULT NOW()
  );
  ALTER TABLE cvs_promotions ADD COLUMN IF NOT EXISTS month_key VARCHAR(7);
  ALTER TABLE cvs_promotions ALTER COLUMN month_table TYPE VARCHAR(30);
  CREATE INDEX IF NOT EXISTS idx_cvs_promotions_month ON cvs_promotions(month_table);
  CREATE INDEX IF NOT EXISTS idx_cvs_promotions_barcode ON cvs_promotions(barcode);
`;

const COLS = ['month_table', 'month_key', 'source_table_id', 'source_table_name', 'record_id', 'item_no', 'barcode',
  'item_name', 'business_status', 'promo_type', 'retail_price', 'promo_price', 'discount_percent',
  'discount_amount', 'promo_content', 'start_date', 'end_date', 'note'];

// Thay dữ liệu của các tháng có trong lần đồng bộ này (trong 1 transaction); tháng khác giữ nguyên.
// months: danh sách nhãn tháng đã đọc từ Lark (kể cả tháng có bảng nhưng 0 dòng → xoá sạch tháng đó).
async function writeCvsPromotions(client, rows, months) {
  const monthList = [...new Set(months || rows.map(r => r.month_table))];
  await client.query('BEGIN');
  try {
    await client.query(CREATE_SQL);
    await client.query('DELETE FROM cvs_promotions WHERE month_table = ANY($1::text[])', [monthList]);
    const BATCH = 200;
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      const params = [];
      const values = chunk.map(r => {
        const ph = COLS.map(c => { params.push(r[c]); return '$' + params.length; });
        return `(${ph.join(', ')})`;
      });
      await client.query(`INSERT INTO cvs_promotions (${COLS.join(', ')}) VALUES ${values.join(', ')}`, params);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

// ---------- Chạy ----------

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const APP_ID = process.env.LARK_APP_ID;
  const APP_SECRET = process.env.LARK_APP_SECRET;
  if (!APP_ID || !APP_SECRET) {
    console.error('❌ Thiếu LARK_APP_ID / LARK_APP_SECRET trong .env');
    process.exit(1);
  }

  const token = await getTenantAccessToken(APP_ID, APP_SECRET);
  const allTables = await listTables(token);
  const override = String(process.env.CVS_PROMO_TABLES || '').split(',').map(s => s.trim()).filter(Boolean);
  const tables = selectCvsTables(allTables, override);
  if (!tables.length) throw new Error('Không tìm thấy bảng CTKM CVS nào có tháng/năm trong tên (vd "1.2027 CTKM CVS")');
  console.log('Tháng tìm thấy trên Lark:', [...new Set(tables.map(t => t.month))].join(', '));

  const rows = [];
  for (const t of tables) {
    const records = await listRecords(token, t.id);
    let kept = 0;
    for (const f of records) {
      const r = mapCvsRecord(f, t);
      if (r) { rows.push(r); kept++; }
    }
    console.log(`• ${t.name} (${t.id}) → tháng ${t.month}: ${kept}/${records.length} dòng có barcode`);
  }

  if (dryRun) {
    console.log(`[dry-run] Tổng ${rows.length} dòng, không ghi DB.`);
    return;
  }

  const client = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 5432,
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'sakuko_tem',
  });
  await client.connect();
  try {
    const months = [...new Set(tables.map(t => t.month))];
    await writeCvsPromotions(client, rows, months);
    const all = await client.query('SELECT month_table, COUNT(*)::int AS n FROM cvs_promotions GROUP BY month_table, month_key ORDER BY month_key');
    console.log(`✅ Đồng bộ CVS xong: ${rows.length} dòng từ ${tables.length} bảng (${months.join(', ')}).`);
    baoKetQua(rows.length, months.map(m => ({ ten: m, so: rows.filter(r => r.month_table === m).length })));
    console.log('   Dữ liệu CVS trong DB:', all.rows.map(r => `${r.month_table}: ${r.n}`).join(' | '));
  } finally {
    await client.end();
  }
}

module.exports = { mapCvsRecord, monthFromTableName, selectCvsTables, writeCvsPromotions, CREATE_SQL, toDate, toText };

if (require.main === module) {
  main().catch(err => {
    console.error('❌ Lỗi đồng bộ CVS:', err.message);
    process.exit(1);
  });
}
