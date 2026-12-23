require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bwipjs = require('bwip-js');
const { CREATE_SQL: CVS_CREATE_SQL } = require('./bot/sync-cvs-promotions');
const { CREATE_SQL: SYNC_LOG_SQL, LENH: LENH_SYNC, DANG_CHAY_SQL } = require('./bot/nhat-ky');

const app = express();
const port = process.env.PORT || 4200;

// Bắt buộc có SESSION_SECRET thật (dài, ngẫu nhiên). Không có thì không khởi động,
// tránh việc ai đọc repo cũng tự ký được cookie đăng nhập.
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET.length < 32 || SESSION_SECRET === 'sakuko_lark_session_key_2026') {
  console.error('❌ Thiếu SESSION_SECRET (>= 32 ký tự, ngẫu nhiên) trong .env. Tạo bằng:');
  console.error("   node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\"");
  process.exit(1);
}

// Admin xác định theo open_id / email chính xác (KHÔNG theo tên hiển thị).
// Có thể ghi đè bằng ADMIN_OPEN_IDS / ADMIN_EMAILS (phân tách bằng dấu phẩy).
const splitList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
const ADMIN_OPEN_IDS = new Set(splitList(process.env.ADMIN_OPEN_IDS || 'ou_07ff157813f7a579760d5e076f2e0860'));
const ADMIN_EMAILS = new Set(splitList(process.env.ADMIN_EMAILS || 'hieuhv2@sakukovietnam.com.vn').map(e => e.toLowerCase()));

function isSuperAdmin(u) {
  if (!u) return false;
  return ADMIN_OPEN_IDS.has(u.open_id) || (!!u.email && ADMIN_EMAILS.has(String(u.email).toLowerCase()));
}

// Chạy sau reverse proxy (nginx/caddy) thì đặt TRUST_PROXY=1 để req.ip / req.secure đúng
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : (parseInt(process.env.TRUST_PROXY, 10) || 1));

// Cùng origin nên không cần CORS. Chỉ bật khi khai báo CORS_ORIGIN rõ ràng.
if (process.env.CORS_ORIGIN) app.use(cors({ origin: splitList(process.env.CORS_ORIGIN), credentials: true }));
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  maxAge: 0
}));
app.use(express.json());

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 5432,
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'password',
  database: process.env.DB_NAME || 'sakuko_tem',
  connectionTimeoutMillis: 5000,
});

// Khởi tạo bảng Users và User Access Logs nếu chưa có
async function initAuthTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
          id SERIAL PRIMARY KEY,
          open_id VARCHAR(128) UNIQUE NOT NULL,
          union_id VARCHAR(128),
          name VARCHAR(255) NOT NULL,
          avatar_url TEXT,
          email VARCHAR(255),
          mobile VARCHAR(64),
          first_login_at TIMESTAMP DEFAULT NOW(),
          last_login_at TIMESTAMP DEFAULT NOW(),
          login_count INT DEFAULT 1,
          created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS user_access_logs (
          id SERIAL PRIMARY KEY,
          user_id INT REFERENCES users(id) ON DELETE SET NULL,
          open_id VARCHAR(128),
          user_name VARCHAR(255),
          ip_address VARCHAR(128),
          user_agent TEXT,
          action VARCHAR(64) NOT NULL,
          details JSONB,
          created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_access_logs_user_id ON user_access_logs(user_id);
      CREATE INDEX IF NOT EXISTS idx_access_logs_created_at ON user_access_logs(created_at DESC);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(32) DEFAULT 'user';
    `);
    // Bảng CTKM riêng chuỗi CVS (dữ liệu do bot/sync-cvs-promotions.js nạp)
    await pool.query(CVS_CREATE_SQL);
    await pool.query(SYNC_LOG_SQL);
    // Đảm bảo admin gốc (theo open_id/email trong cấu hình) luôn là Admin
    await pool.query(
      `UPDATE users SET role = 'admin'
       WHERE open_id = ANY($1::text[]) OR LOWER(email) = ANY($2::text[])`,
      [[...ADMIN_OPEN_IDS], [...ADMIN_EMAILS]]
    );
  } catch (err) {
    console.error('Lỗi khởi tạo bảng auth:', err);
  }
}
initAuthTables();

// Cơ chế phiên làm việc (Session Token signed HMAC)
function createSessionToken(user) {
  const payload = JSON.stringify({
    id: user.id,
    open_id: user.open_id,
    name: user.name,
    exp: Date.now() + 30 * 24 * 60 * 60 * 1000 // 30 ngày
  });
  const b64 = Buffer.from(payload).toString('base64url');
  const hmac = crypto.createHmac('sha256', SESSION_SECRET).update(b64).digest('base64url');
  return `${b64}.${hmac}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [b64, hmac] = token.split('.');
  const expectedHmac = crypto.createHmac('sha256', SESSION_SECRET).update(b64).digest('base64url');
  const a = Buffer.from(String(hmac || ''));
  const b = Buffer.from(expectedHmac);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (!payload || typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function getCookie(req, name) {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch (e) { return null; }
}

function cookieOpts(req, maxAge) {
  return { httpOnly: true, maxAge, path: '/', sameSite: 'lax', secure: !!req.secure };
}

function clientIp(req) {
  return String(req.ip || req.socket.remoteAddress || '');
}

// Middleware: bắt buộc đăng nhập cho các API dữ liệu
function requireAuth(req, res, next) {
  const session = verifySessionToken(getCookie(req, 'sakuko_session'));
  if (!session) return res.status(401).json({ error: 'Chưa đăng nhập' });
  req.session = session;
  next();
}

// Middleware: bắt buộc Admin (đọc quyền từ DB, không tin payload cookie)
async function requireAdmin(req, res, next) {
  try {
    const r = await pool.query('SELECT id, role, email, open_id FROM users WHERE id = $1', [req.session.id]);
    const u = r.rows[0];
    if (!u) return res.status(403).json({ error: 'Không tìm thấy tài khoản người dùng' });
    if (isSuperAdmin(u) && u.role !== 'admin') {
      await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [u.id]);
      u.role = 'admin';
    }
    if (u.role !== 'admin') return res.status(403).json({ error: 'Chỉ dành cho Admin' });
    req.adminUser = u;
    next();
  } catch (err) {
    console.error('Lỗi kiểm tra quyền admin:', err);
    res.status(500).json({ error: 'DB error' });
  }
}

// Mọi API dữ liệu cần đăng nhập, trừ các endpoint đăng nhập/đăng xuất
const PUBLIC_API = new Set(['/auth/lark/login', '/auth/lark/callback', '/auth/me', '/auth/logout']);
app.use('/api', (req, res, next) => (PUBLIC_API.has(req.path) ? next() : requireAuth(req, res, next)));


// Thư mục lưu trữ vĩnh viễn barcode trên ổ cứng máy chủ
const barcodeCacheDir = path.join(__dirname, 'cache_barcodes');
if (!fs.existsSync(barcodeCacheDir)) {
    try {
        fs.mkdirSync(barcodeCacheDir, { recursive: true });
    } catch (e) {
        console.error('Không thể tạo thư mục cache_barcodes:', e);
    }
}

// Bộ nhớ đệm RAM siêu nhanh cho các mã vừa dùng
const barcodeCache = new Map();

// API tạo Barcode đa tầng (RAM Cache -> Disk Cache -> bwip-js Local Render)
// Mặc định luôn là chuẩn Code 128 theo yêu cầu thực tế của cửa hàng và máy quét
const BARCODE_TYPES = new Set(['code128', 'ean13', 'ean8', 'upca', 'upce', 'itf14', 'gs1-128', 'qrcode']);
function intInRange(v, min, max, def) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(max, Math.max(min, n));
}

app.get('/api/barcode', async (req, res) => {
  const text = req.query.text;
  // Giới hạn tham số để không ai sinh được ảnh khổng lồ làm treo/đầy máy chủ
  const scale = intInRange(req.query.scale, 1, 10, 5);
  const height = intInRange(req.query.height, 1, 40, 10);
  const textsize = intInRange(req.query.textsize, 0, 30, 10);
  const paddingwidth = intInRange(req.query.paddingwidth, 0, 30, 8);
  const paddingheight = intInRange(req.query.paddingheight, 0, 30, 2);

  if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).send('Missing text parameter');
  }

  const cleanText = text.trim();
  if (cleanText.length > 64) {
      return res.status(400).send('Barcode text too long');
  }
  // Ưu tiên bcid do client chỉ định (trong danh sách cho phép), mặc định là code128
  const bcid = BARCODE_TYPES.has(req.query.bcid) ? req.query.bcid : 'code128';

  const cacheKey = `${cleanText}_${bcid}_${scale}_${height}_${textsize}_${paddingwidth}_${paddingheight}`;
  // Tên file theo hash để 2 mã khác nhau (vd "A B" và "A_B") không đè lên nhau
  const safeFileName = crypto.createHash('sha256').update(cacheKey).digest('hex') + '.png';
  const filePath = path.join(barcodeCacheDir, safeFileName);

  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'private, max-age=31536000, immutable');

  // TẦNG 1: Kiểm tra RAM cache (tốc độ 0ms)
  if (barcodeCache.has(cacheKey)) {
      return res.send(barcodeCache.get(cacheKey));
  }

  // TẦNG 2: Kiểm tra Disk cache trên ổ cứng
  try {
      if (fs.existsSync(filePath)) {
          const diskBuffer = await fs.promises.readFile(filePath);
          if (barcodeCache.size < 10000) barcodeCache.set(cacheKey, diskBuffer);
          return res.send(diskBuffer);
      }
  } catch (readErr) {
      console.warn('Lỗi đọc disk cache barcode:', readErr);
  }

  // TẦNG 3: Sinh mã cục bộ trực tiếp bằng bwip-js
  try {
      let buffer;
      try {
        const bwipOptions = {
            bcid: bcid,
            text: cleanText,
            scale: scale,
            height: height,
            includetext: true,
            backgroundcolor: 'ffffff',
            paddingwidth: paddingwidth,
            paddingheight: paddingheight
        };
        if (textsize) bwipOptions.textsize = textsize;
        if (bcid === 'code128') bwipOptions.textxalign = 'center';
        buffer = await bwipjs.toBuffer(bwipOptions);
      } catch (genErr) {
        if (bcid !== 'code128') {
          console.warn(`Lỗi tạo mã ${bcid} cho '${cleanText}', chuyển sang code128:`, genErr.message);
          buffer = await bwipjs.toBuffer({
              bcid: 'code128',
              text: cleanText,
              scale: scale,
              height: height,
              includetext: true,
              backgroundcolor: 'ffffff',
              paddingwidth: paddingwidth,
              paddingheight: paddingheight,
              textxalign: 'center',
              textsize: textsize
          });
        } else {
          throw genErr;
        }
      }

      // Lưu song song vào RAM cache
      if (barcodeCache.size >= 10000) {
          const firstKey = barcodeCache.keys().next().value;
          barcodeCache.delete(firstKey);
      }
      barcodeCache.set(cacheKey, buffer);

      // Lưu bất đồng bộ xuống ổ cứng
      fs.promises.writeFile(filePath, buffer).catch(writeErr => {
          console.error('Lỗi ghi disk cache barcode:', writeErr);
      });

      return res.send(buffer);
  } catch (err) {
      console.error('Lỗi khi tạo barcode cục bộ:', err);
      res.status(500).send('Error generating barcode');
  }
});

// API tìm kiếm sản phẩm (hỗ trợ search theo tên hoặc mã vạch)
app.get('/api/products', async (req, res) => {
  const q = req.query.q || '';
  try {
    let result;
    if (q) {
      result = await pool.query(
        `SELECT item_no, item_name as name, retail_price as price, barcode, 
                uom as unit, category_name, is_synced_app_web 
         FROM items 
         WHERE item_name ILIKE $1 OR barcode ILIKE $1
         LIMIT 30`,
        [`%${q}%`]
      );
    } else {
      result = await pool.query(
        `SELECT item_no, item_name as name, retail_price as price, barcode, 
                uom as unit, category_name, is_synced_app_web 
         FROM items`
      );
    }
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Cửa hàng chuỗi CVS (tên bắt đầu bằng "CVS") dùng bảng CTKM riêng: cvs_promotions
function isCvsStore(storeName) {
  return /^CVS\b/i.test(String(storeName || '').trim());
}

const CVS_PROMO_SELECT = `
  SELECT barcode, item_no, item_name, business_status, promo_type,
         retail_price::float8 AS retail_price, promo_price::float8 AS promo_price,
         discount_percent::float8 AS discount_percent, discount_amount::float8 AS discount_amount,
         promo_content, note,
         TO_CHAR(start_date, 'DD/MM/YYYY') AS start_date,
         TO_CHAR(end_date, 'DD/MM/YYYY') AS end_date,
         month_table, source_table_name
  FROM cvs_promotions`;

// Lấy danh sách tháng có khuyến mãi (?store_name=CVS... → tháng của CTKM CVS, mới nhất trước)
app.get('/api/months', async (req, res) => {
  try {
    if (isCvsStore(req.query.store_name)) {
      res.set('X-Promo-Source', 'cvs');
      const r = await pool.query(
        'SELECT month_table, MAX(month_key) AS k FROM cvs_promotions GROUP BY month_table ORDER BY k DESC NULLS LAST, month_table DESC'
      );
      return res.json(r.rows.map(x => x.month_table));
    }
    const result = await pool.query('SELECT DISTINCT month_table FROM promotions ORDER BY month_table');
    res.json(result.rows.map(r => r.month_table));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Lấy danh sách cửa hàng
app.get('/api/stores', async (req, res) => {
  try {
    const result = await pool.query('SELECT store_name, layer02 FROM stores ORDER BY store_name');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Lấy danh sách sản phẩm khuyến mãi theo tháng và loại
app.get('/api/promotions', async (req, res) => {
  const { month, type, store_name, store_layer02 } = req.query;
  try {
    // Chuỗi CVS: lấy từ bảng CTKM riêng (cùng định dạng trả về với bảng promotions chung)
    if (isCvsStore(store_name)) {
      res.set('X-Promo-Source', 'cvs');
      const p = [];
      let q = CVS_PROMO_SELECT + ' WHERE 1=1';
      if (month) { p.push(month); q += ` AND month_table = $${p.length}`; }
      if (type && type !== 'Tất cả') { p.push(`%${type}%`); q += ` AND promo_type ILIKE $${p.length}`; }
      q += ' ORDER BY source_table_name, item_name';
      const r = await pool.query(q, p);
      return res.json(r.rows);
    }

    let query = 'SELECT * FROM promotions WHERE 1=1';
    const params = [];
    
    if (month) {
      params.push(month);
      query += ` AND month_table = $${params.length}`;
    }
    
    if (type && type !== 'Tất cả') {
      params.push(`%${type}%`);
      query += ` AND promo_type ILIKE $${params.length}`;
    }
    
    if (store_name) {
      let layerQuery = '';
      let sNameLikeIdx = params.length + 1;
      
      if (store_layer02) {
        params.push(`%${store_name}%`);
        params.push(store_layer02);
        layerQuery = `OR (TRIM(scope) = 'HN' AND $${params.length}::text = 'ALL-SKK Store')`;
      } else {
        params.push(store_name);
        const sNameIdx = params.length;
        params.push(`%${store_name}%`);
        sNameLikeIdx = params.length;
        layerQuery = `OR (TRIM(scope) = 'HN' AND (SELECT layer02 FROM stores WHERE store_name = $${sNameIdx}::text LIMIT 1) = 'ALL-SKK Store')`;
      }
      
      query += ` AND (
        TRIM(scope) = 'Toàn hệ thống' 
        ${layerQuery}
        OR scope ILIKE $${sNameLikeIdx}::text
      )`;
    }

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('ERROR in /api/promotions:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ==========================================
// 1. CÁC API XÁC THỰC LARK OAUTH 2.0 (SSO)
// ==========================================

// Endpoint khởi tạo đăng nhập bằng Lark
app.get('/api/auth/lark/login', (req, res) => {
  const redirectUri = process.env.LARK_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/auth/lark/callback`;
  const state = crypto.randomBytes(16).toString('hex');
  // Lưu state vào cookie để đối chiếu ở callback (chống login CSRF)
  res.cookie('lark_oauth_state', state, cookieOpts(req, 10 * 60 * 1000));
  const authUrl = `https://open.larksuite.com/open-apis/authen/v1/authorize?app_id=${encodeURIComponent(process.env.LARK_APP_ID || '')}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
  res.redirect(authUrl);
});

// Endpoint Callback khi người dùng đồng ý uỷ quyền trên Lark
app.get('/api/auth/lark/callback', async (req, res) => {
  const code = req.query.code;
  const error = req.query.error;
  const expectedState = getCookie(req, 'lark_oauth_state');
  res.clearCookie('lark_oauth_state', { path: '/' });
  if (error || !code) {
    console.error('Lark OAuth callback error:', error);
    return res.redirect('/?error=' + encodeURIComponent(error || 'missing_code'));
  }
  const gotState = String(req.query.state || '');
  if (!expectedState || gotState.length !== expectedState.length ||
      !crypto.timingSafeEqual(Buffer.from(gotState), Buffer.from(expectedState))) {
    return res.redirect('/?error=invalid_state');
  }

  try {
    // 1. Lấy app_access_token từ Lark
    const tokenRes = await fetchLark('https://open.larksuite.com/open-apis/auth/v3/app_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: process.env.LARK_APP_ID,
        app_secret: process.env.LARK_APP_SECRET
      })
    });
    const tokenData = await tokenRes.json();
    if (tokenData.code !== 0) {
      throw new Error('Lỗi lấy app_access_token: ' + tokenData.msg);
    }
    const appAccessToken = tokenData.app_access_token;

    // 2. Đổi mã code lấy user_access_token qua OIDC endpoint
    const oidcRes = await fetchLark('https://open.larksuite.com/open-apis/authen/v1/oidc/access_token', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${appAccessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: code
      })
    });
    const oidcData = await oidcRes.json();
    if (oidcData.code !== 0) {
      throw new Error('Lỗi đổi mã code Lark: ' + (oidcData.message || oidcData.msg));
    }
    const userAccessToken = oidcData.data.access_token;

    // 3. Lấy thông tin tài khoản người dùng Lark
    const userRes = await fetchLark('https://open.larksuite.com/open-apis/authen/v1/user_info', {
      headers: { 'Authorization': `Bearer ${userAccessToken}` }
    });
    const userData = await userRes.json();
    if (userData.code !== 0) {
      throw new Error('Lỗi lấy user_info từ Lark: ' + userData.msg);
    }
    const profile = userData.data;

    // 4. Lưu hoặc cập nhật người dùng vào bảng users
    // QUY TẮC: Mọi người dùng đăng nhập Lark đều được sử dụng ngay (vai trò mặc định là Nhân viên)
    // Admin gốc xác định theo open_id/email trong cấu hình (ADMIN_OPEN_IDS / ADMIN_EMAILS)
    const defaultRole = isSuperAdmin(profile) ? 'admin' : 'user';

    const upsertQuery = `
      INSERT INTO users (open_id, union_id, name, avatar_url, email, mobile, role, first_login_at, last_login_at, login_count)
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW(), 1)
      ON CONFLICT (open_id) DO UPDATE SET
        name = EXCLUDED.name,
        avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
        email = COALESCE(EXCLUDED.email, users.email),
        mobile = COALESCE(EXCLUDED.mobile, users.mobile),
        role = CASE 
          WHEN $7 = 'admin' THEN 'admin'
          ELSE COALESCE(users.role, 'user')
        END,
        last_login_at = NOW(),
        login_count = users.login_count + 1
      RETURNING id, open_id, name, avatar_url, email, role, login_count;
    `;
    const dbUserRes = await pool.query(upsertQuery, [
      profile.open_id,
      profile.union_id || null,
      profile.name || profile.en_name || 'Người dùng Lark',
      profile.avatar_url || profile.avatar_thumb || null,
      profile.email || null,
      profile.mobile || null,
      defaultRole
    ]);
    const user = dbUserRes.rows[0];

    // 5. Ghi nhận log đăng nhập
    const ua = req.headers['user-agent'] || '';
    await pool.query(
      `INSERT INTO user_access_logs (user_id, open_id, user_name, ip_address, user_agent, action, details)
       VALUES ($1, $2, $3, $4, $5, 'LOGIN', $6)`,
      [user.id, user.open_id, user.name, clientIp(req), String(ua), JSON.stringify({ via: 'lark_oauth', role: user.role })]
    );

    // 6. Cấp cookie phiên làm việc
    const token = createSessionToken(user);
    res.cookie('sakuko_session', token, cookieOpts(req, 30 * 24 * 60 * 60 * 1000));

    res.redirect('/');
  } catch (err) {
    console.error('Lỗi quy trình Lark OAuth:', err);
    res.redirect('/?error=login_failed');
  }
});

// Endpoint kiểm tra người dùng hiện tại (Kèm cờ isAdmin)
app.get('/api/auth/me', async (req, res) => {
  const token = getCookie(req, 'sakuko_session');
  const session = verifySessionToken(token);
  if (!session) {
    return res.json({ loggedIn: false });
  }
  try {
    const userRes = await pool.query(
      'SELECT id, open_id, name, avatar_url, email, role, login_count, last_login_at FROM users WHERE id = $1',
      [session.id]
    );
    if (userRes.rows.length === 0) {
      return res.json({ loggedIn: false });
    }
    const user = userRes.rows[0];
    const isAdmin = isSuperAdmin(user) || user.role === 'admin';

    res.json({
      loggedIn: true,
      user: {
        ...user,
        role: isAdmin ? 'admin' : (user.role || 'user'),
        isAdmin
      }
    });
  } catch (err) {
    console.error('Lỗi truy vấn auth/me:', err);
    res.status(500).json({ loggedIn: false, error: 'DB error' });
  }
});

// Endpoint đăng xuất
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('sakuko_session', { path: '/' });
  res.json({ success: true });
});

// ==========================================
// 2. CÁC API TRACKING LƯỢT TRUY CẬP & HOẠT ĐỘNG
// ==========================================

// Ghi nhận một hành vi (ví dụ bấm in tem, xuất excel, xem trang...)
const TRACKING_ACTIONS = new Set(['VISIT', 'PRINT_TEM', 'EXPORT_EXCEL']);
app.post('/api/tracking/action', async (req, res) => {
  const session = req.session; // đã qua requireAuth
  const { action, details } = req.body || {};
  const act = TRACKING_ACTIONS.has(action) ? action : 'VISIT';
  const detailsJson = JSON.stringify(details && typeof details === 'object' ? details : {});
  if (detailsJson.length > 4000) return res.status(400).json({ error: 'details quá lớn' });
  const ua = String(req.headers['user-agent'] || '').slice(0, 500);

  try {
    await pool.query(
      `INSERT INTO user_access_logs (user_id, open_id, user_name, ip_address, user_agent, action, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [session.id, session.open_id, session.name, clientIp(req), ua, act, detailsJson]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Lỗi ghi tracking action:', err);
    res.status(500).json({ error: 'DB error' });
  }
});

// Thống kê tổng hợp lượt truy cập & danh sách hoạt động (Chỉ Admin + Lọc theo ngày)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
app.get('/api/tracking/stats', requireAdmin, async (req, res) => {
  // Bộ lọc theo ngày (startDate, endDate: YYYY-MM-DD)
  const startDate = DATE_RE.test(req.query.startDate || '') ? req.query.startDate : null;
  const endDate = DATE_RE.test(req.query.endDate || '') ? req.query.endDate : null;
  let dateFilterLogs = '';
  let dateFilterPrints = '';
  let dateFilterLogins = '';
  const params = [];

  if (startDate && endDate) {
    params.push(`${startDate} 00:00:00`);
    params.push(`${endDate} 23:59:59`);
    dateFilterLogs = `AND created_at >= $1 AND created_at <= $2`;
    dateFilterPrints = `AND l.created_at >= $1 AND l.created_at <= $2`;
    dateFilterLogins = `WHERE action = 'LOGIN' AND created_at >= $1 AND created_at <= $2`;
  } else if (startDate) {
    params.push(`${startDate} 00:00:00`);
    dateFilterLogs = `AND created_at >= $1`;
    dateFilterPrints = `AND l.created_at >= $1`;
    dateFilterLogins = `WHERE action = 'LOGIN' AND created_at >= $1`;
  } else if (endDate) {
    params.push(`${endDate} 23:59:59`);
    dateFilterLogs = `AND created_at <= $1`;
    dateFilterPrints = `AND l.created_at <= $1`;
    dateFilterLogins = `WHERE action = 'LOGIN' AND created_at <= $1`;
  } else {
    dateFilterLogins = `WHERE action = 'LOGIN'`;
  }

  try {
    const totalUsersRes = await pool.query('SELECT COUNT(*) as count FROM users');
    const totalLoginsRes = await pool.query(`SELECT COUNT(*) as count FROM user_access_logs ${dateFilterLogins}`, params);
    const totalPrintsRes = await pool.query(
      `SELECT COUNT(*) as count FROM user_access_logs WHERE action = 'PRINT_TEM' ${dateFilterLogs}`,
      params
    );

    const usersQuery = `
      SELECT 
        u.id, u.open_id, u.name, u.avatar_url, u.email, u.role, u.login_count, u.first_login_at, u.last_login_at,
        COALESCE(COUNT(l.id) FILTER (WHERE l.action = 'PRINT_TEM' ${dateFilterPrints}), 0)::int as print_count
      FROM users u
      LEFT JOIN user_access_logs l ON u.id = l.user_id
      GROUP BY u.id
      ORDER BY u.last_login_at DESC
    `;
    const usersRes = await pool.query(usersQuery, params);

    const logsQuery = `
      SELECT id, user_id, user_name, action, details, ip_address, created_at
      FROM user_access_logs
      WHERE 1=1 ${dateFilterLogs}
      ORDER BY created_at DESC
      LIMIT 1000
    `;
    const logsRes = await pool.query(logsQuery, params);

    res.json({
      summary: {
        totalUsers: parseInt(totalUsersRes.rows[0].count, 10),
        totalLogins: parseInt(totalLoginsRes.rows[0].count, 10),
        totalPrints: parseInt(totalPrintsRes.rows[0].count, 10)
      },
      users: usersRes.rows.map(u => {
        const superAdmin = isSuperAdmin(u);
        return { ...u, isSuperAdmin: superAdmin, isAdmin: superAdmin || u.role === 'admin' };
      }),
      recentLogs: logsRes.rows
    });
  } catch (err) {
    console.error('Lỗi lấy thống kê tracking:', err);
    res.status(500).json({ error: 'DB error' });
  }
});

// Endpoint cho phép Admin phân quyền: thăng cấp Admin hoặc chuyển về Nhân viên
app.post('/api/tracking/set-role', requireAdmin, async (req, res) => {
  const { newRole } = req.body || {};
  const targetUserId = parseInt((req.body || {}).targetUserId, 10);
  if (!Number.isInteger(targetUserId)) {
    return res.status(400).json({ error: 'Người dùng không hợp lệ' });
  }
  if (!['admin', 'user'].includes(newRole)) {
    return res.status(400).json({ error: 'Quyền không hợp lệ' });
  }

  try {
    // Không cho phép hạ quyền Admin gốc
    const targetCheck = await pool.query('SELECT open_id, email FROM users WHERE id = $1', [targetUserId]);
    if (targetCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Không tìm thấy người dùng' });
    }
    if (isSuperAdmin(targetCheck.rows[0]) && newRole !== 'admin') {
      return res.status(400).json({ error: 'Không thể hạ quyền Admin gốc' });
    }

    await pool.query('UPDATE users SET role = $1 WHERE id = $2', [newRole, targetUserId]);
    res.json({ success: true });
  } catch (err) {
    console.error('Lỗi đổi quyền:', err);
    res.status(500).json({ error: 'DB error' });
  }
});

// Nhật ký đồng bộ Lark (Chỉ Admin). from/to: YYYY-MM-DD theo giờ VN
app.get('/api/sync/logs', requireAdmin, async (req, res) => {
  const from = DATE_RE.test(req.query.from || '') ? req.query.from : null;
  const to = DATE_RE.test(req.query.to || '') ? req.query.to : null;
  try {
    const logs = await pool.query(
      `SELECT id, luot, nguon, nguoi, lenh, trang_thai, so_lan, so_dong, ket_qua, loi, bat_dau, ket_thuc, tao_luc,
              to_char(tao_luc AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS ngay
       FROM sync_logs
       WHERE ($1::text IS NULL OR tao_luc >= ($1::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
         AND ($2::text IS NULL OR tao_luc < ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
       ORDER BY tao_luc DESC, id LIMIT 2000`, [from, to]);
    const dangChay = (await pool.query(DANG_CHAY_SQL)).rows[0].dang_chay;
    // Không còn lượt nào chạy mà dòng vẫn dở dang: lượt đó đã bị ngắt (tắt máy, cập nhật bản mới)
    if (!dangChay) for (const l of logs.rows) {
      if (l.trang_thai === 'cho' || l.trang_thai === 'dang_chay') { l.trang_thai = 'loi'; l.loi = 'Bị ngắt giữa chừng'; }
    }
    res.json({
      dangChay,
      homNay: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
      gioChay: process.env.DONG_BO_LUC || null,
      logs: logs.rows
    });
  } catch (err) {
    console.error('Lỗi lấy nhật ký đồng bộ:', err);
    res.status(500).json({ error: 'DB error' });
  }
});

// Admin bấm đồng bộ tay: { lenh } để chạy một luồng, bỏ trống để chạy cả 4. Tiến độ xem ở /api/sync/logs
let dangGoiSync = false;
app.post('/api/sync/run', requireAdmin, async (req, res) => {
  const lenh = (req.body || {}).lenh;
  if (lenh !== undefined && !LENH_SYNC.includes(lenh)) return res.status(400).json({ error: 'Luồng đồng bộ không hợp lệ' });
  if (dangGoiSync) return res.status(409).json({ error: 'Đang có một lượt đồng bộ chạy, vui lòng chờ xong' });
  dangGoiSync = true;
  try {
    if ((await pool.query(DANG_CHAY_SQL)).rows[0].dang_chay) {
      dangGoiSync = false;
      return res.status(409).json({ error: 'Đang có một lượt đồng bộ chạy, vui lòng chờ xong' });
    }
    const ten = (await pool.query('SELECT name FROM users WHERE id = $1', [req.adminUser.id])).rows[0].name;
    const args = [path.join(__dirname, 'bot', 'dong-bo-hang-ngay.js'), '--ngay', `--nguoi=${ten}`];
    if (lenh) args.push(`--lenh=${lenh}`);
    const p = spawn(process.execPath, args, { cwd: __dirname, stdio: ['ignore', 'inherit', 'inherit'] });
    p.on('error', e => { dangGoiSync = false; console.error('Không chạy được đồng bộ:', e.message); });
    p.on('exit', () => { dangGoiSync = false; });
    res.status(202).json({ success: true });
  } catch (err) {
    dangGoiSync = false;
    console.error('Lỗi chạy đồng bộ tay:', err);
    res.status(500).json({ error: 'Không chạy được đồng bộ' });
  }
});

// Log chi tiết của một lệnh (Chỉ Admin)
app.get('/api/sync/logs/:id', requireAdmin, async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  try {
    const r = await pool.query('SELECT log FROM sync_logs WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Không tìm thấy' });
    res.json({ log: r.rows[0].log || '' });
  } catch (err) {
    console.error('Lỗi lấy log đồng bộ:', err);
    res.status(500).json({ error: 'DB error' });
  }
});

// ==========================================
// 3. ĐỒNG BỘ CTKM CVS HẰNG NGÀY
// ==========================================
// Đặt CVS_SYNC_DAILY_AT=HH:MM (giờ Việt Nam) trong .env để server tự chạy bot/sync-cvs-promotions.js
// mỗi ngày. Bảng tháng mới trên Lark (vd "1.2027 CTKM CVS") sẽ tự được thêm vào ở lần chạy kế tiếp.
const { execFile, spawn } = require('child_process');
let cvsSyncRunning = false;

function runCvsSync() {
  if (cvsSyncRunning) return;
  cvsSyncRunning = true;
  console.log(`[sync-cvs] Bắt đầu đồng bộ CTKM CVS lúc ${new Date().toISOString()}`);
  execFile(process.execPath, [path.join(__dirname, 'bot', 'sync-cvs-promotions.js')],
    { cwd: __dirname, timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 },
    (err, stdout, stderr) => {
      cvsSyncRunning = false;
      if (stdout) console.log('[sync-cvs] ' + stdout.trim().replace(/\n/g, '\n[sync-cvs] '));
      if (err) console.error('[sync-cvs] Lỗi:', (stderr || err.message).trim());
    });
}

// Số mili-giây tới lần HH:MM (giờ VN, UTC+7) kế tiếp
function msUntilVnTime(hh, mm) {
  const VN = 7 * 60 * 60 * 1000;
  const nowVn = new Date(Date.now() + VN);
  const next = new Date(Date.UTC(nowVn.getUTCFullYear(), nowVn.getUTCMonth(), nowVn.getUTCDate(), hh, mm));
  if (next <= nowVn) next.setUTCDate(next.getUTCDate() + 1);
  return next - nowVn;
}

function scheduleDailyCvsSync() {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(process.env.CVS_SYNC_DAILY_AT || '').trim());
  if (!m || +m[1] > 23 || +m[2] > 59) {
    if (process.env.CVS_SYNC_DAILY_AT) console.warn('[sync-cvs] CVS_SYNC_DAILY_AT không hợp lệ (cần HH:MM), bỏ qua lịch.');
    return;
  }
  const hh = +m[1], mm = +m[2];
  const planNext = () => {
    const wait = msUntilVnTime(hh, mm);
    console.log(`[sync-cvs] Lần đồng bộ CVS kế tiếp sau ${Math.round(wait / 60000)} phút (${m[0]} giờ VN).`);
    setTimeout(() => { runCvsSync(); planNext(); }, wait);
  };
  planNext();
}

app.listen(port, () => {
  console.log(`Server chạy tại http://localhost:${port}`);
  scheduleDailyCvsSync();
});
