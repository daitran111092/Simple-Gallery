import { raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

// Static decor of the Astronaut skin (ported from AgentFactory's skins/astro). Purely visual: hidden from assistive
// tech, never takes clicks. The starfield on #sky is animated by /static/decor.js.

const PLANET = `<svg class="as-planet" viewBox="0 0 200 120">
<defs>
<radialGradient id="as-pl" cx=".38" cy=".35" r=".75"><stop offset="0" stop-color="#ffe3f1"/><stop offset=".55" stop-color="#e9a9cf"/><stop offset="1" stop-color="#8a5aa8"/></radialGradient>
<clipPath id="as-pl-ball"><circle cx="100" cy="60" r="42"/></clipPath>
</defs>
<path d="M22 62 A80 20 -12 0 1 178 44" fill="none" stroke="#b7a6ff" stroke-width="5" opacity=".7"/>
<circle cx="100" cy="60" r="42" fill="url(#as-pl)"/>
<g clip-path="url(#as-pl-ball)" fill="none" stroke="#fff" stroke-opacity=".28" stroke-width="4">
<path d="M50 44 Q100 34 150 46"/><path d="M50 62 Q100 52 150 64"/><path d="M50 80 Q100 70 150 82"/>
</g>
<path d="M178 44 A80 20 -12 0 1 22 62" fill="none" stroke="#d9ceff" stroke-width="5"/>
</svg>`;

const UFO = `<div class="as-ufo"><div class="as-beam"></div>
<svg viewBox="0 0 120 60" width="96" height="48">
<ellipse cx="60" cy="24" rx="22" ry="18" fill="#bfe9ff" opacity=".85"/>
<ellipse cx="54" cy="18" rx="7" ry="5" fill="#fff" opacity=".6"/>
<ellipse cx="60" cy="34" rx="56" ry="14" fill="#f2c9a0"/>
<ellipse cx="60" cy="31" rx="56" ry="9" fill="#ffe2bd"/>
${[22, 41, 60, 79, 98].map((x, i) => `<circle class="as-ufo-led" cx="${x}" cy="36" r="3.4" style="animation-delay:${i * -0.3}s"/>`).join('')}
</svg></div>`;

const CLOUDS = `<svg class="as-clouds" viewBox="0 0 1000 120" preserveAspectRatio="none">
<path d="M0 80 Q60 40 130 66 Q190 30 270 62 Q340 34 410 64 Q480 28 560 60 Q630 36 700 64 Q780 30 860 60 Q930 42 1000 62 V120 H0 Z" fill="#6b5bb8" opacity=".28"/>
<path d="M0 100 Q90 66 180 92 Q260 62 350 90 Q450 60 540 92 Q640 64 730 94 Q830 66 920 90 Q970 80 1000 86 V120 H0 Z" fill="#9a8be0" opacity=".22"/>
</svg>`;

/** The chibi astronaut hanging from a mini ringed planet, swaying. Also reused (smaller) in empty states via CSS. */
export const ASTRONAUT = `<svg viewBox="0 0 120 200" width="150" height="250">
<defs>
<radialGradient id="as-visor" cx=".4" cy=".35" r=".8"><stop offset="0" stop-color="#3a3a8c"/><stop offset="1" stop-color="#0d0b2a"/></radialGradient>
<radialGradient id="as-mini" cx=".35" cy=".35" r=".8"><stop offset="0" stop-color="#c9c3ff"/><stop offset="1" stop-color="#5b4fb0"/></radialGradient>
</defs>
<ellipse cx="60" cy="26" rx="34" ry="7" fill="none" stroke="#ffd36b" stroke-width="2" opacity=".75"/>
<circle cx="60" cy="24" r="18" fill="url(#as-mini)"/>
<path d="M27 27 A34 7 0 0 0 93 27" fill="none" stroke="#ffd36b" stroke-width="2"/>
<g class="as-swing">
<line x1="60" y1="42" x2="60" y2="96" stroke="#e9e4ff" stroke-width="1.2"/>
<rect x="38" y="118" width="44" height="40" rx="10" fill="#cfd3e6"/>
<rect x="42" y="124" width="36" height="38" rx="12" fill="#fbfbff"/>
<rect x="50" y="132" width="20" height="12" rx="3" fill="#ffd9b8"/>
<circle cx="55" cy="138" r="2" fill="#ff8fb1"/><circle cx="62" cy="138" r="2" fill="#7fd6c2"/>
<path d="M44 128 Q30 116 46 98" fill="none" stroke="#fbfbff" stroke-width="10" stroke-linecap="round"/>
<path d="M76 128 Q90 134 92 148" fill="none" stroke="#fbfbff" stroke-width="10" stroke-linecap="round"/>
<circle cx="47" cy="96" r="6" fill="#e9e4ff"/>
<path d="M50 160 Q46 172 40 178 M70 160 Q76 170 84 174" fill="none" stroke="#fbfbff" stroke-width="11" stroke-linecap="round"/>
<path d="M36 180 h10 M81 176 l9 -2" stroke="#9aa0c4" stroke-width="7" stroke-linecap="round"/>
<circle cx="60" cy="104" r="26" fill="#fbfbff"/>
<ellipse cx="62" cy="106" rx="19" ry="16" fill="url(#as-visor)"/>
<circle cx="55" cy="100" r="1" fill="#fff"/><circle cx="68" cy="108" r=".8" fill="#fff"/><circle cx="60" cy="114" r=".7" fill="#ffd36b"/>
<path d="M50 96 Q54 92 60 92" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" opacity=".7"/>
<rect x="31" y="98" width="6" height="12" rx="3" fill="#ffd9b8"/>
</g>
<path class="as-twinkle" d="M98 70 l2 6 6 2 -6 2 -2 6 -2 -6 -6 -2 6 -2 Z" fill="#ffd36b"/>
<path class="as-twinkle" d="M18 150 l1.5 4.5 4.5 1.5 -4.5 1.5 -1.5 4.5 -1.5 -4.5 -4.5 -1.5 4.5 -1.5 Z" fill="#ffe9a8" style="animation-delay:-1.2s"/>
</svg>`;

/** Agentverse logo: a lavender planet with a star-yellow ring (from the Intro site header). */
export const BRAND_LOGO = `<svg width="30" height="30" viewBox="0 0 40 40" aria-hidden="true">
<ellipse cx="20" cy="21" rx="18" ry="5" fill="none" stroke="#ffd36b" stroke-width="2" transform="rotate(-18 20 21)" opacity=".85"/>
<circle cx="20" cy="20" r="10" fill="#b7a6ff"/><circle cx="17" cy="17" r="3" fill="#fff" opacity=".5"/>
<path d="M3 25 A18 5 -18 0 0 37 14" fill="none" stroke="#ffd36b" stroke-width="2"/>
</svg>`;

const DECOR = `<div class="decor" aria-hidden="true">
<div class="as-nebula"></div>
<canvas id="sky"></canvas>
<div class="grid-floor"></div>
${PLANET}
<div class="as-moon"></div>
${UFO}
${CLOUDS}
<div class="badge-astro">${ASTRONAUT}</div>
</div>`;

export const decorHtml = (): HtmlEscapedString => raw(DECOR);
