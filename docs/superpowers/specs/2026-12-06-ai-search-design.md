# Tìm ảnh bằng câu mô tả (AI) — thiết kế

## Ý định

Chủ gallery có khoảng 3000 ảnh (thêm ~500 ảnh/năm) và muốn **gõ một câu mô tả — tiếng Việt có dấu hoặc tiếng Anh —** ("hai đứa nhỏ chơi ở bãi biển lúc chiều") để tìm ra những ảnh phù hợp nhất, không phải lục từng album. Muốn tìm theo *ý nghĩa* chứ không phải gõ trúng chữ.

Thành công = gõ một câu tự nhiên, trong nhóm kết quả đầu có ảnh mình đang nghĩ tới; chi phí AI cả năm ở mức vài USD đến chục USD.

## Mục tiêu

- Mỗi ảnh được AI xem một lần, sinh **mô tả 1 câu + danh sách tag** bằng tiếng Việt, lưu lại.
- Ô tìm kiếm: câu người dùng → so độ giống về nghĩa với mô tả của từng ảnh → lưới kết quả xếp theo độ giống, bấm mở lightbox như trong album.
- Ảnh cũ: chạy một lần bằng lệnh backfill. Ảnh mới upload: tự phân tích.
- Tôn trọng phân quyền: người dùng chỉ thấy kết quả thuộc album họ được xem.
- Câu tìm tiếng Việt có dấu và tiếng Anh đều phải cho kết quả tốt (mô tả lưu bằng tiếng Việt; dựa vào embedding đa ngôn ngữ để tìm chéo, kiểm chứng trong buổi chạy thử).

## Không làm (lần này)

- Sửa tay mô tả/tag trên web.
- Nhận diện người cụ thể ("Mon", "bà ngoại") — để **đợt 2** (xem cuối tài liệu). Ở đợt này tên album được đưa vào làm gợi ý ngữ cảnh.
- Câu gõ **không dấu** ("hai dua nho choi o bai bien"): không cần xử lý riêng, chấp nhận độ chính xác thấp hơn.
- Tìm ảnh giống một ảnh khác; lọc theo ngày/địa điểm (EXIF).
- Hiện mô tả/tag trong lightbox (có thể làm sau, dữ liệu đã có).

## Phản mục tiêu (dù chạy được vẫn là thất bại)

- Kết quả tìm kiếm lộ ảnh/mô tả của album người đó không được xem.
- Phải thêm hạ tầng mới (database, server khác) cho quy mô vài nghìn ảnh.
- Thiếu API key AI làm app lỗi/không chạy được — tính năng phải tự ẩn đi.
- Chi phí chạy lại bị nhân lên vì phân tích trùng ảnh đã có.

## Ràng buộc

- App hiện tại: Node 22 + TypeScript, Hono, sharp, AWS SDK v3; chạy **1 instance** trên Railway; mọi dữ liệu nằm trên S3 (`_thumbs/`, `_config/access.yaml`), không có database.
- Upload đi **thẳng từ trình duyệt lên S3** (presigned POST) — server không tự biết khi nào upload xong.
- Mọi response mặc định `Cache-Control: private, no-store` (Cloudflare); trang tìm kiếm giữ nguyên quy tắc đó.
- Quyền riêng tư: bản thu nhỏ 1024px của ảnh được gửi tới Anthropic API; mô tả chữ (không phải ảnh) được gửi tới Voyage AI. Không gửi ảnh gốc.
- Ảnh gốc JPG nằm ở **Glacier IR** (thiết kế `2026-12-06-preview-archive-design.md`, đã làm): đọc tốn phí, nên phân tích AI không bao giờ đọc ảnh gốc trên S3.

## Các hướng đã cân nhắc

| Hướng | Cách làm | Được | Mất |
|---|---|---|---|
| **A. Mô tả + embedding (đã chọn)** | Claude xem thumbnail → mô tả + tag tiếng Việt; mô tả → vector (Voyage); câu tìm → vector → so cosine | Hiểu tiếng Việt và ngữ cảnh tốt; có mô tả/tag đọc được, dùng lại được | 2 nhà cung cấp AI; lần đầu tốn thời gian phân tích |
| B. Embedding ảnh trực tiếp (kiểu CLIP) | Ảnh và câu cùng vào một không gian vector | 1 bước, rẻ, bắt màu/bố cục tốt | Không có tag/mô tả; yếu với tiếng Việt và khái niệm cụ thể |
| C. Chỉ tag + tìm từ khóa | Claude gắn tag, tìm khớp chữ | Đơn giản nhất, 1 nhà cung cấp | "đám cưới" không ra ảnh tag "cô dâu" — không đáp ứng tìm bằng câu |

Chủ gallery chọn **A** sau khi xem ước tính chi phí.

## Thiết kế

### Lưu trữ: một file chỉ mục trên S3

- `_ai/index.json` (tính từ `S3_ROOT_PREFIX`; thư mục bắt đầu bằng `_` nên không bị coi là album).
- Nội dung: phiên bản schema, tên mô hình mô tả + mô hình embedding đã dùng, và một map `"<album>/<file>" → { caption, tags[], embedding, analyzedAt }`. Embedding lưu gọn (ví dụ base64 Float32) — với 3000 ảnh × 1024 chiều ≈ 12–16 MB, chấp nhận được.
- Ghi bằng **ghi có điều kiện (If-Match ETag)** — cùng cơ chế `putConditional` đang dùng cho `access.yaml`; xung đột thì đọc lại, gộp, ghi lại.
- Server nạp file vào bộ nhớ khi cần lần đầu và giữ trong RAM; cập nhật trong RAM mỗi khi tự ghi.
- Lệnh backfill là process riêng cùng ghi file này, nên server **định kỳ kiểm tra ETag** (ví dụ mỗi phút, hoặc khi có lượt tìm mà lần kiểm tra trước đã quá 1 phút) và nạp lại khi file đổi — chạy backfill xong không cần restart. Khi gộp lúc ghi xung đột, mục đã bị xóa qua admin trong lúc backfill chạy không được sống lại (ví dụ ghi danh sách "đã xóa" kèm thời điểm, hoặc backfill chỉ thêm mục cho ảnh còn tồn tại trên S3 tại lúc ghi).
- Lý do chọn một file thay vì file cạnh từng ảnh: 1 lần đọc khi khởi động thay vì 3000 lần; ở quy mô này kích thước và tần suất ghi đều nhỏ.

### Phân tích một ảnh

1. Chuẩn bị ảnh **cạnh dài 1024px, JPEG**:
   - Trên server: thu nhỏ từ **ảnh xem 2560px** (`_views/…`, lớp Standard; tạo bằng `Processor.ensureView` nếu chưa có). Với PNG/WebP/GIF (không có ảnh xem): thu nhỏ từ file gốc (ở Standard).
   - Trong lệnh import trên laptop: thu nhỏ từ file trên ổ cứng, phân tích luôn trong lúc import.
   - Không bao giờ đọc ảnh gốc JPG trên S3.
2. Gọi Claude (Messages API, `@anthropic-ai/sdk`, `messages.parse`) — mô hình mặc định **`claude-haiku-5-5`**, `output_config.effort: "low"` — với ảnh + tên album làm gợi ý; **structured output** `{ caption: string, tags: string[] }`, tiếng Việt có dấu, mô tả cụ thể những thứ người ta hay tìm (số người, độ tuổi ước chừng, hoạt động, địa điểm, thời điểm trong ngày, sự kiện, đồ vật/con vật nổi bật, màu sắc chủ đạo), không đoán tên người; 5–12 tag. Prompt đã kiểm chứng nằm trong `.spike/caption.ts`. `stop_reason: "refusal"` hoặc không parse được → ghi nhận lỗi cho ảnh đó.
3. Gọi Voyage `POST /v1/embeddings`, model `voyage-4`, `input_type: "document"`, cho chuỗi `caption + tags`.
4. Ghi vào chỉ mục.

Mô hình Claude cấu hình bằng biến môi trường, mặc định `claude-haiku-5-5` (chủ gallery chọn sau buổi chạy thử, dưới). Ảnh đã có trong chỉ mục thì bỏ qua (trừ khi chạy lại có chủ đích với cờ `--force`).

### Khi nào phân tích

- **Import từ laptop**: lệnh `npm run import` (đã có) phân tích luôn từng ảnh từ file trên ổ cứng khi có đủ API key, ghi vào chỉ mục.
- **Backfill** cho ảnh đã ở S3 mà chưa có trong chỉ mục: lệnh `npm run ai-index [album]` (giống `npm run thumbs`, chạy được với `railway run`), đọc ảnh xem 2560px, song song có giới hạn, in tiến độ từng album, ghi chỉ mục theo đợt (không đợi hết 3000 ảnh mới ghi) để dừng giữa chừng không mất công.
- **Sau upload**: dùng chung endpoint `POST /admin/api/albums/:album/process` và hàng đợi do thiết kế `2026-12-06-preview-archive-design.md` (làm trước) tạo ra — thêm bước phân tích AI vào cuối mỗi ảnh khi có đủ API key. Không có endpoint/hàng đợi riêng.
- **Bù chỗ sót**: trang admin hiện "N ảnh chưa phân tích" và nút "Phân tích ngay" (gọi cùng hàng đợi cho mọi ảnh chưa có trong chỉ mục). Hàng đợi mất khi server restart — nút này là cách hồi phục.
- **Xóa**: xóa ảnh/xóa album trong admin thì gỡ các mục tương ứng khỏi chỉ mục.

### Tìm kiếm

- Trang chủ có ô tìm kiếm; gửi tới `GET /search?q=...`.
- Server: embed câu bằng Voyage (`input_type: "query"`) → tính cosine với các mục trong chỉ mục **chỉ thuộc album người này được xem** (dùng `allowedAlbums` / `canView` hiện có, và ảnh phải còn tồn tại) → lấy tối đa ~60 kết quả tốt nhất → render lưới thumbnail dùng cùng markup `.grid a.item[data-full]` để lightbox `gallery.js` chạy luôn không cần sửa. Mỗi ảnh hiện tên album nhỏ và mô tả làm `alt`/tooltip.
- Câu rỗng → về trang chủ. Lỗi gọi Voyage → hiện thông báo thân thiện, không 500 trắng.
- 3000 vector × 1024 chiều: tính tuần tự trong JS mất vài ms, không cần thư viện vector.

### Cấu hình

- `ANTHROPIC_API_KEY`, `VOYAGE_API_KEY` (mới). Tài khoản Voyage **phải thêm phương thức thanh toán**: chưa có thì chỉ được 3 request/phút, 10K token/phút — không đủ cho tìm kiếm trên server (200M token miễn phí vẫn giữ). Mọi lời gọi Voyage có retry/backoff khi 429. Thiếu một trong hai → ô tìm kiếm và các nút phân tích ẩn, route tìm kiếm trả 404; phần còn lại của app chạy bình thường.
- `AI_CAPTION_MODEL` (tùy chọn, mặc định `claude-haiku-5-5`) — mô hình Claude dùng để mô tả.
- IAM hiện có (`s3:PutObject/DeleteObject` trên `ROOT*`) đã đủ để ghi `_ai/index.json`.
- README: thêm mục biến môi trường, lệnh backfill, ghi chú quyền riêng tư.

### Kết quả chạy thử (2026-12-07, đã làm)

Spike trong `.spike/` (không commit), hai bộ ảnh thật: 71 ảnh sơ sinh (`samples/`) và 23 ảnh phức tạp — Giáng sinh, trung tâm thương mại, chơi pickleball ngoài đường, nhiều người (`samples-2/`).

| Cách | Chi phí đo / 3000 ảnh | Nhận xét |
|---|---|---|
| Haiku 5.5, ảnh 480px | 0,6 USD | Ảnh phức tạp: sai chi tiết nhỏ (vợt pickleball thành "vợt tennis xanh", mũ có quả bông thành "mũ tai gấu") |
| **Haiku 5.5, ảnh 1024px (chọn)** | **0,85 USD** | Sửa phần lớn lỗi trên, đọc được cả chữ trên biển hiệu |
| Sonnet 5.5, 480px | 12 USD | Tốt, không vượt trội Opus |
| Opus 5.5, 480px | 23 USD | Chi tiết và đúng nhất |

- Tìm kiếm bằng Voyage `voyage-4`: 22 câu thử (tiếng Việt có dấu và tiếng Anh) đều cho ảnh đúng ở nhóm đầu với mọi mô hình; câu tiếng Anh tìm đúng trên mô tả tiếng Việt. Khác biệt chỉ ở câu cần chi tiết rất nhỏ (hình in trên áo).
- Điểm cosine của kết quả đúng thường 0,4–0,7 → dùng top N, không đặt ngưỡng cứng cao.
- Chủ gallery chọn **Haiku 5.5 với ảnh 1024px**.

### Chi phí (đo thực tế)

- Claude Haiku 5.5, ảnh 1024px: ~0,85 USD cho 3000 ảnh; ~0,15 USD cho 500 ảnh mới/năm.
- Voyage `voyage-4`: 0,06 USD/1M token, 200M token miễn phí → thực tế 0 USD (mỗi mô tả ~120 token).

## Để lại cho người làm

- Prompt mô tả cụ thể, độ dài mô tả, số tag.
- Định dạng embedding chính xác trong file và số chiều (1024 mặc định; 512 nếu muốn file nhỏ hơn).
- Mức song song, retry/backoff khi API báo 429/5xx, cách gộp khi ghi xung đột.
- Ngưỡng điểm tối thiểu để hiện kết quả (hay luôn hiện top N), số kết quả.
- Có cộng điểm thêm khi câu tìm trùng nguyên văn một tag hay không.
- Xử lý ảnh không phân tích được (Claude từ chối, ảnh hỏng): ghi nhận lỗi, không lặp vô hạn.
- Có dùng Batch API của Anthropic cho backfill hay không (rẻ 50% nhưng chờ hàng giờ; với Haiku tổng chưa tới 1 USD nên mặc định là không).
- Có tách lời gọi Voyage theo lô nhỏ (≤ ~100 mô tả/lần) hay không.

## Đợt 2 (chưa làm): lọc theo người bằng khuôn mặt

Đã chốt hướng, sẽ có thiết kế riêng sau khi đợt 1 chạy ổn:

- Dùng **AWS Rekognition** (region của bucket): phát hiện mặt trong từng ảnh, đưa vào một face collection, gom mặt giống nhau thành nhóm.
- Admin xem nhóm và đặt tên ("Mon"); nhiều nhóm có thể cùng một tên (trẻ con đổi mặt theo năm).
- Khi tìm, tên người có trong câu được tách ra để **lọc** ảnh có người đó, phần còn lại của câu xếp hạng theo nghĩa như đợt 1. Quyền xem giữ nguyên; chỉ admin đặt tên.
- Ràng buộc đã biết: Claude không nhận diện người qua mặt nên phải dùng công cụ riêng; dữ liệu đặc trưng khuôn mặt (kể cả trẻ em) lưu trong tài khoản AWS của chủ gallery; quyền IAM Rekognition đã thêm cho `gallery-app` (policy `gallery-app-rekognition`).
- Chạy thử (2026-12-07, `.spike/faces.ts`): `IndexFaces` + `SearchFaces` trên 94 ảnh mẫu. Bộ sơ sinh: 73 mặt → 3 nhóm (bé 69 mặt, bố, mẹ). Bộ phức tạp: 33 mặt → 5 nhóm (bé trai ~2–4 tuổi 22 mặt qua mọi bối cảnh, chị, bố, một bé gái, mẹ). Nhóm không đổi ở ngưỡng 80/90/95%. Rekognition giới hạn tốc độ thấp với tài khoản mới (`ProvisionedThroughputExceededException`) → phải gọi tuần tự với retry adaptive. Chi phí ~0,001 USD/lời gọi.

Hệ quả cho đợt 1: route tìm kiếm nên tách bước "lọc tập ảnh ứng viên" khỏi bước "xếp hạng theo nghĩa", để đợt 2 chèn bộ lọc theo người vào giữa mà không viết lại.
