import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { BRAND_LOGO, decorHtml } from './decor.js';
import type { SearchHit } from './ai/searcher.js';

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export const path = (...segs: string[]): string => '/' + segs.map(encodeURIComponent).join('/');

export interface LayoutOpts {
  /** Show the "Manage" link in the header. */
  admin?: boolean;
  /** Extra deferred script loaded after gallery.js. */
  script?: string;
}

export function layout(title: string, email: string | null, body: Html, opts: LayoutOpts = {}): HtmlEscapedString {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Photos</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fredoka:wght@500;600;700&family=Be+Vietnam+Pro:wght@400;500;600&display=swap">
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
${decorHtml()}
<header>
<a class="brand" href="/">${raw(BRAND_LOGO)}Photos</a>
${email === null
  ? ''
  : html`<span class="user">${opts.admin ? html`<a href="/admin">Manage</a> ` : ''}<span class="email">${email}</span> <a href="/cdn-cgi/access/logout">Sign out</a></span>`}
</header>
<main>
${body}
</main>
<script src="/static/decor.js" defer></script>
<script src="/static/gallery.js" defer></script>
${opts.script ? html`<script src="${opts.script}" defer></script>
` : ''}</body>
</html>` as HtmlEscapedString;
}

function searchForm(query = ''): HtmlEscapedString {
  return html`<form class="search" action="/search" method="get"><input type="search" name="q"${query ? html` value="${query}"` : ''} placeholder="Describe a photo… (Vietnamese or English)" required><button>Search</button></form>
` as HtmlEscapedString;
}

export function albumListPage(email: string, albums: string[], admin = false, searchEnabled = false): HtmlEscapedString {
  const list =
    albums.length === 0
      ? html`<p class="empty">No albums have been shared with you yet.</p>`
      : html`<div class="albums">
${albums.map(
  (a) => html`<a class="album" href="${path('a', a)}"><img loading="lazy" src="${path('cover', a)}" alt="" onerror="this.classList.add('broken')"><span class="name">${a}</span></a>
`,
)}</div>`;
  const body = searchEnabled ? html`${searchForm()}${list}` : list;
  return layout('Album', email, body, { admin });
}

export function albumPage(email: string, album: string, files: string[], admin = false): HtmlEscapedString {
  const body = html`<h1>${album}</h1>
${files.length === 0
  ? html`<p class="empty">This album has no photos yet.</p>`
  : html`<div class="grid">
${files.map((f) => {
  const full = path('view', album, f);
  return html`<a class="item" href="${full}" data-full="${full}" data-download="${path('download', album, f)}"><img loading="lazy" src="${path('thumb', album, f)}" alt="${f}"></a>
`;
})}</div>`}`;
  return layout(album, email, body, { admin });
}

export function searchPage(
  email: string,
  query: string,
  hits: SearchHit[],
  admin = false,
  error?: string,
): HtmlEscapedString {
  const results = error
    ? html`<p class="empty">${error}</p>`
    : hits.length === 0
      ? html`<p class="empty">No matching photos.</p>`
      : html`<div class="grid">
${hits.map(({ album, file, caption }) => {
  const full = path('view', album, file);
  return html`<a class="item" href="${full}" data-full="${full}" data-download="${path('download', album, file)}"><img loading="lazy" src="${path('thumb', album, file)}" alt="${caption}" title="${caption}"><span class="album-name">${album}</span></a>
`;
})}</div>`;
  return layout('Search', email, html`${searchForm(query)}${results}`, { admin });
}

export function notFoundPage(): HtmlEscapedString {
  return layout('Not found', null, html`<p class="empty">Page not found.</p> <a href="/">Back to albums</a>`);
}
