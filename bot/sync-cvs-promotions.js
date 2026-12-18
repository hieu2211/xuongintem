// Đồng bộ CTKM riêng cho chuỗi cửa hàng CVS (cửa hàng có tên bắt đầu bằng "CVS")
// Nguồn: Lark Base "CTKM CVS" (wiki GnCUwDmoXiH2Xzk6EwtlWDAXgYe → base Lpr8bnM3SaMiPksYh8RlOF3kgJb)
//
// Chọn bảng nào để đồng bộ:
//   - Mặc định: tự lấy các bảng có tên dạng "YYYY.MM ... CVS ..." (vd "2026.12 CTKM CVS .",
//     "2026.12 CTKM bổ sung CVS"). Tháng mới chỉ cần tạo bảng đúng mẫu tên là tự vào.
//   - Ghi đè: CVS_PROMO_TABLES=tblxxx,tblyyy trong .env
//
// Ghi vào bảng cvs_promotions (cấu trúc riêng, KHÔNG đụng bảng promotions của chuỗi khác).
// Lấy hết dữ liệu từ Lark trước rồi mới thay dữ liệu trong 1 transaction → Lark lỗi giữa chừng
// thì dữ liệu cũ vẫn còn nguyên, cửa hàng vẫn in được.
//
// Chạy:  node bot/sync-cvs-promotions.js            (đồng bộ vào DB)
//        node bot/sync-cvs-promotions.js --dry-run  (chỉ đọc Lark, in thống kê, không ghi DB)

const { Client } = require('pg');
require('dotenv').config({ path: __dirname + '/../.env' });

const LARK_API = 'https://open.larksuite.com/open-apis';
const CVS_BASE_TOKEN = process.env.CVS_BASE_TOKEN || 'Lpr8bnM3SaMiPksYh8RlOF3kgJb';
const CVS_TABLE_NAME_RE = /^(\d{4})\.(\d{1,2})\b.*\bCVS\b/i;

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

// Tên bảng "2026.12 CTKM CVS ." → tháng "2026.12"
function monthFromTableName(name) {
  const m = CVS_TABLE_NAME_RE.exec(String(name || '').trim());
  return m ? `${m[1]}.${m[2].padStart(2, '0')}` : null;
}

function selectCvsTables(allTables, overrideIds) {
  if (overrideIds && overrideIds.length) {
    return overrideIds.map(id => {
      const t = allTables.find(x => x.table_id === id || x.id === id);
      const name = t ? t.name : id;
      return { id, name, month: monthFromTableName(name) || name };
    });
  }
  return allTables
    .map(t => ({ id: t.table_id || t.id, name: t.name, month: monthFromTableName(t.name) }))
    .filter(t => t.month);
}

// ---------- Lark API ----------

async function getTenantAccessToken(appId, appSecret) {
  const res = await fetch(`${LARK_API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error('Lỗi lấy Token: ' + data.msg);
  return data.tenant_access_token;
}

async function larkGet(token, path) {
  const res = await fetch(`${LARK_API}${path}`, { headers: { Authorization: 'Bearer ' + token } });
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
    month_table VARCHAR(20) NOT NULL,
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
  CREATE INDEX IF NOT EXISTS idx_cvs_promotions_month ON cvs_promotions(month_table);
  CREATE INDEX IF NOT EXISTS idx_cvs_promotions_barcode ON cvs_promotions(barcode);
`;

const COLS = ['month_table', 'source_table_id', 'source_table_name', 'record_id', 'item_no', 'barcode',
  'item_name', 'business_status', 'promo_type', 'retail_price', 'promo_price', 'discount_percent',
  'discount_amount', 'promo_content', 'start_date', 'end_date', 'note'];

// Thay toàn bộ dữ liệu CVS trong 1 transaction
async function writeCvsPromotions(client, rows) {
  await client.query('BEGIN');
  try {
    await client.query(CREATE_SQL);
    await client.query('DELETE FROM cvs_promotions');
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
  if (!tables.length) throw new Error('Không tìm thấy bảng CTKM CVS nào (tên dạng "YYYY.MM ... CVS")');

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
    await writeCvsPromotions(client, rows);
    console.log(`✅ Đồng bộ CVS xong: ${rows.length} dòng từ ${tables.length} bảng.`);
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
