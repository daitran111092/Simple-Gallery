import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { layout, path } from '../views.js';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const ADMIN_LAYOUT = { admin: true, script: '/static/admin.js' } as const;

const banners = (banner: string | null) =>
  banner === null ? '' : html`<p class="banner" role="alert">${banner}</p>`;

export function adminListPage(
  email: string,
  rows: { album: string; photos: number; viewers: number }[],
  banner: string | null,
): HtmlEscapedString {
  const body = html`<h1>Manage albums</h1>
${banner === null ? '' : html`<p class="banner" role="alert">${banner}</p>`}
<p id="admin-message" class="admin-message" role="status" hidden></p>
<form id="create-album" class="admin-form">
<input name="name" maxlength="100" required placeholder="New album name" autocomplete="off"${banner === null ? '' : html` disabled`}>
<button type="submit"${banner === null ? '' : html` disabled`}>Create album</button>
</form>
${rows.length === 0
  ? html`<p class="empty">No albums yet.</p>`
  : html`<ul class="admin-albums">
${rows.map(
  (r) => html`<li><a class="admin-row" href="${path('admin', 'a', r.album)}"><span class="name">${r.album}</span> <span class="count">${plural(r.photos, 'photo')}</span> <span class="count">${plural(r.viewers, 'viewer')}</span></a></li>
`,
)}</ul>`}`;
  return layout('Manage albums', email, body, ADMIN_LAYOUT);
}

export function adminAlbumPage(
  email: string,
  album: string,
  viewers: string[],
  files: string[],
  banner: string | null,
  pending: number,
  unanalyzed: number | 'unavailable' = 0,
): HtmlEscapedString {
  const off = banner === null ? '' : html` disabled`;
  const body = html`<p><a href="/admin">← Manage albums</a></p>
<h1>${album}</h1>
<p><a href="${path('a', album)}">View album</a></p>
${banners(banner)}
<p id="admin-message" class="admin-message" role="status" hidden></p>
<section id="viewers" data-album="${album}">
<h2>Viewers</h2>
${viewers.length === 0
  ? html`<p class="empty">No viewers yet.</p>`
  : html`<ul class="viewer-list">
${viewers.map(
  (v) => html`<li data-email="${v}"><span class="email">${v}</span> <button type="button" class="remove-viewer"${off}>Remove</button></li>
`,
)}</ul>`}
<form id="add-viewer" class="admin-form">
<input name="email" type="email" required placeholder="name@gmail.com" autocomplete="off"${off}>
<button type="submit"${off}>Add viewer</button>
</form>
</section>
<section id="upload" data-album="${album}">
<h2>Upload photos</h2>
<div class="dropzone" tabindex="0">Drop photos here or click to choose</div>
<input type="file" id="file-input" accept="image/*" multiple hidden>
<ul id="upload-list" class="upload-list"></ul>
</section>
<section id="photos" data-album="${album}">
<h2>Photos (${files.length})</h2>
${pending === 0
  ? ''
  : html`<p class="pending"><span>${plural(pending, 'photo')} not processed yet</span> <button type="button" id="process-pending"${off}>Process now</button></p>`}
${unanalyzed === 'unavailable'
  ? html`<p class="pending"><span>Analysis status unavailable</span></p>`
  : unanalyzed > 0
  ? html`<p class="pending"><span>${plural(unanalyzed, 'photo')} not fully analyzed yet (caption or faces)</span> <button type="button" id="analyze-pending"${off}>Analyze now</button></p>`
  : ''}
${files.length === 0
  ? html`<p class="empty">No photos yet.</p>`
  : html`<div class="grid">
${files.map(
  (f) => html`<div class="item" data-file="${f}"><img loading="lazy" src="${path('thumb', album, f)}" alt="${f}"><button type="button" class="delete-photo"${off}>Delete photo</button></div>
`,
)}</div>`}
</section>
<section id="danger" data-album="${album}">
<h2>Danger zone</h2>
<button type="button" id="delete-album" class="danger"${off}>Delete album</button>
</section>`;
  return layout(album, email, body, ADMIN_LAYOUT);
}
