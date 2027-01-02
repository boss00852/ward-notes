// คิวส่งรูป: เก็บรูปที่ยังไม่ได้อัปไว้ในเครื่อง (IndexedDB) ปิดแอปแล้วเปิดใหม่ส่งต่อได้ อัปสำเร็จแล้วลบออกทันที
(function (root) {
  'use strict';

  function memoryStore() {
    var m = {};
    return {
      put: function (x) { m[x.qid] = x; return Promise.resolve(); },
      del: function (id) { delete m[id]; return Promise.resolve(); },
      all: function () { return Promise.resolve(Object.keys(m).map(function (k) { return m[k]; })); }
    };
  }

  function idbStore(name) {
    if (!root.indexedDB) return memoryStore();
    var db = null;
    function open() {
      if (db) return db;
      db = new Promise(function (resolve, reject) {
        var r = root.indexedDB.open(name, 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('q', { keyPath: 'qid' }); };
        r.onsuccess = function () { resolve(r.result); };
        r.onerror = function () { db = null; reject(r.error); };
      });
      return db;
    }
    function run(mode, fn) {
      return open().then(function (d) {
        return new Promise(function (resolve, reject) {
          var t = d.transaction('q', mode), req = fn(t.objectStore('q'));
          t.oncomplete = function () { resolve(req.result); };
          t.onerror = t.onabort = function () { reject(t.error); };
        });
      });
    }
    return {
      put: function (x) { return run('readwrite', function (s) { return s.put(x); }); },
      del: function (id) { return run('readwrite', function (s) { return s.delete(id); }); },
      all: function () { return run('readonly', function (s) { return s.getAll(); }); }
    };
  }

  // opt: store, upload(item, onProgress) -> Promise(photo), onChange(photo, item), now
  function create(opt) {
    var store = opt.store, now = opt.now || Date.now;
    var items = [], active = 0, halted = false, error = '', batch = null, seq = 0;
    var MAX = 3;

    function changed(photo, item) { if (opt.onChange) opt.onChange(photo, item); }
    function record(x) { // เก็บเฉพาะข้อมูลที่ต้องใช้ส่งต่อ
      return { qid: x.qid, rotationId: x.rotationId, hn: x.hn, stamp: x.stamp, patient: x.patient, blob: x.blob };
    }
    function grow(x) {
      if (!batch) batch = { total: 0, done: 0, bytes: 0, doneBytes: 0, t0: 0 };
      batch.total++; batch.bytes += x.blob.size;
    }
    function add(list) {
      var saves = list.map(function (p) {
        var x = { qid: now().toString(36) + '-' + (seq++).toString(36) + Math.floor(Math.random() * 46656).toString(36),
          rotationId: p.rotationId, hn: p.hn, stamp: p.stamp, patient: p.patient || '', blob: p.blob, url: p.url, status: 'wait', loaded: 0 };
        items.push(x); grow(x);
        return store.put(record(x)).catch(function () { x.unsaved = true; }); // เก็บลงเครื่องไม่ได้: ยังส่งได้ แต่ห้ามปิดแอป
      });
      changed();
      return Promise.all(saves);
    }
    // โหลดรูปค้างจากครั้งก่อน (ยังไม่ส่งเองจนกว่าจะเรียก start)
    function load() {
      return store.all().then(function (list) {
        list.forEach(function (r) {
          if (items.some(function (x) { return x.qid === r.qid; })) return;
          var x = record(r); x.status = 'wait'; x.loaded = 0; x.resumed = true;
          items.push(x); grow(x);
        });
        changed();
      }).catch(function () { /* อ่านคิวไม่ได้: ใช้งานต่อได้ */ });
    }
    function send(x) {
      x.status = 'up'; x.loaded = 0; active++;
      if (!batch.t0) batch.t0 = now();
      opt.upload(x, function (loaded) { x.loaded = loaded; changed(); }).then(function (photo) {
        active--; items.splice(items.indexOf(x), 1);
        batch.done++; batch.doneBytes += x.blob.size;
        store.del(x.qid).catch(function () {});
        pump(); if (!items.length) batch = null;
        changed(photo, x);
      }, function (err) {
        active--; x.status = 'error'; x.resumed = true; // อาจขึ้น Drive ไปแล้ว: รอบหน้าให้เช็กก่อนส่ง
        halted = true; error = (err && err.message) || String(err);
        changed();
      });
    }
    function pump() {
      while (!halted && active < MAX) {
        var x = items.filter(function (i) { return i.status === 'wait'; })[0];
        if (!x) return;
        send(x);
      }
    }
    function start() {
      halted = false; error = '';
      if (batch && !active) batch.t0 = 0;
      items.forEach(function (x) { if (x.status === 'error') x.status = 'wait'; });
      pump(); changed();
    }
    function discard() { // ทิ้งรูปที่ไม่ได้กำลังส่ง
      var gone = items.filter(function (x) { return x.status !== 'up'; });
      items = items.filter(function (x) { return x.status === 'up'; });
      gone.forEach(function (x) { if (batch) { batch.total--; batch.bytes -= x.blob.size; } store.del(x.qid).catch(function () {}); });
      if (!items.length) batch = null;
      halted = false; error = '';
      changed();
    }
    function progress() {
      if (!items.length) return null;
      var loaded = batch.doneBytes;
      items.forEach(function (x) { if (x.status === 'up') loaded += Math.min(x.loaded, x.blob.size * 0.95); });
      var f = batch.bytes ? loaded / batch.bytes : 0, eta = null;
      var spent = batch.t0 ? now() - batch.t0 : 0;
      if (active && f > 0.08 && spent > 1500) eta = Math.max(1, Math.round(spent / f * (1 - f) / 1000));
      return { total: batch.total, done: batch.done, left: items.length, fraction: f, eta: eta, active: active, error: error,
        unsaved: items.some(function (x) { return x.unsaved; }), current: items.filter(function (x) { return x.status === 'up'; })[0] || items[0] };
    }
    return { add: add, load: load, start: start, discard: discard, progress: progress, items: function () { return items.slice(); } };
  }

  var api = { create: create, idbStore: idbStore, memoryStore: memoryStore };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WNQueue = api;
})(typeof window !== 'undefined' ? window : this);
