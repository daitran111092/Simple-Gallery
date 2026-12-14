import { html } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { albumLabel, albumUrl, layout } from '../views.js';
import type { AnalyzeStep, MissingCounts } from '../ai/analyzer.js';

const lastSegment = (album: string): string => album.slice(album.lastIndexOf('/') + 1);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const ADMIN_LAYOUT = { admin: true, script: '/static/admin.js' } as const;

const banners = (banner: string | null) =>
  banner === null ? '' : html`<p class="banner" role="alert">${banner}</p>`;

export function adminListPage(
  email: string,
  /** Albums in tree order (parents right before their sub-albums). */
  rows: { album: string; depth: number; photos: number; viewers: number }[],
  banner: string | null,
  /** Admins only: creators with the number of albums each owns (their albums are never listed). */
  creators?: { email: string; albums: number }[],
): HtmlEscapedString {
  const off = banner === null ? '' : html` disabled`;
  const body = html`<h1>Manage albums</h1>
${banner === null ? '' : html`<p class="banner" role="alert">${banner}</p>`}
<p id="admin-message" class="admin-message" role="status" hidden></p>
<form id="create-album" class="admin-form">
<input name="name" maxlength="300" required placeholder="New album name (Parent/Child for a sub-album)" autocomplete="off"${off}>
<button type="submit"${off}>Create album</button>
</form>
${rows.length === 0
  ? html`<p class="empty">No albums yet.</p>`
  : html`<ul class="admin-albums">
${rows.map(
  (r) => html`<li><a class="admin-row depth-${Math.min(r.depth, 6)}" href="${albumUrl('admin/a', r.album)}"><span class="name">${lastSegment(r.album)}</span> <span class="count">${plural(r.photos, 'photo')}</span> <span class="count">${plural(r.viewers, 'viewer')}</span></a></li>
`,
)}</ul>`}
${creators === undefined
  ? ''
  : html`<section id="creators">
<h2>Creators</h2>
<p class="empty">Creators make and share their own albums. You don't see those albums unless they share them with you.</p>
${creators.length === 0
  ? ''
  : html`<ul class="viewer-list creator-list">
${creators.map(
  (cr) => html`<li data-email="${cr.email}"><span class="email">${cr.email}</span> <span class="count">${plural(cr.albums, 'album')}</span> <button type="button" class="remove-creator"${off}>Remove</button></li>
`,
)}</ul>`}
<form id="add-creator" class="admin-form">
<input name="email" type="email" required placeholder="name@gmail.com" autocomplete="off"${off}>
<button type="submit"${off}>Add creator</button>
</form>
</section>`}`;
  return layout('Manage albums', email, body, ADMIN_LAYOUT);
}

const STEP_LABEL: Record<AnalyzeStep, { count: string; button: string }> = {
  caption: { count: 'content', button: 'Content only' },
  faces: { count: 'faces', button: 'Faces only' },
  moderation: { count: 'moderation', button: 'Moderation only' },
};

/** "N photos not fully analyzed yet: content 1 · faces 0 · …", Analyze all, then one button per step that is on. */
function analyzeRow(counts: MissingCounts, steps: AnalyzeStep[], off: ReturnType<typeof html> | string) {
  const perStep = steps.map((s) => `${STEP_LABEL[s].count} ${counts[s]}`).join(' · ');
  return html`<p class="pending analyze-row"><span>${plural(counts.any, 'photo')} not fully analyzed yet: ${perStep}</span> <button type="button" id="analyze-pending" class="analyze" data-only=""${off}>Analyze all</button>${steps.map(
    (s) => html` <button type="button" class="analyze" data-only="${s}"${counts[s] === 0 ? html` disabled` : off}>${STEP_LABEL[s].button}</button>`,
  )}</p>`;
}

export function adminAlbumPage(
  email: string,
  album: string,
  viewers: string[],
  files: string[],
  banner: string | null,
  pending: number,
  unanalyzed: { counts: MissingCounts; steps: AnalyzeStep[] } | 'unavailable' | undefined = undefined,
  tree: { inherited: { email: string; from: string }[]; subAlbums: string[] } = { inherited: [], subAlbums: [] },
): HtmlEscapedString {
  const off = banner === null ? '' : html` disabled`;
  const depth = album.split('/').length;
  const children = tree.subAlbums.filter((a) => a.split('/').length === depth + 1);
  const body = html`<p><a href="/admin">← Manage albums</a></p>
<h1>${albumLabel(album)}</h1>
<p><a href="${albumUrl('a', album)}">View album</a></p>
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
${tree.inherited.length === 0
  ? ''
  : html`<p class="pending"><span>Also see this album through a parent album:</span></p>
<ul class="viewer-list inherited">
${tree.inherited.map(
  (v) => html`<li><span class="email">${v.email}</span> <span class="via">via <a href="${albumUrl('admin/a', v.from)}">${albumLabel(v.from)}</a></span></li>
`,
)}</ul>`}
</section>
<section id="sub-albums">
<h2>Sub-albums</h2>
${children.length === 0
  ? html`<p class="empty">No sub-albums yet.</p>`
  : html`<ul class="admin-albums">
${children.map((a) => html`<li><a class="admin-row" href="${albumUrl('admin/a', a)}"><span class="name">${lastSegment(a)}</span></a></li>
`)}</ul>`}
<form id="create-sub-album" class="admin-form" data-parent="${album}">
<input name="name" maxlength="100" required placeholder="New sub-album name" autocomplete="off"${off}>
<button type="submit"${off}>Create sub-album</button>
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
  : unanalyzed && unanalyzed.counts.any > 0
  ? analyzeRow(unanalyzed.counts, unanalyzed.steps, off)
  : ''}
${files.length === 0
  ? html`<p class="empty">No photos yet.</p>`
  : html`<div class="grid">
${files.map(
  (f) => html`<div class="item" data-file="${f}"><img loading="lazy" src="${albumUrl('thumb', album, f)}" alt="${f}"><button type="button" class="delete-photo"${off}>Delete photo</button></div>
`,
)}</div>`}
</section>
<section id="danger" data-album="${album}" data-sub-albums="${tree.subAlbums.length}">
<h2>Danger zone</h2>
<button type="button" id="delete-album" class="danger"${off}>Delete album</button>
</section>`;
  return layout(lastSegment(album), email, body, ADMIN_LAYOUT);
}
