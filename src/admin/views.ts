import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { layout, path } from '../views.js';

const ADMIN_LAYOUT = { admin: true, script: '/static/admin.js' } as const;

const banners = (banner: string | null) =>
  banner === null ? '' : html`<p class="banner" role="alert">${banner}</p>`;

export function adminListPage(
  email: string,
  rows: { album: string; photos: number; viewers: number }[],
  banner: string | null,
): HtmlEscapedString {
  const body = html`<h1>Quản lý album</h1>
${banner === null ? '' : html`<p class="banner" role="alert">${banner}</p>`}
<p id="admin-message" class="admin-message" role="status" hidden></p>
<form id="create-album" class="admin-form">
<input name="name" maxlength="100" required placeholder="Tên album mới" autocomplete="off"${banner === null ? '' : html` disabled`}>
<button type="submit"${banner === null ? '' : html` disabled`}>Tạo album</button>
</form>
${rows.length === 0
  ? html`<p class="empty">Chưa có album nào.</p>`
  : html`<ul class="admin-albums">
${rows.map(
  (r) => html`<li><a class="admin-row" href="${path('admin', 'a', r.album)}"><span class="name">${r.album}</span> <span class="count">${r.photos} ảnh</span> <span class="count">${r.viewers} người xem</span></a></li>
`,
)}</ul>`}`;
  return layout('Quản lý album', email, body, ADMIN_LAYOUT);
}

export function adminAlbumPage(
  email: string,
  album: string,
  viewers: string[],
  files: string[],
  banner: string | null,
  pending: number,
): HtmlEscapedString {
  const off = banner === null ? '' : html` disabled`;
  const body = html`<p><a href="/admin">← Quản lý album</a></p>
<h1>${album}</h1>
<p><a href="${path('a', album)}">Xem album</a></p>
${banners(banner)}
<p id="admin-message" class="admin-message" role="status" hidden></p>
<section id="viewers" data-album="${album}">
<h2>Người xem</h2>
${viewers.length === 0
  ? html`<p class="empty">Chưa có người xem nào.</p>`
  : html`<ul class="viewer-list">
${viewers.map(
  (v) => html`<li data-email="${v}"><span class="email">${v}</span> <button type="button" class="remove-viewer"${off}>Xoá</button></li>
`,
)}</ul>`}
<form id="add-viewer" class="admin-form">
<input name="email" type="email" required placeholder="email@kafi.vn" autocomplete="off"${off}>
<button type="submit"${off}>Thêm người xem</button>
</form>
</section>
<section id="upload" data-album="${album}">
<h2>Tải ảnh lên</h2>
<div class="dropzone" tabindex="0">Kéo thả ảnh vào đây hoặc bấm để chọn</div>
<input type="file" id="file-input" accept="image/*" multiple hidden>
<ul id="upload-list" class="upload-list"></ul>
</section>
<section id="photos" data-album="${album}">
<h2>Ảnh (${files.length})</h2>
${pending === 0
  ? ''
  : html`<p class="pending"><span>${pending} ảnh chưa xử lý</span> <button type="button" id="process-pending"${off}>Xử lý ngay</button></p>`}
${files.length === 0
  ? html`<p class="empty">Chưa có ảnh nào.</p>`
  : html`<div class="grid">
${files.map(
  (f) => html`<div class="item" data-file="${f}"><img loading="lazy" src="${path('thumb', album, f)}" alt="${f}"><button type="button" class="delete-photo"${off}>Xoá ảnh</button></div>
`,
)}</div>`}
</section>
<section id="danger" data-album="${album}">
<h2>Vùng nguy hiểm</h2>
<button type="button" id="delete-album" class="danger"${off}>Xoá album</button>
</section>`;
  return layout(album, email, body, ADMIN_LAYOUT);
}
