/* S crédits : sauvegarde et synchronisation en ligne (Firebase, via l'API REST).
   Les données restent d'abord sur l'appareil ; ce fichier les copie dans le compte du gérant
   (téléphone + code secret) et récupère celles des autres appareils.
   Actif seulement si config.js contient un bloc « firebase ». */
(function () {
  'use strict';

  var CONF = window.SCREDITS_CONFIG || {};
  var FB = CONF.firebase || null;
  var ST = window.SCreditsStore;
  var enabled = !!(FB && FB.apiKey && FB.projectId && ST && ST.internal);
  var MAX_DEV = Number(CONF.maxAppareils) > 0 ? Number(CONF.maxAppareils) : 2;
  var AUTH_HOST = (FB && FB.authHost) || 'https://identitytoolkit.googleapis.com';
  var TOKEN_HOST = (FB && FB.tokenHost) || 'https://securetoken.googleapis.com';
  var FS_HOST = (FB && FB.firestoreHost) || 'https://firestore.googleapis.com';
  var DOCS = enabled ? '/v1/projects/' + FB.projectId + '/databases/(default)/documents' : '';
  var DOCS_NAME = enabled ? 'projects/' + FB.projectId + '/databases/(default)/documents' : '';
  var EPOCH = '1970-01-01T00:00:00Z';

  var state = { enabled: enabled, ready: false, signedIn: false, phone: '', busy: false, lastSync: 0, error: '', needLogin: false, notice: '', pending: 0, devices: [], deviceId: '', maxDevices: MAX_DEV };
  var auth = null;        // { phone, email, uid, refreshToken, idToken, exp }
  var meta = {};          // chemin -> { t, del, dirty }
  var lastPull = EPOCH;
  var listeners = [];
  var pushTimer = null, loopTimer = null, chain = Promise.resolve();

  function emit() { listeners.slice().forEach(function (f) { try { f(state); } catch (e) { /* ignoré */ } }); }
  function onChange(fn) { listeners.push(fn); return function () { var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; }
  function be() { return ST.internal.backend(); }
  function inScope(path) { return /^data\//.test(path) || path === 'license/main' || path === 'license/profil'; }
  function docId(path) { return path.replace(/\//g, '|'); }
  function digits(t) { return String(t || '').replace(/\D/g, ''); }
  function normPhone(t) {
    var d = digits(t);
    if (String(t).trim().indexOf('00') === 0) d = d.slice(2);
    return d.length === 10 || d.length === 8 ? '225' + d : d;
  }
  function mkErr(code, msg) { var e = new Error(msg || code); e.code = code; return e; }

  /* ---------- HTTP ---------- */
  function http(method, url, body, token, form) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 25000) : null;
    var headers = {};
    if (!form && body !== undefined) headers['Content-Type'] = 'application/json';
    if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return fetch(url, { method: method, headers: headers, body: body === undefined ? undefined : (form ? body : JSON.stringify(body)), signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.text().then(function (t) { var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; } return { ok: r.ok, status: r.status, json: j }; }); })
      .catch(function () { throw mkErr('reseau', 'Pas de connexion internet.'); })
      .then(function (x) { if (timer) clearTimeout(timer); return x; }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }
  function fbMsg(r) { var m = r && r.json && r.json.error && (r.json.error.message || r.json.error.status); return String(m || ('HTTP ' + r.status)); }

  /* ---------- Authentification ---------- */
  function emailOf(phone) { return normPhone(phone) + '@scredits.app'; }
  function passwordOf(pin) { return 'sc' + String(pin); }
  function authCall(kind, phone, pin) {
    return http('POST', AUTH_HOST + '/v1/accounts:' + kind + '?key=' + encodeURIComponent(FB.apiKey), { email: emailOf(phone), password: passwordOf(pin), returnSecureToken: true }).then(function (r) {
      if (!r.ok) {
        var m = fbMsg(r);
        if (/EMAIL_EXISTS/.test(m)) throw mkErr('compte_existe', 'Un compte existe déjà pour ce numéro. Utilisez « Me connecter ».');
        if (/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND/.test(m)) throw mkErr('identifiants', 'Numéro ou code incorrect.');
        if (/TOO_MANY_ATTEMPTS/.test(m)) throw mkErr('trop_essais', 'Trop de tentatives. Réessayez dans quelques minutes.');
        if (/OPERATION_NOT_ALLOWED/.test(m)) throw mkErr('config', "La connexion par e-mail n'est pas activée dans Firebase (voir le guide).");
        if (/API_KEY|PERMISSION_DENIED|CONFIGURATION/.test(m)) throw mkErr('config', 'Clé Firebase invalide (voir le guide). ' + m);
        throw mkErr('auth', 'Connexion refusée : ' + m);
      }
      var j = r.json || {};
      return { phone: normPhone(phone), email: emailOf(phone), uid: j.localId, refreshToken: j.refreshToken, idToken: j.idToken, exp: Date.now() + (Number(j.expiresIn) || 3600) * 1000 };
    });
  }
  function refreshToken() {
    if (!auth) return Promise.reject(mkErr('deconnecte'));
    return http('POST', TOKEN_HOST + '/v1/token?key=' + encodeURIComponent(FB.apiKey), 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(auth.refreshToken), null, true).then(function (r) {
      if (!r.ok) {
        var m = fbMsg(r);
        if (/TOKEN_EXPIRED|USER_NOT_FOUND|USER_DISABLED|INVALID_REFRESH_TOKEN|INVALID_GRANT/.test(m)) { state.needLogin = true; emit(); throw mkErr('session', 'Session expirée : reconnectez-vous.'); }
        throw mkErr('auth', 'Session illisible : ' + m);
      }
      var j = r.json || {};
      auth.idToken = j.id_token; auth.refreshToken = j.refresh_token || auth.refreshToken; auth.exp = Date.now() + (Number(j.expires_in) || 3600) * 1000;
      return saveAuth();
    });
  }
  function token() {
    if (!auth) return Promise.reject(mkErr('deconnecte'));
    if (auth.idToken && auth.exp - Date.now() > 60000) return Promise.resolve(auth.idToken);
    return refreshToken().then(function () { return auth.idToken; });
  }
  function saveAuth() {
    return be().then(function (b) { return auth ? b.put('__sync/auth', { phone: auth.phone, email: auth.email, uid: auth.uid, refreshToken: auth.refreshToken }) : b.del('__sync/auth'); });
  }

  /* ---------- Firestore (REST) ---------- */
  function fs(method, path, body) {
    function once(force) {
      return (force ? refreshToken().then(function () { return auth.idToken; }) : token()).then(function (tk) {
        return http(method, FS_HOST + path, body, tk);
      });
    }
    return once(false).then(function (r) { return r.status === 401 ? once(true) : r; }).then(function (r) {
      if (r.status === 403) throw mkErr('regles', "Firebase refuse l'accès : vérifiez les règles Firestore (voir le guide).");
      if (r.status === 404 && method === 'GET') return null;
      if (!r.ok) throw mkErr('firestore', 'Erreur Firebase : ' + fbMsg(r));
      return r.json;
    });
  }
  function userBase() { return '/users/' + auth.uid; }
  function writeOf(id, f) {
    return {
      update: { name: DOCS_NAME + '/users/' + auth.uid + '/d/' + id, fields: f },
      updateTransforms: [{ fieldPath: 'ts', setToServerValue: 'REQUEST_TIME' }]
    };
  }
  function commit(writes) { return fs('POST', DOCS + ':commit', { writes: writes }); }

  /* ---------- Méta (dates de modification locales) ---------- */
  function saveMeta(path) { return be().then(function (b) { return meta[path] ? b.put('__sync/m/' + path, meta[path]) : b.del('__sync/m/' + path); }); }
  function countPending() { var n = 0; Object.keys(meta).forEach(function (p) { if (meta[p].dirty) n++; }); state.pending = n; }
  function setLastPull(v) { lastPull = v; return be().then(function (b) { return b.put('__sync/lastPull', v); }); }

  function onLocal(path, del) {
    if (!enabled || !auth || !inScope(path)) return;
    meta[path] = { t: Date.now(), del: !!del, dirty: true };
    saveMeta(path);
    countPending(); emit();
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { syncNow(); }, 2000);
  }

  function markLocalOnlyDirty() {
    return be().then(function (b) {
      return Promise.all([b.keys('data/'), b.keys('license/')]).then(function (arr) {
        var keys = arr[0].concat(arr[1].filter(function (k) { return k === 'license/main' || k === 'license/profil'; }));
        var jobs = [];
        keys.forEach(function (k) {
          if (!inScope(k) || meta[k]) return;
          meta[k] = { t: Date.now(), del: false, dirty: true };
          jobs.push(saveMeta(k));
        });
        return Promise.all(jobs);
      });
    }).then(countPending);
  }

  /* ---------- Envoi ---------- */
  function push() {
    var paths = Object.keys(meta).filter(function (p) { return meta[p].dirty; });
    if (!paths.length) return Promise.resolve();
    var BATCH = 4, i = 0;
    function next() {
      if (i >= paths.length) return Promise.resolve();
      var group = paths.slice(i, i + BATCH); i += BATCH;
      var sent = [];
      return be().then(function (b) {
        return Promise.all(group.map(function (p) {
          var m = meta[p];
          if (!m) return null;
          return (m.del ? Promise.resolve(undefined) : b.get(p)).then(function (v) {
            var del = m.del || v === undefined;
            var j = del ? '' : JSON.stringify(v);
            if (j.length > 900000) { state.error = 'Un élément est trop volumineux pour être synchronisé.'; return null; }
            sent.push({ p: p, t: m.t });
            return writeOf(docId(p), { p: { stringValue: p }, j: { stringValue: j }, t: { integerValue: String(m.t) }, del: { booleanValue: del } });
          });
        }));
      }).then(function (writes) {
        writes = writes.filter(Boolean);
        if (!writes.length) return null;
        return commit(writes).then(function () {
          var jobs = [];
          sent.forEach(function (s) { var m = meta[s.p]; if (m && m.t === s.t) { m.dirty = false; jobs.push(saveMeta(s.p)); } });
          return Promise.all(jobs);
        });
      }).then(next);
    }
    return next().then(countPending);
  }

  /* ---------- Réception ---------- */
  function tsNum(x) { return Date.parse(x) || 0; }
  function str(f, k) { return f && f[k] && f[k].stringValue !== undefined ? f[k].stringValue : ''; }
  function pull(full) {
    var since = full ? EPOCH : lastPull, best = since;
    function page() {
      var q = {
        structuredQuery: {
          from: [{ collectionId: 'd' }],
          where: { fieldFilter: { field: { fieldPath: 'ts' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: since } } },
          orderBy: [{ field: { fieldPath: 'ts' }, direction: 'ASCENDING' }],
          limit: 100
        }
      };
      return fs('POST', DOCS + userBase() + ':runQuery', q).then(function (arr) {
        var docs = (arr || []).filter(function (x) { return x && x.document; }).map(function (x) { return x.document; });
        return be().then(function (b) {
          var jobs = [], maxTs = since;
          docs.forEach(function (d) {
            var f = d.fields || {};
            var path = str(f, 'p'), ts = f.ts && f.ts.timestampValue || '';
            if (tsNum(ts) > tsNum(maxTs)) maxTs = ts;
            if (path === '_devices') { try { state.devices = JSON.parse(str(f, 'j') || '[]'); } catch (e) { /* ignoré */ } return; }
            if (!inScope(path)) return;
            var t = Number(f.t && f.t.integerValue) || 0, del = !!(f.del && f.del.booleanValue);
            var m = meta[path];
            if (m && m.t >= t) return;                 // la version locale est plus récente (ou identique)
            var apply;
            if (del) apply = b.del(path);
            else { var v; try { v = JSON.parse(str(f, 'j')); } catch (e) { return; } apply = b.put(path, v); }
            meta[path] = { t: t, del: del, dirty: false };
            jobs.push(apply.then(function () { ST.internal.notify(path); return saveMeta(path); }));
          });
          return Promise.all(jobs).then(function () { return { n: docs.length, maxTs: maxTs }; });
        });
      }).then(function (res) {
        if (tsNum(res.maxTs) > tsNum(best)) best = res.maxTs;
        if (res.n >= 100 && tsNum(res.maxTs) > tsNum(since)) { since = res.maxTs; return page(); }
      });
    }
    return page().then(function () { return setLastPull(best); });
  }

  /* ---------- Appareils ---------- */
  function deviceName() {
    var ua = (navigator.userAgent || '');
    var os = /Android/i.test(ua) ? 'Téléphone Android' : /iPhone|iPad/i.test(ua) ? 'iPhone / iPad' : /Windows/i.test(ua) ? 'Ordinateur Windows' : /Mac/i.test(ua) ? 'Mac' : 'Appareil';
    return os;
  }
  function getDeviceId() {
    return be().then(function (b) {
      return b.get('__sync/device').then(function (v) {
        if (v) return v;
        var id = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        return b.put('__sync/device', id).then(function () { return id; });
      });
    });
  }
  function readDevices() {
    return fs('GET', DOCS + userBase() + '/d/_devices').then(function (d) {
      if (!d || !d.fields) return [];
      try { return JSON.parse(str(d.fields, 'j') || '[]'); } catch (e) { return []; }
    });
  }
  function writeDevices(list) {
    return commit([writeOf('_devices', { p: { stringValue: '_devices' }, j: { stringValue: JSON.stringify(list) }, t: { integerValue: String(Date.now()) }, del: { booleanValue: false } })]).then(function () { state.devices = list; });
  }
  function registerDevice() {
    return Promise.all([getDeviceId(), readDevices()]).then(function (a) {
      var id = a[0], list = a[1], me = null;
      state.deviceId = id;
      list.forEach(function (d) { if (d.id === id) me = d; });
      if (!me) {
        if (list.length >= MAX_DEV) { state.devices = list; throw mkErr('max_appareils', 'Ce compte est déjà utilisé sur ' + list.length + ' appareil' + (list.length > 1 ? 's' : '') + ' (maximum ' + MAX_DEV + '). Retirez-en un depuis l\'autre appareil, ou contactez l\'administrateur.'); }
        me = { id: id, name: deviceName(), since: new Date().toISOString().slice(0, 10) };
        list.push(me);
      }
      me.seen = new Date().toISOString().slice(0, 16).replace('T', ' ');
      return writeDevices(list);
    });
  }
  function removeDevice(id) {
    return readDevices().then(function (list) { return writeDevices(list.filter(function (d) { return d.id !== id; })); }).then(emit);
  }

  /* ---------- Cycle de synchronisation ---------- */
  function syncNow() {
    if (!enabled || !auth) return Promise.resolve();
    chain = chain.then(function () {
      if (state.busy || state.needLogin) return null;
      state.busy = true; state.error = ''; emit();
      return push().then(function () { return pull(false); }).then(function () {
        if (state.devices.length && state.deviceId && !state.devices.some(function (d) { return d.id === state.deviceId; })) {
          state.notice = 'Cet appareil a été retiré du compte. Reconnectez-vous si besoin.';
          return signOut(true).then(function () { throw mkErr('retire', state.notice); });
        }
        state.lastSync = Date.now(); state.error = '';
      }).catch(function (e) {
        if (e && e.code === 'retire') { state.error = ''; return; }
        state.error = e && e.code === 'reseau' ? 'Hors connexion : les données seront envoyées au retour du réseau.' : String((e && e.message) || e);
      }).then(function () { state.busy = false; countPending(); emit(); });
    });
    return chain;
  }
  function startLoop() {
    clearInterval(loopTimer);
    loopTimer = setInterval(function () { if (!document.hidden && navigator.onLine !== false) syncNow(); }, 60000);
  }
  function stopLoop() { clearInterval(loopTimer); clearTimeout(pushTimer); }

  /* ---------- Actions publiques ---------- */
  function finishLogin(a, isNew) {
    auth = a;
    return saveAuth().then(function () { return registerDevice(); }).then(function () {
      state.signedIn = true; state.phone = auth.phone; state.needLogin = false; state.error = ''; state.notice = '';
      meta = {}; return be().then(function (b) { return b.keys('__sync/m/'); }).then(function (keys) {
        return be().then(function (b) { return Promise.all(keys.map(function (k) { return b.del(k); })); });
      });
    }).then(function () {
      return isNew ? Promise.resolve() : pull(true);
    }).then(function () { return markLocalOnlyDirty(); }).then(function () {
      return push();
    }).then(function () { return pull(false); }).then(function () {
      state.lastSync = Date.now(); startLoop(); countPending(); emit();
    }).catch(function (e) {
      if (e && e.code === 'max_appareils') { auth = null; state.signedIn = false; saveAuth(); }
      throw e;
    });
  }
  function checkPin(pin) { if (!/^\d{6,12}$/.test(String(pin))) throw mkErr('code_invalide', 'Le code secret doit contenir de 6 à 12 chiffres.'); }
  function checkPhone(phone) { if (digits(phone).length < 8) throw mkErr('tel_invalide', 'Saisissez un numéro de téléphone valide.'); }
  function signUp(phone, pin) {
    try { checkPhone(phone); checkPin(pin); } catch (e) { return Promise.reject(e); }
    return authCall('signUp', phone, pin).then(function (a) { return finishLogin(a, true); });
  }
  function signIn(phone, pin) {
    try { checkPhone(phone); checkPin(pin); } catch (e) { return Promise.reject(e); }
    return authCall('signInWithPassword', phone, pin).then(function (a) { return finishLogin(a, false); });
  }
  function signOut(skipRemote) {
    stopLoop();
    var old = auth; auth = null;
    state.signedIn = false; state.phone = ''; state.needLogin = false; state.devices = []; state.pending = 0; state.error = '';
    var keys = Object.keys(meta); meta = {};
    return be().then(function (b) {
      return Promise.all([b.del('__sync/auth'), b.del('__sync/lastPull')].concat(keys.map(function (k) { return b.del('__sync/m/' + k); })));
    }).then(function () {
      lastPull = EPOCH;
      // retire cet appareil de la liste pour libérer sa place
      if (old && state.deviceId && !skipRemote) {
        auth = old;
        return readDevices().then(function (l) { return writeDevices(l.filter(function (d) { return d.id !== state.deviceId; })); }).catch(function () { /* hors ligne : la place sera libérée par l'administrateur */ }).then(function () { auth = null; });
      }
    }).then(emit);
  }

  /* ---------- Démarrage ---------- */
  function init() {
    if (!enabled) { state.ready = true; return; }
    ST.internal.onLocalWrite(onLocal);
    be().then(function (b) {
      return Promise.all([b.get('__sync/auth'), b.get('__sync/lastPull'), b.keys('__sync/m/'), b.get('__sync/device')]).then(function (r) {
        if (r[3]) state.deviceId = r[3];
        if (r[1]) lastPull = r[1];
        var keys = r[2];
        return Promise.all(keys.map(function (k) { return b.get(k).then(function (v) { meta[k.slice('__sync/m/'.length)] = v; }); })).then(function () {
          if (r[0]) {
            auth = { phone: r[0].phone, email: r[0].email, uid: r[0].uid, refreshToken: r[0].refreshToken, idToken: '', exp: 0 };
            state.signedIn = true; state.phone = auth.phone;
          }
        });
      });
    }).then(function () {
      state.ready = true; countPending(); emit();
      if (auth) { startLoop(); setTimeout(syncNow, 1500); }
    }, function () { state.ready = true; emit(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) syncNow(); });
    window.addEventListener('online', function () { syncNow(); });
  }

  window.SCreditsSync = {
    enabled: enabled,
    state: function () { return state; },
    onChange: onChange,
    signUp: signUp,
    signIn: signIn,
    signOut: signOut,
    syncNow: syncNow,
    removeDevice: removeDevice,
    maxDevices: MAX_DEV
  };
  init();
})();
