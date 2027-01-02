/* ลงชื่อเข้าใช้ด้วย Google (Google Identity Services, token model) ได้ access token สำหรับเรียก Sheets API
 * token อยู่ในหน่วยความจำ + localStorage (อยู่รอดการปิด/เปิดแอป จนหมดอายุราว 1 ชม.) ไม่มี refresh token ไม่มีเซิร์ฟเวอร์ */
(function (root) {
  'use strict';
  var SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
  var DRIVE = 'https://www.googleapis.com/auth/drive.file'; // เฉพาะไฟล์ที่แอปสร้างเอง (รูปแนบ) ขอเมื่อผู้ใช้เปิดใช้เท่านั้น
  var DRIVE_KEY = 'wn_drive';
  var KEY = 'wn_tok';
  var HINT_KEY = 'wn_hint'; // อีเมลบัญชี Google ที่ผู้ใช้กรอกเอง (เก็บในเครื่อง) ส่งให้ Google เพื่อข้ามหน้าเลือกบัญชี
  var LOG_KEY = 'wn_authlog', LOG_MAX = 30; // ประวัติการถามล็อกอิน ไว้หาสาเหตุ (ไม่มี token หรือข้อมูลคนไข้)

  function AuthError(msg) { var e = new Error(msg || 'ต้องลงชื่อเข้าใช้ Google'); e.code = 'AUTH'; return e; }

  function create(cfg) {
    var tok = null, exp = 0, client = null, clientScope = '', pending = null, drive = false, wantDrive = false;
    var store = (function () {
      try { root.localStorage.setItem('wn_t', '1'); root.localStorage.removeItem('wn_t'); return root.localStorage; }
      catch (e) { try { return root.sessionStorage; } catch (e2) { return null; } }
    })();
    var why = 'none'; // เหตุที่ต้องถามล็อกอินครั้งถัดไป: none = ไม่มีของเก่าในเครื่อง, expired = หมดอายุ, rejected = Google ไม่รับ
    try {
      var saved = JSON.parse(store.getItem(KEY) || 'null');
      if (saved && saved.exp > Date.now() + 60000) { tok = saved.tok; exp = saved.exp; drive = !!saved.drive; }
      else if (saved) why = 'expired';
    } catch (e) { /* ignore */ }

    function readLog() {
      try { var l = JSON.parse(store.getItem(LOG_KEY) || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
    }
    function addLog(reason, result) {
      var app = !!(root.navigator && root.navigator.standalone) || !!(root.matchMedia && root.matchMedia('(display-mode: standalone)').matches);
      try { store.setItem(LOG_KEY, JSON.stringify(readLog().concat({ t: Date.now(), why: reason, result: result, app: app }).slice(-LOG_MAX))); } catch (e) { /* ignore */ }
    }

    function hint() { try { return store.getItem(HINT_KEY) || ''; } catch (e) { return ''; } }
    function setHint(v) {
      v = String(v || '').trim();
      try { if (v) store.setItem(HINT_KEY, v); else store.removeItem(HINT_KEY); } catch (e) { /* ignore */ }
    }

    function driveOn() { try { return store.getItem(DRIVE_KEY) === '1'; } catch (e) { return false; } }
    // ต้องเรียกจากการแตะของผู้ใช้ (เบราว์เซอร์จึงยอมเปิดหน้าต่างขออนุญาต)
    function enableDrive() {
      wantDrive = true;
      return request('').then(function () {
        wantDrive = false;
        if (!drive) throw new Error('ยังไม่ได้อนุญาตสิทธิ์ Drive (ต้องติ๊กช่องอนุญาตในหน้าต่าง Google)');
        try { store.setItem(DRIVE_KEY, '1'); } catch (e) { /* ignore */ }
      }, function (e) { wantDrive = false; throw e; });
    }

    function have() { return !!tok && Date.now() < exp - 60000; }

    function ready() { // รอสคริปต์ Google โหลดเสร็จ
      return new Promise(function (resolve, reject) {
        var n = 0;
        (function poll() {
          if (root.google && root.google.accounts && root.google.accounts.oauth2) return resolve();
          if (++n > 100) return reject(new Error('โหลดระบบลงชื่อเข้าใช้ของ Google ไม่ได้ (ตรวจอินเทอร์เน็ต)'));
          setTimeout(poll, 100);
        })();
      });
    }

    function request(prompt) {
      if (pending) return pending;
      if (!cfg || !cfg.clientId || /^YOUR_/.test(cfg.clientId)) {
        return Promise.reject(new Error('ยังไม่ได้ตั้งค่า Google Client ID ในไฟล์ config.js'));
      }
      var reason = tok ? 'expired' : why;
      pending = ready().then(function () {
        return new Promise(function (resolve, reject) {
          var scope = SCOPE + (wantDrive || driveOn() ? ' ' + DRIVE : '');
          if (!client || clientScope !== scope) {
            client = root.google.accounts.oauth2.initTokenClient({ client_id: cfg.clientId, scope: scope, callback: function () {} });
            clientScope = scope;
          }
          client.callback = function (r) {
            if (r.error) { addLog(reason, String(r.error)); return reject(AuthError()); }
            addLog(reason, 'ok');
            tok = r.access_token; exp = Date.now() + (Number(r.expires_in) || 3600) * 1000;
            drive = String(r.scope || '').indexOf(DRIVE) >= 0;
            try { store.setItem(KEY, JSON.stringify({ tok: tok, exp: exp, drive: drive })); } catch (e) { /* ignore */ }
            resolve(tok);
          };
          client.error_callback = function (err) { addLog(reason, String((err && err.type) || 'error')); reject(AuthError()); };
          var opts = { prompt: prompt };
          if (hint()) opts.login_hint = hint();
          client.requestAccessToken(opts);
        });
      }).then(function (t) { pending = null; return t; }, function (e) { pending = null; throw e; });
      return pending;
    }

    return {
      have: have,
      token: function () { return have() ? Promise.resolve(tok) : request(''); },
      expire: function () { tok = null; exp = 0; why = 'rejected'; try { store.removeItem(KEY); } catch (e) { /* ignore */ } },
      log: readLog,
      driveOn: driveOn,
      haveDrive: function () { return have() && drive; },
      enableDrive: enableDrive,
      hint: hint,
      setHint: setHint,
      AuthError: AuthError
    };
  }

  root.WNAuth = { create: create, AuthError: AuthError };
})(typeof self !== 'undefined' ? self : this);
