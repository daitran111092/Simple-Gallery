(function () {
  'use strict';

  // Album cover 404 (empty album): hide broken image, CSS shows placeholder.
  document.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t.tagName === 'IMG' && t.closest('.album')) t.classList.add('broken');
  }, true);
  // Covers that already failed before this deferred script attached the listener.
  Array.prototype.forEach.call(document.querySelectorAll('.album img'), function (im) {
    if (im.complete && im.naturalWidth === 0) im.classList.add('broken');
  });

  var items = Array.prototype.slice.call(document.querySelectorAll('.grid a.item[data-full]'));
  if (!items.length) return;

  var index = 0;
  var lastFocus = null;
  var box = document.createElement('div');
  box.className = 'lightbox';
  box.hidden = true;
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', 'Xem ảnh');

  function btn(cls, label, text) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.setAttribute('aria-label', label);
    b.textContent = text;
    return b;
  }

  var img = document.createElement('img');
  img.className = 'lb-img';
  img.alt = '';
  var prev = btn('lb-prev', 'Ảnh trước', '‹');
  var next = btn('lb-next', 'Ảnh sau', '›');
  var close = btn('lb-close', 'Đóng', '×');
  var count = document.createElement('div');
  count.className = 'lb-count';
  count.setAttribute('aria-live', 'polite');
  var open = document.createElement('a');
  open.className = 'lb-open';
  open.target = '_blank';
  open.rel = 'noopener';
  open.textContent = 'Mở ảnh gốc';
  box.append(img, prev, next, close, count, open);
  document.body.appendChild(box);

  function wrap(i) { return (i + items.length) % items.length; }

  function show(i) {
    index = wrap(i);
    var it = items[index];
    var url = it.getAttribute('data-full');
    img.src = url;
    img.alt = (it.querySelector('img') || {}).alt || '';
    open.href = url;
    count.textContent = (index + 1) + ' / ' + items.length;
    if (items.length > 1) {
      var pre = new Image();
      pre.src = items[wrap(index + 1)].getAttribute('data-full');
    }
  }

  function openAt(i) {
    lastFocus = document.activeElement;
    box.hidden = false;
    document.body.classList.add('lb-active');
    show(i);
    close.focus();
  }

  function closeBox() {
    box.hidden = true;
    img.removeAttribute('src');
    document.body.classList.remove('lb-active');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  items.forEach(function (it, i) {
    it.addEventListener('click', function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      openAt(i);
    });
  });

  prev.addEventListener('click', function () { show(index - 1); });
  next.addEventListener('click', function () { show(index + 1); });
  close.addEventListener('click', closeBox);
  box.addEventListener('click', function (e) { if (e.target === box || e.target === img) closeBox(); });

  document.addEventListener('keydown', function (e) {
    if (box.hidden) return;
    if (e.key === 'Escape') closeBox();
    else if (e.key === 'ArrowLeft') show(index - 1);
    else if (e.key === 'ArrowRight') show(index + 1);
    else if (e.key === 'Tab') {
      var f = [prev, next, close, open];
      var pos = f.indexOf(document.activeElement);
      e.preventDefault();
      f[(pos + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus();
    }
  });

  var sx = null, sy = null;
  box.addEventListener('touchstart', function (e) {
    sx = e.changedTouches[0].clientX;
    sy = e.changedTouches[0].clientY;
  }, { passive: true });
  box.addEventListener('touchend', function (e) {
    if (sx === null) return;
    var dx = e.changedTouches[0].clientX - sx;
    var dy = e.changedTouches[0].clientY - sy;
    sx = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) show(index + (dx < 0 ? 1 : -1));
  }, { passive: true });
})();
