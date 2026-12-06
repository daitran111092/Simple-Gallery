import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { layout, path } from '../views.js';

const ADMIN_LAYOUT = { admin: true, script: '/static/admin.js' } as const;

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
