(function () {
  'use strict';

  var section = document.querySelector('section.people');
  if (!section) return;
  var album = section.getAttribute('data-album');

  function url(personId) {
    return '/api/albums/' + encodeURIComponent(album) + '/people/' + encodeURIComponent(personId) + '/name';
  }

  function send(personId, name, merge) {
    var body = { name: name };
    if (merge !== undefined) body.merge = merge;
    return fetch(url(personId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().then(function (data) { return { status: res.status, data: data }; }, function () { return { status: res.status, data: {} }; });
    });
  }

  function handle(personId, name, r) {
    var data = r.data || {};
    if (r.status === 409 && data.status === 'confirm-merge') {
      return send(personId, name, window.confirm(data.message)).then(function (r2) { return handle(personId, name, r2); });
    }
    if (r.status >= 200 && r.status < 300) {
      if (data.status === 'kept-separate' && data.message) window.alert(data.message);
      window.location.reload();
      return;
    }
    window.alert(data.error || 'Could not save, try again');
  }

  section.addEventListener('click', function (e) {
    var target = e.target;
    var btn = target && target.closest ? target.closest('button.rename') : null;
    if (!btn) return;
    var personId = btn.getAttribute('data-person');
    var nameEl = btn.parentNode.querySelector('.name');
    var current = nameEl && nameEl.textContent !== 'Unnamed' ? nameEl.textContent : '';
    var name = window.prompt('Name this person', current);
    if (name === null) return;
    send(personId, name).then(function (r) { handle(personId, name, r); }, function () {
      window.alert('Connection lost or your sign-in expired — reload the page');
    });
  });
})();
