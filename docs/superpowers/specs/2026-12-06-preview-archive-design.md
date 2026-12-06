# Ảnh xem 2560px + lưu ảnh gốc giá rẻ + import hàng loạt — thiết kế

## Ý định

Phần lớn ảnh chụp bằng máy cơ: ảnh gốc JPG rất nặng (10–25 MB). Hiện lightbox tải thẳng ảnh gốc nên chậm (nhất là trên điện thoại), và mọi thứ đều lưu ở S3 Standard. Chủ gallery muốn:

- Xem hằng ngày bằng một **ảnh JPG nhẹ** đủ nét cho laptop, điện thoại, iPad.
- **Ảnh gốc chỉ tải khi bấm nút Tải xuống**, nên lưu ở lớp rẻ hơn.
- Đưa **vài chục GB** ảnh (khoảng 3000 ảnh hiện nằm trên ổ cứng, thêm ~500 ảnh/năm) lên hệ thống.

Ưu tiên: **tối ưu chi phí, không cần nhanh**.

## Mục tiêu

- Mỗi ảnh **JPG** có 3 bản: thumbnail 480px WebP (đã có), **ảnh xem 2560px JPG**, ảnh gốc ở Glacier IR. Ảnh PNG/WebP/GIF (ít, thường nhỏ) giữ như hiện nay: không có ảnh xem riêng — `/view` phục vụ chính file gốc — và ở lại Standard (tránh mất trong suốt/ảnh động, và tránh phí tối thiểu 128 KB × 90 ngày của Glacier IR). *(Quyết định của người thiết kế.)*
- Lightbox dùng ảnh xem; có nút **Tải ảnh gốc**.
- Ảnh gốc lưu ở **S3 Glacier Instant Retrieval** (rẻ ~1/5 Standard, tải về vẫn tức thì).
- Lệnh **import chạy trên laptop**: tạo ảnh xem + thumbnail tại máy, upload cả 3 bản, ảnh gốc lên thẳng Glacier IR; chạy lại được giữa chừng.
- Upload qua web (đợt nhỏ thường ngày) vẫn dùng được và cũng ra đủ 3 bản.

## Không làm

- RAW, HEIC, video — chỉ JPG cho ảnh máy cơ (app vẫn nhận PNG/WebP/GIF như cũ).
- Glacier Flexible/Deep Archive (phải chờ hàng giờ mới tải được).
- Gộp ảnh trùng giữa các album; import một cây thư mục thành nhiều album trong một lệnh.
- Giới hạn quyền tải ảnh gốc riêng: **chủ gallery đã chốt** ai xem được album thì tải được ảnh gốc của album đó, dù ảnh gốc còn giữ EXIF/GPS (người được mời đều là người quen).

## Phản mục tiêu

- **Mất hoặc ghi đè ảnh gốc** (import trùng tên, chuyển lớp lưu trữ lỗi).
- Xem hằng ngày vẫn đọc ảnh gốc từ Glacier (mỗi lần đọc tốn phí retrieval) — ảnh gốc chỉ được đọc khi bấm Tải, khi tạo bản xem lần đầu, hoặc trường hợp dự phòng hiếm.
- Tải ảnh gốc về Railway hàng loạt (tốn băng thông + CPU/RAM Railway + phí đọc Glacier) cho việc import.
- Rò GPS/EXIF qua ảnh xem.

## Ràng buộc

- App: Node 22 + TS, Hono, sharp, AWS SDK v3; 1 instance Railway; bucket `af-gallery-app` (`ap-southeast-1`), IAM user `gallery-app`.
- Upload web đi thẳng trình duyệt → S3 bằng presigned POST, giới hạn 30 MB/file, 50 file/lần.
- Mọi response mặc định `private, no-store`.
- Glacier IR: tính tối thiểu 90 ngày và tối thiểu 128 KB/đối tượng; phí đọc ~0,03 USD/GB. Ảnh gia đình hầu như không xóa, ảnh gốc luôn > 128 KB.

## Các hướng đã cân nhắc

**Tạo ảnh xem ở đâu**

| Hướng | Được | Mất |
|---|---|---|
| **Trên laptop khi import (chọn cho hàng loạt)** | Ảnh gốc chỉ đi lên một lần, không bao giờ tải ngược; CPU laptop miễn phí; không phí đọc Glacier | Phải chạy lệnh trên máy có ảnh |
| **Trên server Railway (chọn cho upload web + dự phòng)** | Tự động, phủ cả ảnh đưa lên bằng đường khác | Server tải ảnh gốc về: băng thông + RAM; chỉ hợp với số lượng nhỏ |
| Trong trình duyệt trước khi upload | Server nhẹ | Chất lượng/màu/xoay ảnh không đồng đều giữa trình duyệt; vẫn cần phần server cho ảnh cũ |
| AWS Lambda theo sự kiện S3 | Tự động hoàn toàn | Thêm hạ tầng phải dựng và vận hành; không đáng với ~500 ảnh/năm |

**Lưu ảnh gốc ở đâu**

| Hướng | Được | Mất |
|---|---|---|
| **S3 Glacier IR, cùng bucket (chọn)** | ~1/5 giá Standard, tải tức thì, không thêm nhà cung cấp | Phí đọc khi tải; tối thiểu 90 ngày |
| Glacier Deep Archive | Rẻ nhất | Chờ 12h+ mới tải được, cần luồng khôi phục + báo xong |
| Cloudflare R2 | Miễn phí băng thông | Lưu đắt hơn Glacier IR, thêm nhà cung cấp |

Chủ gallery đồng ý: ảnh xem 2560px, tạo trên server cho đường web, ảnh gốc ở Glacier IR, lệnh import trên laptop cho hàng loạt.

## Thiết kế

### Cấu trúc trên S3

```
<root>/<album>/<file>.jpg                 ảnh gốc — StorageClass GLACIER_IR (giữ nguyên vị trí như hiện nay)
<root>/_thumbs/<album>/<file>.webp        thumbnail 480px (đã có)
<root>/_views/<album>/<file>.jpg          ảnh xem 2560px (mới)
```

Ảnh gốc giữ nguyên chỗ để việc liệt kê album/ảnh hiện tại không đổi.

### Ảnh xem

- Cạnh dài tối đa 2560px (không phóng to ảnh nhỏ hơn), JPG chất lượng ~82, xoay theo EXIF rồi **bỏ toàn bộ metadata** (GPS…), chuyển về sRGB. Thường 0,6–1 MB.
- Hàm tạo ảnh xem và thumbnail nằm chung một module, dùng cho cả server lẫn lệnh import để kết quả giống hệt.

### Đường xem và tải

- `GET /view/:album/:file` → kiểm quyền như `/photo` hiện tại → redirect presigned URL tới ảnh xem trên S3 (S3 phục vụ trực tiếp, không đi qua băng thông Railway). Chưa có ảnh xem → server tạo từ ảnh gốc (dự phòng), lưu, rồi redirect.
- `GET /download/:album/:file` → kiểm quyền → redirect presigned URL tới ảnh gốc với `Content-Disposition: attachment; filename=...` để trình duyệt tải về.
- `/photo/:album/:file` cũ: chuyển thành tương đương `/view` (giữ link cũ không gãy).
- Lightbox (`public/gallery.js`): `data-full` trỏ `/view/...`; nút "Mở ảnh gốc" đổi thành **"Tải ảnh gốc"** trỏ `/download/...`. Preload ảnh kế tiếp dùng ảnh xem.

### Lệnh import (laptop) — đường chính cho hàng loạt

`npm run import -- <thư-mục> <album>` (chạy với `.env` chứa AWS key + bucket, giống `npm run thumbs`).

- Lấy các file `.jpg/.jpeg` ngay trong thư mục (không đệ quy); tên file phải hợp lệ theo quy tắc hiện có (`isSafeName`, không chứa `${`).
- Tạo album nếu chưa có.
- Với mỗi ảnh, kiểm tra trên S3 cái gì đã có rồi chỉ làm phần thiếu:
  - Ảnh gốc chưa có → upload (multipart cho file lớn) với `StorageClass: GLACIER_IR`.
  - Ảnh gốc đã có, **cùng kích thước** → coi là cùng ảnh; nếu đang ở Standard thì chuyển sang Glacier IR bằng copy tại chỗ trong S3 (không tải về).
  - Ảnh gốc đã có, **khác kích thước** → báo xung đột, **không ghi đè**, bỏ qua ảnh đó.
  - Ảnh xem / thumbnail thiếu → tạo từ file trên ổ cứng, upload lên Standard.
- Song song có giới hạn (laptop chịu được), in tiến độ + tổng kết (đã upload, bỏ qua, xung đột, lỗi); mã thoát ≠ 0 khi có lỗi/xung đột. Dừng giữa chừng và chạy lại thì đi tiếp.
- Xong một album → server thấy ảnh mới sau tối đa 60 giây (cache danh sách hiện có).

### Upload qua web — đường phụ cho đợt nhỏ

- Trình duyệt upload ảnh gốc như hiện nay (lớp Standard).
- Upload xong, `public/admin.js` gọi `POST /admin/api/albums/:album/process` với danh sách file. Server xếp hàng đợi trong process (**tối đa 2 ảnh cùng lúc** — ảnh 24 MP tốn ~200–300 MB RAM khi xử lý): tải ảnh gốc (đang ở Standard nên không phí đọc Glacier) → tạo thumbnail + ảnh xem → lưu → **copy ảnh gốc tại chỗ sang Glacier IR**.
- Endpoint và hàng đợi này là **điểm móc chung duy nhất** cho ảnh mới: thiết kế tìm kiếm AI (`2026-12-06-ai-search-design.md`, làm sau) thêm bước phân tích vào cùng hàng đợi thay vì có endpoint/hàng đợi riêng. Thiết kế này làm **trước**. *(Quyết định của người thiết kế.)*
- Ảnh đã lên S3 trước đây qua web mà không có trên laptop: hiện chỉ là vài ảnh thử (3000 ảnh thật đang nằm trên ổ cứng và sẽ đi qua lệnh import), nên nút "Xử lý ngay" bên dưới là đủ — không cần lệnh backfill riêng.
- Hàng đợi mất khi restart: ảnh còn ở Standard / thiếu ảnh xem sẽ được tạo dự phòng khi có người xem; trang admin hiện số ảnh còn ở Standard hoặc thiếu ảnh xem, kèm nút "Xử lý ngay".

### Xóa

Xóa ảnh/album trong admin: xóa thêm `_views/...` tương ứng (cùng chỗ đang xóa `_thumbs`).

### AWS

- IAM `gallery-app` thêm `s3:AbortMultipartUpload` (cho multipart). Copy tại chỗ dùng quyền Get/Put sẵn có.
- **Lifecycle rule** trên bucket: hủy multipart upload dở dang sau 7 ngày (phần upload dở bị tính tiền lưu trữ nếu để quên).
- README: hướng dẫn lệnh import, quyền IAM mới, lifecycle rule.

### Chi phí ước tính (giá S3 Singapore theo hiểu biết hiện có — cần đối chiếu bảng giá AWS)

| Khoản | 50 GB / 3000 ảnh |
|---|---|
| Upload dữ liệu vào S3 | miễn phí |
| Phí lượt ghi (~9000 file + phần multipart) | ~0,1–0,3 USD, một lần |
| Xử lý ảnh khi import | 0 (CPU laptop) |
| Lưu trữ / tháng | ~0,3 USD (gốc ~0,25 + ảnh xem ~2,4 GB ~0,06 + thumbnail) — so với ~1,25 USD nếu để hết ở Standard |
| Tải ảnh gốc | ~0,03 USD/GB phí đọc + băng thông ra (100 GB/tháng đầu miễn phí) |

Thời gian import phụ thuộc tốc độ upload mạng nhà: ~6 giờ ở 20 Mbps, ~1 giờ 15 phút ở 100 Mbps.

## Để lại cho người làm

- Thư viện upload multipart (ví dụ `@aws-sdk/lib-storage`), kích thước part, mức song song.
- Cách import đọc cấu hình (dùng lại `loadConfig` hay một bộ biến tối giản cho script).
- Có cập nhật `npm run thumbs` thành lệnh backfill chung (thumbnail + ảnh xem) cho ảnh đã ở S3 hay không.
- Thông số sharp chính xác (mozjpeg, chroma subsampling) miễn đạt kích thước/độ nét mục tiêu.
- Hiển thị hàng đợi xử lý trên trang admin ở mức nào.
