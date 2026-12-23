#!/bin/bash
# Cài Xưởng tem trên AIFarm và nạp dữ liệu cũ. Không đụng app khác, không đụng máy chủ cũ.
# Chạy: sudo bash /home/sakuko/duanweb/xuongtem/deploy/aifarm/cai-dat.sh
#   thêm --nap-lai để nạp đè bằng file dữ liệu mới xuất (MẤT dữ liệu phát sinh ở bản mới)
set -euo pipefail
loi() { echo "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || loi "Cần chạy bằng sudo."
NAP=; case "${1:-}" in '') ;; --nap-lai) NAP=--ghi-de ;; *) loi "Tham số lạ: $1" ;; esac
SRC=/home/sakuko/duanweb/xuongtem; HERE=$SRC/deploy/aifarm; CH=$SRC/chuyen; D=/opt/xuongtem; URL=http://10.0.2.196:4200
F=$CH/xuongtem-du-lieu.json.gz
[ -f "$F" ] || loi "Chưa có $F. Làm bước xuất dữ liệu ở máy chủ cũ trước."
gzip -t "$F" || loi "File dữ liệu bị hỏng, gửi lại."
[ -f "$D/app.env" ] || [ -f "$CH/.env" ] || loi "Chưa có $CH/.env của máy chủ cũ."
[ -f "$D/compose.yml" ] || ! ss -ltnH 'sport = :4200' | grep -q . || loi "Cổng 4200 đang có app khác dùng."

echo "== 1. Cấu hình ở $D"
install -d -o root -g root -m 755 "$D"
install -o root -g root -m 644 "$HERE"/{Dockerfile,compose.yml} "$D/"
if [ ! -f "$D/app.env" ]; then
  umask 077; P=$(openssl rand -hex 24)
  python3 -I "$HERE/doi-env.py" "$CH/.env" "$URL" "$P" > "$D/app.env.tam"
  echo "POSTGRES_PASSWORD=$P" > "$D/db.env"; mv "$D/app.env.tam" "$D/app.env"; umask 022
fi

echo "== 2. Lệnh xuongtem cho hieuhv"
install -o root -g root -m 755 "$HERE/xuongtem" /usr/local/sbin/xuongtem
t=$(mktemp); trap 'rm -f "$t"' EXIT
echo "hieuhv ALL=(root) NOPASSWD: /usr/local/sbin/xuongtem" > "$t"; visudo -cf "$t"
install -o root -g root -m 440 "$t" /etc/sudoers.d/xuongtem

dc() { docker compose -f "$D/compose.yml" -p xuongtem "$@"; }
echo "== 3. Build (vài phút)"
dc build web
dc stop web lich 2>/dev/null || true
dc up -d --wait db

echo "== 4. Nạp dữ liệu cũ"
if [ -z "$NAP" ] && [ -f "$D/DA-NAP" ]; then echo "Đã nạp từ trước, bỏ qua (muốn nạp lại: --nap-lai)."
else dc run --rm -T web node deploy/aifarm/nap-du-lieu.js $NAP < "$F"; touch "$D/DA-NAP"; fi

echo "== 5. Bật web và lịch hằng ngày"
dc up -d --wait
rm -f "$CH/.env"   # khoá Lark giờ chỉ còn ở /opt/xuongtem/app.env (root giữ)

echo "== 6. Kiểm tra"
ma() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$URL$1" || true; }
echo "trang chủ      $(ma /) (cần 200)"
echo "/api/products  $(ma /api/products) (cần 401: phải đăng nhập)"
[ "$(ma /)" = 200 ] && [ "$(ma /api/products)" = 401 ] || loi "Web chưa đúng, xem: xuongtem logs"
dc logs --no-log-prefix --tail 2 lich
echo "XONG. Mở $URL"
