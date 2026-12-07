# Lọc ảnh theo người (khuôn mặt) — thiết kế

## Ý định

Tìm ảnh bằng câu mô tả (đã làm, `2026-12-06-ai-search-design.md`) chỉ biết "hai đứa trẻ", không biết đứa nào là Mon. Chủ gallery muốn đặt tên cho khuôn mặt rồi gõ **"Mon chơi pickleball"** để chỉ lấy ảnh **có Mon**, phần còn lại của câu xếp hạng theo nghĩa như hiện tại. Người nhà được mời xem album cũng dùng được.

## Mô hình (chủ gallery đã chốt)

- **Danh tính khuôn mặt là chung toàn hệ thống**: Rekognition gom các mặt của cùng một người thành một "người" (person), dù người đó xuất hiện ở bao nhiêu album.
- **Tên gắn theo album**: cùng một người có thể tên "Mon" ở album A và "Minh Quân" ở album B. Danh sách khuôn mặt + tên của một album là chung cho mọi người được mời vào album đó.
- **Kho khuôn mặt của một người dùng** = mọi khuôn mặt (và tên) trong các album họ được xem. Bị gỡ khỏi album thì mất khuôn mặt/tên của album đó.
- **Tìm theo tên**: gõ "Mon" → tìm các person có tên "Mon" trong **album người đó được xem** → lấy mọi ảnh của các person đó trong **mọi album người đó được xem** (nên ra cả ảnh ở album B nơi bé tên "Minh Quân"). Người chỉ xem được album B gõ "Mon" thì không ra gì — tên đặt ở album A không lộ sang người không xem được A.
- **Quyền**: hiện tại **ai xem được album thì đặt/sửa được tên** trong album đó. Sau này sẽ tách quyền xem/sửa — thiết kế để một chỗ kiểm tra quyền duy nhất thay được về sau.

## Mục tiêu

- Nhận diện mặt cho mọi ảnh (ảnh mới qua upload/import, ảnh cũ qua `ai-index`), gom vào person.
- Trang album có hàng "People": mặt tròn + tên + số ảnh; bấm để lọc album theo người; đặt/sửa tên ngay đó.
- Đặt **cùng một tên cho hai nhóm trong cùng album** = gộp hai person thành một (xử lý trường hợp AI tách nhầm một bé thành hai nhóm khi lớn lên).
- Ô tìm kiếm hiểu tên người trong câu.

## Không làm (lần này)

- Tách một person đã gộp nhầm / hoàn tác gộp trên giao diện (ghi lại lịch sử gộp trong file dữ liệu để sửa tay được).
- Tách quyền xem/sửa tên (để sau).
- Gắn mặt thủ công (vẽ khung) cho mặt AI không phát hiện; sửa mặt bị gom nhầm vào person khác.
- Gợi ý tên tự động ("đây có phải Mon?").

## Phản mục tiêu

- Tên hoặc mặt của album A hiện ra cho người không xem được album A (qua trang album, ô tìm kiếm, ảnh mặt, hay gợi ý).
- Ảnh của album người dùng không được xem lọt vào kết quả lọc theo người.
- Lỗi Rekognition / file dữ liệu khuôn mặt làm hỏng trang album hay tìm kiếm — phải tự ẩn phần "People" và vẫn chạy.
- Đọc ảnh gốc JPG từ Glacier để nhận diện mặt.
- Trả tiền nhận diện lại ảnh đã xử lý.

## Ràng buộc

- Hạ tầng như hiện có: Node 22 + TS, Hono, sharp, AWS SDK v3, 1 instance Railway, dữ liệu trên S3, không database; IAM `gallery-app` đã có policy `gallery-app-rekognition` (DetectFaces, Create/DeleteCollection, IndexFaces, SearchFaces, ListFaces — cần **thêm `rekognition:DeleteFaces`**).
- Rekognition giới hạn tốc độ thấp với tài khoản mới (spike gặp `ProvisionedThroughputExceededException`) → gọi tuần tự, retry adaptive.
- `ExternalImageId` của Rekognition chỉ nhận `[a-zA-Z0-9_.\-:]+` → không dùng tên album/file tiếng Việt làm ID; ánh xạ nằm trong file dữ liệu của app.
- Dữ liệu đặc trưng khuôn mặt (kể cả trẻ em) lưu **lâu dài** trong một collection Rekognition thuộc tài khoản AWS của chủ gallery (khác spike — spike xóa ngay).
- UI tiếng Anh (app đã chuyển sang tiếng Anh); tên người do người dùng nhập, giữ nguyên chữ.
- Chi phí (giá Rekognition theo hiểu biết hiện có, cần đối chiếu bảng giá AWS): ~0,001 USD mỗi lời gọi IndexFaces/SearchFaces; ~1,5 mặt/ảnh → ~7–8 USD cho 3000 ảnh, ~1 USD/năm cho 500 ảnh mới; lưu mặt ~0,00001 USD/mặt/tháng (không đáng kể).

## Các hướng đã cân nhắc

| Hướng | Được | Mất |
|---|---|---|
| **A. Gom từng mặt (chọn)**: `IndexFaces` rồi `SearchFaces` cho mỗi mặt mới; giống ≥ 90% một mặt đã thuộc person P thì vào P, không thì person mới | Đã kiểm chứng trên ảnh thật (94 ảnh, nhóm ổn định ở 80/90/95%); đơn giản | Trẻ lớn qua nhiều năm có thể bị tách nhóm → bù bằng gộp khi đặt cùng tên |
| B. Rekognition "Users" (`CreateUser`/`AssociateFaces`/`SearchUsers`) | So khớp tốt hơn qua thời gian | Nhiều loại API hơn, chưa thử trên ảnh thật |
| C. Tự chạy mô hình khuôn mặt trong server | Không phụ thuộc AWS | Nặng RAM/CPU Railway, kém với mặt trẻ em; đã loại từ trước |

Chủ gallery chọn **A**; có thể chuyển sang B sau nếu tách nhóm quá nhiều.

## Thiết kế

### Bật/tắt

- `FACES_ENABLED=true` bật tính năng (dùng AWS credentials sẵn có). **Chỉ có hiệu lực khi phần tìm kiếm AI đang bật** (`cfg.ai`, đủ hai key) — dùng chung route `/search`, hàng đợi, nút "Analyze now" và lệnh `ai-index`. *(Quyết định của người thiết kế.)* `FACES_COLLECTION` (mặc định `gallery-faces`) — tạo collection nếu chưa có.
- Tắt hoặc lỗi Rekognition/khởi tạo → không có hàng "People", tìm theo tên coi như không có tên nào, mọi thứ khác chạy bình thường.

### Dữ liệu: `_ai/faces.json` trên S3

Một file JSON, ghi có điều kiện + gộp khi xung đột + tombstone, cùng cơ chế với `_ai/index.json` (`AiIndex`, `putConditionalEtag`) — nên tách phần "tài liệu JSON dùng chung trên S3" ra để cả hai dùng. Nội dung (cỡ ~1 MB ở 3000 ảnh):

- `photos`: `"<album>/<file>" → { at, faceIds[] }` — ảnh đã nhận diện (kể cả 0 mặt), để không gọi lại. `failed` tương tự index AI.
- `faces`: `faceId → { album, file, box: {l,t,w,h}, personId }`.
- `names`: `album → { personId → name }`.
- `merges`: lịch sử gộp `{ from, into, album, at, by }` (để sửa tay khi cần).
- `deleted`: tombstone như index AI.

### Nhận diện một ảnh

1. Ảnh đầu vào: cạnh dài **1920px** JPEG (mặt nhỏ cần độ phân giải cao hơn 1024 của phần mô tả). Server: thu nhỏ từ ảnh xem 2560px (`_views/`), PNG/WebP/GIF từ file gốc; import: từ file trên ổ cứng. Không đọc ảnh gốc JPG trên S3.
2. `IndexFaces` (collection, `ExternalImageId` = mã băm ổn định của `album/file`, `QualityFilter: AUTO`, `MaxFaces` 20).
3. Mỗi mặt mới: `SearchFaces(FaceId, FaceMatchThreshold: 90, MaxFaces: 10)` → mặt khớp nhất đã có `personId` (bỏ qua các mặt của chính ảnh này) → gán person đó; không có → person mới (id ngẫu nhiên).
4. Cắt ảnh mặt 160px (có lề) lưu `_faces/<faceId>.jpg` (Standard, nhỏ).
5. Ghi vào `faces.json`.

Chạy cùng các điểm móc của phần mô tả ảnh: sau `processPhoto` trên server (hàng đợi riêng, gọi Rekognition **tuần tự**), trong `npm run import` (từ file local), và `npm run ai-index` — mặc định chạy **cả** mô tả ảnh và khuôn mặt khi bật. `--retry-failed` chạy lại cả hai loại thất bại; `--force` chỉ áp dụng cho mô tả ảnh, **không** nhận diện lại mặt (sẽ tạo faceId mới và mất tên đã đặt). *(Quyết định của người thiết kế.)* Nút "Analyze now" trong admin cũng xếp hàng nhận diện mặt cho ảnh còn thiếu.

### Đặt tên và gộp

- `POST /api/albums/:album/people/:personId/name` `{ name }` — **bất kỳ ai xem được album** (kiểm tra qua một hàm quyền duy nhất `canEditPeople(user, album)`, hiện = `canView`); chống CSRF giống trang admin (same-origin + JSON). Person phải có ít nhất một mặt trong album.
- Tên: bỏ khoảng trắng đầu/cuối, 1–50 ký tự, không ký tự điều khiển; rỗng = xoá tên trong album đó.
- Nếu trong **cùng album** đã có person khác mang tên đó (so sánh đã chuẩn hoá, xem dưới), **chủ gallery đã chốt**:
  - **Hai person cùng xuất hiện trong ít nhất một ảnh** → chắc chắn là hai người: **không gộp**, vẫn cho đặt trùng tên, báo `These two people appear together in a photo, so they can't be the same person.`
  - Ngược lại → API trả về yêu cầu xác nhận (không đổi gì) với thông báo `"Mon" already exists in this album. Merge this group into Mon? All photos of both groups, in every album, will be treated as the same person.`; giao diện hiện hai nút **Merge** / **Keep separate**. Gửi lại với `merge: true` → gộp; `merge: false` → đặt trùng tên nhưng vẫn là hai person.
  - Khi gộp: person đang được đặt tên nhập vào person đã có tên (mọi mặt, ở mọi album, chuyển sang person đó). Tên ở album khác: album nào chỉ person bị gộp có tên thì tên chuyển sang; album nào cả hai đều có tên khác nhau thì giữ tên của person còn lại. Ghi vào `merges`.

### Chuẩn hoá tên

- Dạng **có dấu**: chữ thường, chuẩn hoá Unicode NFC, gộp khoảng trắng. Dạng **không dấu**: như trên rồi bỏ dấu tiếng Việt (kể cả đ→d).
- So tên khi gộp: dạng có dấu.
- Khi tìm *(quyết định của người thiết kế, tránh nhầm tên với chữ thường như An/"ăn", Mai/"mai", Nam/"nam", Mon/"món")*: một cụm trong câu khớp một tên nếu **cùng dạng có dấu**, hoặc nếu **cụm đó trong câu không có dấu nào** và cùng dạng không dấu. "Mon ăn kem" không coi "ăn" là người tên "An"; "mon an kem" thì có.

### Trang album

- Hàng "People" phía trên lưới: các person có mặt trong album, sắp theo số ảnh giảm dần; mỗi person: ảnh mặt tròn (mặt rõ nhất trong album), tên trong album (hoặc `Unnamed`), số ảnh, nút ✎ đặt/sửa tên.
- Person chỉ có trong 1 ảnh của album được gom vào "+ N more" (bấm để mở).
- Bấm một person → `/a/:album?person=<id>`: lưới chỉ còn ảnh có người đó (lightbox chạy như cũ).
- `GET /face/:faceId` trả ảnh mặt — chỉ khi người dùng xem được album của mặt đó; `private` cache như thumbnail.

### Tìm theo tên

- Từ điển tên của người dùng: mọi `names[album]` với album họ xem được → `tên chuẩn hoá → {personId}`.
- Tìm các tên xuất hiện trong câu đã chuẩn hoá như **cụm từ nguyên vẹn** (ưu tiên tên dài hơn; "Minh Quân" thắng "Quân").
- Có tên → tập ứng viên = ảnh trong album họ xem được (và còn trong listing) **có đủ tất cả** các person khớp (mỗi tên khớp có thể ứng với nhiều person qua các album — một ảnh thỏa tên đó nếu chứa bất kỳ person nào của tên đó). Đây là **bộ lọc cứng, hiện toàn bộ ảnh ứng viên, không giới hạn 60** *(quyết định của người thiết kế)*: phần câu còn lại (bỏ tên và các từ nối "và/với/and/with") xếp hạng theo nghĩa bằng `Searcher` các ảnh đã có mô tả AI, ảnh chưa có mô tả nối phía sau; phần còn lại rỗng → mọi ảnh ứng viên theo album rồi tên file.
- Không có tên nào khớp → tìm theo nghĩa như hiện tại.
- Trang kết quả ghi rõ "Showing photos with Mon".

### Xoá

- Xoá ảnh: `DeleteFaces` cho các mặt của ảnh, xoá `_faces/<faceId>.jpg`, gỡ khỏi `faces.json`.
- Xoá album: như trên cho mọi ảnh của album, xoá `names[album]`.
- Person không còn mặt nào thì biến mất tự nhiên.

### README / quyền riêng tư

Biến môi trường mới, quyền IAM `rekognition:DeleteFaces`, ghi chú dữ liệu đặc trưng khuôn mặt lưu lâu dài trên AWS của chủ gallery, cách xoá toàn bộ (xoá collection + `_ai/faces.json` + `_faces/`). Trang chính sách quyền riêng tư ở site giới thiệu cần cập nhật khi bật (ngoài repo này).

## Để lại cho người làm

- Tách lớp "tài liệu JSON có điều kiện trên S3" dùng chung cho `AiIndex` và dữ liệu khuôn mặt, hay viết riêng.
- Hàm băm cho `ExternalImageId`, định dạng id person.
- Chọn "mặt rõ nhất" làm ảnh đại diện (kích thước box, độ tin cậy).
- Giao diện cụ thể của ô đặt tên (inline input hay prompt), style hàng "People" theo theme hiện có.
- Retry/backoff Rekognition, mức song song cắt ảnh mặt.
- Từ nối nào bị bỏ khỏi phần câu còn lại ngoài "và/với/and/with".
