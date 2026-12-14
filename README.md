# Gallery

Gallery ảnh riêng tư lấy ảnh từ S3. Server Node 22 + TypeScript (Hono, sharp), deploy trên Railway, đứng sau Cloudflare Access (đăng nhập Google). Quyền xem từng album do file `access.yaml` trên S3 quyết định.

## Biến môi trường

| Biến | Bắt buộc | Mô tả |
|---|---|---|
| `AWS_REGION` | có | Region của bucket, ví dụ `ap-southeast-1` |
| `AWS_ACCESS_KEY_ID` | có | Access key của IAM user dành riêng cho app |
| `AWS_SECRET_ACCESS_KEY` | có | Secret key tương ứng |
| `S3_BUCKET` | có | Tên bucket |
| `S3_ROOT_PREFIX` | không | Prefix gốc trong bucket; để trống hoặc kết thúc bằng `/` (thiếu `/` sẽ tự thêm) |
| `ACCESS_FILE_KEY` | không | Key của file phân quyền, mặc định `_config/access.yaml` (tính từ `S3_ROOT_PREFIX`) |
| `CF_TEAM_DOMAIN` | có | Team domain của Cloudflare Access, ví dụ `myteam.cloudflareaccess.com`. Nếu dán cả `https://...` hoặc dấu `/` cuối thì app tự bỏ đi |
| `CF_ACCESS_AUD` | có | AUD tag của Access Application |
| `ADMIN_EMAILS` | không | Danh sách email admin, cách nhau bằng dấu phẩy. Chỉ dùng khi `access.yaml` thiếu hoặc sai cú pháp; khi file hợp lệ thì bị bỏ qua |
| `PUBLIC_ORIGIN` | không (bắt buộc để chỉnh sửa trên web) | Origin công khai của app, ví dụ `https://photos.example.com` (không có `/` cuối). Dùng kiểm tra CSRF cho trang quản lý và cho CORS của bucket; thiếu thì mọi thao tác ghi bị từ chối (403). Khi chạy local với `DEV_USER_EMAIL` mà không đặt thì mặc định `http://localhost:<PORT>` |
| `PORT` | không | Railway tự đặt; mặc định `3000` |
| `DEV_USER_EMAIL` | không | Chỉ dùng khi chạy local, bỏ qua kiểm tra JWT. Server từ chối khởi động nếu đặt cùng `NODE_ENV=production` |
| `ANTHROPIC_API_KEY` | không | Bật tìm ảnh bằng AI (cần cả `VOYAGE_API_KEY`): Claude viết mô tả + tag cho từng ảnh. Xem [Tìm ảnh bằng AI](#tìm-ảnh-bằng-ai) |
| `VOYAGE_API_KEY` | không | Voyage AI tạo embedding từ mô tả để tìm kiếm. Thiếu một trong hai key thì tính năng AI tắt |
| `AI_CAPTION_MODEL` | không | Model viết mô tả, mặc định `claude-haiku-5-5` |
| `FACES_ENABLED` | không | `true` để nhận diện khuôn mặt (Amazon Rekognition). Cần cả hai key AI ở trên. Xem [Nhận diện khuôn mặt](#nhận-diện-khuôn-mặt) |
| `MODERATION_ENABLED` | không | `true` để chấm mức gợi cảm của ảnh (Rekognition `DetectModerationLabels`) cho bộ lọc của người quản lý. Cần cả hai key AI ở trên. Xem [Lọc mức nhạy cảm](#lọc-mức-nhạy-cảm) |
| `FACES_COLLECTION` | không | Tên Rekognition collection, mặc định `gallery-faces`; app tự tạo nếu chưa có |

## Cấu trúc trên S3

```
<bucket>/<S3_ROOT_PREFIX>
  wedding-2025/IMG_0001.jpg
  dalat-trip/...
  _thumbs/<album>/<file>.webp     # app tự sinh (480px)
  _views/<album>/<file>           # app tự sinh, bản xem 2560px
  _config/access.yaml
```

- Ảnh gốc (JPG) nằm ở storage class `GLACIER_IR`: rẻ hơn, vẫn đọc ngay (truy xuất theo mili giây). Lightbox xem bản 2560px trong `_views/`; nút tải xuống mới lấy ảnh gốc.

- Album là thư mục cấp một ngay dưới gốc; thư mục bắt đầu bằng `_` hoặc `.` bị bỏ qua.
- Hỗ trợ `.jpg .jpeg .png .webp .gif`. File khác bị bỏ qua.

## IAM policy

Tạo IAM user riêng cho app với policy sau (thay `BUCKET` và `ROOT`; `ROOT` chính là `S3_ROOT_PREFIX`, ví dụ `photos/`; nếu không dùng thì để rỗng và resource cuối thành `BUCKET/*`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::BUCKET"
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::BUCKET/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::BUCKET/ROOT*"
    }
  ]
}
```

Ví dụ với `S3_ROOT_PREFIX=photos/` thì resource cuối là `arn:aws:s3:::BUCKET/photos/*`. Quyền Put/Delete cần cho thumbnail, bản xem 2560px, chuyển ảnh gốc sang `GLACIER_IR`, import từ máy (`AbortMultipartUpload` để hủy upload lớn bị lỗi), tạo/xóa album, upload ảnh (presigned POST được ký bằng credentials của app), ghi `access.yaml` và xóa ảnh.

### Lifecycle rule cho multipart upload dở dang

Upload file lớn bị ngắt giữa chừng có thể để lại các phần dở dang vẫn tính phí. Dọn tự động:

1. S3 console > bucket > **Management** > **Create lifecycle rule**.
2. Đặt tên rule, phạm vi **Apply to all objects in the bucket**.
3. Tick **Delete expired object delete markers or incomplete multipart uploads**, rồi chọn **Delete incomplete multipart uploads** sau **7** ngày.
4. Lưu rule.

### Chi phí lưu trữ

`GLACIER_IR` (Glacier Instant Retrieval) rẻ khoảng 1/5 so với STANDARD cho dung lượng lưu. Đổi lại có phí truy xuất theo GB mỗi khi tải ảnh gốc, và thời gian lưu tối thiểu 90 ngày (xóa sớm vẫn bị tính đủ 90 ngày). Vì xem ảnh dùng bản 2560px (STANDARD, nhỏ), chỉ khi bấm tải xuống mới phát sinh phí truy xuất.

### CORS của bucket

Upload ảnh đi thẳng từ trình duyệt lên S3 nên bucket cần CORS (S3 > Permissions > CORS), thay `<PUBLIC_ORIGIN>` bằng đúng giá trị biến `PUBLIC_ORIGIN`:

```json
[
  {
    "AllowedOrigins": ["<PUBLIC_ORIGIN>"],
    "AllowedMethods": ["POST"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3000
  }
]
```

Ảnh gốc xem qua presigned GET (điều hướng hoặc `<img>`) nên không cần CORS.

## Quản lý album

Admin (email trong `admins:` của `access.yaml`, hoặc `ADMIN_EMAILS` khi file thiếu/sai) thấy link **Manage** ở header, dẫn tới `/admin`. Tại đây có thể:

- Tạo album mới (tối đa 100 ký tự).
- Thêm/xóa người xem cho từng album.
- Tải ảnh lên (kéo thả hoặc chọn file; tối đa 30 MB mỗi ảnh, tải 3 ảnh song song, không ghi đè ảnh trùng tên).
- Xử lý ảnh: ảnh tải lên từ web được xử lý nền (tạo bản xem 2560px và thumbnail, sau đó chuyển ảnh gốc sang `GLACIER_IR`). Nếu còn ảnh chưa xử lý, trang album hiện "N photos not processed yet" kèm nút **Process now** để chạy lại.
- Xóa từng ảnh, hoặc xóa cả album (phải gõ lại tên album để xác nhận).

Danh sách `admins:` vẫn chỉ sửa trực tiếp trong file trên S3, không sửa được trên web. Mọi thao tác ghi cần `PUBLIC_ORIGIN`. Nếu `access.yaml` đang lỗi cú pháp, trang quản lý hiện cảnh báo và chặn mọi thao tác ghi cho tới khi bạn sửa file.

Lưu ý: khi sửa người xem trên web, app ghi lại toàn bộ `access.yaml` nên **comment trong file sẽ bị mất** và các mục được sắp xếp lại (`admins` theo thứ tự chữ cái, `users` theo email).

Hạn chế đã biết:

- Thumbnail/ảnh bìa của ảnh đã xóa có thể vẫn hiện trong trình duyệt đã cache tới 7 ngày (kể cả sau khi thu hồi quyền người xem).
- Nếu đang tải ảnh lên đúng lúc album bị xóa, album có thể bị tạo lại (không có người xem nào).
- Bản xem bị xóa bên ngoài app (ví dụ trên S3 console) vẫn được app trỏ tới cho đến khi server khởi động lại.
- Album đã import mà thiếu bản xem: chạy lại lệnh import trên máy rẻ hơn bấm "Process now", vì "Process now" phải đọc ảnh gốc từ Glacier trên server.

## Đưa nhiều ảnh lên (import từ máy)

Với số lượng lớn (hàng chục GB) nên import bằng CLI trên máy thay vì kéo thả trên web. Script tạo bản xem 2560px và thumbnail ngay trên máy, rồi đẩy ảnh gốc thẳng vào `GLACIER_IR`.

1. Tạo file `.env` (không commit) với các biến `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET`, và tùy chọn `S3_ROOT_PREFIX`. Không cần biến Cloudflare.
2. Chạy:

   ```bash
   npm run import -- "<thư-mục>" "<album>"   # tự đọc .env; album con viết dạng "Cha/Con"
   # tương đương: node --env-file=.env --import tsx scripts/import.ts <thư-mục> <album>
   npm run import:no-ai -- "<thư-mục>" "<album>"   # chỉ upload, bỏ qua phân tích AI/khuôn mặt (làm sau bằng "Analyze all" hoặc npm run ai-index)
   ```

- Chỉ lấy `.jpg`/`.jpeg` nằm trực tiếp trong thư mục, không đệ quy vào thư mục con.
- Mỗi file một dòng log, kể cả file đã có sẵn ("up to date").
- Chạy lại an toàn: ảnh gốc được ghi với `If-None-Match: *` nên không bao giờ bị ghi đè. Trùng tên và cùng dung lượng thì coi là đã có (nếu đang ở STANDARD thì được chuyển sang `GLACIER_IR` tại chỗ); trùng tên nhưng khác dung lượng là xung đột, bị báo lại và bỏ qua, không ghi đè.
- Nếu `.env` có `ANTHROPIC_API_KEY` và `VOYAGE_API_KEY`, mỗi ảnh còn được phân tích cho tìm kiếm AI ngay từ file trên máy (cả ảnh đã "up to date" mà chưa có trong chỉ mục). Thiếu key thì in `analysis off (...)` và chỉ import như cũ. Lỗi phân tích chỉ được liệt kê, không làm hỏng import và không đổi mã thoát.
- Mã thoát: `2` khi sai cách dùng, tên album không hợp lệ hoặc lỗi thiết lập; `1` khi có xung đột hoặc file lỗi; `0` khi mọi thứ ổn.
- Thời gian: khoảng 6 giờ cho 50 GB với đường truyền upload 20 Mbps.

## `access.yaml`

Đặt tại `ACCESS_FILE_KEY` (mặc định `_config/access.yaml`). App cache 60 giây, nên sửa file xong chờ tối đa 1 phút.

```yaml
admins:            # thấy mọi album
  - owner@gmail.com
users:
  alice@gmail.com: [wedding-2025, dalat-trip]
  bob@gmail.com:   [dalat-trip]
```

- Tên album đúng như tên thư mục trên S3.
- Email không có trong file: đăng nhập được nhưng thấy trang "không có album".
- File thiếu hoặc YAML sai: chỉ `ADMIN_EMAILS` được vào (không bao giờ mở toàn bộ).
- Tên album toàn số như `2025` viết không cần dấu nháy cũng được (app tự đổi số thành chuỗi); đặt trong nháy (`"2025"`) vẫn đúng. Riêng tên có số 0 ở đầu (ví dụ `007`) **phải** đặt trong nháy, vì YAML đọc thành số và mất số 0. Tên dạng số thập phân (ví dụ `2025.10`) cũng **phải** đặt trong nháy; nếu không, app coi cả file là sai (chỉ `ADMIN_EMAILS` được vào) và ghi lỗi vào log:

```yaml
users:
  alice@gmail.com: [2025, "007", "2025.10", dalat-trip]
```

## Deploy lên Railway

1. Tạo service từ repo này; Railway tự dùng `Dockerfile`.
2. Vào Variables, điền các biến ở bảng trên (không đặt `DEV_USER_EMAIL`). Railway tự set `PORT`.
3. Settings > Networking > Custom Domain: thêm domain của bạn (ví dụ `photos.example.com`) và lấy giá trị CNAME mà Railway yêu cầu.
4. Health check: `GET /healthz` trả `ok`.

## Cloudflare

1. **DNS**: tạo bản ghi CNAME `photos` trỏ tới giá trị Railway đưa, bật **Proxied** (đám mây cam). Bắt buộc, vì Access chỉ chạy khi đi qua proxy Cloudflare.
   **SSL/TLS > Overview**: chế độ mã hóa phải là **Full** (hoặc Full (strict)), **không** dùng Flexible. Railway chỉ phục vụ HTTPS và tự chuyển HTTP sang HTTPS; với Flexible, Cloudflare gọi Railway bằng HTTP nên bị lặp redirect và kết nối Cloudflare → Railway không được mã hóa.
2. **Zero Trust > Settings > Authentication > Login methods**: thêm **Google** làm Identity Provider.
3. **Zero Trust > Access > Applications > Add an application > Self-hosted**: đặt domain `photos.example.com`, chọn Google IdP, tạo policy Allow cho các email/nhóm bạn muốn (hoặc mọi tài khoản Google; phân quyền theo album vẫn do app kiểm soát qua `access.yaml`).
4. Mở application vừa tạo, copy **Application Audience (AUD) Tag** và đặt vào biến `CF_ACCESS_AUD` trên Railway.
5. Đặt `CF_TEAM_DOMAIN` là team domain của bạn, ví dụ `myteam.cloudflareaccess.com` (có `https://` cũng được, app tự bỏ).
6. **Caching > Cache Rules > Create rule**: tạo rule cho hostname `photos.example.com` (ví dụ biểu thức `http.host eq "photos.example.com"`), action **Bypass cache**. App đã gửi `Cache-Control: private, no-store` cho mọi trang/redirect/lỗi, nhưng Cloudflare mặc định cache theo đuôi file (`.jpg`, `.png`...) và không phân biệt người dùng, nên rule này là lớp phòng thủ thêm để không bao giờ cache redirect tới ảnh gốc hay phản hồi của người khác.
7. Redeploy Railway sau khi đổi biến.

### Tắt domain `*.up.railway.app`

Trong Railway: Settings > Networking, xóa domain `*.up.railway.app` được tạo tự động. Dù không xóa, request trực tiếp tới domain đó không có JWT hợp lệ nên bị trả 403, nhưng xóa vẫn an toàn hơn.

## Chạy local

```bash
cp .env.example .env     # điền S3_BUCKET, AWS_*, CF_TEAM_DOMAIN, CF_ACCESS_AUD
echo 'DEV_USER_EMAIL=owner@gmail.com' >> .env
node --env-file=.env --import tsx src/server.ts
# hoặc: npm run dev (nhớ export các biến môi trường)
```

`DEV_USER_EMAIL` bỏ qua kiểm tra JWT, chỉ dùng local. Test: `npm test`. Build: `npm run build`.

## Tạo sẵn thumbnail (backfill)

Mặc định thumbnail (480px WebP) được sinh khi có người xem lần đầu. Muốn sinh trước cho tất cả album (hoặc một album):

- Chạy trên máy bạn với biến môi trường của Railway (`railway run` chạy lệnh **local** với env của service):

  ```bash
  railway run npm run thumbs            # tất cả album
  railway run npm run thumbs -- dalat-trip   # một album
  ```

- Chạy trong container (image không có `tsx`, dùng bản đã build):

  ```bash
  node dist/scripts/backfill.js [album]
  ```

Script dùng cùng cấu hình với server nên cần đủ biến (`S3_BUCKET`, `CF_TEAM_DOMAIN`, `CF_ACCESS_AUD` hoặc `DEV_USER_EMAIL`, và credentials AWS).

## Tìm ảnh bằng AI

Khi có `ANTHROPIC_API_KEY` và `VOYAGE_API_KEY`, mỗi ảnh được Claude viết mô tả + tag (từ bản 1024px), rồi Voyage AI biến mô tả thành embedding; trang tìm kiếm so khớp câu hỏi với các embedding này. Chỉ mục nằm trong một file JSON trên S3.

- Ảnh upload qua web được phân tích tự động sau khi xử lý xong; `npm run import` cũng phân tích luôn (xem phần import).
- Ảnh đã có trên S3 từ trước: chạy backfill (chạy lại an toàn, chỉ phân tích ảnh chưa có trong chỉ mục; ảnh JPG dùng bản xem 2560px, không đọc ảnh gốc):

  ```bash
  node --env-file=.env --import tsx scripts/ai-index.ts [album] [--retry-failed] [--force]
  # hoặc: npm run ai-index -- [album] [--retry-failed] [--force]
  ```

  Ảnh đã phân tích lỗi mặc định bị bỏ qua. `--retry-failed`: phân tích lại các ảnh từng lỗi. `--force`: phân tích lại tất cả (tốn phí như lần đầu), ví dụ khi đổi model. Cờ đặt trước hay sau tên album đều được.

  In một dòng cho mỗi ảnh và dòng tổng kết; mã thoát `1` nếu có ảnh lỗi hoặc không lưu được chỉ mục, `2` nếu sai tham số, thiếu key hoặc lỗi khi liệt kê album/ảnh (các kết quả đã phân tích vẫn được lưu).
- **Voyage cần thêm phương thức thanh toán** vào tài khoản (200M token miễn phí vẫn được tính). Không có thì bị giới hạn 3 request/phút, quá chậm cho vài nghìn ảnh.
- Chi phí: khoảng 0,85 USD cho 3000 ảnh với Haiku ở 1024px; embedding gần như nằm trong phần miễn phí.
- Quyền riêng tư: bản thu nhỏ 1024px của ảnh được gửi tới Anthropic, đoạn mô tả (chữ) được gửi tới Voyage AI. Ảnh gốc không bao giờ được gửi đi.

## Nhận diện khuôn mặt

Bật bằng `FACES_ENABLED=true` (cùng `ANTHROPIC_API_KEY` và `VOYAGE_API_KEY`). Amazon Rekognition gom các khuôn mặt giống nhau thành "người"; collection `FACES_COLLECTION` (mặc định `gallery-faces`) được tạo tự động. Credentials AWS của app cần thêm policy bên dưới.

- Server thiết lập khuôn mặt nền sau khi khởi động, không chặn việc phục vụ. Nếu thiết lập lỗi thì ghi log `faces off: setup failed` và tắt khuôn mặt cho tới lần khởi động sau; các tính năng còn lại không ảnh hưởng.
- Trang album có hàng **People** (ảnh khuôn mặt, tên, số ảnh). Bấm vào một người để lọc album theo `?person=`.
- Đặt/đổi tên bằng nút ✎: bất kỳ ai xem được album đều đổi được. Nếu tên trùng với người đã có trong album, app hỏi xác nhận trước khi **gộp** (ảnh của hai nhóm, ở mọi album, được coi là một người). Hai người cùng xuất hiện trong một ảnh thì không bao giờ bị gộp. Mỗi lần gộp được ghi trong `_ai/faces.json` để sửa tay khi cần.
- Tìm kiếm hiểu tên người, trong các album bạn xem được. Truy vấn có dấu so khớp tên có dấu; truy vấn hoàn toàn không dấu so khớp không dấu. Một tên không dấu khớp nhiều người (ví dụ `mon` với Mon và Món) thì hiện ảnh của bất kỳ ai trong số đó.
- `ai-index` cũng nhận diện khuôn mặt mặc định; `--retry-failed` thử lại các ảnh lỗi khuôn mặt; `--force` **không** nhận diện lại khuôn mặt (đã nhận diện thì giữ nguyên). `npm run import` nhận diện từ file trên máy.
- Xóa ảnh hoặc album cũng xóa khuôn mặt tương ứng trên AWS.

IAM policy `gallery-app-rekognition` (gắn cho IAM user của app):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "rekognition:DetectFaces",
        "rekognition:CreateCollection",
        "rekognition:DeleteCollection",
        "rekognition:IndexFaces",
        "rekognition:SearchFaces",
        "rekognition:ListFaces",
        "rekognition:DeleteFaces"
      ],
      "Resource": "*"
    }
  ]
}
```

- Chi phí: khoảng 0,001 USD cho mỗi lần gọi IndexFaces/SearchFaces, tổng khoảng 7-8 USD cho 3000 ảnh. Kiểm tra lại trên trang giá AWS Rekognition vì giá có thể đổi.
- Quyền riêng tư: vector khuôn mặt được giữ lâu dài trong Rekognition collection của tài khoản AWS của chủ. Muốn xóa hoàn toàn: xóa collection, `_ai/faces.json` và thư mục `_faces/` trên S3. Việc kiểm tra "hai người cùng xuất hiện trong một ảnh" (khi gộp) xét ảnh ở **mọi** album, nên có thể cho người đặt tên biết hai người trong album của họ từng xuất hiện cùng nhau ở một album khác (không lộ tên hay ảnh nào).
- Tài khoản AWS mới có giới hạn tốc độ Rekognition thấp; app gọi tuần tự và tự thử lại khi bị giới hạn nên có thể chậm.

## Lọc mức nhạy cảm

Bật bằng `MODERATION_ENABLED=true` (cùng `ANTHROPIC_API_KEY` và `VOYAGE_API_KEY`). Mỗi ảnh được gửi một lần tới Rekognition `DetectModerationLabels` và nhận một mức:

| Mức | Chip | Ví dụ nhãn Rekognition |
|---|---|---|
| 0 | Safe | không có nhãn nào bên dưới |
| 1 | Suggestive | Swimwear or Underwear, Revealing Clothes |
| 2 | Nudity | Non-Explicit Nudity, Implied Nudity, Kissing on the Lips |
| 3 | Explicit | Explicit Nudity, Explicit Sexual Activity |

- Chỉ người quản lý album (admin, hoặc creator với album của mình) thấy hàng chip `All · Safe · Suggestive+ · Nudity+ · Explicit` trên trang album và trang tìm kiếm. Viewer không thấy gì khác.
- `?sens=0` chỉ giữ ảnh an toàn. `?sens=1..3` giữ ảnh từ mức đó trở lên, xếp ảnh gợi cảm nhất lên đầu (theo mức, rồi theo độ tin cậy). Ảnh chưa được chấm không hiện khi đang lọc.
- Điểm nằm trong `_ai/index.json` (`moderation`). Xóa ảnh hay album thì điểm cũng bị xóa theo.
- Ảnh cũ: trong trang quản lý album, bấm **Moderation only** (chỉ chấm điểm) hoặc **Analyze all**, hoặc chạy `npm run ai-index`. Trang hiện số ảnh còn thiếu theo từng bước (content, faces, moderation); mỗi nút **Content only** / **Faces only** / **Moderation only** chỉ chạy đúng bước đó cho các ảnh còn thiếu. `--force` chấm lại cả điểm; `--retry-failed` thử lại các ảnh lỗi.
- IAM: thêm `"rekognition:DetectModerationLabels"` vào policy `gallery-app-rekognition` ở trên.
- Chi phí: khoảng 0,001 USD mỗi ảnh. Kiểm tra lại trên trang giá AWS Rekognition.

## Docker

```bash
docker build -t gallery .
docker run --rm -p 3000:3000 \
  -e S3_BUCKET=... -e AWS_REGION=ap-southeast-1 \
  -e AWS_ACCESS_KEY_ID=... -e AWS_SECRET_ACCESS_KEY=... \
  -e CF_TEAM_DOMAIN=myteam.cloudflareaccess.com -e CF_ACCESS_AUD=... \
  gallery
```
