# Backend kurulumu (Google Apps Script + Sheets)

Toplam ~5 dakika. **`info@acmusicevents.com`'un bağlı olduğu Google hesabıyla yap**
— bilet mailleri o hesaptan gidecek.

## 1. Sheet'i oluştur
1. [sheets.new](https://sheets.new) → ad: `AC Music Events — Ticketing`

## 2. Script'i yapıştır
1. Menü: **Extensions → Apps Script**
2. Açılan editördeki her şeyi sil, `Code.gs` dosyasının içeriğini yapıştır, kaydet (⌘S).

## 3. Kurulumu çalıştır
1. Üstteki fonksiyon listesinden **`setup`** seç → **Run**.
2. İlk seferde yetki ister → hesabını seç → "Advanced → Go to … (unsafe)" → Allow.
   (Kendi yazdığın script olduğu için bu uyarı normal.)
3. `setup` şunları yapar: Events/Tiers/Orders sayfalarını kurar, YAZZ etkinliğini
   ve 3 kademeyi tohumlar (Early Bird 20/20 satıldı, GA 80, Final limitsiz),
   gizli anahtarları üretir, onay + süre aşımı tetikleyicilerini ekler.
4. **Execution log**'da `DOOR_KEY` yazar — kapı listesi linki için not al.

## 4. Web app olarak yayınla
1. Sağ üst: **Deploy → New deployment**
2. Tip: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
3. **Deploy** → çıkan **Web app URL**'ini kopyala (`https://script.google.com/macros/s/…/exec`)

## 5. Siteyi bağla
`index.html` içindeki `CONFIG.API_URL`'e bu URL'i yaz (ya da URL'i Claude'a ver).
Site o andan itibaren etkinlik/kontenjanları Sheet'ten okur ve siparişleri
Orders sayfasına `pending` olarak düşürür.

## Günlük kullanım

- **Onay:** Venmo'da ödemeyi gör → Orders'ta ilgili satırın `status` hücresini
  `confirmed` yap → QR'lı bilet maili otomatik gider (`confirmed_at` dolar).
- **Yeni etkinlik:** Events'e 1 satır + Tiers'a kademeleri ekle. Kod değişikliği yok.
- **Açıklama (opsiyonel):** Events'in `description` kolonuna kısa bir cümle
  yazarsan ana sayfada (öne çıkan/yaklaşan gösteriler) ve bilet panelinde
  başlığın altında görünür. Boş bırakılırsa hiçbir şey gösterilmez.
- **Dışarıdan satış:** Tiers'ta `sold_elsewhere` sayısını artır — kontenjan düşer.
- **Sold kolonu (Tiers):** `cap` ile `sold_elsewhere` arasında durur, o
  kademeden GERÇEKTEN satılan bilet sayısını canlı gösterir (confirmed+
  checked_in sipariş adetleri toplamı — pending, yani henüz ödenmemiş/terk
  edilmiş denemeler, BİLEREK dahil değil; `sold_elsewhere` de ayrı kalır).
  Her satırın kendi bağımsız formülü var; yeni bir kademe satırı
  eklediğinde o satırın hücresine üsttekinden sürükleyip kopyala, ya da
  `setup()`'ı tekrar çalıştır (tüm sütunu yeniden yazar). `setup()`'ı
  mevcut bir Tiers sayfasında ilk çalıştırışında `sold_elsewhere`'i bir
  sütun sağa kaydırıp açılan yere yazar — mevcut veriler kaybolmaz.
- **Kartla ödeme (Square, otomatik tam tutar):** bir kez kurulum —
  [developer.squareup.com](https://developer.squareup.com) → uygulama oluştur →
  **Production** sekmesinden Access Token'ı al; Location ID'yi Square Dashboard →
  Account & Settings → Locations'tan al. Apps Script → Project Settings →
  **Script Properties**'e ekle: `SQUARE_ACCESS_TOKEN` ve `SQUARE_LOCATION_ID`.
  O andan itibaren her siparişte site, tam tutarlı tek kullanımlık Square
  linki üretir ("Pay with card — $71.98"); ödeme notuna sipariş kodu otomatik
  düşer, onayı yine Orders'tan tick'lersin. Token yoksa kart butonu görünmez,
  Venmo akışı etkilenmez. (Square ücreti ~%2.9 + 30¢; yedek olarak Tiers'ın
  `square_link` kolonuna elle sabit link de koyulabilir.)
- **Gömülü kart formu (opsiyonel, önerilir):** Script Properties'e bir de
  `SQUARE_APP_ID` eklersen (developer.squareup.com'da token'ın hemen üstünde,
  `sq0idp-...` ile başlar) kart formu sitenin İÇİNDE açılır — alıcı siteden
  ayrılmaz, ödeme başarılı olunca sipariş OTOMATİK confirmed olur ve QR bilet
  maili anında gider (elle tick gerekmez). Bu property yoksa hazır Square
  sayfası linki kullanılmaya devam eder.
- **Apple Pay / Google Pay:** Gömülü kart formu kuruluysa (SQUARE_APP_ID)
  kart ekranının üstünde cüzdan butonları kendiliğinden çıkar; ödeme aynı
  otomatik onay + anında bilet akışından geçer. **Google Pay** için ekstra
  kurulum yok. **Apple Pay** için bir kerelik domain doğrulaması gerekir:
  developer.squareup.com → uygulaman → **Apple Pay** sekmesi → Add domain →
  `acmusicevents.com` → indirilen doğrulama dosyasını sitenin
  `.well-known/apple-developer-merchantid-domain-association` yoluna koy
  (dosyayı Claude'a ver, repo'ya ekler) → Dashboard'da Verify. Doğrulama
  bitene kadar Apple Pay butonu görünmez, başka hiçbir şey etkilenmez.
- **Kademe kapatma:** `cap`'i `sold_elsewhere`'e eşitle (kalan 0 olur).
- **Kapı / check-in:** `https://acmusicevents.com/checkin/` — şifre: `1453`
  (Code.gs'te `DOOR_PASS`; girildikten sonra o telefonda 4 saat geçerli).
  Sayfa içi kamerayla QR okutulur, geçerli bilet otomatik check-in olur
  (✅ isim + adet / ⚠️ zaten girdi / ⏳ ödeme onaysız / ⛔ geçersiz).
  "List" sekmesi etkinlik bazlı isim listesi: ara, tıkla, check-in.
  Misafir kendi QR linkini açarsa sadece bilet durumunu görür, işaretleyemez.
- **Venmo otomasyonu (V1.5):** 5 dakikada bir Gmail'deki Venmo makbuzları
  taranır (konusunda "paid" geçen Venmo mailleri; makbuzlar script'in
  çalıştığı hesabın Gmail'ine düşmeli, başka adrese gidiyorsa oraya otomatik
  yönlendirme kur); nottaki sipariş kodu + tutar eşleşirse sipariş
  otomatik `confirmed` olur ve QR bilet maili anında gider (notes kolonuna
  "venmo-otomatik" düşer). İşlenen mailler Gmail'de `acmusic-otomatik`
  etiketi alır; kodu okunamayan/eşleşmeyenler `acmusic-manuel-bak` etiketine
  düşer — arada bir o etikete bak, elle onayla. Tutar farklıysa otomatik
  onaylanmaz, fark Orders'ın notes kolonuna yazılır.
- **Süre aşımı (iki aşamalı):** Bir `pending` sipariş kontenjanı en fazla
  **20 dakika** tutar (`PENDING_HOLD_MINUTES`) — daha eskisi, Sheet'te hâlâ
  `pending` görünse de, kalan hesabında artık sayılmaz, tekrar satışa açılır
  (bu "kaç kaldı" rakamını anında etkiler, Sheet'e dokunmaz). Satırın
  kendisi ise **24 saat** sonra (`PENDING_TTL_HOURS`) toplu olarak
  `expired` yapılır (saatlik tetikleyici) — bu gecikme bilerek: terk
  edilmiş denemelerin isim/e-postası bir gün Orders'ta görünür kalsın diye.
- **Google Analytics (GA4, opsiyonel — her etkinlik ayrı takip edilir):** Site
  zaten `G-PQSVBDHQ06`'ya sayfa görüntülemesi + `view_item`/`begin_checkout`/
  `add_payment_info` gönderiyor (item_id = event_id, GA4'te Monetization
  raporlarında etkinlik bazlı kırılım için). Gerçek **purchase** ise Venmo/
  kart/elle onay hangi yoldan gelirse gelsin, sipariş GERÇEKTEN confirmed
  olduğu TEK noktadan (backend, `sendGaPurchase_`) atılır — tekrar sayma
  veya erken sayma olmaz. Bunu açmak için: GA4 → Admin → Data Streams →
  ilgili stream → **Measurement Protocol API secrets** → Create → değeri
  Apps Script → Project Settings → **Script Properties**'e `GA_API_SECRET`
  adıyla ekle. Eklenmezse hiçbir şey bozulmaz, sadece purchase verisi gitmez.
- **Pending/Confirmed/Archive sekmeleri:** `setup()` bunları otomatik oluşturur —
  Orders'ı statüye göre filtreleyen canlı, salt-okunur görünümlerdir (QUERY
  formülü). Orders TEK kaynak olmaya devam eder, otomasyon hep oraya yazar;
  bu sekmeler sadece bakması kolay olsun diye filtrelenmiş kopyalardır, elle
  düzenlenmez. Ayrıca Orders'ta satırlar statüye göre otomatik renklenir
  (sarı=pending, yeşil=confirmed, mavi=checked_in, gri=cancelled/expired).
- **Ödeme türü (`payment_type`):** Orders'ta otomatik dolan bir kolon —
  `venmo` / `card` / `apple_pay` / `google_pay`. Sipariş oluşurken alıcının
  seçtiği yöntemle yazılır; ödeme gerçekten onaylandığında (gömülü kart/cüzdan
  ödemesi ya da Venmo otomasyonu) kesinleşen yöntemle üzerine yazılır. Elle
  onayladığın (Venmo'yu görüp K hücresini `confirmed` yaptığın) siparişlerde
  olduğu gibi kalır — yanlışsa hücreye tıklayıp açılır menüden düzeltebilirsin
  (`manual` seçeneği de var, belirsiz durumlar için). **Not:** bu kolon
  mevcut bir Sheet'e `setup()`'ı tekrar çalıştırınca otomatik eklenir, ama
  Pending/Confirmed/Archive sekmeleri daha önce oluşturulduysa QUERY aralığı
  eski kalır (`A:O`) — yeni kolonu de görmek için o 3 sekmede A1 hücresini
  silip `setup()`'ı bir kez daha çalıştır (boş A1'i görünce yeni `A:Q`
  aralığıyla yeniden yazar).
- **Statik event listesi (hızlı açılış, opsiyonel ama önerilir):** Site, event
  listesini kendi domain'indeki `events.js`'ten okur (ilk kare basılmadan hazır, flicker yok); canlı
  bilet adetleri hafif `?action=avail` ucundan gelir. Sheet'te Events/Tiers
  değiştiğinde script `events.js`'i GitHub'a otomatik commit'ler (60 sn
  toparlama süresiyle). Bir kez kurulum:
  1. GitHub → Settings → Developer settings → **Fine-grained tokens** →
     Generate new token. Repository access: **Only select repositories** →
     `smartconfigui/acmusicevents`. Permissions → Repository permissions →
     **Contents: Read and write**. Başka izin verme.
  2. Token'ı Apps Script → Project Settings → **Script Properties**'e
     `GITHUB_TOKEN` adıyla ekle.
  3. Editörden **publishEvents** fonksiyonunu bir kez Run et (ilk dosyayı yazar).
  Token yoksa hiçbir şey bozulmaz: site, `events.js`'teki sürüm damgası
  (`rev`) canlıyla uyuşmadığını görüp tam listeyi API'den çeker — sadece ilk
  boyama için bayat statik dosya kullanılır. `publishEvents`'i istediğin an
  elle de çalıştırabilirsin.

## Notlar

- Script'te değişiklik yaptıktan sonra **Deploy → Manage deployments → Edit →
  New version → Deploy** demeden canlıya yansımaz.
- Bilet QR imza anahtarı (HMAC_KEY) Script Properties'te durur; Sheet'te ve
  sitede görünmez. Kapı şifresi (`DOOR_PASS`) Code.gs'in başında tanımlı.
- Gmail günlük mail kotası (consumer ~100/gün, Workspace daha yüksek) bu ölçek
  için fazlasıyla yeterli.
