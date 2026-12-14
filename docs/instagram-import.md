# Import ảnh Instagram vào Gallery

Chạy trong Terminal với Node.js 22+ và `ego-browser` đã cài, có phiên đăng nhập
Instagram được quyền xem profile cần tải. Gallery cần được cấu hình `.env` và AWS
credentials giống lệnh `npm run import` thông thường.

```sh
cd ~/Projects/Kahn/Gallery
node scripts/instagram-import.mjs "https://www.instagram.com/_quynhto_/" "Quynh To"
```

Thay link profile và tên album bằng giá trị mới. Có thể truyền username thay link:

```sh
node scripts/instagram-import.mjs "another_username" "Tên album khác"
```

Script tự mở ego-browser, quan sát request danh sách bài đăng của chính website,
phân trang tới hết, tải các ảnh lớn nhất được trả về (gồm carousel), rồi chạy:

```sh
npm run import:no-ai -- "/đường/dẫn/tạm/photos" "Tên album"
```

JPEG được giữ nguyên. WebP/PNG được chuyển sang JPEG bằng `sharp` có sẵn trong
Gallery, chất lượng 95, tự xoay theo EXIF và ghép nền trắng nếu có transparency.
Không cần cài thêm thư viện; ngay cả `--download-only` cũng cần thư mục Gallery
có `sharp` khi gặp ảnh không phải JPEG (dùng `--gallery` nếu đặt dự án ở chỗ khác).

Không lấy video/thumbnail video, Stories, Highlights hay bài được gắn thẻ. Ảnh
không được Instagram trả URL được ghi vào danh sách thiếu; không khẳng định các
ảnh này đã được tải. Nếu Instagram thay đổi giao diện/API hoặc chặn phân trang,
script dừng và giữ tiến độ thay vì import danh sách chưa đầy đủ.

## Thư mục và tiếp tục

Mỗi profile có một thư mục riêng trong thư mục tạm của hệ điều hành:
`<OS temp>/instagram-import/<username>/`. Script in đường dẫn cụ thể khi chạy.
Trên macOS, OS temp có thể nằm dưới `/var/folders/...`; dùng `--dir` nếu muốn `/tmp`:

```sh
node scripts/instagram-import.mjs "_quynhto_" "Quynh To" --dir /tmp/instagram-quynhto
```

- `photos/`: các ảnh đã tải, tên ổn định theo ID bài đăng/vị trí/ID ảnh.
- `state.json`: danh sách bài và con trỏ phân trang, ghi sau mỗi trang.
- `manifest.json`: URL/kích thước ảnh và tên file dự kiến.
- `unavailable.json`: ảnh thiếu URL.
- `download-failures.json`: lỗi tải; nếu có, import chưa được chạy.
- `import.log`: log nguyên bản của Gallery, gồm số upload và lỗi phân tích AI.
- `last-run.json`: thông tin lần import gần nhất kết thúc với exit code 0.

Chạy lại **cùng lệnh và cùng `--dir`** để tiếp tục. File JPEG hợp lệ đã có được bỏ
qua. Nếu danh sách đã lấy xong, script dùng lại snapshot đó; để quét bài mới hoặc
làm mới URL hết hạn, thêm `--refresh`. Ảnh đã tải vẫn được giữ.

```sh
node scripts/instagram-import.mjs "_quynhto_" "Quynh To" --dir /tmp/instagram-quynhto --refresh
```

Gallery dùng cùng tên file nên lệnh import có thể chạy lại theo cơ chế chống ghi
đè của Gallery. Thư mục tạm có thể bị hệ điều hành dọn; giữ/copy thư mục nếu cần
tiếp tục lâu dài. Mỗi thư mục chỉ chạy một tiến trình tại một thời điểm.

## Các chế độ

```sh
# Chỉ lấy danh sách; không tải ảnh và không upload
node scripts/instagram-import.mjs "_quynhto_" "Quynh To" --collect-only

# Lấy danh sách và tải ảnh; không upload
node scripts/instagram-import.mjs "_quynhto_" "Quynh To" --download-only

# Gallery nằm ở chỗ khác
node scripts/instagram-import.mjs "_quynhto_" "Quynh To" --gallery /path/to/Gallery

node scripts/instagram-import.mjs --help
```

Khi cần login, 2FA hoặc xác minh, script bàn giao ego-browser cho bạn và dừng.
Hoàn tất trong cửa sổ đó rồi chạy lại cùng lệnh. Script dùng lại task space đã
lưu, không xuất cookie/token đăng nhập ra file và không cần bạn dán mật khẩu.

Script hiện gọi `import:no-ai` theo cấu hình bạn chọn, bỏ qua phân tích AI.
Xem dòng tổng kết trong `import.log` để kiểm tra số ảnh upload và lỗi.

## Kiểm thử riêng script

```sh
node --test scripts/instagram-import.check.mjs
```

Kiểm thử dùng HTTP server cục bộ và lệnh npm giả; không truy cập Instagram, S3,
hay dịch vụ AI. Bao gồm chọn ảnh lớn nhất, carousel/video, resume, ảnh lỗi và
truyền nguyên tên album sang lệnh import, chuyển WebP/PNG thành JPEG và dùng lại
ảnh đã chuyển khi chạy tiếp.
