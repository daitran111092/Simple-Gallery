# Astronaut UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle every gallery page in AgentFactory's Astronaut skin with full decor, without changing behaviour.

**Architecture:** Shared `layout()` in `src/views.ts` gains Google Fonts, the Agentverse header brand and a static decor block (SVG from new `src/decor.ts`); new `public/decor.js` animates the canvas starfield; `public/style.css` is rewritten. A dev-only preview server with fake data allows checking pages in a real browser without S3/Cloudflare.

**Tech Stack:** existing (Hono server-rendered HTML, vanilla CSS/JS, vitest, sharp).

**Spec:** `docs/superpowers/specs/2026-12-06-astronaut-ui-design.md`. Visual source of truth: `/Users/daitran/Projects/Kafi-Playground/agent-factory/packages/ui/src/themes/skins/astro/astro.{css,tsx}` and `/Users/daitran/Projects/Kahn/Intro/assets/site.css` (header, `.brand`, `.grid-floor`, `.album` cards).

## Global Constraints

- Palette: bg `#120f2e`→`#0a0820`, text `#f3eefe`, muted `#a39cc8`, star `#ffd36b`, pink `#ffa9cf`, lavender `#b7a6ff`, mint `#7fd6c2`, bad `#ff7a8f`, panel `rgba(22,18,58,.62)`, line `rgba(183,166,255,.28)`.
- Fonts: Google Fonts Fredoka 500/600/700 (display), Be Vietnam Pro 400/500/600 (UI).
- Full decor on every page; decor `aria-hidden="true"`, `pointer-events:none`, behind content; all animation stops on `document.hidden` and `prefers-reduced-motion: reduce`.
- No route/API/behaviour change; keep every existing id, class, data attribute and text used by `gallery.js`, `admin.js` and tests (only add classes/markup).
- No image assets; decor is inline SVG/CSS/canvas.

## Review Focus

1. Mobile width (375px): header wraps without overflow, decor doesn't cover controls, astronaut badge hidden. (Task 4 browser check)
2. Lightbox open over decor: image and controls fully visible and clickable above all decor layers. (Task 4)
3. `prefers-reduced-motion` / hidden tab: no running animation or rAF loop. (Task 2 jsdom check, Task 4)
4. Long album names / Vietnamese text in cards and headers wrap or ellipsize, no layout break. (Task 4 with fixture names)
5. Admin disabled state (banner shown): disabled buttons/inputs visibly disabled in the new theme. (Task 4)

---

### Task 1: Preview server with fake data

**Files:** Create `scripts/preview.ts`; Modify `package.json` (script `"preview": "tsx scripts/preview.ts"`).

**Interfaces:** Consumes `createApp(deps)` (src/app.ts), `Deps`/`AdminDeps` shapes, `makeThumb` not needed.

- [ ] Build fake deps in memory: albums `['Đà Lạt 2025', 'Sinh nhật bé Na — một cái tên rất dài để thử xuống dòng', 'Trống']`; 12 images per non-empty album generated once with sharp (colored gradients, varied aspect ratios); `verify` unused (`devUserEmail` set); policy admins `[process.env.PREVIEW_EMAIL ?? 'admin@example.com']`; `PREVIEW_BANNER=1` makes `readForWrite` return `invalid` to preview disabled state; `presignGet` returns a `/preview-original/...` URL served by an extra route; thumbnailer returns the generated WebP.
- [ ] `PORT=4321 npm run preview` serves all pages; `curl -s localhost:4321/ | grep -c album` > 0.
- [ ] Commit `chore: local preview server with fake data`.

### Task 2: Layout, header brand, decor

**Files:** Create `src/decor.ts`, `public/decor.js`; Modify `src/views.ts`; Test `tests/app.test.ts`.

**Interfaces:** Produces `decorHtml(): HtmlEscapedString` (src/decor.ts) — nebula div, `<canvas id="sky">`, planet SVG, moon, UFO with beam, clouds SVG, grid floor, astronaut badge; wrapped in `<div class="decor" aria-hidden="true">`.

- [ ] Test (app.test.ts): GET `/` HTML contains `fonts.googleapis.com/css2?family=Fredoka`, `class="decor" aria-hidden="true"`, `<canvas id="sky"`, `/static/decor.js`, header brand text `Photos`; existing assertions still pass.
- [ ] Run → FAIL. Implement: `layout()` adds preconnect + fonts link, `decorHtml()` right after `<body>`, header = brand link (Agentverse ringed-planet SVG from Intro `photos.html` + `Photos`) and existing `.user` span unchanged; `<script src="/static/decor.js" defer>`. `decor.js` ports the skin's `Stars` (fraction-positioned stars, 4 tint batches, 30 fps cap, shooting star every 4–9 s, resize keeps stars, stops on hidden tab, returns early on reduced motion).
- [ ] Verify with a jsdom script in /tmp (not committed): reduced-motion → no `requestAnimationFrame` call; `visibilitychange` hidden → `cancelAnimationFrame` called. `node --check public/decor.js`; full suite + tsc green.
- [ ] Commit `feat: astronaut layout, header brand and decor`.

### Task 3: Theme stylesheet

**Files:** Modify `public/style.css` (rewrite).

- [ ] Variables + body background (skin `body` gradients), fonts, `.decor` layers (fixed, z-index 0; `main, header` z-index 1; lightbox above all), decor pieces and keyframes ported from astro.css (`as-float`, `as-bob`, `as-beam`, `as-blink`, `as-swing`, `as-twinkle`) and Intro `.grid-floor`; reduced-motion block disabling all.
- [ ] Header: sticky blurred bar like Intro `header`; `.brand` like Intro; `.user` links as small pills; `Quản lý` star-yellow.
- [ ] Viewer pages: `.albums` grid of tilted cards (alternate `--r` via `:nth-child`), hover straighten/lift; `.album .name` Fredoka; `.album img.broken` placeholder keeps name visible; `h1::before "✦ "` star; `.grid` rounded tiles, lavender border, glow on hover; `.empty` with small floating astronaut via CSS (`::before` inline SVG data URI is fine).
- [ ] Lightbox (existing classes from gallery.js): translucent `rgba(10,8,32,.82)` backdrop + blur, pill buttons, star-yellow counter.
- [ ] Admin: panels for sections, `.admin-form` inputs (panel bg, lavender border, star focus ring), primary buttons star-yellow gradient pill → pink on hover, `.danger` coral outline, `[disabled]` 45% opacity + not-allowed, `.banner` coral panel, `.admin-albums` rows as cards, `.dropzone` dashed lavender → star glow on `.dragover` (check class name used by admin.js), progress bars star→pink, `.viewer-list` chips.
- [ ] Commit `feat: astronaut theme stylesheet`.

### Task 4: Browser verification and polish

- [ ] Run preview; with ego-browser screenshot `/`, `/a/Đà Lạt 2025` (+ open lightbox), `/a/Trống`, `/admin`, `/admin/a/Đà Lạt 2025`, a 404, and `PREVIEW_BANNER=1` admin page — at 1440px and 375px. Check every Review Focus line; fix issues in CSS.
- [ ] Full suite + tsc green. Commit `fix: astronaut UI polish` (if changes).
