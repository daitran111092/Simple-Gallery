(function () {
  'use strict';

  var MAX_BATCH = 50;
  var CONCURRENCY = 3;
  var API = '/admin/api/albums';

  var messageEl = document.getElementById('admin-message');

  function showMessage(text) {
    if (!messageEl) return;
    messageEl.textContent = text;
    messageEl.hidden = !text;
  }

  var LOST = 'Connection lost or your sign-in expired — reload the page';

  function api(method, url, body) {
    return fetch(url, {
      method: method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body === undefined ? {} : body),
    }).then(function (res) {
      return res.json().then(function (data) { return { res: res, data: data }; }, function () { return { res: res, data: null }; });
    }).catch(function () {
      showMessage(LOST);
      throw new Error(LOST);
    }).then(function (r) {
      // A non-JSON body (e.g. a login redirect page) means the session is gone.
      if (r.data === null && r.res.ok) {
        showMessage(LOST);
        throw new Error(LOST);
      }
      var data = r.data || {};
      if (!r.res.ok) {
        var text = data.error || 'Error, try again';
        showMessage(text);
        throw new Error(text);
      }
      showMessage('');
      return data;
    });
  }

  function swallow() { /* message already shown */ }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** Admin page URL of an album path, its slashes kept literal. */
  function adminAlbumUrl(album) {
    return '/admin/a/' + album.split('/').map(encodeURIComponent).join('/');
  }

  // ---- Create album (list page) and sub-album (album page) ----
  ['create-album', 'create-sub-album'].forEach(function (id) {
    var form = document.getElementById(id);
    if (!form) return;
    var parent = form.getAttribute('data-parent');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      // "Trip / Day 1" → "Trip/Day 1": spaces around a slash are not part of a name.
      var name = form.elements.name.value.split('/').map(function (s) { return s.trim(); }).join('/');
      if (!name) return;
      api('POST', API, { name: parent ? parent + '/' + name : name }).then(function (data) {
        location.href = adminAlbumUrl(data.album);
      }).catch(swallow);
    });
  });

  // ---- Creators (admins, list page) ----
  var creatorsSection = document.getElementById('creators');
  if (creatorsSection) {
    var addCreator = document.getElementById('add-creator');
    if (addCreator) {
      addCreator.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var email = addCreator.elements.email.value.trim();
        if (!email) return;
        api('POST', '/admin/api/creators', { email: email }).then(function () { location.reload(); }).catch(swallow);
      });
    }
    creatorsSection.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('.remove-creator');
      if (!b) return;
      var email = b.closest('li').getAttribute('data-email');
      if (!confirm('Remove ' + email + ' as a creator? Their albums stay, and people they shared with keep access, but they can no longer manage them.')) return;
      api('DELETE', '/admin/api/creators/' + encodeURIComponent(email)).then(function () { location.reload(); }).catch(swallow);
    });
  }

  // ---- Viewers ----
  var viewersSection = document.getElementById('viewers');
  if (viewersSection) {
    var viewerAlbum = viewersSection.getAttribute('data-album');
    var addForm = document.getElementById('add-viewer');

    var renderViewers = function (viewers) {
      var list = viewersSection.querySelector('.viewer-list:not(.inherited)');
      var empty = viewersSection.querySelector('.empty');
      if (!viewers.length) {
        if (list) list.remove();
        if (!empty) {
          empty = el('p', 'empty', 'No viewers yet.');
          viewersSection.insertBefore(empty, addForm);
        }
        return;
      }
      if (empty) empty.remove();
      if (!list) {
        list = el('ul', 'viewer-list');
        viewersSection.insertBefore(list, addForm);
      }
      list.textContent = '';
      viewers.forEach(function (email) {
        var li = el('li');
        li.setAttribute('data-email', email);
        li.appendChild(el('span', 'email', email));
        li.appendChild(document.createTextNode(' '));
        var b = el('button', 'remove-viewer', 'Remove');
        b.type = 'button';
        li.appendChild(b);
        list.appendChild(li);
      });
    };

    if (addForm) {
      addForm.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var input = addForm.elements.email;
        var email = input.value.trim();
        if (!email) return;
        api('POST', API + '/' + encodeURIComponent(viewerAlbum) + '/viewers', { email: email })
          .then(function (data) {
            input.value = '';
            renderViewers(data.viewers);
          }).catch(swallow);
      });
    }

    viewersSection.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('.remove-viewer');
      if (!b || b.disabled) return;
      var li = b.closest('li');
      var email = li && li.getAttribute('data-email');
      if (!email) return;
      api('DELETE', API + '/' + encodeURIComponent(viewerAlbum) + '/viewers/' + encodeURIComponent(email))
        .then(function (data) { renderViewers(data.viewers); })
        .catch(swallow);
    });
  }

  // ---- Delete photo ----
  var photosSection = document.getElementById('photos');
  if (photosSection) {
    var photoAlbum = photosSection.getAttribute('data-album');
    photosSection.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('.delete-photo');
      if (!b || b.disabled) return;
      var tile = b.closest('.item');
      var file = tile && tile.getAttribute('data-file');
      if (!file) return;
      if (!confirm('Delete this photo?')) return;
      api('DELETE', API + '/' + encodeURIComponent(photoAlbum) + '/photos/' + encodeURIComponent(file))
        .then(function () { tile.remove(); })
        .catch(swallow);
    });
  }

  // ---- Delete album ----
  var deleteBtn = document.getElementById('delete-album');
  var dangerSection = document.getElementById('danger');
  if (deleteBtn && dangerSection) {
    var dangerAlbum = dangerSection.getAttribute('data-album');
    var subCount = Number(dangerSection.getAttribute('data-sub-albums') || 0);
    deleteBtn.addEventListener('click', function () {
      var also = subCount > 0 ? ' and its ' + subCount + ' sub-album' + (subCount === 1 ? '' : 's') : '';
      var typed = prompt('Type "' + dangerAlbum + '" to confirm deleting this album' + also);
      if (typed === null) return;
      if (typed !== dangerAlbum) {
        showMessage('The name you typed does not match');
        return;
      }
      api('DELETE', API + '/' + encodeURIComponent(dangerAlbum), { confirm: typed })
        .then(function () { location.href = '/admin'; })
        .catch(swallow);
    });
  }

  // ---- Process pending photos ----
  var processBtn = document.getElementById('process-pending');
  if (processBtn && photosSection) {
    processBtn.addEventListener('click', function () {
      if (processBtn.disabled) return;
      processBtn.disabled = true;
      api('POST', API + '/' + encodeURIComponent(photosSection.getAttribute('data-album')) + '/process')
        .then(function (data) { showMessage('Queued ' + data.queued + (data.queued === 1 ? ' photo' : ' photos')); })
        .catch(swallow)
        .then(function () { processBtn.disabled = false; });
    });
  }

  // ---- Analyze unanalyzed photos: all steps, or one (data-only = caption | faces | moderation) ----
  var analyzeBtns = document.querySelectorAll('button.analyze');
  if (analyzeBtns.length && photosSection) {
    Array.prototype.forEach.call(analyzeBtns, function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var only = btn.getAttribute('data-only');
        btn.disabled = true;
        api('POST', API + '/' + encodeURIComponent(photosSection.getAttribute('data-album')) + '/analyze', only ? { only: only } : {})
          .then(function (data) {
            showMessage('Queued ' + data.queued + (data.queued === 1 ? ' photo' : ' photos') + (only ? ' (' + btn.textContent + ')' : '') + ' — reload the page to see the counts go down');
          })
          .catch(swallow)
          .then(function () { btn.disabled = false; });
      });
    });
  }

  // ---- Upload ----
  var uploadSection = document.getElementById('upload');
  var fileInput = document.getElementById('file-input');
  var uploadList = document.getElementById('upload-list');
  var dropzone = uploadSection && uploadSection.querySelector('.dropzone');
  if (uploadSection && fileInput && uploadList && dropzone) {
    var uploadAlbum = uploadSection.getAttribute('data-album');
    var base = API + '/' + encodeURIComponent(uploadAlbum);
    // Uploads are disabled together with the rest of the page when a banner shows.
    var disabled = !!document.querySelector('.banner');

    var queue = [];
    var active = 0;
    var pending = 0; // files accepted but not yet settled
    var succeeded = 0;
    var succeededNames = [];

    var addEntry = function (file) {
      var li = el('li', 'upload-item');
      var name = el('span', 'upload-name', file.name);
      var bar = el('progress', 'upload-bar');
      bar.max = 100;
      bar.value = 0;
      var status = el('span', 'upload-status', 'Waiting…');
      var retry = el('button', 'upload-retry', 'Retry');
      retry.type = 'button';
      retry.hidden = true;
      li.appendChild(name);
      li.appendChild(bar);
      li.appendChild(status);
      li.appendChild(retry);
      uploadList.appendChild(li);
      return { file: file, li: li, bar: bar, status: status, retry: retry, presign: null };
    };

    var settle = function () {
      pending--;
      if (pending > 0) return;
      if (succeeded === 0) return;
      succeeded = 0;
      var names = succeededNames;
      succeededNames = [];
      // Fire-and-forget: processing is queued server-side; a failure only shows a message.
      var queued = Promise.resolve();
      for (var i = 0; i < names.length; i += MAX_BATCH) {
        (function (chunk) {
          queued = queued.then(function () { return api('POST', base + '/process', { files: chunk }); });
        })(names.slice(i, i + MAX_BATCH));
      }
      queued.catch(swallow).then(function () { return api('POST', base + '/refresh'); }).then(function () {
        // Keep failed rows (with their retry buttons) visible; reload once all are fine.
        if (uploadList.querySelector('.error')) {
          showMessage('Some photos failed — retry them, then reload the page to see the new photos');
        } else {
          location.reload();
        }
      }).catch(swallow);
    };

    var fail = function (entry, text) {
      entry.status.textContent = text;
      entry.li.classList.add('error');
      entry.retry.hidden = false;
      entry.presign = null;
      settle();
    };

    var pump = function () {
      while (active < CONCURRENCY && queue.length) {
        send(queue.shift());
      }
    };

    var send = function (entry) {
      active++;
      var fd = new FormData();
      var fields = entry.presign.fields;
      Object.keys(fields).forEach(function (k) { fd.append(k, fields[k]); });
      fd.append('file', entry.file);
      var xhr = new XMLHttpRequest();
      xhr.open('POST', entry.presign.url);
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) entry.bar.value = Math.round((e.loaded / e.total) * 100);
      };
      var done = function (ok) {
        active--;
        if (ok) {
          entry.li.classList.remove('error');
          entry.retry.hidden = true;
          entry.bar.value = 100;
          entry.status.textContent = 'Done';
          entry.li.classList.add('done');
          succeeded++;
          succeededNames.push(entry.file.name);
          settle();
        } else {
          fail(entry, 'Upload failed');
        }
        pump();
      };
      xhr.onload = function () { done(xhr.status >= 200 && xhr.status < 300); };
      xhr.onerror = function () { done(false); };
      xhr.onabort = function () { done(false); };
      xhr.ontimeout = function () { done(false); };
      xhr.send(fd);
    };

    // Presign one batch (<= MAX_BATCH) then queue the accepted files.
    var presignBatch = function (entries) {
      entries.forEach(function (e) {
        e.status.textContent = 'Preparing…';
        e.retry.hidden = true;
        e.li.classList.remove('error');
        e.bar.value = 0;
      });
      var payload = entries.map(function (e) {
        return { name: e.file.name, size: e.file.size, type: e.file.type };
      });
      return api('POST', base + '/uploads', { files: payload }).then(function (data) {
        entries.forEach(function (entry, i) {
          var r = data.results && data.results[i];
          if (r && r.ok) {
            entry.presign = { url: r.url, fields: r.fields };
            entry.status.textContent = 'Uploading…';
            queue.push(entry);
          } else {
            fail(entry, (r && r.error) || 'Upload failed');
          }
        });
        pump();
      }).catch(function (err) {
        entries.forEach(function (entry) { fail(entry, err.message || 'Upload failed'); });
      });
    };

    var startFiles = function (files) {
      if (disabled || !files.length) return;
      var entries = files.map(addEntry);
      entries.forEach(function (entry) {
        entry.retry.addEventListener('click', function () {
          pending++;
          presignBatch([entry]);
        });
      });
      pending += entries.length;
      // Sequential batches keep per-request load bounded.
      var chain = Promise.resolve();
      for (var i = 0; i < entries.length; i += MAX_BATCH) {
        (function (batch) {
          chain = chain.then(function () { return presignBatch(batch); });
        })(entries.slice(i, i + MAX_BATCH));
      }
    };

    dropzone.addEventListener('click', function () { if (!disabled) fileInput.click(); });
    dropzone.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (!disabled) fileInput.click();
      }
    });
    // A drop that misses the dropzone must not navigate the tab to the image.
    ['dragover', 'drop'].forEach(function (type) {
      window.addEventListener(type, function (ev) { ev.preventDefault(); });
    });
    ['dragenter', 'dragover'].forEach(function (type) {
      dropzone.addEventListener(type, function (ev) {
        ev.preventDefault();
        if (!disabled) dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(function (type) {
      dropzone.addEventListener(type, function (ev) {
        ev.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', function (ev) {
      var dt = ev.dataTransfer;
      if (dt && dt.files) startFiles(Array.prototype.slice.call(dt.files));
    });
    fileInput.addEventListener('change', function () {
      startFiles(Array.prototype.slice.call(fileInput.files));
      fileInput.value = '';
    });
  }
})();
