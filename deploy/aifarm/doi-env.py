# Đọc .env của máy chủ cũ, in ra app.env cho bản mới. Chỉ lấy khoá cần dùng; mật khẩu DB và SESSION_SECRET tạo mới.
import re, secrets, sys
LAY = ["LARK_APP_ID", "LARK_APP_SECRET", "LARK_WIKI_TOKEN", "LARK_TABLE_ID", "CVS_BASE_TOKEN", "CVS_PROMO_TABLES", "ADMIN_OPEN_IDS", "ADMIN_EMAILS"]
v = {}
for line in open(sys.argv[1], encoding="utf-8-sig"):
    m = re.match(r"\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$", line)
    if not m: continue
    s = m[2]
    if s[:1] in "\"'`" and s[:1] and s.rfind(s[0]) > 0: s = s[1:s.rfind(s[0])]
    else: s = s.split("#", 1)[0].strip()
    v[m[1]] = s
for k in ("LARK_APP_ID", "LARK_APP_SECRET"):
    if not v.get(k): sys.exit(f".env thiếu {k}")
for k in LAY:
    if v.get(k): print(f"{k}={v[k]}")
print(f"LARK_REDIRECT_URI={sys.argv[2]}/api/auth/lark/callback")
print(f"SESSION_SECRET={secrets.token_hex(48)}")
print(f"DB_PASSWORD={sys.argv[3]}")
print("DONG_BO_LUC=06:00")
