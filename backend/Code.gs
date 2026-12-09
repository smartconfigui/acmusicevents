/**
 * AC Music Events — Ticketing backend (Google Apps Script)
 *
 * Kurulum: backend/README.md
 * Sheet yapısı: Events, Tiers, Orders (setup() otomatik kurar)
 *
 * Uçlar (web app deploy sonrası):
 *   GET  ?action=events                     -> aktif etkinlikler + kademe kontenjanları (JSON)
 *   GET  ?action=avail                      -> yalnızca canlı kalan adetler + katalog rev'i (hafif)
 *   POST {action:'order', ...}              -> sipariş kaydı (pending) + referans kodu
 *   GET  ?action=status&code=X&email=Y      -> "biletim nerede?" sorgusu
 *   GET  ?action=scan&code=X&sig=Y          -> bilet QR doğrulama sayfası (işaretlemez)
 *   GET  ?action=door&key=DOOR_KEY          -> kapı listesi (isim ara + check-in)
 *   GET  ?action=checkin&key=K&order=N      -> siparişi checked_in yap
 *
 * Onay akışı: Orders sayfasında status hücresini "confirmed" yapınca
 * QR'lı bilet maili otomatik gider (kurulumda eklenen onEdit tetikleyicisi).
 * 24 saatten eski pending siparişler saatlik tetikleyiciyle "expired" olur.
 */

var TZ = 'America/Los_Angeles';
var PENDING_TTL_HOURS = 24;      // bu süreden eski pending'ler toplu "expired" yapılır (bkz. expirePending)
var PENDING_HOLD_MINUTES = 20;   // pending bir sipariş kontenjanı en fazla bu kadar dakika tutar (bkz. tierLeftMap_)
var CHECKIN_URL = 'https://acmusicevents.com/checkin/'; // bilet QR'ının açtığı sayfa
var DOOR_PASS = '1453'; // kapı/check-in sayfası şifresi (statik)
var OVERSELL_MAX = 3;   // tek sipariş, kademe kalanının en fazla bu kadar üzerine çıkabilir
var GA_MEASUREMENT_ID = 'G-PQSVBDHQ06'; // gizli değil, GA4'ün ölçüm kimliği

var EVENTS_HEADERS = ['event_id', 'title', 'date_time', 'venue', 'capacity', 'status', 'poster_url', 'ticket_url', 'description'];
var TIERS_HEADERS  = ['event_id', 'tier_id', 'tier_name', 'price', 'cap', 'sold', 'sold_elsewhere', 'square_link'];
var ORDERS_HEADERS = ['order_id', 'created_at', 'event_id', 'tier_id', 'tier_name', 'name', 'email',
                      'qty', 'amount_due', 'ref_code', 'status', 'confirmed_at', 'checked_in_at', 'notes',
                      'checked_in_count', 'ga_client_id', 'payment_type'];
var ORDER_STATUSES = ['pending', 'confirmed', 'checked_in', 'expired', 'cancelled'];
var PAYMENT_TYPES = ['venmo', 'card', 'apple_pay', 'google_pay', 'manual', ''];

/* ============================== KURULUM ============================== */

/** Bir kez elle çalıştır: sayfaları kurar, YAZZ etkinliğini tohumlar,
 *  gizli anahtarları üretir, tetikleyicileri ekler. Tekrar çalıştırmak güvenlidir. */
function setup() {
  var ss = SpreadsheetApp.getActive();

  var events = ensureSheet_(ss, 'Events', EVENTS_HEADERS);
  var tiers  = ensureSheet_(ss, 'Tiers', TIERS_HEADERS);
  var orders = ensureSheet_(ss, 'Orders', ORDERS_HEADERS);

  // date_time kolonunu düz metin yap (Sheets'in tarihe çevirmesini engelle)
  events.getRange('C:C').setNumberFormat('@');
  // created_at için aynısı — Sheets bunu gerçek bir tarihe çevirirse
  // expirePending() tarih ayrıştırmasında Invalid Date'e düşüyordu (bkz.
  // parseCreatedAt_), eski pending'ler sonsuza kadar temizlenmeden kalıyordu.
  orders.getRange('B:B').setNumberFormat('@');

  // Orders.status için açılır menü
  var rule = SpreadsheetApp.newDataValidation().requireValueInList(ORDER_STATUSES, true).build();
  orders.getRange(2, 11, orders.getMaxRows() - 1, 1).setDataValidation(rule);

  // Kısmi check-in kolonu (mevcut sayfalara sonradan eklenir)
  if (String(orders.getRange(1, 15).getValue()) !== 'checked_in_count') {
    orders.getRange(1, 15).setValue('checked_in_count').setFontWeight('bold');
  }

  // GA4 client_id kolonu (mevcut sayfalara sonradan eklenir): siparişi
  // oluşturan ziyaretçiye bağlı kimlik — sipariş gerçekten confirmed
  // olduğunda GA4'e "purchase" atarken kullanılır (bkz. sendGaPurchase_).
  if (String(orders.getRange(1, 16).getValue()) !== 'ga_client_id') {
    orders.getRange(1, 16).setValue('ga_client_id').setFontWeight('bold');
  }

  // Ödeme türü kolonu (mevcut sayfalara sonradan eklenir): sipariş oluşurken
  // seçilen yöntemle (venmo/card/apple_pay/google_pay) doldurulur, ödeme
  // gerçekten onaylandığında (bkz. payWithCard_, scanVenmo) kesinleşen
  // yöntemle güncellenir. Elle onaylarda (Venmo'yu görüp K'yı confirmed
  // yapınca) olduğu gibi kalır — gerekirse elle düzeltilebilir.
  if (String(orders.getRange(1, 17).getValue()) !== 'payment_type') {
    orders.getRange(1, 17).setValue('payment_type').setFontWeight('bold');
  }
  var payRule = SpreadsheetApp.newDataValidation().requireValueInList(PAYMENT_TYPES, true).build();
  orders.getRange(2, 17, orders.getMaxRows() - 1, 1).setDataValidation(payRule);

  // description kolonu (opsiyonel, mevcut sayfalara sonradan eklenir)
  if (String(events.getRange(1, 9).getValue()) !== 'description') {
    events.getRange(1, 9).setValue('description').setFontWeight('bold');
  }

  // Statüye göre salt-okunur canlı görünümler: Orders TEK kaynak kalır
  // (tüm otomasyon oraya yazar), bu sekmeler yalnızca QUERY ile filtreler —
  // veri kopyalanmaz/taşınmaz, elle düzenlenemez, her zaman güncel.
  ensureQuerySheet_(ss, 'Pending',
    "=QUERY(Orders!A:Q, \"select * where K='pending' order by B asc\", 1)");
  ensureQuerySheet_(ss, 'Confirmed',
    "=QUERY(Orders!A:Q, \"select * where K='confirmed' order by B desc\", 1)");
  ensureQuerySheet_(ss, 'Archive',
    "=QUERY(Orders!A:Q, \"select * where K='cancelled' or K='expired' order by B desc\", 1)");

  // Orders'ta statüye göre satır rengi (ilk kurulumda bir kez uygulanır;
  // sonradan elle değiştirirsen tekrar setup() çalıştırmak üzerine yazmaz).
  if (orders.getConditionalFormatRules().length === 0) applyOrderColors_(orders);

  // YAZZ etkinliğini tohumla (Events boşsa)
  if (events.getLastRow() < 2) {
    events.appendRow(['sf-neck-sep19', 'YAZZ', '2026-09-19 20:00',
                      'Neck of the Woods · San Francisco', 100, 'active', '']);
    tiers.appendRow(['sf-neck-sep19', 'early', 'Early Bird',        30.33, 20, '', 20]);
    tiers.appendRow(['sf-neck-sep19', 'ga',    'General Admission', 35.99, 80, '', 0]);
    tiers.appendRow(['sf-neck-sep19', 'final', 'Final Presale',     47.32, '', '', 0]);
  }

  // Tiers'a canlı "sold" kolonu, cap ile sold_elsewhere arasına (mevcut
  // sayfalarda sold_elsewhere'den önce bir kolon açılıp kayması sağlanır):
  // bu kademeden GERÇEKTEN satılan bilet sayısı (confirmed+checked_in).
  // pending (henüz ödenmemiş/terk edilmiş denemeler) BİLEREK dahil değil —
  // "left" (kalan kontenjan) hesabı hâlâ pending'i sayıyor, stok fazla
  // satılmasın diye; ama "sold" bir satış/rapor rakamı, orada pending'in
  // yeri yok. sold_elsewhere (dışarıdan satılanlar) da buna dahil değil.
  if (String(tiers.getRange(1, 6).getValue()) === 'sold_elsewhere') {
    tiers.insertColumnBefore(6); // eski sayfa: sold_elsewhere F'den G'ye kayar
  }
  if (String(tiers.getRange(1, 6).getValue()) !== 'sold') {
    tiers.getRange(1, 6).setValue('sold').setFontWeight('bold');
  }
  // TEK bir ArrayFormula yerine HER satıra kendi bağımsız formülü yazılır:
  // bir tek ArrayFormula, altındaki satırlardan BİRİNDE bile eski/bozuk bir
  // değer varsa TÜMÜYLE spill etmeyi reddediyordu (sessizce — hata da
  // göstermiyor). Satır başına formül bundan bağışık; setup() her
  // çalıştığında yeniden yazılır (formül deterministik, zararsız) — yeni
  // kademe satırı ekleyince de setup()'ı tekrar çalıştırmak günceller.
  var tierLastRow = tiers.getLastRow();
  if (tierLastRow >= 2) {
    var soldFormulas = [];
    for (var ti = 2; ti <= tierLastRow; ti++) {
      soldFormulas.push(['=SUMIFS(Orders!H:H,Orders!C:C,A' + ti + ',Orders!D:D,B' + ti + ',Orders!K:K,"confirmed")' +
                          '+SUMIFS(Orders!H:H,Orders!C:C,A' + ti + ',Orders!D:D,B' + ti + ',Orders!K:K,"checked_in")']);
    }
    tiers.getRange(2, 6, soldFormulas.length, 1).setFormulas(soldFormulas);
  }

  // Gizli anahtar (bir kez üretilir; bilet QR imzası için)
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('HMAC_KEY')) props.setProperty('HMAC_KEY', Utilities.getUuid() + Utilities.getUuid());

  // Tetikleyiciler (mükerrer kurulumu önle)
  var have = {};
  ScriptApp.getProjectTriggers().forEach(function (t) { have[t.getHandlerFunction()] = true; });
  if (!have['onOrderEdit']) ScriptApp.newTrigger('onOrderEdit').forSpreadsheet(ss).onEdit().create();
  if (!have['expirePending']) ScriptApp.newTrigger('expirePending').timeBased().everyHours(1).create();
  if (!have['scanVenmo']) ScriptApp.newTrigger('scanVenmo').timeBased().everyMinutes(5).create();

  Logger.log('Kurulum tamam. Check-in sayfası: ' + CHECKIN_URL + ' (şifre: ' + DOOR_PASS + ')');
}

function ensureSheet_(ss, name, headers) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() < 1 || sh.getRange(1, 1).getValue() !== headers[0]) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Orders'ı statüye göre filtreleyen salt-okunur görünüm sekmesi. Sekme yoksa
 *  oluşturur; A1 boşsa formülü yazar — elle bir şey yazılmışsa üzerine yazmaz. */
function ensureQuerySheet_(ss, name, formula) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (String(sh.getRange('A1').getFormula() || sh.getRange('A1').getValue()) === '') {
    sh.getRange('A1').setFormula(formula);
  }
  return sh;
}

/** Orders'ta status kolonuna (K) göre satır rengi: pending sarı, confirmed
 *  yeşil, checked_in mavi, cancelled/expired gri. Yalnızca ilk kurulumda
 *  (henüz hiç kural yokken) uygulanır — sonradan elle değiştirilirse dokunmaz. */
function applyOrderColors_(orders) {
  var range = orders.getRange('A2:O2000');
  var rules = [
    ['pending', '#FFF3C4'], ['confirmed', '#C8F0D8'],
    ['checked_in', '#C9E4FF'], ['cancelled', '#E6E6E6'], ['expired', '#E6E6E6'],
  ].map(function (sc) {
    return SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=$K2="' + sc[0] + '"')
      .setBackground(sc[1])
      .setRanges([range])
      .build();
  });
  orders.setConditionalFormatRules(rules);
}

/* ============================== HTTP UÇLARI ============================== */

function doGet(e) {
  var p = (e && e.parameter) || {};
  var a = String(p.action || '').toLowerCase();
  try {
    if (a === 'events') {
      // 60 sn'lik cevap önbelleği: Sheet okumalarını atlayıp hızlı döner.
      var cache = CacheService.getScriptCache();
      var hit = cache.get('events_v1');
      if (hit) return ContentService.createTextOutput(hit).setMimeType(ContentService.MimeType.JSON);
      var payload = eventsPayload_();
      cache.put('events_v1', payload, 60);
      return ContentService.createTextOutput(payload).setMimeType(ContentService.MimeType.JSON);
    }
    if (a === 'avail') {
      // Hafif canlı uç: yalnızca kademe başına kalan adetler + katalog rev'i.
      // Site event listesini statik events.json'dan alır, adetleri buradan tazeler.
      var ac = CacheService.getScriptCache();
      var ahit = ac.get('avail_v1');
      if (ahit) return ContentService.createTextOutput(ahit).setMimeType(ContentService.MimeType.JSON);
      var ap = JSON.stringify({ ok: true, rev: catalogRev_(), card: cardReady_(), sq: sqPublic_(), avail: availMap_() });
      ac.put('avail_v1', ap, 10);
      return ContentService.createTextOutput(ap).setMimeType(ContentService.MimeType.JSON);
    }
    if (a === 'status')  return json_(getStatus_(p.code, p.email));
    // JSON uçları — checkin sayfası (acmusicevents.com/checkin/) bunları kullanır
    if (a === 'verify')  return json_(verify_(p.code, p.sig));
    if (a === 'mark')    return json_(mark_(p.key, p.code, p.sig, p.order));
    if (a === 'list') {
      // 15 sn'lik cevap önbelleği: kapıda birden fazla telefon aynı anda
      // "Refresh list" ya da giriş yaptığında tam Orders okumasını tekrarlamaz.
      // Bir check-in olduğunda mark_() bu önbelleği hemen düşürür, o yüzden
      // "bayat liste" riski yok — sadece art arda tekrar okumalar hızlanır.
      var lc = CacheService.getScriptCache();
      var lhit = lc.get('list_v1');
      if (lhit) return ContentService.createTextOutput(lhit).setMimeType(ContentService.MimeType.JSON);
      var lres = listOrders_(p.key);
      var lpayload = JSON.stringify(lres);
      if (lres.ok) lc.put('list_v1', lpayload, 15);
      return ContentService.createTextOutput(lpayload).setMimeType(ContentService.MimeType.JSON);
    }
    // Eski HTML görünümleri (yedek)
    if (a === 'scan')    return scanPage_(p.code, p.sig);
    if (a === 'door')    return doorPage_(p.key, p.q);
    if (a === 'checkin') return doorCheckin_(p.key, p.order);
    return json_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  try {
    if (String(body.action || '') === 'order') return json_(createOrder_(body));
    if (String(body.action || '') === 'pay')   return json_(payWithCard_(body));
    return json_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}

/** events + avail cevap önbelleklerini birlikte düşürür. */
function bustCache_() {
  var c = CacheService.getScriptCache();
  c.remove('events_v1');
  c.remove('avail_v1');
}

/* ============================== VERİ OKUMA ============================== */

function rows_(name) {
  var sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
}

function dateStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm');
  return String(v);
}

/** Kademe başına kalan = cap - sold_elsewhere - (confirmed+checked_in +
 *  PENDING_HOLD_MINUTES'ten yeni pending sipariş adetleri). Bir pending
 *  sipariş kontenjanı sonsuza kadar değil, sadece bu kısa pencere boyunca
 *  tutar — daha eskisi (henüz toplu "expired" yapılmamış olsa da) artık
 *  kontenjanı tutmaz, tekrar satışa açılır. Sheet'teki satır/statü ise
 *  olduğu gibi kalır, bunu değiştirmiyor — asıl toplu temizlik hâlâ
 *  PENDING_TTL_HOURS (24 saat) ile expirePending()'de oluyor.
 *  cap boş = limitsiz (left: null). */
function tierLeftMap_() {
  var used = {}; // "event|tier" -> adet
  var pendingCutoff = Date.now() - PENDING_HOLD_MINUTES * 60 * 1000;
  rows_('Orders').forEach(function (r) {
    var st = String(r[10]);
    var counts = st === 'confirmed' || st === 'checked_in';
    if (!counts && st === 'pending') {
      var t = parseCreatedAt_(r[1]);
      counts = t !== null && t >= pendingCutoff;
    }
    if (!counts) return;
    var k = r[2] + '|' + r[3];
    used[k] = (used[k] || 0) + Number(r[7] || 0);
  });
  var map = {};
  rows_('Tiers').forEach(function (r) {
    var k = r[0] + '|' + r[1];
    var cap = r[4];
    if (cap === '' || cap === null) { map[k] = null; return; } // limitsiz
    map[k] = Math.max(0, Number(cap) - Number(r[6] || 0) - (used[k] || 0)); // r[6] = sold_elsewhere
  });
  return map;
}

/** events cevabının tamamı (rev dahil) — hem API ucu hem events.json bunu kullanır. */
function eventsPayload_() {
  return JSON.stringify({ ok: true, rev: catalogRev_(), card: cardReady_(), sq: sqPublic_(), events: getEvents_() });
}

/** { event_id: { tier_id: left } } — avail ucunun gövdesi. */
function availMap_() {
  var leftMap = tierLeftMap_();
  var out = {};
  Object.keys(leftMap).forEach(function (k) {
    var i = k.indexOf('|');
    var ev = k.slice(0, i), tier = k.slice(i + 1);
    (out[ev] = out[ev] || {})[tier] = leftMap[k];
  });
  return out;
}

/** Katalog sürüm damgası: yalnızca liste yapısını etkileyen alanlardan hesaplanır
 *  (kalan adetler HARİÇ — yoksa her satışta rev değişirdi). Site, statik
 *  events.json'daki rev ile avail'deki rev'i karşılaştırıp uyuşmazsa tam listeyi çeker. */
function catalogRev_() {
  var evs = rows_('Events')
    .filter(function (r) { return String(r[5]) === 'active'; })
    .map(function (r) { return [String(r[0]), String(r[1]), dateStr_(r[2]), String(r[3]), String(r[6] || ''), String(r[7] || ''), String(r[8] || '')]; });
  var tiers = rows_('Tiers')
    .map(function (r) { return [String(r[0]), String(r[1]), String(r[2]), Number(r[3]), String(r[7] || '')]; }); // r[7] = square_link
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify([evs, tiers]));
  return raw.map(function (b) { return ('0' + (b & 0xFF).toString(16)).slice(-2); }).join('').slice(0, 10);
}

/* Events/Tiers düzenlenince events.js'i GitHub'a otomatik commit'leme.
   Site bu dosyayı <script src="events.js"> ile yükler: veri ilk kare basılmadan
   hazır olur, açılışta flicker olmaz. GITHUB_TOKEN Script Property'si yoksa
   sessizce atlanır — site yine doğru çalışır (rev uyuşmazlığında tam listeyi
   API'den çeker), sadece ilk boyama yavaş yoldan gelir. */
function schedulePublish_() {
  var cache = CacheService.getScriptCache();
  if (cache.get('pub_sched')) return; // 60 sn içinde zaten planlandı
  cache.put('pub_sched', '1', 90);
  ScriptApp.newTrigger('publishEvents').timeBased().after(60 * 1000).create();
}

/** Elle de çalıştırılabilir: events.js'i hemen GitHub'a yazar. */
function publishEvents() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'publishEvents' && t.getEventType() === ScriptApp.EventType.CLOCK) {
      try { ScriptApp.deleteTrigger(t); } catch (e) {}
    }
  });
  CacheService.getScriptCache().remove('pub_sched');
  pushEventsJson_();
}

function pushEventsJson_() {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) return;
  var url = 'https://api.github.com/repos/smartconfigui/acmusicevents/contents/events.js';
  var headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' };
  var body = 'window.__EVENTS=' + eventsPayload_() + ';';
  var sha = null;
  var res = UrlFetchApp.fetch(url + '?ref=main', { headers: headers, muteHttpExceptions: true });
  if (res.getResponseCode() === 200) {
    var cur = JSON.parse(res.getContentText());
    sha = cur.sha;
    var curText = Utilities.newBlob(Utilities.base64Decode(String(cur.content || '').replace(/\n/g, ''))).getDataAsString('UTF-8');
    if (curText === body) return; // içerik aynı: commit atma
  }
  var payload = { message: 'events.js guncelle (Sheet degisti)', content: Utilities.base64Encode(body, Utilities.Charset.UTF_8), branch: 'main' };
  if (sha) payload.sha = sha;
  UrlFetchApp.fetch(url, {
    method: 'put', headers: headers, contentType: 'application/json',
    payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
}

function getEvents_() {
  var leftMap = tierLeftMap_();
  var tiersByEvent = {};
  rows_('Tiers').forEach(function (r) {
    (tiersByEvent[r[0]] = tiersByEvent[r[0]] || []).push({
      id: String(r[1]), name: String(r[2]), price: Number(r[3]),
      left: leftMap[r[0] + '|' + r[1]],
      square: String(r[7] || '').trim(), // Square Payment Link (doluysa kartla ödeme butonu çıkar)
    });
  });
  return rows_('Events')
    .filter(function (r) { return String(r[5]) === 'active'; })
    .map(function (r) {
      return {
        event_id: String(r[0]), title: String(r[1]), date_time: dateStr_(r[2]),
        venue: String(r[3]), capacity: Number(r[4] || 0),
        status: 'active', poster_url: String(r[6] || ''),
        ticket_url: String(r[7] || ''), // doluysa satış dış sitede: buton oraya link olur
        description: String(r[8] || ''), // opsiyonel kısa açıklama (ana sayfa + bilet paneli)
        tiers: tiersByEvent[r[0]] || [],
      };
    });
}

/* ============================== SİPARİŞ ============================== */

function createOrder_(b) {
  var name = String(b.name || '').trim().slice(0, 80);
  var email = String(b.email || '').trim().slice(0, 120);
  var qty = Math.max(1, Math.min(8, parseInt(b.qty, 10) || 0));
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: 'invalid name/email' };

  var ev = rows_('Events').filter(function (r) {
    return String(r[0]) === String(b.event_id) && String(r[5]) === 'active';
  })[0];
  if (!ev) return { ok: false, error: 'event not found' };

  var tier = rows_('Tiers').filter(function (r) {
    return String(r[0]) === String(b.event_id) && String(r[1]) === String(b.tier);
  })[0];
  if (!tier) return { ok: false, error: 'tier not found' };

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var left = tierLeftMap_()[b.event_id + '|' + b.tier];
    // Kademe tamamen kapanmadıysa, kalanın OVERSELL_MAX üzerine kadar satışa izin ver.
    if (left !== null && (left <= 0 || qty > left + OVERSELL_MAX)) {
      return { ok: false, error: 'sold_out', left: left };
    }

    var orders = SpreadsheetApp.getActive().getSheetByName('Orders');
    var n = orders.getLastRow(); // başlık dahil -> ilk sipariş no 101
    var prefix = String(ev[1]).replace(/[^A-Za-z]/g, '').slice(0, 4).toUpperCase() || 'ACME';
    var ref = prefix + '-' + (100 + n);
    var amount = (qty * Number(tier[3])).toFixed(2);
    var now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
    var method = String(b.method || '').trim().toLowerCase();
    if (PAYMENT_TYPES.indexOf(method) === -1) method = '';

    orders.appendRow([n, now, String(b.event_id), String(tier[1]), String(tier[2]),
                      name, email, qty, amount, ref, 'pending', '', '', '', '',
                      String(b.ga_client_id || '').slice(0, 40), method]);
    bustCache_(); // kontenjan değişti, önbellekleri tazele
    // Gömülü kart formu kuruluysa (APP_ID var) hosted yedek linki üretme — her siparişten ~1 sn kazandırır.
    var cardUrl = sqPublic_().app ? '' :
      squarePayLink_(ref, String(ev[1]) + ' — ' + qty + '× ' + String(tier[2]),
                     Math.round(qty * Number(tier[3]) * 100));
    return { ok: true, ref_code: ref, amount_due: amount, pay_card_url: cardUrl };
  } finally {
    lock.releaseLock();
  }
}

/** Sitedeki gömülü kart formu için gerekli AÇIK kimlikler (gizli değildir). */
function sqPublic_() {
  var p = PropertiesService.getScriptProperties();
  return { app: p.getProperty('SQUARE_APP_ID') || '', loc: p.getProperty('SQUARE_LOCATION_ID') || '' };
}

/** Gömülü kart formundan gelen token ile ödemeyi çeker; başarılıysa siparişi
 *  otomatik confirmed yapar ve QR bilet mailini hemen gönderir. */
function payWithCard_(b) {
  var found = findOrder_(b.ref_code);
  if (!found) return { ok: false, error: 'Order not found' };
  var st = String(found.row[10]);
  if (st === 'confirmed' || st === 'checked_in') return { ok: true, already: true };
  if (st !== 'pending') return { ok: false, error: 'Order is ' + st };

  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('SQUARE_ACCESS_TOKEN');
  var loc = props.getProperty('SQUARE_LOCATION_ID');
  if (!token || !loc) return { ok: false, error: 'Card payments not configured' };

  var resp = UrlFetchApp.fetch('https://connect.squareup.com/v2/payments', {
    method: 'post', contentType: 'application/json',
    headers: { 'Authorization': 'Bearer ' + token, 'Square-Version': '2024-06-04' },
    payload: JSON.stringify({
      source_id: String(b.token || ''),
      idempotency_key: String(found.row[9]) + '-' + Date.now(),
      amount_money: { amount: Math.round(Number(found.row[8]) * 100), currency: 'USD' },
      location_id: loc,
      note: String(found.row[9]) + ' — ' + String(found.row[5]),
      buyer_email_address: String(found.row[6]),
    }),
    muteHttpExceptions: true,
  });
  var data = JSON.parse(resp.getContentText());
  if (data.payment && (data.payment.status === 'COMPLETED' || data.payment.status === 'APPROVED')) {
    var sh = SpreadsheetApp.getActive().getSheetByName('Orders');
    var now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
    var payMethod = String(b.pay_method || '').trim().toLowerCase();
    if (['card', 'apple_pay', 'google_pay'].indexOf(payMethod) === -1) payMethod = 'card';
    sh.getRange(found.sheetRow, 11).setValue('confirmed');
    sh.getRange(found.sheetRow, 12).setValue(now);
    sh.getRange(found.sheetRow, 17).setValue(payMethod); // gerçekten tahsil edilen yöntem (başlangıçtaki tahmini ezer)
    var rowData = sh.getRange(found.sheetRow, 1, 1, ORDERS_HEADERS.length).getValues()[0];
    try { sendTicket_(rowData); } catch (e) { Logger.log('bilet maili gönderilemedi: ' + e); }
    bustCache_();
    return { ok: true };
  }
  Logger.log('Square payment cevabı: ' + resp.getContentText());
  var err = (data.errors && data.errors[0] && (data.errors[0].detail || data.errors[0].code)) || 'Payment failed';
  return { ok: false, error: err };
}

/** Square kurulu mu? (Sitede "Pay with Card" butonunun görünmesini belirler.) */
function cardReady_() {
  var p = PropertiesService.getScriptProperties();
  return !!(p.getProperty('SQUARE_ACCESS_TOKEN') && p.getProperty('SQUARE_LOCATION_ID'));
}

/** Sipariş tutarı kadar tek kullanımlık Square ödeme linki üretir.
 *  Script Properties'te SQUARE_ACCESS_TOKEN ve SQUARE_LOCATION_ID yoksa '' döner
 *  (site o zaman kart butonu göstermez; Venmo akışı etkilenmez). */
function squarePayLink_(ref, desc, amountCents) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('SQUARE_ACCESS_TOKEN');
  var loc = props.getProperty('SQUARE_LOCATION_ID');
  if (!token || !loc || !(amountCents > 0)) return '';
  try {
    var resp = UrlFetchApp.fetch('https://connect.squareup.com/v2/online-checkout/payment-links', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'Authorization': 'Bearer ' + token, 'Square-Version': '2024-06-04' },
      payload: JSON.stringify({
        idempotency_key: ref + '-' + Date.now(),
        quick_pay: {
          name: desc + ' (' + ref + ')',
          price_money: { amount: amountCents, currency: 'USD' },
          location_id: loc,
        },
        payment_note: ref, // ödeme kaydına sipariş kodu düşer -> eşleştirme
        checkout_options: { redirect_url: 'https://acmusicevents.com/?paid=1' },
      }),
      muteHttpExceptions: true,
    });
    var data = JSON.parse(resp.getContentText());
    var url = (data.payment_link && data.payment_link.url) || '';
    if (!url) Logger.log('Square cevabı: ' + resp.getContentText());
    return url;
  } catch (e) {
    Logger.log('Square hatası: ' + e);
    return ''; // Square hata verirse kartsız devam, sipariş etkilenmez
  }
}

/** Editörden Run et: Square kurulumunu test eder.
 *  İlk çalıştırmada "dış servise bağlanma" izni ister — Allow de.
 *  Log'da bir square.link URL'i görüyorsan kurulum tamam demektir. */
function testSquare() {
  var url = squarePayLink_('TEST-' + Date.now(), 'Kurulum testi — 1× bilet', 100);
  Logger.log(url ? ('ÇALIŞIYOR ✓ ' + url) : 'BAŞARISIZ — yukarıdaki Square cevabına bak (token/location?)');
}

function getStatus_(code, email) {
  var r = findOrder_(code);
  if (!r || String(r.row[6]).toLowerCase() !== String(email || '').trim().toLowerCase()) {
    return { ok: false, error: 'not found' };
  }
  return { ok: true, status: String(r.row[10]), qty: Number(r.row[7]),
           tier_name: String(r.row[4]), event_id: String(r.row[2]) };
}

function findOrder_(refCode) {
  var all = rows_('Orders');
  for (var i = 0; i < all.length; i++) {
    if (String(all[i][9]) === String(refCode || '').trim().toUpperCase()) {
      return { row: all[i], sheetRow: i + 2 };
    }
  }
  return null;
}

/* ============================== ONAY & BİLET MAİLİ ============================== */

/** Kurulumun eklediği installable onEdit tetikleyicisi. */
function onOrderEdit(e) {
  // Sheet'teki HER düzenleme canlı veriyi etkileyebilir (Events/Tiers/Orders):
  // events önbelleğini hemen düşür ki API bir sonraki istekte taze veri versin.
  try { bustCache_(); } catch (err) {}
  if (!e || !e.range) return;
  var sh = e.range.getSheet();
  var sn = sh.getName();
  // Katalog değişti (yeni event, fiyat, link...): events.json'u GitHub'a
  // otomatik yayınla (60 sn toparlama süresiyle, art arda düzenlemeler tek commit olur).
  if (sn === 'Events' || sn === 'Tiers') { try { schedulePublish_(); } catch (err) {} }
  if (sn !== 'Orders' || e.range.getColumn() !== 11) return; // K = status
  var row = e.range.getRow();
  if (row < 2 || String(e.range.getValue()) !== 'confirmed') return;

  var data = sh.getRange(row, 1, 1, ORDERS_HEADERS.length).getValues()[0];
  if (data[11]) return; // confirmed_at doluysa mail zaten gitti
  sendTicket_(data);
  sh.getRange(row, 12).setValue(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'));
}

function hmac_(text) {
  var key = PropertiesService.getScriptProperties().getProperty('HMAC_KEY');
  var raw = Utilities.computeHmacSha256Signature(text, key);
  return raw.map(function (b) { return ('0' + (b & 0xFF).toString(16)).slice(-2); }).join('').slice(0, 16);
}

function sendTicket_(o) {
  var ev = rows_('Events').filter(function (r) { return String(r[0]) === String(o[2]); })[0] || [];
  var code = String(o[9]);
  var sig = hmac_(code);
  // QR kendi domain'imizi açar — Google hesap bağlamına girmez
  var scanUrl = CHECKIN_URL + '?c=' + encodeURIComponent(code + '.' + sig);
  var qrImg = 'https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=' + encodeURIComponent(scanUrl);

  var html =
    '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#1B2033">' +
    '<h2 style="margin:0 0 4px">🎟️ ' + esc_(String(ev[1] || '')) + '</h2>' +
    '<p style="margin:0 0 16px;color:#5B6377">' + esc_(dateStr_(ev[2])) + ' — ' + esc_(String(ev[3] || '')) + '</p>' +
    '<table style="border:1px solid #DDE1EE;border-collapse:collapse;width:100%">' +
    trow_('Name', o[5]) + trow_('Tickets', o[7] + ' × ' + o[4]) +
    trow_('Paid', '$' + o[8]) + trow_('Code', code) +
    '</table>' +
    '<p style="text-align:center;margin:20px 0"><img src="' + qrImg + '" width="280" height="280" alt="Ticket QR"></p>' +
    '<p style="color:#5B6377">Show this QR (or your name) at the door. See you there!</p>' +
    (Number(o[7]) > 1
      ? '<p style="color:#5B6377;border:1px solid #DDE1EE;border-radius:8px;padding:10px 14px">' +
        '<b>Group tip:</b> this single QR covers all ' + o[7] + ' tickets — you don’t have to arrive ' +
        'together. Share a screenshot of this email with your group; the door will admit each person ' +
        'against it, one by one.</p>'
      : '') +
    '</div>';

  MailApp.sendEmail({
    to: String(o[6]),
    subject: 'Your tickets — ' + ev[1] + ' · ' + dateStr_(ev[2]),
    htmlBody: html,
    name: 'AC Music Events',
  });

  // sendTicket_ = siparişin GERÇEKTEN confirmed olduğu TEK nokta (Venmo/kart/
  // elle onay hangi yoldan gelirse gelsin buraya düşer) — GA4'e "purchase"
  // burada, tek seferde atılır. Asla bileti engellemez (kendi try/catch'i var).
  try { sendGaPurchase_(o, ev); } catch (e) {}
}

/** Sipariş gerçekten onaylandığında GA4'e sunucu taraftan "purchase" atar
 *  (Measurement Protocol). Client_id yoksa (GA engellenmiş/eski sipariş) ya
 *  da GA_API_SECRET tanımlı değilse sessizce atlar — hiçbir zaman hata fırlatmaz. */
function sendGaPurchase_(o, ev) {
  var cid = String(o[15] || '').trim();
  if (!cid) return;
  var secret = PropertiesService.getScriptProperties().getProperty('GA_API_SECRET');
  if (!secret) return;
  var qty = Number(o[7]) || 1;
  UrlFetchApp.fetch(
    'https://www.google-analytics.com/mp/collect?measurement_id=' + GA_MEASUREMENT_ID + '&api_secret=' + secret,
    {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({
        client_id: cid,
        events: [{
          name: 'purchase',
          params: {
            transaction_id: String(o[9]), currency: 'USD', value: Number(o[8]) || 0,
            items: [{
              item_id: String(o[2]), item_name: String((ev && ev[1]) || o[2]),
              item_variant: String(o[4]), price: (Number(o[8]) || 0) / qty, quantity: qty,
            }],
          },
        }],
      }),
    }
  );
}

function trow_(k, v) {
  return '<tr><td style="padding:8px 12px;border:1px solid #DDE1EE;color:#5B6377">' + esc_(String(k)) +
         '</td><td style="padding:8px 12px;border:1px solid #DDE1EE;font-weight:bold">' + esc_(String(v)) + '</td></tr>';
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ============================== VENMO OTOMASYONU (V1.5) ============================== */

var LBL_AUTO = 'acmusic-otomatik';      // otomatik onaylanan makbuzlar
var LBL_MANUAL = 'acmusic-manuel-bak';  // kod/eşleşme bulunamayanlar — elle bak

/** 5 dakikada bir çalışır (kurulumdaki tetikleyici): Gmail'deki Venmo
 *  makbuzlarını tarar, nottaki sipariş kodunu ve tutarı çıkarır, eşleşen
 *  pending siparişi confirmed yapıp QR bilet mailini gönderir. */
function scanVenmo() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    // Konu satırı hesaba göre değişiyor ("X paid you $Y" ya da "X paid $Y to your
    // Venmo account…") — ortak kelime "paid"; kendi yaptığın ödemeler hariç.
    var q = 'from:venmo@venmo.com subject:paid -subject:"you paid" newer_than:7d' +
            ' -label:' + LBL_AUTO + ' -label:' + LBL_MANUAL;
    var threads = GmailApp.search(q, 0, 20);
    if (!threads.length) return;
    var lblAuto = getOrCreateLabel_(LBL_AUTO);
    var lblManual = getOrCreateLabel_(LBL_MANUAL);
    var sh = SpreadsheetApp.getActive().getSheetByName('Orders');
    var handledAny = false;

    threads.forEach(function (th) {
      var handled = false;
      var msgs = th.getMessages();
      for (var i = 0; i < msgs.length && !handled; i++) {
        var text = msgs[i].getSubject() + '\n' + msgs[i].getPlainBody().slice(0, 3000);
        var code = (text.match(/\b([A-Z]{2,6}-\d{3,5})\b/) || [])[1];
        if (!code) continue;
        var found = findOrder_(code);
        if (!found) continue;
        var st = String(found.row[10]);
        if (st === 'confirmed' || st === 'checked_in') { handled = true; continue; } // zaten onaylı
        if (st !== 'pending') continue;

        var amt = (text.match(/\$\s?([0-9,]+\.\d{2})/) || [])[1];
        var due = Number(found.row[8]).toFixed(2);
        if (amt && Number(amt.replace(/,/g, '')).toFixed(2) !== due) {
          // Tutar tutmuyor: otomatik onaylama, nota düş, elle bakılsın.
          sh.getRange(found.sheetRow, 14).setValue('Venmo tutarı farklı: $' + amt + ' (beklenen $' + due + ')');
          continue;
        }
        var now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
        sh.getRange(found.sheetRow, 11).setValue('confirmed');
        sh.getRange(found.sheetRow, 12).setValue(now);
        sh.getRange(found.sheetRow, 14).setValue('venmo-otomatik');
        sh.getRange(found.sheetRow, 17).setValue('venmo');
        var rowData = sh.getRange(found.sheetRow, 1, 1, ORDERS_HEADERS.length).getValues()[0];
        try { sendTicket_(rowData); } catch (e) { Logger.log('bilet maili gönderilemedi: ' + e); }
        handled = true;
        handledAny = true;
      }
      th.addLabel(handled ? lblAuto : lblManual);
    });
    if (handledAny) bustCache_();
  } finally {
    lock.releaseLock();
  }
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

/* ============================== SÜRE AŞIMI ============================== */

function expirePending() {
  var sh = SpreadsheetApp.getActive().getSheetByName('Orders');
  if (!sh || sh.getLastRow() < 2) return;
  var cutoff = Date.now() - PENDING_TTL_HOURS * 3600 * 1000;
  var data = sh.getRange(2, 1, sh.getLastRow() - 1, ORDERS_HEADERS.length).getValues();
  var any = false;
  data.forEach(function (r, i) {
    if (String(r[10]) !== 'pending') return;
    var t = parseCreatedAt_(r[1]);
    if (t !== null && t < cutoff) {
      sh.getRange(i + 2, 11).setValue('expired');
      any = true;
    }
  });
  if (any) bustCache_(); // kontenjan açıldı, önbellekleri hemen tazele
}

/** created_at hücresi bazen Sheets tarafından otomatik gerçek bir Date
 *  değerine çevrilmiş olabilir (B sütunu date_time gibi düz metne
 *  kilitlenmemiş) — String(dateObj).replace(' ','T') bu durumda çöp bir
 *  metin üretip Invalid Date'e (NaN) düşüyordu; satır sonsuza kadar
 *  pending kalıyordu. İkisini de (Date nesnesi ya da "yyyy-MM-dd HH:mm:ss"
 *  metni) güvenle işler; ayrıştıramazsa null döner (satır atlanır, hata
 *  fırlatılmaz). */
function parseCreatedAt_(v) {
  if (v instanceof Date) return v.getTime();
  var m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

/* ============================== KAPI GÖRÜNÜMÜ ============================== */

function doorOk_(key) {
  return key && String(key) === DOOR_PASS;
}

function orderInfo_(r) {
  var qty = Number(r[7]);
  var st = String(r[10]);
  var inc = Number(r[14] || 0);
  return { ok: true, order_id: r[0], status: st, name: String(r[5]), qty: qty,
           tier_name: String(r[4]), code: String(r[9]),
           checked_in_at: String(r[12] || ''), in_count: inc };
}

/** Bilet doğrulama (işaretlemez). code + hmac imzası gerekir. */
function verify_(code, sig) {
  if (!code || !sig || hmac_(String(code).trim().toUpperCase()) !== String(sig)) {
    return { ok: false, error: 'invalid' };
  }
  var o = findOrder_(code);
  if (!o) return { ok: false, error: 'not_found' };
  return orderInfo_(o.row);
}

/** Check-in işareti. key şart; bilet ya code+sig ile ya da order id ile bulunur.
 *  result: checked_in | already | not_confirmed */
function mark_(key, code, sig, orderId) {
  if (!doorOk_(key)) return { ok: false, error: 'denied' };
  var found = null;
  if (orderId) {
    var data = rows_('Orders');
    for (var i = 0; i < data.length; i++) {
      if (String(data[i][0]) === String(orderId)) { found = { row: data[i], sheetRow: i + 2 }; break; }
    }
  } else {
    if (!code || !sig || hmac_(String(code).trim().toUpperCase()) !== String(sig)) {
      return { ok: false, error: 'invalid' };
    }
    found = findOrder_(code);
  }
  if (!found) return { ok: false, error: 'not_found' };

  var info = orderInfo_(found.row);
  if (info.status === 'pending') { info.result = 'not_confirmed'; return info; }
  if (info.status !== 'confirmed' && info.status !== 'checked_in') {
    return { ok: false, error: 'Order is ' + info.status };
  }
  if (info.in_count >= info.qty) { info.result = 'already'; return info; } // tüm biletler kullanıldı

  // Kısmi check-in: her çağrı 1 kişi alır; sayı dolunca status checked_in olur.
  var sh = SpreadsheetApp.getActive().getSheetByName('Orders');
  var now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
  var newCount = info.in_count + 1;
  sh.getRange(found.sheetRow, 15).setValue(newCount);
  sh.getRange(found.sheetRow, 13).setValue(now);
  if (newCount >= info.qty) sh.getRange(found.sheetRow, 11).setValue('checked_in');
  info.in_count = newCount;
  info.checked_in_at = now;
  info.status = newCount >= info.qty ? 'checked_in' : 'confirmed';
  info.result = 'checked_in';
  // Az önce eklenen check-in'i başka bir kapı telefonu hemen görsün diye
  // liste önbelleğini düşür (bkz. doGet 'list' — 15 sn'lik cache).
  try { CacheService.getScriptCache().remove('list_v1'); } catch (err) {}
  return info;
}

/** Kapı listesi verisi (confirmed + checked_in), etkinlik adıyla birlikte. */
function listOrders_(key) {
  if (!doorOk_(key)) return { ok: false, error: 'denied' };
  var titles = {};
  rows_('Events').forEach(function (r) {
    titles[String(r[0])] = String(r[1]) + ' · ' + dateStr_(r[2]).slice(0, 10);
  });
  var orders = rows_('Orders')
    .filter(function (r) { var s = String(r[10]); return s === 'confirmed' || s === 'checked_in'; })
    .map(function (r) {
      var inc = Number(r[14] || 0);
      return { order_id: r[0], event: titles[String(r[2])] || String(r[2]),
               name: String(r[5]), qty: Number(r[7]), tier_name: String(r[4]),
               code: String(r[9]), status: String(r[10]),
               checked_in_at: String(r[12] || ''), in_count: inc };
    });
  return { ok: true, orders: orders };
}

function scanPage_(code, sig) {
  var valid = code && sig && hmac_(String(code)) === String(sig);
  var o = valid ? findOrder_(code) : null;
  var st = o ? String(o.row[10]) : '';
  var color = '#B3261E', icon = '⛔', msg = 'Invalid ticket';
  if (o && st === 'confirmed')      { color = '#1C8A4C'; icon = '✅'; msg = o.row[7] + ' ticket(s) — ' + o.row[5]; }
  else if (o && st === 'checked_in'){ color = '#8A5A00'; icon = '⚠️'; msg = 'Already checked in (' + o.row[12] + ')'; }
  else if (o && st === 'pending')   { color = '#8A5A00'; icon = '⚠️'; msg = 'Payment not confirmed yet'; }
  else if (o)                       { msg = 'Ticket ' + st; }
  return HtmlService.createHtmlOutput(
    '<body style="font-family:Arial;background:#0E1120;color:#fff;text-align:center;padding:60px 20px">' +
    '<div style="font-size:72px">' + icon + '</div>' +
    '<h2 style="color:' + color + '">' + esc_(msg) + '</h2>' +
    (o ? '<p style="color:#9AA1BD">' + esc_(String(o.row[9])) + ' · ' + esc_(String(o.row[4])) + '</p>' : '') +
    '</body>').setTitle('Ticket check');
}

function doorPage_(key, q) {
  if (!doorOk_(key)) return HtmlService.createHtmlOutput('<h3>Access denied</h3>');
  var base = ScriptApp.getService().getUrl();
  var query = String(q || '').toLowerCase();
  var rowsHtml = rows_('Orders')
    .filter(function (r) {
      var st = String(r[10]);
      if (st !== 'confirmed' && st !== 'checked_in') return false;
      return !query || String(r[5]).toLowerCase().indexOf(query) >= 0 ||
             String(r[9]).toLowerCase().indexOf(query) >= 0;
    })
    .map(function (r) {
      var inYet = String(r[10]) === 'checked_in';
      return '<tr>' +
        '<td style="padding:10px;border-bottom:1px solid #2A3050">' + esc_(String(r[5])) +
        '<br><span style="color:#9AA1BD;font-size:12px">' + esc_(String(r[9])) + ' · ' + r[7] + ' × ' + esc_(String(r[4])) + '</span></td>' +
        '<td style="padding:10px;border-bottom:1px solid #2A3050;text-align:right">' +
        (inYet
          ? '<span style="color:#8A5A00">✔ girdi ' + esc_(String(r[12]).slice(11, 16)) + '</span>'
          : '<a style="background:#5B6CFF;color:#fff;padding:8px 14px;text-decoration:none;border-radius:6px" href="' +
            base + '?action=checkin&key=' + encodeURIComponent(key) + '&order=' + r[0] + '">Check in</a>') +
        '</td></tr>';
    }).join('');
  return HtmlService.createHtmlOutput(
    '<body style="font-family:Arial;background:#0E1120;color:#fff;margin:0;padding:16px">' +
    '<h2 style="margin:4px 0 12px">🚪 Door list</h2>' +
    '<form method="get" action="' + base + '" style="margin-bottom:12px">' +
    '<input type="hidden" name="action" value="door"><input type="hidden" name="key" value="' + esc_(key) + '">' +
    '<input name="q" value="' + esc_(String(q || '')) + '" placeholder="İsim veya kod ara" ' +
    'style="width:70%;padding:10px;border-radius:6px;border:1px solid #2A3050;background:#161A2E;color:#fff">' +
    '<button style="padding:10px 16px;border-radius:6px;border:0;background:#5B6CFF;color:#fff">Ara</button></form>' +
    '<table style="width:100%;border-collapse:collapse">' + (rowsHtml || '<tr><td style="color:#9AA1BD;padding:10px">Kayıt yok</td></tr>') + '</table>' +
    '</body>').setTitle('Door list');
}

function doorCheckin_(key, orderId) {
  if (!doorOk_(key)) return HtmlService.createHtmlOutput('<h3>Access denied</h3>');
  var sh = SpreadsheetApp.getActive().getSheetByName('Orders');
  var data = rows_('Orders');
  for (var i = 0; i < data.length; i++) {
    if (String(data[i][0]) === String(orderId)) {
      if (String(data[i][10]) === 'confirmed') {
        sh.getRange(i + 2, 11).setValue('checked_in');
        sh.getRange(i + 2, 13).setValue(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'));
      }
      break;
    }
  }
  // listeye geri dön
  var base = ScriptApp.getService().getUrl();
  return HtmlService.createHtmlOutput(
    '<script>window.top.location="' + base + '?action=door&key=' + encodeURIComponent(key) + '";</script>' +
    '<a href="' + base + '?action=door&key=' + encodeURIComponent(key) + '">Listeye dön</a>');
}
