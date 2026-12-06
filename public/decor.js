// Astronaut skin starfield (ported from AgentFactory's skins/astro): twinkling stars on #sky and, now and then, a
// shooting star. At most 30 frames a second; stops while the tab is hidden; does nothing under reduced motion.
(function () {
  'use strict';

  var cv = document.getElementById('sky');
  var ctx = cv && cv.getContext && cv.getContext('2d');
  if (!cv || !ctx) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var TINTS = ['#ffffff', '#fff4c8', '#ffd9ec', '#d6e4ff'];
  var FRAME_MS = 1000 / 30;
  var W = 0, H = 0, raf = 0, meteor = null, next = 0, t = 0, last = -Infinity;
  // A star's place is a fraction of the window, so a resize scales the sky instead of reshuffling it.
  var batches = TINTS.map(function () { return []; });

  function fit() {
    W = cv.width = window.innerWidth;
    H = cv.height = window.innerHeight;
    var want = Math.round(W * H / 6000 / TINTS.length);
    batches.forEach(function (b) {
      while (b.length < want) {
        b.push({ fx: Math.random(), fy: Math.random(), r: 0.4 + Math.pow(Math.random(), 3) * 1.8, s: 0.6 + Math.random() * 1.6, p: Math.random() * 6.3 });
      }
      b.length = want;
    });
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    batches.forEach(function (b, i) {
      ctx.fillStyle = TINTS[i];
      b.forEach(function (s) {
        var x = s.fx * W, y = s.fy * H;
        ctx.globalAlpha = 0.25 + (Math.sin(t * s.s + s.p) + 1) * 0.35;
        ctx.beginPath(); ctx.arc(x, y, s.r, 0, Math.PI * 2); ctx.fill();
        if (s.r > 1.6) {
          ctx.globalAlpha *= 0.5;
          ctx.fillRect(x - s.r * 3, y - 0.4, s.r * 6, 0.8);
          ctx.fillRect(x - 0.4, y - s.r * 3, 0.8, s.r * 6);
        }
      });
    });
    if (!meteor && t > next) {
      meteor = { x: Math.random() * W * 0.8 + W * 0.2, y: Math.random() * H * 0.35, vx: -7 - Math.random() * 4, vy: 3 + Math.random() * 2, life: 1 };
    }
    if (meteor) {
      var m = meteor;
      var g = ctx.createLinearGradient(m.x, m.y, m.x - m.vx * 12, m.y - m.vy * 12);
      g.addColorStop(0, '#fff6d0'); g.addColorStop(1, 'rgba(255,214,107,0)');
      ctx.globalAlpha = m.life; ctx.strokeStyle = g; ctx.lineWidth = 2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(m.x - m.vx * 12, m.y - m.vy * 12); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // Time-based, so the sky moves at the same pace on 60 and 120 Hz screens.
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (now - last < FRAME_MS - 2) return;
    var dt = Math.min((now - last) / 1000, 0.1);
    last = now; t += dt;
    if (meteor) {
      var k = dt * 60;
      meteor.x += meteor.vx * k; meteor.y += meteor.vy * k; meteor.life -= 0.012 * k;
      if (meteor.life <= 0 || meteor.x < -100 || meteor.y > H + 100) { meteor = null; next = t + 4 + Math.random() * 5; }
    }
    draw();
  }

  function onVisibility() {
    cancelAnimationFrame(raf);
    if (!document.hidden) { last = -Infinity; raf = requestAnimationFrame(frame); }
  }

  fit();
  next = 2 + Math.random() * 4;
  window.addEventListener('resize', fit);
  document.addEventListener('visibilitychange', onVisibility);
  if (!document.hidden) raf = requestAnimationFrame(frame);
})();
