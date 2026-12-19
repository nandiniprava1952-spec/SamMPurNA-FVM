/**
 * SamMPurna Field Visit Monitoring — cloud backend (Google Apps Script)
 *
 * SETUP
 *  1. Create a Google Sheet (keep it private)  ->  Extensions > Apps Script  ->  paste this file as Code.gs
 *  2. Deploy > New deployment > type: Web app
 *       Execute as: Me          Who has access: Anyone
 *     Authorise when asked, then copy the Web app URL  ->  paste into API_URL at the top of index.html
 *  3. Import users_import.csv into the sheet as a tab named exactly  Users  (see SETUP.md)
 *  The tabs Visits / Staging / Log and the secret key are created automatically on first use.
 *  After ANY later edit of this file: Deploy > Manage deployments > Edit > New version
 *
 * SECURITY MODEL
 *  - The sheet is the only copy of the data. District users never receive other districts' rows:
 *    filtering happens HERE, on the server, not in the browser.
 *  - No password is stored in this code. Passwords are kept only as salted, iterated SHA-256 hashes.
 *    Sessions are HMAC-signed tokens that expire and are revoked when a password is changed or a user is deactivated.
 *  - Keep the Google Sheet itself private (share only with real admins).
 */
const CONFIG = {
  TOKEN_HOURS: 24 * 365 * 10,   // ~10 years: users stay signed in until they press Sign out (or password change / deactivation revokes the token)
  MAX_FAILS: 5,             // wrong passwords before lockout
  LOCK_MINUTES: 10,
  HASH_ROUNDS: 200
};
const SH = { visits: 'Visits', staging: 'Staging', users: 'Users', log: 'Log', keys: 'Keys' };
const VISIT_HEAD = ['Date', 'District', 'Block', 'VisitType', 'Level', 'Designation', 'Team', 'Monitor', 'Lat100', 'Lon100', 'Extra', 'Members'];   // Extra = every other CSV column (shown in Records → View): plain JSON (older rows) or 'z2:' + base64(gzip(JSON with numeric keys from the Keys sheet))
const USER_HEAD = ['username', 'name', 'role', 'district', 'salt', 'hash', 'active', 'mustChange', 'tokenVer', 'created', 'lastLogin'];
const ROLES = ['state', 'district'];

/* ───────────── automatic setup (runs on first request; safe to repeat) ───────────── */
function ensureSetup_() {
  const P = PropertiesService.getScriptProperties();
  const need = [SH.visits, SH.staging, SH.users, SH.log].some(function (n) { return !ss_().getSheetByName(n); }) || !P.getProperty('SECRET') || !P.getProperty('DATA_VER');
  if (!need) return;
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    sheet_(SH.visits, VISIT_HEAD); sheet_(SH.staging, VISIT_HEAD); sheet_(SH.users, USER_HEAD); sheet_(SH.log, ['time', 'user', 'action', 'detail']);
    if (!P.getProperty('SECRET')) P.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid());
    if (!P.getProperty('DATA_VER')) bumpVer_();
  } finally { lock.releaseLock(); }
}
function setup() { ensureSetup_(); }   // optional: running it by hand does the same as the first request

/* ───────────── HTTP entry points ───────────── */
function doGet() { ensureSetup_(); return out_({ ok: true, service: 'SamMPurna FVM', time: new Date().toISOString() }); }

function doPost(e) {
  try {
    ensureSetup_();
    const q = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    switch (q.action) {
      case 'login': return out_(login_(q));
      case 'data': return out_(data_(auth_(q), q));
      case 'keys': need_(auth_(q), 'state'); return out_({ ok: true, keys: keysGet_() });
      case 'stage': return out_(stage_(need_(auth_(q), 'state'), q));
      case 'commit': return out_(commit_(need_(auth_(q), 'state'), q));
      case 'users': return out_(listUsers_(need_(auth_(q), 'state')));
      case 'bulk_districts': return out_(bulkDistricts_(need_(auth_(q), 'state'), q));
      case 'user_save': return out_(saveUser_(need_(auth_(q), 'state'), q));
      case 'detail': return out_(detail_(auth_(q), q));
      case 'details': return out_(details_(auth_(q), q));
      case 'odk_status': return out_(odkStatus_(need_(auth_(q), 'state')));
      case 'pw_change': return out_(changePw_(auth_(q), q));
      case 'photo_have': return out_(photoHave_(need_(auth_(q), 'state'), q));
      case 'photo_put': return out_(photoPut_(need_(auth_(q), 'state'), q));
      case 'photos': return out_(photos_(auth_(q), q));
      default: return out_({ ok: false, error: 'Unknown action' });
    }
  } catch (err) {
    if (err && err.code === 'AUTH') return out_({ ok: false, code: 'AUTH', error: err.message });
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function fail_(msg, code) { const e = new Error(msg); if (code) e.code = code; return e; }

/* ───────────── sheets helpers ───────────── */
function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
function sheet_(name, head) {
  let s = ss_().getSheetByName(name);
  if (!s) {
    s = ss_().insertSheet(name);
    s.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    s.getRange(1, 1, s.getMaxRows(), head.length).setNumberFormat('@');   // keep everything as text
    s.setFrozenRows(1);
  } else if (head.length && s.getLastColumn() < head.length) {          // older sheet: add the new column(s) once
    if (s.getMaxColumns() < head.length) s.insertColumnsAfter(s.getMaxColumns(), head.length - s.getMaxColumns());
    s.getRange(1, head.length).setValue(head[head.length - 1]).setFontWeight('bold');
    s.getRange(2, head.length, Math.max(1, s.getMaxRows() - 1), 1).setNumberFormat('@');
  }
  return s;
}
/* ───────────── compact storage of the Extra column ─────────────
 * Uploads store each row's details as 'z2:' + base64(gzip(JSON)), with field names replaced by their row number in the Keys sheet
 * (append-only, so old rows always decode). Rows stored earlier as plain JSON ('{...') keep working unchanged. */
const KEYS_CACHE = 'KEYS_V1';
function keysGet_() {
  const c = CacheService.getScriptCache(), h = c.get(KEYS_CACHE);
  if (h) { try { return JSON.parse(h); } catch (e) { } }
  const sh = sheet_(SH.keys, ['Key']), n = sh.getLastRow() - 1;
  const k = n > 0 ? sh.getRange(2, 1, n, 1).getValues().map(function (r) { return String(r[0]); }) : [];
  try { c.put(KEYS_CACHE, JSON.stringify(k), 21600); } catch (e) { }
  return k;
}
function keysAdd_(base, add) {          // called inside the script lock
  const sh = sheet_(SH.keys, ['Key']), cur = Math.max(0, sh.getLastRow() - 1), n = (add || []).length;
  if (n && cur === base + n && sh.getRange(base + 2, 1, n, 1).getValues().every(function (r, i) { return String(r[0]) === String(add[i]).slice(0, 200); })) return;   // this very call already succeeded (a retry)
  if (cur !== base) throw fail_('The field list changed while preparing this upload (another upload ran). Please upload again.');
  const rows = (add || []).map(function (k) { return [String(k).slice(0, 200)]; });
  if (rows.length) { writeRows_(sh, cur + 2, rows); CacheService.getScriptCache().remove(KEYS_CACHE); }
}
function unx_(v) {                      // stored Extra cell -> object (or null)
  const s = String(v == null ? '' : v); if (!s) return null;
  if (s.charAt(0) === '{') return JSON.parse(s);
  if (s.slice(0, 3) !== 'z2:') return null;
  const o = JSON.parse(Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(s.slice(3)), 'application/x-gzip')).getDataAsString()), k = keysGet_(), x = {};
  Object.keys(o).forEach(function (i) { if (k[i] !== undefined) x[k[i]] = o[i]; });
  return x;
}
function writeRows_(sh, startRow, rows) {
  if (!rows.length) return;
  const need = startRow + rows.length - 1;
  if (sh.getMaxRows() < need) sh.insertRowsAfter(sh.getMaxRows(), need - sh.getMaxRows());
  const B = part0_(rows) > 10 ? 800 : 8000;   // rows carrying the Extra JSON are heavy: write in smaller batches
  for (let i = 0; i < rows.length; i += B) {
    const part = rows.slice(i, i + B);
    sh.getRange(startRow + i, 1, part.length, part[0].length).setNumberFormat('@').setValues(part);
  }
}
function part0_(rows) { return rows[0] ? rows[0].length : 0; }
function readRows_(sh, ncol) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, ncol).getValues() : [];
}
function bumpVer_() { PropertiesService.getScriptProperties().setProperties({ DATA_VER: Utilities.getUuid().slice(0, 8), DATA_AT: new Date().toISOString() }); }
function log_(user, action, detail) { try { sheet_(SH.log, []).appendRow([new Date(), user, action, detail || '']); } catch (e) { } }

/* ───────────── users, passwords, tokens ───────────── */
function hex_(bytes) { return bytes.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join(''); }
function hash_(salt, pw) {
  let h = salt + ':' + pw;
  for (let i = 0; i < CONFIG.HASH_ROUNDS; i++) h = hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + salt, Utilities.Charset.UTF_8));
  return h;
}
function readUsers_() {
  const sh = sheet_(SH.users, USER_HEAD);
  return readRows_(sh, USER_HEAD.length).map(function (r, i) {
    const o = { row: i + 2 }; USER_HEAD.forEach(function (k, j) { o[k] = r[j]; });
    o.active = String(o.active).toUpperCase() === 'TRUE'; o.mustChange = String(o.mustChange).toUpperCase() === 'TRUE';
    o.tokenVer = Number(o.tokenVer) || 1; o.username = String(o.username).trim(); return o;
  });
}
function findUser_(u) { u = String(u || '').trim().toLowerCase(); return readUsers_().filter(function (x) { return x.username.toLowerCase() === u; })[0]; }
function writeUser_(o) {
  const sh = sheet_(SH.users, USER_HEAD);
  const vals = [USER_HEAD.map(function (k) { return (k === 'active' || k === 'mustChange') ? (o[k] ? 'TRUE' : 'FALSE') : (o[k] === undefined ? '' : String(o[k])); })];
  if (o.row) sh.getRange(o.row, 1, 1, USER_HEAD.length).setNumberFormat('@').setValues(vals);
  else writeRows_(sh, Math.max(sh.getLastRow() + 1, 2), vals);
}
function validPw_(p) { if (!p || String(p).length < 8) throw fail_('Password must be at least 8 characters.'); }
function saveNewUser_(q) {
  validPw_(q.password);
  const salt = Utilities.getUuid();
  writeUser_({ username: q.username, name: q.name, role: q.role, district: q.district || '', salt: salt, hash: hash_(salt, q.password),
    active: q.active !== false, mustChange: true, tokenVer: 1, created: new Date().toISOString(), lastLogin: '' });
}
function pub_(u) { return { username: u.username, name: u.name, role: u.role, district: u.district, mustChange: u.mustChange }; }

function login_(q) {
  const key = 'fail:' + String(q.u || '').toLowerCase(), C = CacheService.getScriptCache();
  if (Number(C.get(key) || 0) >= CONFIG.MAX_FAILS) throw fail_('Too many wrong attempts. Try again in ' + CONFIG.LOCK_MINUTES + ' minutes.');
  if (!readUsers_().length) throw fail_('No users yet. Import users_import.csv into the Users tab (see SETUP.md).');
  const u = findUser_(q.u);
  const ok = hash_(u ? u.salt : 'x', String(q.p || '')) === (u ? u.hash : '-');
  if (!u || !ok || !u.active) {
    C.put(key, String(Number(C.get(key) || 0) + 1), CONFIG.LOCK_MINUTES * 60);
    log_(q.u, 'login_fail', ''); throw fail_('Wrong username or password.');
  }
  if (u.role === 'district' && !String(u.district).trim()) throw fail_('This district user has no district assigned. Ask the State admin.');
  C.remove(key); u.lastLogin = new Date().toISOString(); writeUser_(u); log_(u.username, 'login', '');
  return { ok: true, token: token_(u), user: pub_(u) };
}
function secret_() { return PropertiesService.getScriptProperties().getProperty('SECRET'); }
function b64_(s) { return Utilities.base64EncodeWebSafe(s, Utilities.Charset.UTF_8).replace(/=+$/, ''); }
function sig_(p) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(p, secret_())).replace(/=+$/, ''); }
function token_(u) {
  const p = b64_(JSON.stringify({ u: u.username, tv: u.tokenVer, exp: Date.now() + CONFIG.TOKEN_HOURS * 3600e3 }));
  return p + '.' + sig_(p);
}
function auth_(q) {
  const t = String(q.token || ''), i = t.indexOf('.');
  if (i < 1 || sig_(t.slice(0, i)) !== t.slice(i + 1)) throw fail_('Please sign in again.', 'AUTH');
  const p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(t.slice(0, i) + '==')).getDataAsString());
  if (p.exp < Date.now()) throw fail_('Session expired. Please sign in again.', 'AUTH');
  const u = findUser_(p.u);
  if (!u || !u.active || u.tokenVer !== p.tv) throw fail_('Please sign in again.', 'AUTH');
  return u;
}
function detail_(u, q) {
  const sh = sheet_(SH.visits, VISIT_HEAD), row = Number(q.row);
  if (!(row >= 2 && row <= sh.getLastRow())) throw fail_('Record not found. Sync the data and try again.');
  const r = sh.getRange(row, 1, 1, VISIT_HEAD.length).getValues()[0];
  if (u.role === 'district' && !inDist_(u, r[1])) throw fail_('Not allowed for your role.');
  if (q.chk && String(r[0]) + '|' + String(r[7]) !== String(q.chk)) throw fail_('The data changed. Sync and try again.');
  let x = null; try { x = unx_(r[10]); } catch (e) { }
  return { ok: true, extra: x };
}
function details_(u, q) {            // batch lookup (<=150 rows) used by Records → Findings export
  const sh = sheet_(SH.visits, VISIT_HEAD), last = sh.getLastRow(), dn = String(u.district || '').trim().toLowerCase();
  const rows = (q.rows || []).map(Number).filter(function (n) { return n >= 2 && n <= last; }).sort(function (a, b) { return a - b; }).slice(0, 150);
  const items = []; let i = 0;
  while (i < rows.length) {
    let j = i; while (j + 1 < rows.length && rows[j + 1] - rows[j] <= 30) j++;
    const a = rows[i], vals = sh.getRange(a, 1, rows[j] - a + 1, VISIT_HEAD.length).getValues();
    for (let k = i; k <= j; k++) {
      const r = vals[rows[k] - a];
      if (u.role === 'district' && !inDist_(u, r[1])) continue;
      let x = null; try { x = unx_(r[10]); } catch (e) { }
      items.push({ row: rows[k], extra: x });
    }
    i = j + 1;
  }
  return { ok: true, items: items };
}
/* District matching for district logins: ignores case, spaces and punctuation ("Y.S.R. Kadapa" = "YSR  kadapa"),
 * and a login may list several spellings of its district in the Users tab, separated by | (e.g. Kadapa|YSR Kadapa). */
function dkey_(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ''); }
function distSet_(u) { const set = {}; String(u.district || '').split('|').forEach(function (x) { const k = dkey_(x); if (k) set[k] = 1; }); return set; }
function distMain_(u) { return String(u.district || '').split('|')[0].trim(); }
function inDist_(u, v) { return !!distSet_(u)[dkey_(v)]; }
function need_(u, role) { if (u.role !== role) throw fail_('Not allowed for your role.'); return u; }

/* ───────────── data (role-scoped) ───────────── */
function data_(u, q) {
  // activity stamp: users who stay signed in never call login, so refresh lastLogin on sync (at most once an hour)
  try { if (!u.lastLogin || Date.now() - new Date(u.lastLogin).getTime() > 3600000) { u.lastLogin = new Date().toISOString(); writeUser_(u); } } catch (e) {}
  const P = PropertiesService.getScriptProperties(), ver = P.getProperty('DATA_VER'), at = P.getProperty('DATA_AT');
  const total = Math.max(0, sheet_(SH.visits, VISIT_HEAD).getLastRow() - 1);
  const TAG = '~d4';                                  // bump when the shape of L changes, so devices holding an older cached copy refetch once
  if (q.ver && q.ver === ver + TAG) return { ok: true, unchanged: true, ver: ver + TAG, at: at, total: total, user: pub_(u) };
  const vsh = sheet_(SH.visits, VISIT_HEAD);
  let rows = readRows_(vsh, 10).map(function (r, i) { r[10] = i + 2; return r; });
  const mem = vsh.getLastRow() > 1 ? vsh.getRange(2, 12, vsh.getLastRow() - 1, 1).getValues() : [];   // other team members: names joined with |
  rows.forEach(function (r) { r[11] = mem[r[10] - 2] ? String(mem[r[10] - 2][0] || '') : ''; if (r[11].charAt(0) === '{') r[11] = ''; });   // ignore stray JSON that an older version could write here   // r[10] = sheet row, used by the Records → View lookup
  rows.forEach(function (r) { if (/^BPHO\s*\(\s*Medical\s*Supervisor\s*\)$/i.test(String(r[5]).trim())) r[5] = 'BPHO'; });   // rows saved earlier as "BPHO (Medical Supervisor)" now show under the single designation BPHO
  const allDesig = {}; rows.forEach(function (r) { allDesig[String(r[5])] = 1; });   // every designation in the data, so district logins see the full list (designations are not sensitive)
  if (u.role === 'district') {                       // server-side scoping — the whole point of the login
    const main = distMain_(u);
    rows = rows.filter(function (r) { return inDist_(u, r[1]); });
    rows.forEach(function (r) { r[1] = main; });      // spelling variants of this district show as one district
  }
  const cols = { date: 0, dist: 1, blk: 2, vtype: 3, level: 4, desig: 5, team: 6, name: 7 }, L = {}, M = {};
  Object.keys(cols).forEach(function (k) {
    const set = k === 'desig' ? Object.assign({}, allDesig) : {}; rows.forEach(function (r) { set[String(r[cols[k]])] = 1; });
    L[k] = Object.keys(set).sort(); M[k] = {}; L[k].forEach(function (v, i) { M[k][v] = i; });
  });
  const R = rows.map(function (r) {
    const la = Number(r[8]) || 0, lo = Number(r[9]) || 0;
    return [M.date[String(r[0])], M.dist[String(r[1])], M.vtype[String(r[3])], M.level[String(r[4])], M.desig[String(r[5])],
      M.team[String(r[6])], M.name[String(r[7])], la, lo, M.blk[String(r[2])], r[10], r[11]];
  });
  return { ok: true, ver: ver + TAG, at: at, total: total, user: pub_(u), L: L, R: R };
}

/* ───────────── upload: stage in chunks, then commit (State only) ───────────── */
function clean_(r) {
  if (!r || r.length < 10) return null;
  const s = function (v) { return String(v == null ? '' : v).trim().slice(0, 120); };
  const d = s(r[0]); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  return [d, s(r[1]) || 'Unknown', s(r[2]) || 'Unspecified', s(r[3]) || 'na', s(r[4]) || 'na', s(r[5]) || 'other', s(r[6]) || 'na',
    s(r[7]) || 'Unknown', String(Math.round(Number(r[8]) || 0)), String(Math.round(Number(r[9]) || 0)),
    String(r[10] == null ? '' : r[10]).slice(0, 49000), String(r[11] == null ? '' : r[11]).slice(0, 400)];
}
function stage_(u, q) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    if (q.keyBase != null) keysAdd_(Number(q.keyBase) || 0, q.newKeys);
    const sh = sheet_(SH.staging, VISIT_HEAD);
    if (q.reset && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, VISIT_HEAD.length).clearContent();
    const rows = (q.rows || []).map(clean_).filter(Boolean);
    if (q.at != null) {   // fixed position: a retried batch overwrites itself instead of being added twice
      if (rows.length !== (q.rows || []).length) throw fail_('A row in this upload batch was not valid. Check the CSV dates and try again.');
      writeRows_(sh, Math.max(Number(q.at) || 2, 2), rows);
      return { ok: true, staged: rows.length };
    }
    writeRows_(sh, Math.max(sh.getLastRow() + 1, 2), rows);
    return { ok: true, staged: rows.length };
  } finally { lock.releaseLock(); }
}
function commit_(u, q) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const st = sheet_(SH.staging, VISIT_HEAD), vs = sheet_(SH.visits, VISIT_HEAD);
    const NC = VISIT_HEAD.length, staged = readRows_(st, NC); if (!staged.length) throw fail_('Nothing staged.');
    if (q.expect != null && staged.length !== Number(q.expect)) throw fail_('The upload is incomplete (' + staged.length + ' of ' + Number(q.expect) + ' rows arrived). Nothing was changed — please upload again.');
    let toWrite, added, skipped = 0, filled = 0, filledM = 0;
    if (q.mode === 'append') {
      // Each row already in the sheet cancels one identical uploaded row, so re-uploading a file adds nothing,
      // overlapping files add only the new rows, and genuinely repeated visits inside a file are kept.
      const key = function (r) { return r.slice(0, 10).join('\u0001'); };
      const ex = readRows_(vs, NC), have = {}, extraCol = ex.map(function (r) { return [r[10] || '']; }), memCol = ex.map(function (r) { return [r[11] || '']; });
      let changed = false, changedM = false;
      ex.forEach(function (r, i) { const k = key(r); (have[k] = have[k] || []).push({ i: i, has: !!r[10], hasM: !!r[11] && String(r[11]).charAt(0) !== '{' }); });
      toWrite = staged.filter(function (r) {
        const l = have[key(r)];
        if (l && l.length) {
          const h = l.shift();
          if (!h.has && r[10]) { extraCol[h.i][0] = r[10]; changed = true; filled++; }   // back-fill full CSV details on rows stored earlier without them
          if (!h.hasM && r[11]) { memCol[h.i][0] = r[11]; changedM = true; filledM++; }   // back-fill the team-members column too
          skipped++; return false;
        }
        return true;
      });
      if (changed) for (let i = 0; i < extraCol.length; i += 1000) { const part = extraCol.slice(i, i + 1000); vs.getRange(2 + i, 11, part.length, 1).setNumberFormat('@').setValues(part); }   // column 11 = Extra
      if (changedM) for (let i = 0; i < memCol.length; i += 1000) { const part = memCol.slice(i, i + 1000); vs.getRange(2 + i, 12, part.length, 1).setNumberFormat('@').setValues(part); }
      writeRows_(vs, vs.getLastRow() + 1, toWrite); added = toWrite.length;
    } else {
      if (vs.getLastRow() > 1) vs.getRange(2, 1, vs.getLastRow() - 1, NC).clearContent();
      writeRows_(vs, 2, staged); added = staged.length;
    }
    st.getRange(2, 1, Math.max(1, st.getMaxRows() - 1), NC).clearContent();
    bumpVer_(); log_(u.username, 'upload_' + (q.mode === 'append' ? 'append' : 'replace'), 'added ' + added + ', skipped ' + skipped + (filled ? ', details back-filled ' + filled : '') + (filledM ? ', members back-filled ' + filledM : ''));
    return { ok: true, added: added, skipped: skipped, filled: filled, filledMembers: filledM, total: Math.max(0, vs.getLastRow() - 1) };
  } finally { lock.releaseLock(); }
}

/* ───────────── user admin (State only) + own password ───────────── */
function listUsers_() {
  return { ok: true, users: readUsers_().map(function (u) { const p = pub_(u); p.active = u.active; p.lastLogin = u.lastLogin; return p; }) };
}
function saveUser_(me, q) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const un = String(q.username || '').trim();
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(un)) throw fail_('Username: 3–40 letters, digits, . _ -');
    if (ROLES.indexOf(q.role) < 0) throw fail_('Role must be state or district.');
    const district = String(q.district || '').trim();
    if (q.role === 'district' && !district) throw fail_('Pick a district for a district user.');
    const ex = findUser_(un), active = q.active !== false;
    if (!ex) {
      saveNewUser_({ username: un, name: String(q.name || '').trim(), role: q.role, district: q.role === 'district' ? district : '', password: q.password, active: active });
      log_(me.username, 'user_create', un); return { ok: true };
    }
    if (ex.username.toLowerCase() === me.username.toLowerCase() && (!active || q.role !== 'state')) throw fail_('You cannot deactivate or demote yourself.');
    ex.name = String(q.name || '').trim(); ex.role = q.role; ex.district = q.role === 'district' ? district : ''; 
    if (ex.active !== active || (q.password && String(q.password).length)) ex.tokenVer++;   // revoke sessions
    ex.active = active;
    if (q.password) { validPw_(q.password); ex.salt = Utilities.getUuid(); ex.hash = hash_(ex.salt, q.password); ex.mustChange = true; }
    writeUser_(ex); log_(me.username, 'user_update', un); return { ok: true };
  } finally { lock.releaseLock(); }
}
function changePw_(u, q) {
  if (hash_(u.salt, String(q.old || '')) !== u.hash) throw fail_('Current password is wrong.');
  validPw_(q.pw); if (q.pw === q.old) throw fail_('Choose a different password.');
  u.salt = Utilities.getUuid(); u.hash = hash_(u.salt, q.pw); u.mustChange = false; u.tokenVer++;
  writeUser_(u); log_(u.username, 'pw_change', '');
  return { ok: true, token: token_(u), user: pub_(u) };
}

/* ───────────── bulk: one login per district (State only) ─────────────
 * Creates a district user for every district found in the Visits sheet that has none yet.
 * Temporary passwords are returned ONCE to the browser (it downloads a CSV); only hashes are stored. */
function randPw_() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const h = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); let s = '';
  for (let i = 0; i < 12; i++) s += A[parseInt(h.substr(i * 2, 2), 16) % A.length];
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8);
}
function bulkDistricts_(me, q) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const vs = sheet_(SH.visits, VISIT_HEAD), n = vs.getLastRow() - 1;
    if (n < 1) throw fail_('Upload the visit data first so the district names are known.');
    const set = {};
    vs.getRange(2, 2, n, 1).getValues().forEach(function (r) { const d = String(r[0]).trim(); if (d && d !== 'Unknown') set[d] = 1; });
    const dists = Object.keys(set).sort(), names = {}, have = {};
    readUsers_().forEach(function (u) { names[u.username.toLowerCase()] = 1; if (u.role === 'district') Object.keys(distSet_(u)).forEach(function (k) { have[k] = 1; }); });
    const todo = dists.filter(function (d) { return !have[dkey_(d)]; });
    const batch = todo.slice(0, Number(q.limit) || 8), created = [], rows = [];
    batch.forEach(function (d) {
      let base = d.toLowerCase().replace(/[^a-z0-9]+/g, ''); if (base.length < 3) base += 'dist';
      let un = base, k = 0; while (names[un]) { k++; un = base + '.dist' + (k > 1 ? k : ''); }
      names[un] = 1;
      const pw = randPw_(), salt = Utilities.getUuid();
      rows.push([un, d + ' District', 'district', d, salt, hash_(salt, pw), 'TRUE', 'TRUE', 1, new Date().toISOString(), '']);
      created.push({ username: un, district: d, password: pw });
    });
    const us = sheet_(SH.users, USER_HEAD);
    writeRows_(us, Math.max(us.getLastRow() + 1, 2), rows);
    if (created.length) log_(me.username, 'bulk_districts', created.length + ' created');
    return { ok: true, created: created, remaining: todo.length - batch.length, totalDistricts: dists.length, existing: dists.length - todo.length };
  } finally { lock.releaseLock(); }
}

/* ───────────── ODK Central auto-sync (runs inside Apps Script, not from the web app) ─────────────
 * Script Properties (Project Settings > Script properties) — set these once, never put them in index.html:
 *   ODK_URL      e.g. https://central.example.org
 *   ODK_PROJECT  numeric project id (from the Central URL: /projects/NN)
 *   ODK_FORM     form id (xmlFormId)
 *   ODK_USER     read-only web user (email)
 *   ODK_PASS     its password
 *   ODK_SINCE    FIRST RUN ONLY: date of your last CSV upload, e.g. 2026-11-20 (a day or two earlier is safe)
 * ODK_LAST is written automatically after each sync.  Run odkTest() first, then odkInstallTrigger() once.
 */
const ODK_MAP = {
  date: ['visit_detail-cdate', 'Date'], d1: ['monitor-district1'], d2: ['visit_detail-district2', 'District'],
  blk: ['visit_detail-block2', 'Block'], b1: ['monitor-block1'], vtype: ['visit_detail-visit_type', 'Visit type'],
  level: ['monitor-level', 'Level'], desig: ['monitor-designation1', 'Designation'], od: ['monitor-other_desig1', 'other_desig1'], team: ['visit-visit_team', 'Team'],
  name: ['monitor-name1', 'Monitor'], lat: ['visit_detail-geo_location-Latitude', 'Latitude'], lon: ['visit_detail-geo_location-Longitude', 'Longitude']
};
/* ── Designation rebuild: form code (designation1) + the free text typed when "other" was chosen (other_desig1) ── */
const DZ_FIX={mphs:'MPHS',sector_mo:'Sector MO',PHEO:'PHEO',BPHO:'BPHO',STS:'STS',STLS:'STLS',UDM:'UDM',CPM:'CPM',CDM:'CDM',CAM:'CAM',DMET:'DMET',AMNCD:'AMNCD',ADMPHO:'ADMPHO',CDMPHO:'CDMPHO',RVCCM:'RVCCM',MD_NHM:'MD NHM',Spl_secy_ph:'Special Secretary (Public Health)',
 APMUH:'APM UH',APMUHCity:'APM UH',ANMUH:'ANM UH',ANM_MHU:'ANM MHU',ANM_RBSK:'ANM RBSK',BPHO_med_sup:'BPHO',
 MO_AYUSH:'MO AYUSH',Medical_Officers_AYUSH:'MO AYUSH',MO_AYUSH_MHU:'MO AYUSH (MHU)',Medical_OfficerAYUSH_MHU:'MO AYUSH (MHU)',MO_AYUSH_RBSK:'MO AYUSH (RBSK)',Medical_Officers_AYUSH_RBSK:'MO AYUSH (RBSK)',
 Block_Account_Manager:'Block Accounts Manager',Block_Accounts_Manager:'Block Accounts Manager',Assistant_Engineer:'Asst Engineer',Asst_Engineer:'Asst Engineer',Assistant_Manager:'Asst Manager',
 Asst_ManagerLA_IS:'Asst Manager (LA & IS)',Asst_ManagerQA:'Asst Manager (QA)',Asst_Manager_CP:'Asst Manager (CP)',Asst_Manager_RBSKRKSK:'Asst Manager (RBSK/RKSK)',Asst_Manager_IEC_BCC_Training:'Asst Manager (IEC/BCC & Training)',
 Deputy_ManagerRCH:'Deputy Manager (RCH)',Public_health_managerUH:'Public Health Manager (UH)',Data_assistant_cum_accountantUH:'Data Assistant cum Accountant (UH)',
 Programme_AssistantUHCity:'Programme Assistant (UH/City)',Programme_Assistant_City:'Programme Assistant (UH/City)',Sr_MODRTB_CentreRNTCP:'Sr MO (DR-TB Centre, RNTCP)',
 SSMTCKBKNVBDCP:'SSMTC (NVBDCP)',SSMTCNVBDCP:'SSMTC (NVBDCP)',STLSKBKRNTCP:'STLS',Medical_OfficerMBBS:'Medical Officer (MBBS)',Medical_OfficerDTC:'Medical Officer (DTC)',Medical_OfficerUPHC:'Medical Officer (UPHC)',
 Computer_operator_ICAImmunization:'Computer Operator (Immunization)',Computer_operator_DEO_Sickle_Cell:'Computer Operator / DEO (Sickle Cell)',ConsultantAyush:'Consultant AYUSH',ConsultantMH:'Consultant MH',Consultant_BMW:'Consultant BMW',
 Consultant_QI_QA_Mgt:'Consultant QI/QA (Mgt)',Consultant_QI_QA_Tech:'Consultant QI/QA (Tech)',Consultant_RMNCHA_Mgt:'Consultant RMNCH+A (Mgt)',Sr_ConsultantME:'Sr Consultant (M&E)',
 Dist_PMDT_TB_HIV_CoordinatorRNTCP:'District PMDT/TB-HIV Coordinator (RNTCP)',Dist_Prog_CoordinatorRNTCP:'District Programme Coordinator (RNTCP)',District_PPM_CoordinatorRNTCP:'District PPM Coordinator (RNTCP)',
 District_Program_CoordinatorKBKNPCDCS:'District Programme Coordinator (NPCDCS)',Fin_Cum_Logistic_ConsultantNPCDCS:'Fin cum Logistic Consultant (NPCDCS)',Finance_Logistics_AsstNVBDCP:'Finance & Logistics Asst (NVBDCP)',
 VBD_ConsultantNVBDCP:'VBD Consultant (NVBDCP)',VBD_Consultant_KBKNVBDCP:'VBD Consultant (NVBDCP)',VBD_Technical_supervisorNVBDCP:'VBD Technical Supervisor (NVBDCP)',VBD_supervisor_NVBDCP:'VBD Supervisor (NVBDCP)',
 District_Data_ManagerIDSP:'District Data Manager (IDSP)',District_EpidemiologistsIDSP:'District Epidemiologist (IDSP)',EntomologistsIDSP:'Entomologist (IDSP)',State_MicrobiologistIDSP:'State Microbiologist (IDSP)',Microbiologist_at_district_labsIDSP:'Microbiologist, District Lab (IDSP)',
 District_Leprosy_ConsultantNLEP:'District Leprosy Consultant (NLEP)',Case_Registry_AssistantNMHP:'Case Registry Assistant (NMHP)',Clinical_PsychologistNMHP:'Clinical Psychologist (NMHP)',Community_Nurse_SupervisorNMHP:'Community Nurse Supervisor (NMHP)',Psychiatric_Social_workerNMHP:'Psychiatric Social Worker (NMHP)',
 Hospital_ManagerDHH:'Hospital Manager (DHH)',Jr_Hospital_ManagerSDH:'Jr Hospital Manager (SDH)',Hospital_Manager_at_MCH:'Hospital Manager (MCH)',PharmacistMHU:'Pharmacist (MHU)',PharmacistRBSK:'Pharmacist (RBSK)',PharmacistsUH:'Pharmacist (UH)',
 Specialist_MedicineUH:'Specialist Medicine (UH)',Physiotherapist_Occupational_Therapist:'Physiotherapist / Occupational Therapist',Multipurpose_worker_Masseur:'Multipurpose Worker (Masseur)',Sr_Lab_Technicians_IRLRNTCP:'Sr Lab Technician (IRL, RNTCP)',
 Programme_Assistant_Sickle_Cell:'Programme Assistant (Sickle Cell)',Programme_Assistant_Sickle_Cell_Dist:'Programme Assistant (Sickle Cell)',AM_Community_Process:'Asst Manager (Community Process)',Data_assistant_cum_accountant:'Data Assistant cum Accountant'};
const dzCode=c=>{c=String(c||'').trim();if(!c||/^(other|na)$/i.test(c))return '';if(DZ_FIX[c])return DZ_FIX[c];return c.replace(/_/g,' ').replace(/([a-z])([A-Z]{2,})/g,'$1 $2').replace(/\s+/g,' ').trim()};
/* free text → standard designation, first match wins; the text is reduced to upper-case letters/digits first */
const DZ_RULES=[[/^(IC)?(CHO|COMMUNITYHEALTHOFFICER|CHOIC)/,'CHO'],[/MPHSF|MPHSFEMALE|LADYSUPERVISOR|LADYHEALTHSUPERVISOR/,'MPHS (F)'],[/MPHS|MULTIPURPOSEHEALTHSUPERVISOR|^SUPERVISORMALE/,'MPHS'],[/^LHV|LADYHEALTHVISITOR/,'LHV'],
 [/MPHWF|MPHWFEMALE|^HWF|^FHW|MPHWF/,'MPHW (F)'],[/MPHWM|MPHWMALE|MPHWML|^MHW|^HWM/,'MPHW (M)'],[/^MPHW|MULTIPURPOSEHEALTHWORKER/,'MPHW'],
 [/PHEO|PUBLICHEALTHEXTENSIONOFFICER/,'PHEO'],[/^STLS|SENIORTBLEPROSYSUPERVISOR/,'STLS'],[/^STS/,'STS'],[/SUPERI?N?TENDENT/,'Superintendent'],[/APMUH|^APM(UH|$|\b)/,'APM UH'],
 [/PHARMACYOFFICER|^PHARMACIST/,'Pharmacy Officer'],[/^BNLW/,'BNLW'],[/AYUSH/,'MO AYUSH'],[/^SECTORMEDICALOFFICER|^SECTORMO|^SECTORMEDICAL/,'Sector MO'],[/^(MEDICALOFFICER|MOIC|MO$|DOCTOR|MOINCHARGE)/,'Medical Officer (MBBS)'],
 [/^ADPHO|^ADUPHO|^ADPHCO|^ADMPHO/,'ADPHO'],[/^DPHO|^DPHCO|^DISTPUBLICHEALTHOFFICER|DISTRICTPUBLICHEALTHOFFICER/,'DPHO'],[/^(JRHOSPITALMANAGER|JHM|JUNIORHOSPITALMANAGER)/,'Jr Hospital Manager (SDH)'],[/^PUBLICHEALTHMANAGER/,'Public Health Manager (UH)'],[/^(IC)?SUPERVISOR|^HEALTHSUPERVISOR/,'Supervisor'],[/NUTRITIONIST/,'Nutritionist'],[/^ASHA/,'ASHA'],[/^ANM|AUXILIARYNURSE/,'ANM'],[/^MRA/,'MRA'],[/^(AWW|ANGANWADI)/,'AWW'],[/^(BPHO|BLOCKPUBLICHEALTH)/,'BPHO'],[/^BPM|BLOCKPROGRAMMEMANAGER/,'Block Programme Manager'],[/^BDM|BLOCKDATAMANAGER/,'Block Data Manager'],[/^CDPO/,'CDPO']];
const dzFree=t=>{const k=String(t||'').toUpperCase().replace(/[^A-Z0-9]/g,'');if(!k||/^(NA|NO|OK|NIL|NONE|OTHER|OTHERS|X)$/.test(k))return '';for(const[re,l]of DZ_RULES)if(re.test(k))return l;return ''};
/* the label the app shows: the form's own choice, or — when "other" was picked — what the visitor typed, standardised; anything unrecognised stays "Other" */
const dzRebuild=(code,free)=>dzCode(code)||dzFree(free)||'Other';
function odkCfg_() {
  const P = PropertiesService.getScriptProperties(), c = { url: P.getProperty('ODK_URL'), project: P.getProperty('ODK_PROJECT'), form: P.getProperty('ODK_FORM'), user: P.getProperty('ODK_USER'), pass: P.getProperty('ODK_PASS') };
  const miss = Object.keys(c).filter(function (k) { return !c[k]; });
  if (miss.length) throw new Error('Missing Script properties: ' + miss.map(function (k) { return 'ODK_' + (k === 'project' ? 'PROJECT' : k.toUpperCase()); }).join(', '));
  return c;
}
function odkFlat_(o, pre, out) {
  Object.keys(o).forEach(function (k) {
    if (!pre && k.indexOf('__') === 0) return;
    const v = o[k], key = pre ? pre + '-' + k : k;
    if (v === null || v === undefined || v === '' || Array.isArray(v)) return;
    if (typeof v === 'object') {
      if (Array.isArray(v.coordinates)) {   // geopoint -> Latitude / Longitude like the CSV export
        out[key + '-Latitude'] = v.coordinates[1]; out[key + '-Longitude'] = v.coordinates[0];
        if (v.coordinates[2] != null) out[key + '-Altitude'] = v.coordinates[2];
        if (v.properties && v.properties.accuracy != null) out[key + '-Accuracy'] = v.properties.accuracy;
        return;
      }
      odkFlat_(v, key, out); return;
    }
    out[key] = v;
  });
  return out;
}
function odkRow_(s) {
  const f = odkFlat_(s, '', {});
  const pick = function (ks) { for (let i = 0; i < ks.length; i++) { const v = f[ks[i]]; if (v !== undefined && v !== null && v !== '') return v; } return ''; };
  const d = String(pick(ODK_MAP.date)).slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = function (k) { return String(pick(ODK_MAP[k])).trim(); };
  const la = parseFloat(pick(ODK_MAP.lat)), lo = parseFloat(pick(ODK_MAP.lon)), ok = la >= 17.5 && la <= 22.7 && lo >= 81 && lo <= 87.7;
  const e = {}; Object.keys(f).forEach(function (k) { let v = f[k]; if (typeof v === 'string' && v.length > 500) v = v.slice(0, 500); e[k] = v; });
  let j = JSON.stringify(e);
  if (j.length > 45000) { Object.keys(e).forEach(function (k) { if (typeof e[k] === 'string') e[k] = e[k].slice(0, 100); }); j = JSON.stringify(e).slice(0, 45000); }
  return clean_([d, t('d2') || t('d1') || 'Unknown', t('blk') || t('b1') || 'Unspecified', t('vtype') || 'na', t('level') || 'na',
    dzRebuild(t('desig'), t('od')), t('team') || 'na', (t('name') || 'Unknown').toLowerCase().replace(/\b\w/g, function (c) { return c.toUpperCase(); }),
    ok ? Math.round(la * 100) : 0, ok ? Math.round(lo * 100) : 0, j,
    members_(t('name') || 'Unknown', [f['monitor-name2'], f['monitor-name3'], f['monitor-name4']])]);
}
function odkFetch_(cfg, since, op, maxRows) {
  const base = cfg.url.replace(/\/+$/, '') + '/v1/projects/' + encodeURIComponent(cfg.project) + '/forms/' + encodeURIComponent(cfg.form) + '.svc/Submissions';
  const headers = { Authorization: 'Basic ' + Utilities.base64Encode(cfg.user + ':' + cfg.pass) }, TOP = maxRows ? Math.min(maxRows, 500) : 500, t0 = Date.now(), all = [];
  const iso = since && since.length === 10 ? since + 'T00:00:00.000Z' : since;
  for (let skip = 0; ; skip += TOP) {
    const url = base + '?%24top=' + TOP + '&%24skip=' + skip + (iso ? '&%24filter=' + encodeURIComponent('__system/submissionDate ' + op + ' ' + iso) : '');
    let r, code;
    for (let a = 1; a <= 3; a++) {                 // network errors ("Address unavailable", timeouts) and 429/5xx are retried; they are usually temporary
      try { r = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true }); code = r.getResponseCode(); if (code < 500 && code !== 429) break; }
      catch (e) { if (a === 3) throw e; }
      if (a === 3) break;
      Utilities.sleep(a * 4000);
    }
    if (code !== 200) throw new Error('ODK Central answered ' + code + (code === 401 ? ' (wrong user or password)' : code === 404 ? ' (check ODK_URL, ODK_PROJECT, ODK_FORM)' : '') + ': ' + r.getContentText().slice(0, 200));
    const part = JSON.parse(r.getContentText()).value || [];
    part.forEach(function (x) { all.push(x); });
    if (maxRows || part.length < TOP) break;
    if (Date.now() - t0 > 300000) throw new Error('Taking too long (over 5 minutes). Set ODK_SINCE to a later date and run again.');
  }
  return all;
}
/** Run once from the editor: checks the connection and shows how one submission is mapped. Nothing is written. */
function odkTest() {
  const cfg = odkCfg_(), subs = odkFetch_(cfg, '', '', 3);
  if (!subs.length) return Logger.log('Connected, but the form has no submissions yet.');
  const f = odkFlat_(subs[0], '', {});
  Logger.log('Connected. Sample submission fields (' + Object.keys(f).length + '): ' + Object.keys(f).slice(0, 40).join(', '));
  const row = odkRow_(subs[0]);
  Logger.log(row ? 'Mapped row [Date, District, Block, VisitType, Level, Designation, Team, Monitor, Lat100, Lon100]: ' + JSON.stringify(row.slice(0, 10)) : 'WARNING: this submission has no usable visit_detail-cdate date, so it would be skipped. Field names may differ from the CSV export.');
}
/** The sync itself: new submissions since the last run are appended to Visits. Safe to run repeatedly. */
function odkSyncRun_() {
  const P = PropertiesService.getScriptProperties(), cfg = odkCfg_(), last = P.getProperty('ODK_LAST'), first = !last, since = last || P.getProperty('ODK_SINCE');
  if (!since) throw new Error('First run: set the Script property ODK_SINCE to the date of your last CSV upload (YYYY-MM-DD).');
  const subs = odkFetch_(cfg, since, first ? 'ge' : 'gt');
  if (!subs.length) { Logger.log('No new submissions.'); return { fetched: 0, added: 0 }; }
  let maxD = since.length === 10 ? since + 'T00:00:00.000Z' : since; const rows = [];
  subs.forEach(function (s) { const d = s.__system && s.__system.submissionDate; if (d && d > maxD) maxD = d; const r = odkRow_(s); if (r) rows.push(r); });
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const vs = sheet_(SH.visits, VISIT_HEAD); let toWrite = rows, skipped = 0;
    if (first && vs.getLastRow() > 1) {   // first run only: rows already uploaded from CSV cancel the identical incoming ones
      const have = {};
      vs.getRange(2, 1, vs.getLastRow() - 1, 10).getValues().forEach(function (r) { const k = r.map(String).join('\u0001'); have[k] = (have[k] || 0) + 1; });
      toWrite = rows.filter(function (r) { const k = r.slice(0, 10).join('\u0001'); if (have[k]) { have[k]--; skipped++; return false; } return true; });
    }
    writeRows_(vs, Math.max(vs.getLastRow() + 1, 2), toWrite);
    if (toWrite.length) bumpVer_();
    P.setProperty('ODK_LAST', maxD);
    log_('odk', 'odk_sync', 'fetched ' + subs.length + ', added ' + toWrite.length + ', skipped ' + skipped + ' (no date: ' + (subs.length - rows.length) + ')');
    Logger.log('Fetched ' + subs.length + ', added ' + toWrite.length + ', skipped ' + skipped);
    return { fetched: subs.length, added: toWrite.length };
  } finally { lock.releaseLock(); }
}
/** Run once: creates a timer that runs odkSync every 15 minutes (replaces any earlier one). */
function odkInstallTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'odkSync') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('odkSync').timeBased().everyMinutes(15).create();
  Logger.log('ODK sync installed: runs every 15 minutes.');
}
/** Run from the editor when the ODK sync shows "Address unavailable": tests, from Google's side, whether the ODK server can be reached at all
 *  and tells you which of the usual causes it is. Nothing is written. Read the result under View → Logs. */
function odkDiagnose() {
  const cfg = odkCfg_(), u = cfg.url.replace(/\/+$/, ''), auth = { Authorization: 'Basic ' + Utilities.base64Encode(cfg.user + ':' + cfg.pass) };
  const tryGet = function (label, url, headers) {
    try { const r = UrlFetchApp.fetch(url, { headers: headers || {}, muteHttpExceptions: true, followRedirects: true }); Logger.log('OK    ' + label + ' → HTTP ' + r.getResponseCode() + '  ' + r.getContentText().slice(0, 80).replace(/\s+/g, ' ')); return r.getResponseCode(); }
    catch (e) { Logger.log('FAIL  ' + label + ' → ' + String(e && e.message || e).slice(0, 160)); return -1; }
  };
  const home = tryGet('ODK server home        ' + u + '/', u + '/');
  const ver = tryGet('ODK Central version    ' + u + '/version.txt', u + '/version.txt');
  const api = tryGet('Submissions (logged in)', u + '/v1/projects/' + encodeURIComponent(cfg.project) + '/forms/' + encodeURIComponent(cfg.form) + '.svc/Submissions?%24top=1', auth);
  const web = tryGet('Internet from Google   https://www.google.com/', 'https://www.google.com/');
  let ip = ''; try { ip = UrlFetchApp.fetch('https://api.ipify.org').getContentText(); } catch (e) { }
  Logger.log('Google is reaching out from IP ' + (ip || '(unknown)') + ' (this changes between runs, so allow-listing one address will not hold).');
  if (home < 0 && ver < 0 && api < 0) Logger.log('RESULT: Google cannot connect to ' + u + ' at all. Either (1) the server is down or being restarted, (2) its DNS/SSL certificate is broken, or (3) its firewall blocks Google data-centre addresses (common for servers that only accept traffic from India). Ask whoever runs ' + u.replace(/^https?:\/\//, '') + ' to check these three. Nothing is lost: the sync resumes by itself once it is reachable, and CSV upload still works meanwhile.');
  else if (api === 401) Logger.log('RESULT: The server is reachable but rejects the ODK_USER / ODK_PASS Script properties.');
  else if (api === 404) Logger.log('RESULT: The server is reachable but ODK_PROJECT or ODK_FORM is wrong.');
  else if (api === 200) Logger.log('RESULT: Everything works from Google right now — the earlier failure was temporary. The next scheduled sync will catch up.');
  else Logger.log('RESULT: Mixed — see the lines above; the server answered some requests but not all.');
}
/** Only if you ever need to re-pull from a date: clears the stored position, then set ODK_SINCE again. */
function odkResetCursor() { PropertiesService.getScriptProperties().deleteProperty('ODK_LAST'); }

/* ───────────── ODK sync status (shown in Admin) ───────────── */
function odkStatsGet_() { try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('ODK_STATS') || '{}'); } catch (e) { return {}; } }
/** Timer entry point: runs the sync and records when it ran, how many reports it added, and any error. */
function odkSync() {
  const st = odkStatsGet_(), now = new Date(), day = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  if (st.day !== day) { st.day = day; st.today = 0; }
  try {
    const r = odkSyncRun_();
    st.lastRun = now.toISOString(); st.lastFetched = r.fetched; st.lastAdded = r.added; st.lastError = '';
    if (r.added) { st.total = (st.total || 0) + r.added; st.today = (st.today || 0) + r.added; st.lastAddedAt = now.toISOString(); st.lastNew = r.added; }
  } catch (e) {
    const msg = String(e && e.message || e), temp = /Address unavailable|timed out|timeout|DNS|could not (connect|resolve)|ODK Central answered (429|5\d\d)|invoked too many times/i.test(msg);
    st.lastRun = now.toISOString(); st.lastError = (temp ? 'Could not reach the ODK server. Nothing is lost; it retries automatically (run odkDiagnose in Apps Script to see why). ' : '') + msg.slice(0, 200);
    PropertiesService.getScriptProperties().setProperty('ODK_STATS', JSON.stringify(st));
    if (!temp) throw e;                            // real problems (wrong password, bad config) still fail loudly; a temporary outage just shows in Admin and the next run catches up
  }
  PropertiesService.getScriptProperties().setProperty('ODK_STATS', JSON.stringify(st));
}
function odkStatus_(u) {
  const P = PropertiesService.getScriptProperties(), st = odkStatsGet_(), tz = Session.getScriptTimeZone();
  if (st.day !== Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd')) st.today = 0;
  let scheduled = null;
  try { scheduled = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'odkSync'; }); } catch (e) { }
  return { ok: true, configured: !!P.getProperty('ODK_URL'), scheduled: scheduled, stats: st };
}

/* ───────────── team members (all names on a team visit) ───────────── */
function members_(lead, names) {
  const ti = function (s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/\b\w/g, function (c) { return c.toUpperCase(); }); };
  const seen = {}, out = []; seen[ti(lead)] = 1;
  names.forEach(function (n) { const v = ti(n); if (v && !seen[v]) { seen[v] = 1; out.push(v); } });
  return out.join('|');
}
/** Run ONCE from the editor (then run backfillMembers): an older "Add new rows" wrote the full-details JSON into the Members column (L)
 *  instead of Extra (K). This moves it back to K where K is empty and clears L, so no details are lost. */
function repairMisplacedExtra() {
  const sh = sheet_(SH.visits, VISIT_HEAD), last = sh.getLastRow(); if (last < 2) { Logger.log('No rows.'); return; }
  let moved = 0, cleared = 0;
  for (let from = 2; from <= last; from += 1500) {
    const n = Math.min(1500, last - from + 1), v = sh.getRange(from, 11, n, 2).getValues();
    let ch = false;
    v.forEach(function (r) {
      if (String(r[1]).charAt(0) !== '{') return;
      if (!r[0]) { r[0] = r[1]; moved++; } else cleared++;
      r[1] = ''; ch = true;
    });
    if (ch) sh.getRange(from, 11, n, 2).setNumberFormat('@').setValues(v);
  }
  if (moved || cleared) bumpVer_();
  Logger.log('Moved details back to Extra for ' + moved + ' rows; cleared stray JSON from Members on ' + cleared + ' more. Now run backfillMembers().');
}
/** Run ONCE from the editor after deploying: fills the new Members column for visits already in the Sheet (reads names 2-4 from each row's Extra data).
 *  If it says "Stopped", just run it again; it continues where it left off. */
function backfillMembers() {
  const sh = sheet_(SH.visits, VISIT_HEAD), P = PropertiesService.getScriptProperties(), last = sh.getLastRow(), t0 = Date.now(), B = 1500;
  let from = Number(P.getProperty('MEM_BF') || 2);
  while (from <= last && Date.now() - t0 < 240000) {
    const n = Math.min(B, last - from + 1), lead = sh.getRange(from, 8, n, 1).getValues(), ex = sh.getRange(from, 11, n, 1).getValues(), out = [];
    for (let i = 0; i < n; i++) {
      let m = ''; try { const x = unx_(ex[i][0]); if (x) m = members_(lead[i][0], [x['monitor-name2'], x['monitor-name3'], x['monitor-name4']]); } catch (e) { }
      out.push([m]);
    }
    sh.getRange(from, 12, n, 1).setNumberFormat('@').setValues(out); from += n; P.setProperty('MEM_BF', String(from));
  }
  if (from > last) { P.deleteProperty('MEM_BF'); bumpVer_(); Logger.log('Done: Members filled for ' + (last - 1) + ' rows.'); }
  else Logger.log('Stopped at row ' + from + ' of ' + last + '. Run backfillMembers again.');
}


/* ───────────── visit photos (stored in a private Drive folder, shown in Records → View) ─────────────
 *  - State uploads the photo ZIP (the "media" folder of the export) from the app; photos are shrunk in the browser first.
 *  - Files are saved under their ORIGINAL file name, which is exactly what the photo columns in the visit data contain.
 *  - The folder is private. Photos are only ever returned by the 'photos' action, which checks the signed-in user's role and,
 *    for district users, that the visit belongs to their district.
 *  First use needs Drive permission: run photoAuth() once from the editor and approve, then Deploy → New version. */
const PHOTO_FOLDER_NAME = 'SamMPurna_FVM_Photos';
const PHOTO_NAME_RE = /^[A-Za-z0-9._\-]{1,150}$/;
function photoAuth() { photoFolder_(); }
function photoFolder_() {
  const P = PropertiesService.getScriptProperties();
  let id = P.getProperty('PHOTO_FOLDER');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { } }
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    id = P.getProperty('PHOTO_FOLDER');
    if (id) { try { return DriveApp.getFolderById(id); } catch (e) { } }
    const f = DriveApp.createFolder(PHOTO_FOLDER_NAME);
    P.setProperty('PHOTO_FOLDER', f.getId());
    return f;
  } finally { lock.releaseLock(); }
}
function photoHave_(u, q) {            // which of these file names are already stored?
  const want = {}; (q.names || []).slice(0, 600).forEach(function (n) { want[String(n)] = 1; });
  const have = [], it = photoFolder_().getFiles();
  while (it.hasNext()) { const n = it.next().getName(); if (want[n]) have.push(n); }
  return { ok: true, have: have };
}
function photoPut_(u, q) {
  const name = String(q.name || ''), data = String(q.data || '');
  if (!PHOTO_NAME_RE.test(name)) throw fail_('Bad photo file name.');
  if (!data || data.length > 3000000) throw fail_('Photo is empty or too large.');
  const f = photoFolder_();
  if (f.getFilesByName(name).hasNext()) return { ok: true, existed: true };
  f.createFile(Utilities.newBlob(Utilities.base64Decode(data), 'image/jpeg', name));
  return { ok: true, saved: true };
}
function photos_(u, q) {               // photos of ONE visit row, role-checked like detail_()
  const sh = sheet_(SH.visits, VISIT_HEAD), row = Number(q.row);
  if (!(row >= 2 && row <= sh.getLastRow())) throw fail_('Record not found. Sync the data and try again.');
  const r = sh.getRange(row, 1, 1, VISIT_HEAD.length).getValues()[0];
  if (u.role === 'district' && !inDist_(u, r[1])) throw fail_('Not allowed for your role.');
  if (q.chk && String(r[0]) + '|' + String(r[7]) !== String(q.chk)) throw fail_('The data changed. Sync and try again.');
  let x = null; try { x = unx_(r[10]); } catch (e) { }
  const names = [];
  Object.keys(x || {}).forEach(function (k) {
    if (!/(^|-)photo\d*$/i.test(k)) return;
    const n = String(x[k] || '').split(/[\/\\]/).pop().trim();
    if (n && PHOTO_NAME_RE.test(n) && names.indexOf(n) < 0) names.push(n);
  });
  const items = [], folder = names.length ? photoFolder_() : null;
  names.slice(0, 4).forEach(function (n) {
    const it = folder.getFilesByName(n);
    if (!it.hasNext()) { items.push({ name: n, data: '' }); return; }
    const b = it.next().getBlob();
    items.push({ name: n, mime: b.getContentType() || 'image/jpeg', data: Utilities.base64Encode(b.getBytes()) });
  });
  return { ok: true, items: items };
}
