# Drone Dinleyici

Tarayıcıda çalışan akustik drone tespit uygulaması. Mikrofondan canlı dinler ya da yüklenen ses dosyasını (WAV, MP3, OGG, M4A, FLAC) analiz eder. Sunucu gerekmez; ses cihazdan çıkmaz.

## Çalıştırma

Mikrofon erişimi için sayfa HTTPS ya da `localhost` üzerinden açılmalıdır:

```bash
cd web/drone-detector && python3 -m http.server 8000
```

Sonra tarayıcıda `http://localhost:8000` adresini aç. Statik dosyalar olduğu için GitHub Pages gibi herhangi bir HTTPS barındırmaya da konabilir.

## Nasıl çalışır

`detector.js` ses çerçevelerini (~170 ms) FFT ile spektruma çevirir, yerel medyana göre beyazlatır ve 70–700 Hz arasında harmonik tarak araması yapar. Son 2 saniyeden sekiz ipucu çıkarılır ve lojistik bir skorla olasılığa çevrilir:

| İpucu | Ne ölçer |
| --- | --- |
| Rotor yayılımı | Farklı devirdeki rotorların üst harmonikleri kalın banda yayması |
| Harmonik süreklilik | Güçlü harmonik tarak içeren çerçeve oranı |
| Frekans kararlılığı | Temel frekansın ardışık çerçevelerde sabit kalması |
| Harmonik zenginliği | Belirgin harmonik sayısı |
| Genlik düzgünlüğü | Ses seviyesinin sabitliği |
| Tonalite | Enerjinin keskin tepelerde toplanması |
| Bant dağılımı | Enerjinin 150 Hz–6 kHz'de olması |
| Frekans aralığı | Temel frekansın 90–650 Hz aralığında olması |

"Kendi seslerinle eğit" bölümünde eklenen etiketli örnekler (tarayıcının localStorage'ında saklanır) k-en yakın komşu oylamasıyla karara katılır.

Bu bir sinyal işleme sezgisidir, sertifikalı bir güvenlik sistemi değildir. Uzak ya da rüzgârla maskelenmiş drone'lar kaçabilir; sürekli tonlu makineler veya uzun tutulan müzik notaları "olası" sonucu verebilir.

`node test/detector.test.js` sentetik sinyallerle (drone, gürültü, konuşma, piyano, motor, fan) çekirdeği sınar.
