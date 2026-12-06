# Astronaut UI — short design

Date: 2026-12-06 · Status: draft for approval

**Intent.** Restyle the whole gallery in AgentFactory's "Astronaut" skin
(`Kafi-Playground/agent-factory/packages/ui/src/themes/skins/astro/`), matching the Agentverse Intro site
(`Kahn/Intro`, which already has a `photos.html` page for this gallery), so Photos feels like part of agentverse.space.

**Goals.** Every page (album list, album grid, lightbox, admin list, admin album, 404) uses the skin: indigo night sky,
star-yellow / pastel-pink / mint accents, Fredoka display + Be Vietnam Pro UI fonts, full decor on every page (owner's
choice). **Non-goals:** no behaviour, route, or API changes. **Anti-goals:** decor that hides photos or controls, eats
CPU (animations stop on hidden tab and `prefers-reduced-motion`), or breaks existing tests/markup hooks used by
`gallery.js` / `admin.js`.

**Approaches.** (1) Rewrite `public/style.css` + new vanilla `public/decor.js`, decor SVG in the shared layout —
picked: fits the server-rendered, no-build stack. (2) Copy Intro's `site.css`/`site.js` — rejected: landing-page class
names and extras (neural-net sky). (3) Add React/Vite/Tailwind to reuse the skin's TSX — rejected: a build step just
for styling.

**Design.**
- Palette/fonts from the skin: bg `#120f2e`→`#0a0820` with nebula radial gradients, text `#f3eefe`, muted `#a39cc8`,
  star `#ffd36b`, pink `#ffa9cf`, lavender `#b7a6ff`, mint `#7fd6c2`, bad `#ff7a8f`; Google Fonts Fredoka (500/600/700)
  + Be Vietnam Pro (400/500/600), loaded like Intro.
- Decor (in `layout`, `aria-hidden`, `pointer-events:none`, behind content): canvas starfield with twinkle + occasional
  shooting star (port of the skin's `Stars`, 30 fps cap, stops on hidden tab / reduced motion); ringed pastel planet
  top-right; moon; bobbing UFO with light cone; purple clouds along the bottom; Intro's glowing perspective grid floor;
  chibi astronaut swinging from a mini planet in a bottom corner (hidden on narrow screens).
- Header: sticky blurred bar like Intro — Agentverse ringed-planet logo + "Photos" (Fredoka), user email, "Quản lý"
  (admins), "Đăng xuất".
- Album list: rounded cards with slight tilt (`--r` alternating), straighten + lift on hover, cover image, Fredoka name.
- Album grid: rounded square tiles with lavender border + soft glow on hover; album title as page heading with ✦.
- Lightbox: translucent deep-indigo backdrop (stars faintly visible), round pill controls, star-yellow counter.
- Buttons: primary = star-yellow gradient pill (`#ffe08f`→`#f2b84b`, ink text), hover pink gradient; danger = coral
  outline. Inputs/panels: `rgba(22,18,58,.62)` panels, lavender hairline borders, 12–20px radius.
- Admin: same panels/cards; drop zone = dashed lavender border that glows star-yellow on dragover; progress bars
  star→pink gradient.
- Empty/404 states get a small floating astronaut and friendly copy (existing Vietnamese text kept).
- Keep every existing id/class/data attribute used by JS and tests; add classes only.

**Left to the builder.** Exact decor positions/sizes, responsive breakpoints, minor spacing.

**Verification.** Existing test suite stays green; view all pages in a real browser (desktop + mobile width) against a
local server with fake data or the live site after deploy.
