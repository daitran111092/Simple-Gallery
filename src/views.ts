import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

const path = (...segs: string[]): string => '/' + segs.map(encodeURIComponent).join('/');

function layout(title: string, email: string | null, body: Html): HtmlEscapedString {
  return html`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<header>
<a class="home" href="/">Thư viện ảnh</a>
${email === null
  ? ''
  : html`<span class="user"><span class="email">${email}</span> <a href="/cdn-cgi/access/logout">Đăng xuất</a></span>`}
</header>
<main>
${body}
</main>
<script src="/static/gallery.js" defer></script>
</body>
</html>` as HtmlEscapedString;
}

export function albumListPage(email: string, albums: string[]): HtmlEscapedString {
  const body =
    albums.length === 0
      ? html`<p class="empty">Bạn chưa được cấp quyền xem album nào.</p>`
      : html`<div class="albums">
${albums.map(
  (a) => html`<a class="album" href="${path('a', a)}"><img loading="lazy" src="${path('cover', a)}" alt="" onerror="this.classList.add('broken')"><span class="name">${a}</span></a>
`,
)}</div>`;
  return layout('Album', email, body);
}

export function albumPage(email: string, album: string, files: string[]): HtmlEscapedString {
  const body = html`<h1>${album}</h1>
${files.length === 0
  ? html`<p class="empty">Album này chưa có ảnh.</p>`
  : html`<div class="grid">
${files.map((f) => {
  const full = path('photo', album, f);
  return html`<a class="item" href="${full}" data-full="${full}"><img loading="lazy" src="${path('thumb', album, f)}" alt="${f}"></a>
`;
})}</div>`}`;
  return layout(album, email, body);
}

export function notFoundPage(): HtmlEscapedString {
  return layout('Không tìm thấy', null, html`<p class="empty">Không tìm thấy trang này.</p> <a href="/">Về trang chủ</a>`);
}
