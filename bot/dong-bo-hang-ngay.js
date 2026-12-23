// Đồng bộ dữ liệu Lark hằng ngày: hàng hoá, cửa hàng, CTKM chung, CTKM CVS (chạy lần lượt).
//   node bot/dong-bo-hang-ngay.js          chờ tới giờ DONG_BO_LUC (HH:MM giờ VN, mặc định 06:00), lặp mỗi ngày
//   node bot/dong-bo-hang-ngay.js --ngay   chạy một lượt ngay rồi thoát (mã thoát 1 nếu có lệnh lỗi)
//     --lenh=sync-stores.js                chỉ chạy một lệnh; --nguoi=TEN ghi tên người bấm vào nhật ký
// Lệnh nào lỗi thì thử lại tối đa 3 lần; lệnh lỗi không chặn các lệnh còn lại.
// Mỗi lệnh ghi một dòng vào bảng sync_logs để admin xem trên web.
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { Client } = require('pg');
const { CREATE_SQL, DAU, LENH, KHOA, docKetQua } = require('./nhat-ky');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const SO_LAN = 3;
// Nghỉ giữa các lần thử lại: chạy theo lịch 5 phút, chạy tay 20 giây vì có người đang chờ
const nghiMs = nguon => Number(process.env.DONG_BO_NGHI_MS || (nguon === 'tay' ? 20 : 300) * 1000);
const HAN_MS = 30 * 60 * 1000;
const VN = 7 * 60 * 60 * 1000;

const cho = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date(Date.now() + VN).toISOString().slice(0, 19).replace('T', ' ')}]`, ...a);

function chay(file) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(__dirname, file)], { stdio: ['ignore', 'pipe', 'pipe'], timeout: HAN_MS });
    let out = '', err = '';
    p.stdout.setEncoding('utf8').on('data', d => { out += d; process.stdout.write(d); });
    p.stderr.setEncoding('utf8').on('data', d => { out += d; err += d; process.stderr.write(d); });
    p.on('error', e => resolve({ ok: false, out, loi: e.message }));
    p.on('close', (code, tin) => {
      const dongLoi = err.split('\n').map(s => s.trim().replace(/^(❌ *)?(Lỗi Sync|Sync failed|Lỗi đồng bộ CVS): *(Error: *)?/, '')).filter(Boolean)[0];
      const loi = code === 0 ? null : tin ? `Chạy quá ${HAN_MS / 60000} phút nên bị dừng` : dongLoi || `Mã thoát ${code}`;
      resolve({ ok: code === 0, out, loi });
    });
  });
}

// Bỏ dòng máy đọc và dòng quảng cáo của dotenv, chỉ giữ phần cuối
const gonLog = s => s.split('\n').filter(l => !l.startsWith(DAU) && !l.startsWith('◇')).join('\n').trim().slice(-6000);

async function motLuot(nguon, dsLenh = LENH, nguoi = null) {
  const db = new Client({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD, database: process.env.DB_NAME || 'sakuko_tem',
  });
  db.on('error', e => log('Mất kết nối DB:', e.message));
  await db.connect();
  // Ghi nhật ký lỗi thì chỉ báo ra log, không làm hỏng việc đồng bộ
  const ghi = (sql, p) => db.query(sql, p).catch(e => log('Không ghi được nhật ký:', e.message));
  try {
    if (!(await db.query('SELECT pg_try_advisory_lock($1) AS ok', [KHOA])).rows[0].ok) {
      log('Đang có một lượt đồng bộ khác chạy, bỏ qua lượt này.');
      return false;
    }
    await ghi(CREATE_SQL);
    // Đang giữ khoá nên không có lượt nào khác chạy: dòng còn dở là của lượt bị ngắt (tắt máy, deploy)
    await ghi("UPDATE sync_logs SET trang_thai = 'loi', loi = 'Bị ngắt giữa chừng', ket_thuc = NOW() WHERE trang_thai IN ('cho', 'dang_chay')");
    const luot = crypto.randomUUID();
    await ghi("INSERT INTO sync_logs (luot, nguon, nguoi, lenh, trang_thai) SELECT $1, $2, $4, l, 'cho' FROM unnest($3::text[]) WITH ORDINALITY AS t(l, i) ORDER BY i", [luot, nguon, dsLenh, nguoi]);
    const loi = [];
    for (const f of dsLenh) {
      let ok = false, toanBo = '';
      for (let lan = 1; lan <= SO_LAN && !ok; lan++) {
        log(`▶ ${f} (lần ${lan}/${SO_LAN})`);
        await ghi("UPDATE sync_logs SET trang_thai = 'dang_chay', so_lan = $3, bat_dau = COALESCE(bat_dau, NOW()) WHERE luot = $1 AND lenh = $2", [luot, f, lan]);
        const r = await chay(f);
        ok = r.ok;
        toanBo += `--- Lần ${lan}\n${gonLog(r.out)}\n`;
        const kq = ok ? docKetQua(r.out) : null;
        const xong = ok || lan === SO_LAN;
        await ghi(`UPDATE sync_logs SET trang_thai = $3, so_dong = $4, ket_qua = $5, loi = $6, log = $7,
          ket_thuc = CASE WHEN $8 THEN NOW() END WHERE luot = $1 AND lenh = $2`,
          [luot, f, ok ? 'xong' : xong ? 'loi' : 'dang_chay', kq ? kq.soDong : null, kq ? JSON.stringify(kq.chiTiet) : null, r.loi, toanBo.slice(-20000), xong]);
        if (!ok && lan < SO_LAN) await cho(nghiMs(nguon));
      }
      log(ok ? `✅ ${f}` : `❌ ${f} lỗi cả ${SO_LAN} lần, dữ liệu cũ vẫn giữ nguyên`);
      if (!ok) loi.push(f);
    }
    log(loi.length ? `KẾT THÚC, LỖI: ${loi.join(', ')}` : `KẾT THÚC, cả ${dsLenh.length} lệnh đều xong`);
    return loi.length === 0;
  } finally {
    await db.end().catch(() => {});
  }
}

// Số mili-giây tới HH:MM (giờ VN) kế tiếp
function conLai(hh, mm, now = Date.now()) {
  const vn = new Date(now + VN);
  const t = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate(), hh, mm) - VN;
  return t > now ? t - now : t + 864e5 - now;
}

async function main() {
  if (process.argv.includes('--ngay')) {
    const ts = ten => { const a = process.argv.find(x => x.startsWith(`--${ten}=`)); return a ? a.slice(ten.length + 3) : null; };
    const lenh = ts('lenh');
    if (lenh !== null && !LENH.includes(lenh)) { console.error(`Không có lệnh "${lenh}". Chọn: ${LENH.join(', ')}`); process.exit(1); }
    process.exitCode = (await motLuot('tay', lenh ? [lenh] : LENH, ts('nguoi'))) ? 0 : 1;
    return;
  }
  const gio = process.env.DONG_BO_LUC || '06:00';
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(gio);
  if (!m) { console.error(`DONG_BO_LUC="${gio}" không hợp lệ, cần HH:MM`); process.exit(1); }
  for (;;) {
    const ms = conLai(+m[1], +m[2]);
    log(`Lượt đồng bộ kế tiếp: ${gio} giờ VN (sau ${Math.round(ms / 60000)} phút)`);
    await cho(ms);
    await motLuot('lich').catch(e => log('Lỗi:', e.message));
  }
}

module.exports = { conLai };
if (require.main === module) {
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
  main().catch(e => { console.error('Lỗi:', e.message); process.exit(1); });
}
