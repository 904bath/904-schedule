// 904 현장사진 업로드 — 구글 드라이브 「904 현장사진 / 현장명 / 날짜」 폴더로 자동 정리
// 현장 없이 올린 사진은 「904 현장사진 / 미분류」 → 매일 밤 sortInbox()가 904 캘린더 일정과 맞춰서 옮김
const ROOT_NAME = '904 현장사진';
const INBOX_NAME = '미분류';
const ATTACH_NAME = '첨부'; // 캘린더에서 외주 요청서에 직접 붙인 사진
const DATA_URL = 'https://904bath.github.io/904-schedule/data.json';
const TZ = 'Asia/Seoul';

function getRoot_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('ROOT_ID');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) {}
  }
  const it = DriveApp.getFoldersByName(ROOT_NAME);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(ROOT_NAME);
  props.setProperty('ROOT_ID', folder.getId());
  return folder;
}

function child_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function clean_(s) {
  return String(s || '').replace(/[\\/:*?"<>|#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || INBOX_NAME;
}

function today_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

const isDay_ = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.view === 'cj' || p.view === 'ct' || p.view === 'cp') return customerApi_(p); // 고객 공유 페이지 (904-schedule/c.html)
  if (p.view === 'photos' && p.ids) { // 외주 요청서·시공요청서에서 고른 사진만 (업체용)
    const g = HtmlService.createTemplateFromFile('Gallery');
    const ids = String(p.ids).split('.').filter(x => /^[\w-]{20,60}$/.test(x)).slice(0, 15);
    const ok = ids.filter(id => { try { return inPick_(DriveApp.getFileById(id)); } catch (e) { return false; } });
    allow_(ok);
    g.site = '현장 사진'; g.solo = true; g.pick = true;
    g.data = [{day: '', files: ok.map(id => ({id: id, v: false}))}];
    try { g.pre = thumbs_(ok, true); } catch (e) { g.pre = {}; }
    return g.evaluate().setTitle('904 현장 사진').addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  if (p.view === 'photos') {
    const g = HtmlService.createTemplateFromFile('Gallery');
    g.pick = false;
    g.site = p.site ? clean_(p.site) : '';
    g.solo = p.solo === '1'; // 업체에 보낼 땐 다른 현장 목록으로 못 가게
    let data = null, pre = {};
    try {
      data = g.site ? listPhotos(g.site) : listSites();
      const ids = g.site ? [].concat.apply([], data.map(d => d.files.map(f => f.id))) : data.sites.map(x => x.cover).filter(Boolean);
      pre = cachedThumbs_(ids.slice(0, 24));
    } catch (err) {}
    g.data = data; g.pre = pre;
    return g.evaluate()
      .setTitle('904 현장사진 보기')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  const t = HtmlService.createTemplateFromFile('Upload');
  t.site = p.site ? clean_(p.site) : '';
  t.date = isDay_(p.date) ? p.date : today_();
  return t.evaluate()
    .setTitle('904 사진 올리기')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// meta: {taken: ISO 문자열, lat, lng} — 사진에 남아 있던 찍은 시각·위치 (없을 수 있음)
function upload(site, date, who, name, mime, b64, meta) {
  if (!/^image\//.test(mime || '')) throw new Error('사진 파일만 올릴 수 있어요');
  meta = meta || {};
  const taken = meta.taken ? new Date(meta.taken) : null;
  const takenOk = taken && !isNaN(taken);
  const hasSite = String(site || '').trim() !== '';
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let folder;
  try {
    const root = getRoot_();
    if (hasSite) {
      folder = child_(child_(root, clean_(site)), isDay_(date) ? date : today_());
    } else {
      folder = child_(root, INBOX_NAME);
    }
  } finally {
    lock.releaseLock();
  }
  const when = takenOk ? taken : new Date();
  const stamp = Utilities.formatDate(when, TZ, hasSite ? 'HHmmss' : 'yyyy-MM-dd_HHmmss');
  const fileName = (who ? clean_(who) + '_' : '') + stamp + '_' + clean_(name);
  const f = folder.createFile(Utilities.newBlob(Utilities.base64Decode(b64), mime, fileName));
  const info = {taken: takenOk ? taken.toISOString() : '', up: new Date().toISOString()};
  if (isFinite(meta.lat) && isFinite(meta.lng)) { info.lat = +meta.lat; info.lng = +meta.lng; }
  f.setDescription(JSON.stringify(info));
  if (meta.thumb && meta.thumb.length < 90000) { try { C_().put('t2:' + f.getId(), JSON.stringify({type: 'image/jpeg', b64: meta.thumb}), 21600); } catch (e) {} }
  bump_();
  return { ok: true, inbox: !hasSite };
}

// ───────── 미분류 자동 정리 ─────────

function dayOf_(info, file) {
  const d = info.taken ? new Date(info.taken) : (info.up ? new Date(info.up) : file.getDateCreated());
  return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
}

function evEnd_(e) { return e.end && e.end >= e.start ? e.end : e.start; }

function candidates_(data, day) {
  const leaders = (((data.config || {}).companies || {}).leaders) || [];
  const ours = new Set(leaders.filter(l => l.ours).map(l => l.color));
  const all = Object.values(data.events || {}).filter(e =>
    e && e.title && e.start && e.start <= day && day <= evEnd_(e) && !(e.off || []).includes(day));
  const mine = all.filter(e => ours.has(e.color));
  return mine.length ? mine : all;
}

function geocode_(addr) {
  const a = String(addr || '').replace(/\d+\s*[\/동호-]\s*\d+.*$/, '').trim();
  if (!a) return null;
  const cache = CacheService.getScriptCache(), k = 'geo:' + a;
  const hit = cache.get(k);
  if (hit) return hit === 'x' ? null : JSON.parse(hit);
  let p = null;
  try {
    const r = Maps.newGeocoder().setRegion('kr').setLanguage('ko').geocode(a);
    if (r.status === 'OK' && r.results.length) p = r.results[0].geometry.location;
  } catch (e) {}
  cache.put(k, p ? JSON.stringify(p) : 'x', 21600);
  return p;
}

function km_(a, b) {
  const R = 6371, r = x => x * Math.PI / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function pick_(cands, info) {
  if (cands.length === 1) return cands[0];
  if (!cands.length || !isFinite(info.lat)) return null;
  const me = {lat: info.lat, lng: info.lng};
  const scored = cands.map(e => { const p = geocode_(e.addr); return p ? {e, d: km_(me, p)} : null; })
    .filter(Boolean).sort((a, b) => a.d - b.d);
  if (!scored.length || scored[0].d > 1.5) return null;
  if (scored[1] && scored[1].d - scored[0].d < 0.3) return null; // 둘 다 가까우면 애매
  return scored[0].e;
}

function sortInbox() {
  const root = getRoot_();
  const inbox = child_(root, INBOX_NAME);
  const files = [];
  const it = inbox.getFiles();
  while (it.hasNext()) files.push(it.next());
  if (!files.length) return 'empty';
  const data = JSON.parse(UrlFetchApp.fetch(DATA_URL + '?t=' + Date.now(), {muteHttpExceptions: false}).getContentText());
  const moved = {}, left = [];
  for (const f of files) {
    let info = {};
    try { info = JSON.parse(f.getDescription() || '{}'); } catch (e) {}
    const day = dayOf_(info, f);
    const e = pick_(candidates_(data, day), info);
    if (!e) { left.push(day + '  ' + f.getName()); continue; }
    f.moveTo(child_(child_(root, clean_(e.title)), day));
    const k = clean_(e.title) + ' (' + day + ')';
    moved[k] = (moved[k] || 0) + 1;
  }
  if (left.length) {
    const body = [
      '미분류에 남은 사진 ' + left.length + '장 — 어느 현장인지 못 정했어요.',
      '드라이브 「904 현장사진 › 미분류」에서 직접 옮기시거나, Claude에게 "미분류 사진 정리해줘"라고 해주세요.',
      '',
      left.join('\n'),
      '',
      Object.keys(moved).length ? '자동으로 옮긴 사진:\n' + Object.entries(moved).map(([k, n]) => '· ' + k + ' ' + n + '장').join('\n') : '',
      '',
      inbox.getUrl()
    ].join('\n');
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), '[904] 미분류 현장사진 ' + left.length + '장', body);
  }
  if (Object.keys(moved).length) bump_();
  return JSON.stringify({moved, left: left.length});
}

// 한 번 실행: 매일 밤 10시쯤 sortInbox 자동 실행 + 권한 승인
function setupNightly() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'sortInbox').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sortInbox').timeBased().atHour(22).nearMinute(10).everyDays(1).inTimezone(TZ).create();
  getRoot_(); child_(getRoot_(), INBOX_NAME);
  Logger.log('ok: ' + sortInbox());
}

// 처음 한 번 실행해서 권한 승인 + 루트 폴더 생성
function setup() {
  Logger.log(getRoot_().getUrl());
}

// ───────── 현장 사진 보기 (팀원용, 드라이브 공유 없이) ─────────

function siteFolder_(site) {
  const it = getRoot_().getFoldersByName(clean_(site));
  return it.hasNext() ? it.next() : null;
}

// 현장 목록 (최근에 사진 올라온 현장부터) — 미분류는 개수만
function listSites() { return cached_('ls', listSites_); }
function listSites_() {
  const root = getRoot_(), out = [];
  let inbox = 0;
  const it = root.getFolders();
  while (it.hasNext()) {
    const f = it.next(), name = f.getName();
    if (name === INBOX_NAME) { const fi = f.getFiles(); while (fi.hasNext()) { fi.next(); inbox++; } continue; }
    let n = 0, last = '', cover = '', coverV = false;
    const di = f.getFolders();
    while (di.hasNext()) {
      const d = di.next(), day = d.getName(), fi = d.getFiles();
      let first = null, c = 0;
      while (fi.hasNext()) { const x = fi.next(); if (/^(image|video)\//.test(x.getMimeType())) { c++; if (!first || /^image/.test(x.getMimeType()) && !/^image/.test(first.getMimeType())) first = x; } }
      n += c;
      if (c && day > last) { last = day; cover = first.getId(); coverV = /^video/.test(first.getMimeType()); }
    }
    if (n) out.push({site: name, n, last, cover, coverV});
  }
  out.sort((a, b) => a.last < b.last ? 1 : a.last > b.last ? -1 : a.site.localeCompare(b.site, 'ko'));
  allow_(out.map(x => x.cover).filter(Boolean));
  return {sites: out, inbox};
}

// 날짜 폴더별 사진 목록 (최근 날짜부터)
function listPhotos(site) { return cached_('lp:' + clean_(site), () => listPhotos_(site)); }
function listPhotos_(site) {
  const f = siteFolder_(site);
  if (!f || clean_(site) === INBOX_NAME) return [];
  const days = [];
  const it = f.getFolders();
  while (it.hasNext()) {
    const d = it.next(), files = [];
    const fi = d.getFiles();
    while (fi.hasNext()) {
      const x = fi.next();
      const mt = x.getMimeType();
      if (/^(image|video)\//.test(mt)) files.push({id: x.getId(), name: x.getName(), v: /^video\//.test(mt), t: x.getDateCreated().getTime()});
    }
    files.sort((a, b) => a.name < b.name ? -1 : 1);
    if (files.length) days.push({day: d.getName(), files});
  }
  days.sort((a, b) => a.day < b.day ? 1 : -1);
  allow_([].concat.apply([], days.map(d => d.files.map(x => x.id))));
  return days;
}

// 904 현장사진 폴더 안(현장/날짜)의 사진만 꺼내줌
function inSite_(f) {
  const root = getRoot_().getId();
  const p1 = f.getParents();
  while (p1.hasNext()) {
    const day = p1.next(), p2 = day.getParents();
    while (p2.hasNext()) {
      const site = p2.next(), p3 = site.getParents();
      while (p3.hasNext()) if (p3.next().getId() === root && site.getName() !== INBOX_NAME) return true;
    }
  }
  return false;
}
function checked_(id) {
  const f = DriveApp.getFileById(id);
  if (!C_().get('ok:' + id) && !inSite_(f)) throw new Error('볼 수 없는 사진이에요');
  return f;
}
function getPhoto(id, small) {
  const f = checked_(id);
  const isV = /^video\//.test(f.getMimeType());
  if (isV && !small && f.getSize() > 20 * 1024 * 1024) return {big: true};
  let b = null;
  if (small) { try { b = f.getThumbnail(); } catch (e) {} }
  if (!b && isV && small) return {none: true};
  if (!b) b = f.getBlob();
  return {type: b.getContentType() || 'image/jpeg', b64: Utilities.base64Encode(b.getBytes())};
}

// ───────── 동영상 (큰 파일) — 드라이브에 조각으로 이어 올림 ─────────
const UP_BASE = 'https://www.googleapis.com/upload/drive/v3/files';

function folderFor_(site, date) {
  const hasSite = String(site || '').trim() !== '';
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const root = getRoot_();
    return hasSite ? child_(child_(root, clean_(site)), isDay_(date) ? date : today_()) : child_(root, INBOX_NAME);
  } finally {
    lock.releaseLock();
  }
}

// 올리기 시작: 드라이브 이어올리기 주소를 만들어 돌려줌
function startVideo(site, date, name, mime, size, meta) {
  if (!/^video\//.test(mime || '')) throw new Error('동영상 파일만 올릴 수 있어요');
  size = Number(size);
  if (!(size > 0) || size > 2 * 1024 * 1024 * 1024) throw new Error('동영상이 너무 커요 (2GB까지)');
  meta = meta || {};
  const hasSite = String(site || '').trim() !== '';
  const folder = folderFor_(site, date);
  const taken = meta.taken ? new Date(meta.taken) : null;
  const when = taken && !isNaN(taken) ? taken : new Date();
  const stamp = Utilities.formatDate(when, TZ, hasSite ? 'HHmmss' : 'yyyy-MM-dd_HHmmss');
  const info = {taken: taken && !isNaN(taken) ? taken.toISOString() : '', up: new Date().toISOString()};
  if (isFinite(meta.lat) && isFinite(meta.lng)) { info.lat = +meta.lat; info.lng = +meta.lng; }
  const res = UrlFetchApp.fetch(UP_BASE + '?uploadType=resumable&fields=id', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size)},
    payload: JSON.stringify({name: stamp + '_' + clean_(name), parents: [folder.getId()], description: JSON.stringify(info), mimeType: mime}),
    muteHttpExceptions: true
  });
  const loc = res.getHeaders()['Location'] || res.getHeaders()['location'];
  if (res.getResponseCode() !== 200 || !loc) throw new Error('올리기를 시작하지 못했어요');
  return loc;
}

// 조각 하나 올리기 (start 바이트부터). 끝나면 done:true
function putVideo(url, b64, start, total) {
  if (String(url).indexOf(UP_BASE + '?') !== 0) throw new Error('잘못된 주소');
  const bytes = Utilities.base64Decode(b64);
  const end = start + bytes.length - 1;
  const res = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/octet-stream',
    headers: {'Content-Range': 'bytes ' + start + '-' + end + '/' + total},
    payload: bytes,
    muteHttpExceptions: true
  });
  const c = res.getResponseCode();
  if (c === 200 || c === 201) { bump_(); return {done: true}; }
  if (c === 308) { const r = res.getHeaders()['Range'] || res.getHeaders()['range'] || ''; const m = /-(\d+)$/.exec(r); return {done: false, next: m ? +m[1] + 1 : end + 1}; }
  throw new Error('조각 올리기 실패 (' + c + ')');
}

// ───────── 빠르게 보기: 목록·작은 사진 기억 (최대 6시간) ─────────
function C_() { return CacheService.getScriptCache(); }
function ver_() { return PropertiesService.getScriptProperties().getProperty('PV') || '1'; }
function bump_() {
  try { const p = PropertiesService.getScriptProperties(); p.setProperty('PV', String((+p.getProperty('PV') || 1) + 1)); } catch (e) {}
}
function cached_(key, fn) {
  const k = key + '@' + ver_(), c = C_();
  const hit = c.get(k);
  if (hit) return JSON.parse(hit);
  const v = fn(), s = JSON.stringify(v);
  if (s.length < 95000) c.put(k, s, 1800);
  return v;
}
function inPick_(f) {
  if (inSite_(f)) return true;
  const root = getRoot_().getId(), ps = f.getParents();
  while (ps.hasNext()) { const a = ps.next(); if (a.getName() !== ATTACH_NAME) continue; const pp = a.getParents(); while (pp.hasNext()) if (pp.next().getId() === root) return true; }
  return false;
}
function allow_(ids) {
  if (!ids.length) return;
  const m = {}; ids.forEach(i => m['ok:' + i] = '1');
  try { C_().putAll(m, 21600); } catch (e) {}
}
function cachedThumbs_(ids) {
  const out = {};
  if (!ids.length) return out;
  const hit = C_().getAll(ids.map(i => 't2:' + i));
  ids.forEach(i => { const h = hit['t2:' + i]; if (h) out[i] = JSON.parse(h); });
  return out;
}

// 작은 사진 여러 장을 한 번에 (기억해둔 건 바로, 없는 것만 드라이브에서)
function getThumbs(ids) { return thumbs_(ids, false); }
function thumbs_(ids, keep) {
  ids = (ids || []).slice(0, 15).map(String);
  const c = C_(), out = cachedThumbs_(ids), put = {}, need = [];
  for (const id of ids) {
    if (out[id]) { if (keep) put['t2:' + id] = JSON.stringify(out[id]); continue; }
    need.push(id);
  }
  if (need.length) {
    // 이 앱 폴더 안 사진만 (목록에서 확인한 건 기억해둠)
    const okm = c.getAll(need.map(i => 'ok:' + i));
    const allowed = need.filter(id => { if (okm['ok:' + id]) return true; try { return inSite_(DriveApp.getFileById(id)); } catch (e) { return false; } });
    const h = {Authorization: 'Bearer ' + ScriptApp.getOAuthToken()};
    // 드라이브에 작은 미리보기(긴 변 360px) 주소를 한꺼번에 물어보고, 한꺼번에 받음
    const metas = UrlFetchApp.fetchAll(allowed.map(id => ({url: 'https://www.googleapis.com/drive/v3/files/' + id + '?fields=thumbnailLink', headers: h, muteHttpExceptions: true})));
    const links = [];
    metas.forEach((r, i) => { try { const l = JSON.parse(r.getContentText()).thumbnailLink; if (l) links.push({id: allowed[i], url: l.replace(/=s\d+$/, '') + '=s360'}); } catch (e) {} });
    const imgs = links.length ? UrlFetchApp.fetchAll(links.map(x => ({url: x.url, headers: h, muteHttpExceptions: true}))) : [];
    imgs.forEach((r, i) => {
      if (r.getResponseCode() !== 200) return;
      const b = r.getBlob(), v = {type: b.getContentType() || 'image/jpeg', b64: Utilities.base64Encode(b.getBytes())}, s = JSON.stringify(v);
      out[links[i].id] = v;
      if (s.length < 95000) put['t2:' + links[i].id] = s;
    });
  }
  if (Object.keys(put).length) { try { c.putAll(put, 21600); } catch (e) {} }
  ids.forEach(id => { if (!(id in out)) out[id] = null; });
  return out;
}

// 4시간마다: 최근 현장 목록·작은 사진을 미리 불러둠 (볼 때 바로 뜨게)
function warmCache() {
  const st = Date.now();
  const r = listSites();
  const covers = r.sites.map(x => x.cover).filter(Boolean);
  for (let i = 0; i < covers.length; i += 15) thumbs_(covers.slice(i, i + 15), true);
  for (const x of r.sites.slice(0, 15)) {
    if (Date.now() - st > 4 * 60 * 1000) break;
    const ids = [].concat.apply([], listPhotos(x.site).map(d => d.files.map(f => f.id)));
    for (let i = 0; i < ids.length && Date.now() - st < 4 * 60 * 1000; i += 15) thumbs_(ids.slice(i, i + 15), true);
  }
}
function setupWarm() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'warmCache').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('warmCache').timeBased().everyHours(4).create();
  const t0 = Date.now(); warmCache(); Logger.log('warm ok ' + (Date.now() - t0) + 'ms');
}


// ───────── 고객 공유 (904bath.github.io/904-schedule/c.html?k=코드) ─────────
// 캘린더 일정 창 [👪 고객 공유] 버튼이 일정 id로 코드를 만듦 — 코드 = HMAC(CKEY, 일정 id) 앞 12자
// 고객은 그 현장 하나만: 공정 일정·완성도·현장사진. 주소·비번·금액·업체명은 안 내려보냄
// CKEY: 캘린더 custshare.js 의 값과 같아야 함 — 공개 저장소에는 비워 두고, 앱스 스크립트 배포본에만 실제 값을 넣음
const CKEY_SET = '';
function ckey_() { return PropertiesService.getScriptProperties().getProperty('CKEY') || CKEY_SET; }
function ccode_(ev) {
  const sig = Utilities.computeHmacSha256Signature(String(ev), ckey_());
  return Utilities.base64EncodeWebSafe(sig).replace(/[=_-]/g, '').slice(0, 12);
}
function jsonp_(cb, obj) {
  const s = JSON.stringify(obj).replace(/</g, '\\x3c').replace(new RegExp('[' + String.fromCharCode(8232, 8233) + ']', 'g'), ''); // JSONP 안전하게
  if (!/^[A-Za-z_$][\w$]{0,40}$/.test(cb || '')) return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.JSON);
  return ContentService.createTextOutput(cb + '(' + s + ')').setMimeType(ContentService.MimeType.JAVASCRIPT);
}
function customerApi_(p) {
  try {
    const k = String(p.k || '');
    if (!/^[A-Za-z0-9]{12}$/.test(k) || !ckey_()) throw new Error('링크가 맞지 않아요');
    if (p.view === 'cj') return jsonp_(p.cb, {ok: true, data: cView_(k, p.fresh === '1')});
    const ids = cIds_(k);
    if (p.view === 'ct') {
      const want = String(p.ids || '').split('.').filter(id => ids.has(id)).slice(0, 12);
      return jsonp_(p.cb, {ok: true, data: want.length ? thumbs_(want, false) : {}});
    }
    const id = String(p.id || '');
    if (!ids.has(id)) throw new Error('볼 수 없는 사진이에요');
    return jsonp_(p.cb, {ok: true, data: getPhoto(id, false)});
  } catch (err) {
    return jsonp_(p.cb, {ok: false, msg: String(err && err.message || err)});
  }
}
function cIds_(k) {
  const hit = C_().get('cid:' + k);
  if (hit) return new Set(JSON.parse(hit));
  const v = cView_(k, false);
  return new Set([].concat.apply([], v.photos.map(d => d.files.map(f => f.id))));
}
const CU_LABEL = {prot: '보양 (바닥·가구 보호)', demo: '철거', waste: '폐기물 처리', plumb: '설비 (배관)', elec: '전기', wp1: '방수 · 액체방수', wp2: '방수 · 도막 1차',
  wp3: '방수 · 도막 2차', tile: '타일 시공', meji: '줄눈 (메지)', sani: '도기 설치 (변기·세면대)', dome: '돔천장', sil: '실리콘 마감', etc: '콘센트·악세사리 마감'};
const CU_ORDER = ['prot', 'demo', 'waste', 'plumb', 'elec', 'wp1', 'wp2', 'wp3', 'tile', 'meji', 'dome', 'sani', 'sil', 'etc'];
const CK_LABEL = {prot: '보양', demo: '철거', waste: '폐기물 처리', plumb: '설비', elec: '전기', wp: '방수', tile: '타일 시공', sani: '도기 설치', dome: '돔천장', sil: '실리콘 마감', etc: '콘센트·악세사리 마감'};
function cDays_(a, b) {
  const out = [], d = new Date(a + 'T00:00:00Z'), end = new Date(b + 'T00:00:00Z');
  for (let i = 0; d <= end && i < 120; i++) { out.push(Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd')); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}
// 일정 하나의 날짜별 공정 [{d, work, marked}]
function cEvDays_(e) {
  const end = e.end && e.end >= e.start ? e.end : e.start, off = new Set(e.off || []);
  const plan = e.plan || {}, doneDays = e.doneDays || {}, kera = /케라폭시/.test(e.title || '');
  const lab = u => kera && u === 'tile' ? '케라폭시 줄눈' : CU_LABEL[u];
  const days = Object.keys(plan).filter(d => d >= e.start && d <= end && !off.has(d) && (plan[d] || []).length).map(d => {
    const us = (plan[d] || []).filter(u => CU_LABEL[u]).sort((a, b) => CU_ORDER.indexOf(a) - CU_ORDER.indexOf(b));
    const dd = doneDays[d] || [], br = e.wpBrand ? '(' + String(e.wpBrand).slice(0, 20) + ')' : '';
    let work = us.map(u => /^wp[23]$/.test(u) && br ? lab(u).replace('도막', '도막' + br) : lab(u));
    if (us.indexOf('wp2') >= 0 && us.indexOf('wp3') >= 0) { // 도막 1·2차를 같은 날 했으면 한 줄로
      work = work.filter((w, i) => us[i] !== 'wp3').map((w, i) => w === lab('wp2').replace('도막', '도막' + br) ? '방수 · 도막' + br + ' 1·2차' : w);
    }
    return {d: d, work: work, marked: !!e.allDone || (us.length > 0 && us.every(u => dd.indexOf(u) >= 0))};
  }).filter(x => x.work.length);
  // 날짜별 공정을 안 짠 날이라도 팀이 들어간 날(crew)은 공정 이름으로 · 둘 다 없으면 기간 전체
  const ks = (e.kinds || []).map(x => kera && x === 'tile' ? '케라폭시 줄눈' : CK_LABEL[x]).filter(Boolean), gen = ks.length ? ks : ['시공'];
  const have = new Set(days.map(x => x.d)), crew = e.crew || {};
  Object.keys(crew).filter(d => d >= e.start && d <= end && !off.has(d) && !have.has(d) && (crew[d] || []).length)
    .forEach(d => days.push({d: d, work: gen, marked: !!e.allDone}));
  if (!days.length) cDays_(e.start, end).filter(d => !off.has(d)).forEach(d => days.push({d: d, work: gen, marked: !!e.allDone}));
  return days;
}
function cView_(k, fresh) {
  const ck = 'cv:' + k;
  if (!fresh) { const hit = C_().get(ck); if (hit) return JSON.parse(hit); }
  const data = JSON.parse(UrlFetchApp.fetch(DATA_URL + '?t=' + Date.now()).getContentText()), E = data.events || {};
  let ev = C_().get('cev:' + k);
  if (!ev || !E[ev]) ev = Object.keys(E).find(id => ccode_(id) === k) || '';
  const e = ev && E[ev];
  if (!e) throw new Error('현장 정보를 찾지 못했어요. 링크를 방금 받으셨다면 몇 분 뒤 다시 열어 주세요');
  C_().put('cev:' + k, ev, 21600);
  // 같은 현장의 다른 일정 (캘린더 고객 공유 창에서 묶은 것: 케라폭시·도기 날 따로 잡은 일정 등)
  const evs = [ev].concat((Array.isArray(e.custWith) ? e.custWith : []).filter(id => id !== ev && E[id])).slice(0, 8);
  const today = today_(), byDay = {};
  evs.forEach(id => cEvDays_(E[id]).forEach(x => {
    const o = byDay[x.d] || (byDay[x.d] = {d: x.d, work: [], marked: true});
    x.work.forEach(w => { if (o.work.indexOf(w) < 0) o.work.push(w); });
    o.marked = o.marked && x.marked;
  }));
  const days = Object.keys(byDay).sort().map(d => byDay[d]);
  // 날짜별 작업 이름 바꾸기 (고객 요청 수정 작업 등): 일정의 custDayWork = {날짜: [작업, ...]}
  const dw = e.custDayWork && typeof e.custDayWork === 'object' ? e.custDayWork : {};
  days.forEach(x => { if (Array.isArray(dw[x.d]) && dw[x.d].length) x.work = dw[x.d].map(w => String(w).slice(0, 80)).slice(0, 6); });
  let done = 0;
  days.forEach(x => {
    x.st = x.marked || x.d < today ? 'done' : x.d === today ? 'today' : 'next';
    done += x.st === 'done' ? 1 : x.st === 'today' ? 0.5 : 0;
    delete x.marked;
  });
  const finished = days.length > 0 && days.every(x => x.st === 'done');
  // 사진 날짜·시간대 옮기기 / 숨기기: 일정의 custPhotoDay = {파일id: "YYYY-MM-DD" | "YYYY-MM-DD/아침|점심|저녁" | "hide"}
  const ov = {}; evs.forEach(id => { const m = E[id].custPhotoDay; if (m && typeof m === 'object') Object.keys(m).forEach(k => { ov[k] = String(m[k]); }); });
  const photoDays = {};
  evs.forEach(id => cPhotos_(id, E[id]).forEach(d => d.files.forEach(f => {
    let day = d.day; const o = ov[f.id];
    if (o === 'hide') return;
    if (o) { const mm = /^(\d{4}-\d\d-\d\d)(?:\/(아침|점심|저녁))?$/.exec(o); if (mm) { day = mm[1]; if (mm[2]) f.s = mm[2]; } }
    (photoDays[day] = photoDays[day] || []).push(f);
  })));
  // 아침에 올린 사진(11시 전)은 일 시작 전 모습 = 전날 저녁 결과 → 같은 공정이 이어지는 날이면 전날 저녁으로 (첫날 아침은 그대로)
  days.forEach((x, i) => {
    const p = days[i - 1], list = photoDays[x.d]; if (!p || !list) return;
    if (!x.work.some(w => p.work.indexOf(w) >= 0)) return;
    const keep = [];
    list.forEach(f => { if (!f.s && f.t && f.t < '11:00') { f.s = '저녁'; (photoDays[p.d] = photoDays[p.d] || []).push(f); } else keep.push(f); });
    if (keep.length) photoDays[x.d] = keep; else delete photoDays[x.d];
  });
  Object.keys(photoDays).forEach(d => photoDays[d].sort((a, b) => (a.t || '') < (b.t || '') ? -1 : (a.t || '') > (b.t || '') ? 1 : 0));
  const rooms = [];
  evs.forEach(id => (E[id].rooms || []).forEach(r => { if (typeof r === 'string' && rooms.indexOf(r) < 0) rooms.push(r); }));
  const v = {
    name: String(e.custName || '').trim() || '고객님 댁', rooms: rooms.slice(0, 10),
    start: days.length ? days[0].d : e.start, end: days.length ? days[days.length - 1].d : (e.end || e.start), today: today,
    pct: finished ? 100 : days.length ? Math.min(99, Math.round(done / days.length * 100)) : 0, finished: finished,
    days: days, photos: Object.keys(photoDays).sort().reverse().map(d => ({day: d, files: photoDays[d]})), at: data.at || '',
    // 사용한 자재: 일정의 custMaterials = [{n: 이름, q: 수량}]
    materials: [].concat.apply([], evs.map(id => Array.isArray(E[id].custMaterials) ? E[id].custMaterials : [])).slice(0, 40)
      .map(m => ({n: String((m && m.n) || '').slice(0, 60), q: String((m && m.q) || '').slice(0, 30)})).filter(m => m.n)
  };
  const ids = [].concat.apply([], v.photos.map(d => d.files.map(f => f.id)));
  try { C_().put('cid:' + k, JSON.stringify(ids), 21600); } catch (err) {}
  try { const s = JSON.stringify(v); if (s.length < 95000) C_().put(ck, s, 300); } catch (err) {}
  return v;
}
// 일정 폴더: 설명에 {"ev": 일정id} (캘린더가 적어 둠) → 없으면 이름 "MM.DD 현장이름" → 옛날 이름 "현장이름"
function cFolder_(ev, e) {
  const root = getRoot_(), m = /^(\d{4})-(\d\d)-(\d\d)/.exec(e.start || ''), t = clean_(e.title);
  const names = [m ? clean_(m[2] + '.' + m[3] + ' ' + String(e.title || '').trim()) : '', t].filter(Boolean);
  const it = root.getFolders(), byName = [];
  while (it.hasNext()) {
    const f = it.next();
    let d = {}; try { d = JSON.parse(f.getDescription() || '{}') || {}; } catch (err) {}
    if (d.ev === ev) return f;
    const i = names.indexOf(f.getName());
    if (i >= 0 && !d.ev && !byName[i]) byName[i] = f; // 다른 일정 것으로 적힌 폴더는 안 씀
  }
  return byName[0] || byName[1] || null;
}
// 사진 찍은 시각 HH:mm (한국 시간) — 설명의 taken → 파일 이름의 시각
function cTime_(x) {
  try { const d = JSON.parse(x.getDescription() || '{}'); if (d.taken) { const t = new Date(d.taken); if (!isNaN(t)) return Utilities.formatDate(t, TZ, 'HH:mm'); } } catch (err) {}
  const n = x.getName(), m = /^(\d\d)(\d\d)\d\d_/.exec(n) || /\d{8}_(\d\d)(\d\d)\d\d/.exec(n);
  return m && +m[1] < 24 ? m[1] + ':' + m[2] : '';
}
function cPhotos_(ev, e) {
  const f = cFolder_(ev, e); if (!f) return [];
  const days = [], it = f.getFolders();
  while (it.hasNext()) {
    const d = it.next(), files = [], fi = d.getFiles();
    while (fi.hasNext()) {
      const x = fi.next(), mt = x.getMimeType();
      if (!/^(image|video)\//.test(mt)) continue;
      if (/^video\//.test(mt) && x.getSize() > 20 * 1024 * 1024) continue; // 큰 동영상은 고객 화면에선 뺌
      files.push({id: x.getId(), v: /^video\//.test(mt), n: x.getName(), t: cTime_(x)});
    }
    files.sort((a, b) => (a.t || a.n) < (b.t || b.n) ? -1 : 1);
    if (files.length) days.push({day: d.getName(), files: files.map(x => ({id: x.id, v: x.v, t: x.t}))});
  }
  days.sort((a, b) => a.day < b.day ? 1 : -1);
  return days;
}
