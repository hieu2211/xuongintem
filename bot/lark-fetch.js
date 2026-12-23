// fetch cho API Lark: tự thử lại khi mạng chập chờn hoặc Lark báo quá tải ("Gateway timeout. Please try again later").
// Dùng thay fetch thường; trả về { json() } để code gọi giữ nguyên cách xử lý lỗi.
const TAM_THOI = /time ?out|try again|too many|frequency|internal|unavailable/i;
const SO_LAN = 5;
const NGHI_MS = Number(process.env.LARK_NGHI_MS || 2000);

async function fetchLark(url, opts = {}) {
  for (let lan = 1; ; lan++) {
    let data, loi;
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(60000) });
      try { data = await res.json(); } catch { throw new Error(`Lark trả lời không đúng định dạng (HTTP ${res.status})`); }
      if (data.code === 0 || !(res.status >= 500 || res.status === 429 || TAM_THOI.test(data.msg || ''))) return { json: async () => data };
      loi = data.msg || `HTTP ${res.status}`;
    } catch (e) {
      data = null;
      loi = e.message;
    }
    if (lan >= SO_LAN) {
      if (data) return { json: async () => data };
      throw new Error('Không gọi được Lark: ' + loi);
    }
    const nghi = NGHI_MS * 2 ** (lan - 1);
    console.log(`Lark báo "${loi}", thử lại sau ${nghi / 1000} giây (lần ${lan}/${SO_LAN})`);
    await new Promise(r => setTimeout(r, nghi));
  }
}

module.exports = { fetchLark };
