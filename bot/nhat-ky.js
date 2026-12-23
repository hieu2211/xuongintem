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
  CREATE INDEX IF NOT EXISTS idx_sync_logs_tao_luc ON sync_logs(tao_luc DESC);
`;

// Lệnh đồng bộ gọi hàm này khi xong: soDong là số dòng nhận từ Lark, chiTiet là các cặp { ten, so }
function baoKetQua(soDong, chiTiet = []) {
  console.log(DAU + JSON.stringify({ soDong, chiTiet }));
}

function docKetQua(out) {
  const dong = out.split('\n').filter(l => l.startsWith(DAU)).pop();
  try { return dong ? JSON.parse(dong.slice(DAU.length)) : null; } catch { return null; }
}

module.exports = { CREATE_SQL, DAU, baoKetQua, docKetQua };
