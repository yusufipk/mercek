# Mercek

Kendi Higgsfield hesabınla çalışan bir fotoğraf düzenleyici. Bir nesneyi tek tıkla seçip kaldırabilir, değiştirebilir ya da rengini değiştirebilirsin. Fotoğrafı katmanlara ayırır, arka planı ve sahneyi değiştirir, kadrajı genişletir, fotoğraftaki yazıyı değiştirir ve fotoğrafı videoya çevirir. Videoya referans görseller ve istediğin son kareyi verebilirsin. Ücretli her düğme, basmadan önce gerçek kredi fiyatını gösterir.

*[English README](README.md)*

<p align="center">
  <img src="docs/editor.webp" width="820" alt="Bir nesne seçili Mercek, kaldır düğmesinde fiyat görünüyor">
</p>

## Kurulum

Kredisi olan bir [Higgsfield](https://higgsfield.ai) hesabın olmalı.

1. [Releases](https://github.com/yusufipk/mercek/releases/latest) sayfasından sistemine uygun dosyayı indir:

   | Sistem | Dosya |
   |---|---|
   | Windows | `mercek-…-windows-x64.exe` |
   | macOS, Apple işlemci (M1 ve sonrası) | `mercek-…-macos-arm64.tar.gz` |
   | macOS, Intel | `mercek-…-macos-x64.tar.gz` |
   | Linux | `mercek-…-linux-x64.tar.gz` (ya da `linux-arm64`) |

2. Başlat.
   - **Windows:** `.exe` dosyasına çift tıkla. SmartScreen durdurursa "Ek bilgi", ardından "Yine de çalıştır" de.
   - **macOS:** `.tar.gz` dosyasına çift tıklayıp aç, çıkan klasördeki `mercek` dosyasına çift tıkla. Program Apple imzalı olmadığı için macOS ilk seferde açmaz: Sistem Ayarları, Gizlilik ve Güvenlik bölümünde mercek ile ilgili uyarının yanındaki "Yine de Aç" düğmesine bas.
   - **Linux:** arşivi açıp programı çalıştır (ARM bir makinede `x64` yerine `arm64` yaz):

     ```sh
     tar xzf mercek-*-linux-x64.tar.gz
     ./mercek-*-linux-x64/mercek
     ```

3. Tarayıcın http://127.0.0.1:5199 adresinde açılır. Sol alttaki panelde "Higgsfield'e bağlan" bağlantısına tıklayıp Higgsfield hesabına giriş yap. Bu kadar.

Mercek'le birlikte açılan pencere çalıştığın sürece açık kalsın, kapatınca Mercek durur. Girişin yalnızca senin bilgisayarında durur (`%LOCALAPPDATA%\Mercek`, `~/Library/Application Support/Mercek` ya da `~/.local/state/mercek` içinde, `$XDG_STATE_HOME` tanımlıysa onun altında), harcanan her kredi kendi hesabından gider.

## Kaynak koddan çalıştırma

[Bun](https://bun.sh) kuruluysa:

```sh
bun install
bun run build
bun run start
```

## Geliştirme

Geliştirme ortamı her şeyi Podman içinde çalıştırır:

```sh
podman build -t localhost/mercek-dev -f dev/Containerfile dev
dev/rebuild.sh     # tür denetimi ve dist/mercek.html derlemesi
dev/start.sh       # 127.0.0.1:5199 üzerinde kullanıcı servisi olarak çalıştırır
tests/run.sh direct   # ayrıca: csp, content, cancel, harness, local
dev/release.sh     # indirilecek dosyaları release/ klasörüne derler
```

Testler kendilerine ait, sahte bir arka uçla çalışan ayrı bir örnekte koşar. Fiyatlar ve görseller uydurmadır, gerçek bir hesaba hiç dokunmazlar.

## Nasıl çalışır

Düzenleyici tek bir sayfa, `dist/mercek.html`. Küçük bir yerel sunucu (`dev/server.ts`) bu sayfayı sunar, Higgsfield girişini tutar ve sayfanın isteklerini Higgsfield'in MCP sunucusuna iletir. Görsel ve video modeli seçilebilir. Sunulan modeller `src/app/models.ts` içinde, her biri Higgsfield kataloğundaki tanımına göre yazıldı. Bir modele yalnızca tanımladığı parametreler gider. Modelin yapamadığı bir işlem (seçili alanı düzenleme, şeffaf kesim, videoyu uzatma) fiyat sorulmadan nedeni söylenerek reddedilir. Sayfa Higgsfield dosyalarına doğrudan ulaşamadığında (`?csp=1`) görseller `sandbox_exec` ve Higgsfield'deki bulut ortamına kurulan `src/hf/helper.py` üzerinden taşınır. Nesne seçimindeki OpenCV GrabCut da orada çalışır.

Mercek önce bir Claude artifact olarak yazıldı. O yol artık geliştirilmiyor, kodu duruyor ve testleri hâlâ geçiyor.

## Henüz doğrulanmayanlar

- macOS, Windows ve Linux arm64 programları Linux'ta derlendi, o sistemlerde hiç çalıştırılmadı. Linux x64 programı çalıştırıldı.
- Nano Banana 3 ve Happy Wan dışındaki bütün modeller. İstekleri kataloğa göre yazıldı ve fiyat sorguları kabul edildi, ama fiyat sorgusu üretimin çalışacağını kanıtlamaz. Ideogram'ın maskesi ters gönderiliyor, çünkü kataloğu düzenlenecek alanın siyah olduğunu söylüyor.
- Nano Banana 3'te şeffaf kesim, seçili alan düzenleme, kaldırma ve kadraj genişletme 1K ve 2K'da çalıştı (genişletme karesinin opak olması gerekiyor). 4K'da gönderilen tek maskeli düzenleme, girdiler doğruyken nedensiz başarısız oldu. Orada açık kalanlar: yazıyı sahneye oturtma, ayrılacak nesneleri yazarak seçme, genişletmede referans görsel, `aspect_ratio: auto`, SVG çıktısı ve Türkçe yazı.
- Happy Wan'da video üretme (son kareyle), düzenleme ve uzatma. Bütün video modellerinde referans görselli ve yüklenen son kareli video. Kareyle referansı birlikte almayan modellerde (Happy Wan, Wan 3.0, MAGI-2 ve buradaki gönderim şekliyle Kling) fotoğraf ilk referans olarak gider, yani video tam o kareyle açılmayabilir.

Seçili alan düzenlemesi seçimin çevresindeki dar bir bantta harmanlanır, o bandın dışındaki pikseller aynen kalır. 4K'da dört seçenek telefonda tuval belleğini doldurabilir.

## Lisans

GPL-3.0-or-later, metni [LICENSE](LICENSE) dosyasında.
