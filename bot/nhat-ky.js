// Nhật ký đồng bộ: mỗi dòng trong sync_logs là một lệnh của một lượt đồng bộ. Admin xem trên web ở nút "Đồng bộ".
const DAU = '@@KET_QUA@@';

// Khoá trong cùng câu lệnh để web và lịch khởi động cùng lúc không tạo bảng trùng nhau
const CREATE_SQL = `
  SELECT pg_advisory_xact_lock(42001108);
  CREATE TABLE IF NOT EXISTS sync_logs (
    id SERIAL PRIMARY KEY,
    luot VARCHAR(40) NOT NULL,
    nguon VARCHAR(10) NOT NULL,
    lenh VARCHAR(64) NOT NULL,
    trang_thai VARCHAR(16) NOT NULL,
    so_lan INT DEFAULT 0,
    so_dong INT,
    ket_qua JSONB,
    loi TEXT,
    log TEXT,
    bat_dau TIMESTAMPTZ,
    ket_thuc TIMESTAMPTZ,
    tao_luc TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  ALTER TABLE sync_logs ADD COLUMN IF NOT EXISTS nguoi VARCHAR(255);
  CREATE INDEX IF NOT EXISTS idx_sync_logs_tao_luc ON sync_logs(tao_luc DESC);
`;

const LENH = ['sync-lark-db.js', 'sync-stores.js', 'sync-promotions.js', 'sync-cvs-promotions.js'];
const KHOA = 42001107; // khoá trong Postgres: hai lượt đồng bộ không chạy chồng nhau
// Có lượt đồng bộ nào đang giữ khoá không (chỉ xem, không lấy khoá)
const DANG_CHAY_SQL = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = 0
  AND objid = ${KHOA} AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS dang_chay`;

// Lệnh đồng bộ gọi hàm này khi xong: soDong là số dòng nhận từ Lark, chiTiet là các cặp { ten, so }
function baoKetQua(soDong, chiTiet = []) {
  console.log(DAU + JSON.stringify({ soDong, chiTiet }));
}

function docKetQua(out) {
  const dong = out.split('\n').filter(l => l.startsWith(DAU)).pop();
  try { return dong ? JSON.parse(dong.slice(DAU.length)) : null; } catch { return null; }
}

module.exports = { CREATE_SQL, DAU, LENH, KHOA, DANG_CHAY_SQL, baoKetQua, docKetQua };
