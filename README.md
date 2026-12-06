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

## Cấu trúc trên S3

```
<bucket>/<S3_ROOT_PREFIX>
  wedding-2025/IMG_0001.jpg
  dalat-trip/...
  _thumbs/<album>/<file>.webp     # app tự sinh
  _config/access.yaml
```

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
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::BUCKET/ROOT*"
    }
  ]
}
```

Ví dụ với `S3_ROOT_PREFIX=photos/` thì resource cuối là `arn:aws:s3:::BUCKET/photos/*`. Quyền Put/Delete cần cho thumbnail, tạo/xóa album, upload ảnh (presigned POST được ký bằng credentials của app), ghi `access.yaml` và xóa ảnh.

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

Admin (email trong `admins:` của `access.yaml`, hoặc `ADMIN_EMAILS` khi file thiếu/sai) thấy link **Quản lý** ở header, dẫn tới `/admin`. Tại đây có thể:

- Tạo album mới (tối đa 100 ký tự).
- Thêm/xóa người xem cho từng album.
- Tải ảnh lên (kéo thả hoặc chọn file; tối đa 30 MB mỗi ảnh, tải 3 ảnh song song, không ghi đè ảnh trùng tên).
- Xóa từng ảnh, hoặc xóa cả album (phải gõ lại tên album để xác nhận).

Danh sách `admins:` vẫn chỉ sửa trực tiếp trong file trên S3, không sửa được trên web. Mọi thao tác ghi cần `PUBLIC_ORIGIN`. Nếu `access.yaml` đang lỗi cú pháp, trang quản lý hiện cảnh báo và chặn mọi thao tác ghi cho tới khi bạn sửa file.

Lưu ý: khi sửa người xem trên web, app ghi lại toàn bộ `access.yaml` nên **comment trong file sẽ bị mất** và các mục được sắp xếp lại (`admins` theo thứ tự chữ cái, `users` theo email).

Hạn chế đã biết:

- Thumbnail/ảnh bìa của ảnh đã xóa có thể vẫn hiện trong trình duyệt đã cache tới 7 ngày (kể cả sau khi thu hồi quyền người xem).
- Nếu đang tải ảnh lên đúng lúc album bị xóa, album có thể bị tạo lại (không có người xem nào).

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

## Docker

```bash
docker build -t gallery .
docker run --rm -p 3000:3000 \
  -e S3_BUCKET=... -e AWS_REGION=ap-southeast-1 \
  -e AWS_ACCESS_KEY_ID=... -e AWS_SECRET_ACCESS_KEY=... \
  -e CF_TEAM_DOMAIN=myteam.cloudflareaccess.com -e CF_ACCESS_AUD=... \
  gallery
```
