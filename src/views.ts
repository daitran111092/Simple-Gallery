import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';
import { BRAND_LOGO, decorHtml } from './decor.js';
import type { SearchHit } from './ai/searcher.js';
import type { Person } from './faces/face-store.js';

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export const path = (...segs: string[]): string => '/' + segs.map(encodeURIComponent).join('/');

/** URL of an album route (a literal like `thumb` or `admin/a`) with the album path's slashes kept literal: `/thumb/A/B/x.jpg`. */
export const albumUrl = (route: string, album: string, file?: string): string =>
  `/${route}${path(...album.split('/'), ...(file === undefined ? [] : [file]))}`;

const lastSegment = (album: string): string => album.slice(album.lastIndexOf('/') + 1);

/** "A › B" display form of an album path. */
export const albumLabel = (album: string): string => album.split('/').join(' › ');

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

function albumCards(albums: string[], label: (album: string) => string): HtmlEscapedString {
  return html`<div class="albums">
${albums.map(
  (a) => html`<a class="album" href="${albumUrl('a', a)}"><img loading="lazy" src="${albumUrl('cover', a)}" alt="" onerror="this.classList.add('broken')"><span class="name">${label(a)}</span></a>
`,
)}</div>` as HtmlEscapedString;
}

/** `albums`: the top-most albums the viewer can see; one shown without its parent carries its full path. */
export function albumListPage(email: string, albums: string[], admin = false, searchEnabled = false): HtmlEscapedString {
  const list =
    albums.length === 0
      ? html`<p class="empty">No albums have been shared with you yet.</p>`
      : albumCards(albums, albumLabel);
  const body = searchEnabled ? html`${searchForm()}${list}` : list;
  return layout('Album', email, body, { admin });
}

function personChip(album: string, p: Person): HtmlEscapedString {
  return html`<span class="who"><a class="person" href="${albumUrl('a', album)}?person=${encodeURIComponent(p.personId)}"><img loading="lazy" src="${path('face', p.coverFaceId)}" alt=""><span class="name">${p.name ?? 'Unnamed'}</span> <span class="count">${p.photos}</span></a><button type="button" class="rename" data-person="${p.personId}" aria-label="Rename">✎</button></span>
` as HtmlEscapedString;
}

function peopleSection(album: string, people: Person[]): HtmlEscapedString {
  const main = people.filter((p) => p.photos > 1);
  const rest = people.filter((p) => p.photos === 1);
  return html`<section class="people" data-album="${album}">
${main.map((p) => personChip(album, p))}${rest.length > 0
  ? html`<details class="more"><summary>+ ${rest.length} more</summary>
${rest.map((p) => personChip(album, p))}</details>
`
  : ''}</section>
` as HtmlEscapedString;
}

export interface AlbumNav {
  /** Parent albums, outermost first; only visible ones are linked. */
  parents: { album: string; visible: boolean }[];
  /** Direct sub-albums. */
  children: string[];
}

function breadcrumb(parents: AlbumNav['parents']): HtmlEscapedString | string {
  if (parents.length === 0) return '';
  return html`<nav class="crumbs">${parents.map(({ album, visible }) =>
    visible
      ? html`<a href="${albumUrl('a', album)}">${lastSegment(album)}</a> › `
      : html`<span>${lastSegment(album)}</span> › `,
  )}</nav>
` as HtmlEscapedString;
}

export function albumPage(
  email: string,
  album: string,
  files: string[],
  admin = false,
  people: Person[] = [],
  filter?: { personId: string; label: string },
  nav: AlbumNav = { parents: [], children: [] },
  sens?: SensitivityBar,
): HtmlEscapedString {
  const filtered = !!filter || sens?.current !== undefined;
  const subAlbums = nav.children.length > 0 && !filtered ? albumCards(nav.children, lastSegment) : '';
  const body = html`${breadcrumb(nav.parents)}<h1>${lastSegment(album)}</h1>
${subAlbums}${people.length > 0 ? peopleSection(album, people) : ''}${sens ? sensitivityBar(sens) : ''}${filter
  ? html`<p class="filter"><span>Photos with ${filter.label}</span> <a href="${albumUrl('a', album)}">Show all</a></p>
`
  : ''}${files.length === 0
  ? nav.children.length > 0 && !filtered
    ? ''
    : html`<p class="empty">${filtered ? 'No photos here.' : 'This album has no photos yet.'}</p>`
  : html`<div class="grid">
${files.map((f) => {
  const full = albumUrl('view', album, f);
  return html`<a class="item" href="${full}" data-full="${full}" data-download="${albumUrl('download', album, f)}"><img loading="lazy" src="${albumUrl('thumb', album, f)}" alt="${f}"></a>
`;
})}</div>`}`;
  return layout(lastSegment(album), email, body, { admin, ...(people.length > 0 ? { script: '/static/people.js' } : {}) });
}

/** Sensitivity chips for managers: `href(level)` links a filter, `href(undefined)` clears it. */
export interface SensitivityBar {
  /** Active filter: 0 = safe only, n = level n or higher. */
  current?: number;
  /** Photos at each level 0–3, among those listed. */
  counts: [number, number, number, number];
  href(level: number | undefined): string;
}

const SENS_CHIPS: { level: number | undefined; label: string }[] = [
  { level: undefined, label: 'All' },
  { level: 0, label: 'Safe' },
  { level: 1, label: 'Suggestive+' },
  { level: 2, label: 'Nudity+' },
  { level: 3, label: 'Explicit' },
];

function sensitivityBar(bar: SensitivityBar): HtmlEscapedString {
  const count = (level: number | undefined): number =>
    level === undefined ? bar.counts.reduce((a, b) => a + b, 0) : level === 0 ? bar.counts[0] : bar.counts.slice(level).reduce((a, b) => a + b, 0);
  return html`<nav class="sens" aria-label="Sensitivity">${SENS_CHIPS.map(
    ({ level, label }) =>
      html`<a href="${bar.href(level)}"${level === bar.current ? html` class="on" aria-current="true"` : ''}>${label} <span class="count">${count(level)}</span></a>`,
  )}</nav>
` as HtmlEscapedString;
}

/** "Mon", "Mon and Na", "Mon, Na and Bé". */
function joinNames(names: string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function searchPage(
  email: string,
  query: string,
  hits: SearchHit[],
  admin = false,
  error?: string,
  withNames: string[] = [],
  sens?: SensitivityBar,
): HtmlEscapedString {
  const heading =
    withNames.length > 0
      ? html`<p class="filter"><span>Showing photos with ${joinNames(withNames)}</span></p>
`
      : '';
  const results = error
    ? html`<p class="empty">${error}</p>`
    : hits.length === 0
      ? html`<p class="empty">No matching photos.</p>`
      : html`<div class="grid">
${hits.map(({ album, file, caption }) => {
  const full = albumUrl('view', album, file);
  return html`<a class="item" href="${full}" data-full="${full}" data-download="${albumUrl('download', album, file)}"><img loading="lazy" src="${albumUrl('thumb', album, file)}" alt="${caption || file}"${caption ? html` title="${caption}"` : ''}><span class="album-name">${albumLabel(album)}</span></a>
`;
})}</div>`;
  return layout('Search', email, html`${searchForm(query)}${sens ? sensitivityBar(sens) : ''}${heading}${results}`, { admin });
}

export function notFoundPage(): HtmlEscapedString {
  return layout('Not found', null, html`<p class="empty">Page not found.</p> <a href="/">Back to albums</a>`);
}
