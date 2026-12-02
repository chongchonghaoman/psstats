#!/usr/bin/env python3
"""Sync personal play time and trophies to ps.metrolabs.mobi using the Python 3 standard library."""
import argparse
import datetime as dt
import ipaddress
import json
import re
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

SERVER = "https://ps.metrolabs.mobi"
SCHEMA = "ps5stats.profile/1"
LIMIT = 2 * 1024 * 1024
LANG_CODES = ("en", "es", "pt-BR", "zh-CN", "ru", "ar", "tr", "id", "fr", "de", "it", "fa")
MESSAGES = {
    "description": ["Sync personal game time and trophies to ps.metrolabs.mobi.","Sincroniza tiempo de juego y trofeos personales con ps.metrolabs.mobi.","Sincronize tempo de jogo e troféus pessoais com ps.metrolabs.mobi.","将个人游戏时长和奖杯同步到 ps.metrolabs.mobi。","Синхронизация игрового времени и трофеев с ps.metrolabs.mobi.","مزامنة وقت اللعب والجوائز مع ps.metrolabs.mobi.","Kişisel oyun süresi ve kupaları ps.metrolabs.mobi ile eşitleyin.","Sinkronkan waktu bermain dan trofi ke ps.metrolabs.mobi.","Synchronisez le temps de jeu et les trophées avec ps.metrolabs.mobi.","Spielzeit und Trophäen mit ps.metrolabs.mobi synchronisieren.","Sincronizza tempo di gioco e trofei con ps.metrolabs.mobi.","همگام‌سازی زمان بازی و تروفی‌ها با ps.metrolabs.mobi."],
    "console_help": [
        "LAN address of your console's stats service, e.g. http://192.168.1.50:7777",
        "Dirección del servicio de estadísticas de la consola en tu red local, p. ej. http://192.168.1.50:7777",
        "Endereço do serviço de estatísticas do console na rede local, por exemplo http://192.168.1.50:7777",
        "主机统计服务的局域网地址，例如 http://192.168.1.50:7777",
        "Адрес службы статистики консоли в локальной сети, например http://192.168.1.50:7777",
        "عنوان خدمة إحصاءات جهازك على الشبكة المحلية، مثل http://192.168.1.50:7777",
        "Konsolunuzdaki istatistik hizmetinin yerel ağ adresi, örn. http://192.168.1.50:7777",
        "Alamat layanan statistik konsol di jaringan lokal, misalnya http://192.168.1.50:7777",
        "Adresse du service de statistiques de la console sur le réseau local, par exemple http://192.168.1.50:7777",
        "Adresse des Statistikdienstes deiner Konsole im lokalen Netzwerk, z. B. http://192.168.1.50:7777",
        "Indirizzo del servizio statistiche della console sulla rete locale, ad esempio http://192.168.1.50:7777",
        "نشانی سرویس آمار کنسول در شبکهٔ محلی، مانند http://192.168.1.50:7777",
    ],
    "input_help": ["Existing ps5stats.profile/1 profile","Perfil ps5stats.profile/1 existente","Perfil ps5stats.profile/1 existente","已有 ps5stats.profile/1 档案","Существующий профиль ps5stats.profile/1","ملف ps5stats.profile/1 موجود","Mevcut ps5stats.profile/1 profili","Profil ps5stats.profile/1 yang ada","Profil ps5stats.profile/1 existant","Vorhandenes ps5stats.profile/1-Profil","Profilo ps5stats.profile/1 esistente","پروفایل موجود ps5stats.profile/1"],
    "sync_help": ["Preview and pair-upload to your account","Vista previa y vinculación para subir a tu cuenta","Visualizar e parear para enviar à sua conta","预览并配对上传到自己的账号","Предпросмотр и привязка для загрузки в аккаунт","معاينة وإقران للرفع إلى حسابك","Hesabınıza yüklemek için önizleyin ve eşleştirin","Pratinjau dan pasangkan untuk mengunggah ke akun","Prévisualiser et associer pour envoyer au compte","Vorschau und Kopplung zum Hochladen ins Konto","Anteprima e associazione per caricare sull’account","پیش‌نمایش و جفت‌شدن برای بارگذاری در حساب"],
    "watch_help": ["With --console --sync, check for changes every 15 minutes; Ctrl+C to stop","Con --console --sync, comprueba cambios cada 15 minutos; Ctrl+C para salir","Com --console --sync, verifica alterações a cada 15 minutos; Ctrl+C para parar","与 --console --sync 搭配，每 15 分钟检查一次变化，Ctrl+C 结束","С --console --sync проверять изменения каждые 15 минут; Ctrl+C — остановить","مع --console --sync فحص التغييرات كل 15 دقيقة؛ Ctrl+C للإيقاف","--console --sync ile 15 dakikada bir değişiklikleri kontrol eder; Ctrl+C durdurur","Dengan --console --sync, periksa perubahan tiap 15 menit; Ctrl+C berhenti","Avec --console --sync, vérifier les changements toutes les 15 minutes ; Ctrl+C pour arrêter","Mit --console --sync alle 15 Minuten prüfen; Strg+C zum Beenden","Con --console --sync controlla ogni 15 minuti; Ctrl+C per fermare","با --console --sync هر ۱۵ دقیقه تغییرات را بررسی می‌کند؛ Ctrl+C برای توقف"],
    "include_help": ["Also import games marked hidden","Importa también juegos ocultos","Importar também jogos ocultos","一并导入已标记隐藏的游戏","Импортировать также скрытые игры","استيراد الألعاب المخفية أيضًا","Gizli işaretli oyunları da içe aktar","Impor juga game tersembunyi","Importer aussi les jeux masqués","Als verborgen markierte Spiele importieren","Importa anche i giochi nascosti","بازی‌های علامت‌گذاری‌شده به‌عنوان مخفی را هم وارد کن"],
    "confirm": ["Enter YES to confirm: ","Escribe YES para confirmar: ","Digite YES para confirmar: ","输入 YES 确认：","Введите YES для подтверждения: ","اكتب YES للتأكيد: ","Onaylamak için YES yazın: ","Ketik YES untuk mengonfirmasi: ","Saisissez YES pour confirmer : ","Geben Sie YES zur Bestätigung ein: ","Inserisci YES per confermare: ","برای تأیید YES را وارد کنید: "],
    "synced": ["Synced.","Sincronizado.","Sincronizado.","已同步。","Синхронизировано.","تمت المزامنة.","Eşitlendi.","Tersinkronisasi.","Synchronisé.","Synchronisiert.","Sincronizzato.","همگام شد."],
    "output_help": ["Save the profile to a file","Guardar el perfil en un archivo","Salvar o perfil em um arquivo","将档案保存到本机","Сохранить профиль в файл","حفظ الملف على الجهاز","Profili dosyaya kaydet","Simpan profil ke file","Enregistrer le profil dans un fichier","Profil als Datei speichern","Salva il profilo in un file","ذخیرهٔ پروفایل در فایل"],
    "language": ["Language","Idioma","Idioma","语言","Язык","اللغة","Dil","Bahasa","Langue","Sprache","Lingua","زبان"],
    "watch_error": ["--watch requires --console and --sync","--watch requiere --console y --sync","--watch requer --console e --sync","--watch 需要 --console 和 --sync","Для --watch нужны --console и --sync","يتطلب --watch استخدام --console و --sync","--watch için --console ve --sync gerekir","--watch memerlukan --console dan --sync","--watch nécessite --console et --sync","--watch erfordert --console und --sync","--watch richiede --console e --sync","گزینهٔ --watch به --console و --sync نیاز دارد"],
    "summary": ["{name} · Games {games} · Bytes {bytes:,}","{name} · Juegos {games} · Bytes {bytes:,}","{name} · Jogos {games} · Bytes {bytes:,}","{name} · {games} 款游戏 · {bytes:,} 字节","{name} · Игр {games} · Байт {bytes:,}","{name} · الألعاب {games} · البايتات {bytes:,}","{name} · Oyun {games} · Bayt {bytes:,}","{name} · Game {games} · Bita {bytes:,}","{name} · Jeux {games} · Octets {bytes:,}","{name} · Spiele {games} · Bytes {bytes:,}","{name} · Giochi {games} · Byte {bytes:,}","{name} · بازی‌ها {games} · بایت {bytes:,}"],
    "send": ["Play time and trophies will be sent to your ps.metrolabs.mobi account.","El tiempo de juego y los trofeos se enviarán a tu cuenta de ps.metrolabs.mobi.","Seu tempo de jogo e seus troféus serão enviados à sua conta em ps.metrolabs.mobi.","将发送游戏时长和奖杯到你的 ps.metrolabs.mobi 账号。","Время игры и призы будут отправлены в ваш аккаунт на ps.metrolabs.mobi.","سيُرسل وقت اللعب والجوائز إلى حسابك على ps.metrolabs.mobi.","Oyun süresi ve kupalar ps.metrolabs.mobi hesabına gönderilecek.","Waktu bermain dan trofi akan dikirim ke akun ps.metrolabs.mobi Anda.","Le temps de jeu et les trophées seront envoyés à votre compte ps.metrolabs.mobi.","Spielzeit und Trophäen werden an dein Konto auf ps.metrolabs.mobi gesendet.","Tempo di gioco e trofei saranno inviati al tuo account ps.metrolabs.mobi.","مدت بازی و تروفی‌ها به حساب شما در ps.metrolabs.mobi فرستاده می‌شوند."],
    "send_watch": ["Keep this window open for continuous sync.","Mantén esta ventana abierta para seguir sincronizando.","Mantenha esta janela aberta para continuar a sincronização.","持续同步时请保持窗口开启。","Для постоянной синхронизации оставьте окно открытым.","اترك هذه النافذة مفتوحة لاستمرار المزامنة.","Eşitlemenin sürmesi için pencereyi açık tut.","Biarkan jendela ini terbuka agar sinkronisasi berlanjut.","Gardez cette fenêtre ouverte pour poursuivre la synchronisation.","Lass das Fenster für die laufende Synchronisierung geöffnet.","Lascia aperta questa finestra per continuare la sincronizzazione.","برای ادامهٔ همگام‌سازی این پنجره را باز بگذارید."],
    "pair_intro": ["Sign in and confirm the code shown here","Inicia sesión y confirma este código","Entre e confirme este código","请登录玩家账号并确认短码","Войдите и подтвердите этот код","سجّل الدخول وأكّد الرمز المعروض","Giriş yap ve bu kodu onayla","Masuk dan konfirmasi kode berikut","Connectez-vous et confirmez ce code","Melde dich an und bestätige diesen Code","Accedi e conferma questo codice","وارد شوید و این کد را تأیید کنید"],
    "retry_later": ["Console unavailable. Retrying in 15 minutes.","Consola no disponible. Se reintentará en 15 minutos.","Console indisponível. Nova tentativa em 15 minutos.","暂时无法读取主机，15 分钟后重试。","Консоль недоступна. Повтор через 15 минут.","الجهاز غير متاح. ستُعاد المحاولة بعد ١٥ دقيقة.","Konsola erişilemiyor. 15 dakika sonra yeniden denenecek.","Konsol tidak tersedia. Akan dicoba lagi dalam 15 menit.","Console indisponible. Nouvel essai dans 15 minutes.","Konsole nicht erreichbar. Neuer Versuch in 15 Minuten.","Console non disponibile. Nuovo tentativo tra 15 minuti.","کنسول در دسترس نیست. ۱۵ دقیقهٔ دیگر دوباره تلاش می‌شود."],
    "http_error": ["Request failed (HTTP {code}). Check the pairing and the profile date.","Falló la solicitud (HTTP {code}). Revisa la vinculación y la fecha del perfil.","Falha na solicitação (HTTP {code}). Confira o pareamento e a data do perfil.","请求失败（HTTP {code}），请检查绑定状态和档案时间。","Ошибка запроса (HTTP {code}). Проверьте привязку и дату профиля.","فشل الطلب (HTTP {code}). تحقّق من الاقتران وتاريخ الملف.","İstek başarısız (HTTP {code}). Eşleştirmeyi ve profil tarihini kontrol et.","Permintaan gagal (HTTP {code}). Periksa penyandingan dan tanggal profil.","Échec de la requête (HTTP {code}). Vérifiez l’association et la date du profil.","Anfrage fehlgeschlagen (HTTP {code}). Prüfe die Kopplung und das Profildatum.","Richiesta non riuscita (HTTP {code}). Verifica l’abbinamento e la data del profilo.","درخواست ناموفق بود (HTTP {code}). اتصال و تاریخ پروفایل را بررسی کنید."],
    "failed": ["Sync failed","Falló la sincronización","Falha na sincronização","同步未完成","Ошибка синхронизации","تعذّرت المزامنة","Eşitleme başarısız","Sinkronisasi gagal","Échec de la synchronisation","Synchronisierung fehlgeschlagen","Sincronizzazione non riuscita","همگام‌سازی انجام نشد"],
    "size": ["Data exceeds the size limit.","Los datos superan el tamaño máximo.","Os dados excedem o tamanho máximo.","数据超过大小限制。","Превышен допустимый размер данных.","تتجاوز البيانات الحد الأقصى للحجم.","Veri boyutu sınırı aşıldı.","Data melebihi batas ukuran.","Les données dépassent la taille maximale.","Die Daten überschreiten die zulässige Größe.","I dati superano il limite di dimensione.","حجم داده‌ها از حد مجاز بیشتر است."],
    "address": ["Enter the console’s full local network address.","Introduce la dirección completa de la consola en la red local.","Digite o endereço completo do console na rede local.","请输入主机的完整局域网地址。","Введите полный адрес консоли в локальной сети.","أدخل عنوان الجهاز الكامل على الشبكة المحلية.","Konsolun yerel ağdaki tam adresini gir.","Masukkan alamat lengkap konsol di jaringan lokal.","Saisissez l’adresse complète de la console sur le réseau local.","Gib die vollständige Adresse der Konsole im lokalen Netz ein.","Inserisci l’indirizzo completo della console nella rete locale.","نشانی کامل کنسول در شبکهٔ محلی را وارد کنید."],
    "lan_ip": ["Enter a local IP address.","Introduce una dirección IP local.","Digite um IP local.","请输入局域网 IP。","Введите локальный IP-адрес.","أدخل عنوان IP محليًا.","Yerel bir IP adresi gir.","Masukkan alamat IP lokal.","Saisissez une adresse IP locale.","Gib eine lokale IP-Adresse ein.","Inserisci un indirizzo IP locale.","یک نشانی IP محلی وارد کنید."],
    "invalid_data": ["Invalid field in the console data.","Hay un campo no válido en los datos de la consola.","Campo inválido nos dados do console.","主机数据中的字段格式无效。","Недопустимое поле в данных консоли.","حقل غير صالح في بيانات الجهاز.","Konsol verisinde geçersiz bir alan var.","Kolom data konsol tidak valid.","Champ non valide dans les données de la console.","Ungültiges Feld in den Konsolendaten.","Campo non valido nei dati della console.","یکی از فیلدهای دادهٔ کنسول نامعتبر است."],
    "number_range": ["A numeric value is outside the allowed range.","Un valor numérico está fuera del intervalo permitido.","Um número está fora da faixa permitida.","数值超出范围。","Число вне допустимого диапазона.","قيمة رقمية خارج النطاق المسموح.","Bir sayı izin verilen aralığın dışında.","Nilai angka di luar rentang.","Une valeur numérique est hors limites.","Ein Zahlenwert liegt außerhalb des zulässigen Bereichs.","Un numero è fuori dall’intervallo consentito.","مقدار عددی خارج از محدودهٔ مجاز است."],
    "invalid_time": ["Use a valid timestamp with a time zone.","Usa una fecha y hora válidas con zona horaria.","Use uma data e hora válidas com fuso horário.","请输入带时区的有效时间。","Укажите дату и время с часовым поясом.","أدخل وقتًا صالحًا يتضمن المنطقة الزمنية.","Saat dilimi içeren geçerli bir zaman gir.","Masukkan waktu valid beserta zona waktunya.","Utilisez une date et une heure valides avec un fuseau horaire.","Gib einen gültigen Zeitstempel mit Zeitzone an.","Usa data e ora valide con fuso orario.","زمان معتبری همراه با منطقهٔ زمانی وارد کنید."],
    "award_state": ["Invalid trophy grade or status.","Grado o estado de trofeo no válido.","Grau ou estado de troféu inválido.","奖杯等级或状态无效。","Неверный тип или статус приза.","فئة الجائزة أو حالتها غير صالحة.","Kupa derecesi veya durumu geçersiz.","Tingkat atau status trofi tidak valid.","Grade ou état du trophée non valide.","Ungültiger Trophäenrang oder -status.","Grado o stato del trofeo non valido.","درجه یا وضعیت تروفی نامعتبر است."],
    "schema": ["Choose a PSStats profile file (JSON).","Elige un archivo de perfil de PSStats (JSON).","Escolha um arquivo de perfil do PSStats (JSON).","请选择 PSStats 档案文件（JSON）。","Выберите файл профиля PSStats в формате JSON.","اختر ملفًا شخصيًا من PSStats بتنسيق JSON.","JSON biçiminde bir PSStats profil dosyası seç.","Pilih file profil PSStats (JSON).","Choisissez un fichier de profil PSStats au format JSON.","Wähle eine PSStats-Profildatei im JSON-Format.","Scegli un file del profilo PSStats in formato JSON.","یک فایل پروفایل PSStats با فرمت JSON انتخاب کنید."],
    "games_limit": ["A profile can contain up to 500 games.","Un perfil admite hasta 500 juegos.","Um perfil aceita até 500 jogos.","最多支持 500 款游戏。","В профиле может быть до 500 игр.","الحد الأقصى ٥٠٠ لعبة لكل ملف.","Bir profil en fazla 500 oyun içerebilir.","Profil dapat memuat hingga 500 game.","Un profil peut contenir jusqu’à 500 jeux.","Ein Profil kann bis zu 500 Spiele enthalten.","Un profilo può contenere fino a 500 giochi.","هر پروفایل می‌تواند تا ۵۰۰ بازی داشته باشد."],
    "game_id": ["A game ID is invalid or appears twice.","Un ID de juego no es válido o está duplicado.","Um ID de jogo é inválido ou está duplicado.","游戏编号无效或重复。","Недопустимый или повторяющийся ID игры.","معرّف اللعبة غير صالح أو مكرّر.","Oyun kimliği geçersiz veya yinelenmiş.","ID game tidak valid atau ganda.","Identifiant de jeu non valide ou en double.","Ungültige oder doppelte Spiel-ID.","ID di gioco non valido o duplicato.","شناسهٔ بازی نامعتبر یا تکراری است."],
    "platform": ["Invalid game platform.","Plataforma de juego no válida.","Plataforma de jogo inválida.","游戏平台无效。","Неизвестная игровая платформа.","منصة اللعبة غير صالحة.","Oyun platformu geçersiz.","Platform game tidak valid.","Plateforme de jeu non valide.","Ungültige Spielplattform.","Piattaforma di gioco non valida.","پلتفرم بازی نامعتبر است."],
    "set_id": ["Invalid trophy set ID.","ID del grupo de trofeos no válido.","ID do conjunto de troféus inválido.","奖杯组编号无效。","Неверный ID набора призов.","معرّف مجموعة الجوائز غير صالح.","Kupa seti kimliği geçersiz.","ID set trofi tidak valid.","Identifiant de liste de trophées non valide.","Ungültige Trophäensatz-ID.","ID del set di trofei non valido.","شناسهٔ مجموعهٔ تروفی نامعتبر است."],
    "days_limit": ["Daily records exceed 90 days.","Los registros diarios superan los 90 días.","Os registros diários excedem 90 dias.","逐日记录超过 90 天。","Дневные записи превышают 90 дней.","تتجاوز السجلات اليومية ٩٠ يومًا.","Günlük kayıtlar 90 günü aşıyor.","Catatan harian melebihi 90 hari.","Les relevés quotidiens dépassent 90 jours.","Die Tagesdaten umfassen mehr als 90 Tage.","I dati giornalieri superano i 90 giorni.","سوابق روزانه بیش از ۹۰ روز است."],
    "sessions_limit": ["A game has more than 200 sessions.","Un juego tiene más de 200 sesiones.","Um jogo tem mais de 200 sessões.","单款游戏的游玩记录超过 200 项。","У игры больше 200 сеансов.","للعبة أكثر من ٢٠٠ جلسة.","Bir oyunda 200’den fazla oturum var.","Satu game memiliki lebih dari 200 sesi.","Un jeu a plus de 200 sessions.","Ein Spiel hat mehr als 200 Sitzungen.","Un gioco ha più di 200 sessioni.","یک بازی بیش از ۲۰۰ جلسه دارد."],
    "trophy_list": ["The trophy list is invalid.","La lista de trofeos no es válida.","A lista de troféus é inválida.","奖杯列表无效。","Недопустимый список призов.","قائمة الجوائز غير صالحة.","Kupa listesi geçersiz.","Daftar trofi tidak valid.","La liste de trophées est incorrecte.","Die Trophäenliste ist ungültig.","L’elenco dei trofei non è valido.","فهرست تروفی‌ها نامعتبر است."],
    "duplicate": ["A trophy ID appears twice.","Un ID de trofeo está duplicado.","Um ID de troféu está duplicado.","奖杯 ID 重复。","ID приза повторяется.","معرّف جائزة مكرّر.","Bir kupa kimliği yinelenmiş.","ID trofi ganda.","Un identifiant de trophée est en double.","Eine Trophäen-ID ist doppelt vorhanden.","Un ID trofeo è duplicato.","یک شناسهٔ تروفی تکراری است."],
    "profile_size": ["The profile exceeds 2 MiB.","El perfil supera los 2 MiB.","O perfil excede 2 MiB.","档案超过 2 MiB。","Размер профиля превышает 2 МиБ.","يتجاوز حجم الملف ٢ ميبيبايت.","Profil 2 MiB sınırını aşıyor.","Profil melebihi 2 MiB.","Le profil dépasse 2 Mio.","Das Profil ist größer als 2 MiB.","Il profilo supera 2 MiB.","حجم پروفایل از ۲ مِبی‌بایت بیشتر است."],
    "service": [
        "No console game stats were found at this address.",
        "No se encontraron estadísticas de juego de la consola en esta dirección.",
        "Nenhuma estatística de jogo do console foi encontrada neste endereço.",
        "在此地址未找到主机的游戏统计。",
        "По этому адресу не найдена игровая статистика консоли.",
        "لم يُعثر على إحصاءات ألعاب الجهاز على هذا العنوان.",
        "Bu adreste konsolun oyun istatistikleri bulunamadı.",
        "Statistik permainan konsol tidak ditemukan di alamat ini.",
        "Aucune statistique de jeu de la console n’a été trouvée à cette adresse.",
        "Unter dieser Adresse wurden keine Spielstatistiken der Konsole gefunden.",
        "Nessuna statistica di gioco della console trovata a questo indirizzo.",
        "در این نشانی آماری از بازی‌های کنسول پیدا نشد.",
    ],
    "player_changed": ["The console player changed. Confirm the player and try again.","Ha cambiado el jugador de la consola. Confírmalo y vuelve a intentarlo.","O jogador do console mudou. Confirme e tente novamente.","主机玩家已切换，请确认后重试。","Игрок на консоли изменился. Подтвердите игрока и повторите попытку.","تغيّر اللاعب على الجهاز. أكّد اللاعب ثم حاول مجددًا.","Konsoldaki oyuncu değişti. Oyuncuyu onayla ve yeniden dene.","Pemain konsol berubah. Konfirmasi pemain dan coba lagi.","Le joueur de la console a changé. Vérifiez le joueur et réessayez.","Der Konsolenspieler hat gewechselt. Prüfe den Spieler und versuche es erneut.","Il giocatore della console è cambiato. Verificalo e riprova.","بازیکن کنسول تغییر کرد. بازیکن را بررسی و دوباره تلاش کنید."],
    "incomplete": ["Trophy data is incomplete. Try again.","Faltan datos de trofeos. Vuelve a intentarlo.","Dados de troféus incompletos. Tente novamente.","奖杯数据不完整，请重试。","Данные о призах неполные. Попробуйте ещё раз.","بيانات الجوائز غير مكتملة. أعد المحاولة.","Kupa verileri eksik. Tekrar dene.","Data trofi tidak lengkap. Coba lagi.","Données de trophées incomplètes. Réessayez.","Trophäendaten unvollständig. Versuche es erneut.","Dati dei trofei incompleti. Riprova.","داده‌های تروفی ناقص است. دوباره تلاش کنید."],
    "code": ["Invalid pairing code.","Código de vinculación no válido.","Código de pareamento inválido.","配对码无效。","Неверный код сопряжения.","رمز الاقتران غير صالح.","Eşleştirme kodu geçersiz.","Kode penyandingan tidak valid.","Code d’association non valide.","Ungültiger Kopplungscode.","Codice di abbinamento non valido.","کد اتصال نامعتبر است."],
    "unconfirmed": ["Pairing was not confirmed.","No se confirmó la vinculación.","O pareamento não foi confirmado.","绑定未获确认。","Сопряжение не подтверждено.","لم يُؤكّد الاقتران.","Eşleştirme onaylanmadı.","Penyandingan belum dikonfirmasi.","L’association n’a pas été confirmée.","Kopplung nicht bestätigt.","Abbinamento non confermato.","اتصال تأیید نشد."],
    "expired": ["The pairing code expired. Try again.","El código ha caducado. Vuelve a intentarlo.","O código expirou. Tente novamente.","配对码已过期，请重试。","Срок кода истёк. Попробуйте ещё раз.","انتهت صلاحية رمز الاقتران. أعد المحاولة.","Eşleştirme kodunun süresi doldu. Tekrar dene.","Kode penyandingan kedaluwarsa. Coba lagi.","Le code d’association a expiré. Réessayez.","Kopplungscode abgelaufen. Versuche es erneut.","Il codice è scaduto. Riprova.","کد اتصال منقضی شد. دوباره تلاش کنید."],
}


def m(key, lang="en"):
    return MESSAGES[key][LANG_CODES.index(lang)]


PACK = re.compile(r"NPWR\d{5}_\d{2}")
TITLE = re.compile(r"(?:PPSA|CUSA|PPCS|PCAS|PLAS|PCJS|PLJS)\d{5}(?:_\d{2})?")
GRADES = ("platinum", "gold", "silver", "bronze")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


local_http = build_opener(ProxyHandler({}), NoRedirect())
site_http = build_opener(NoRedirect())


class ProfileError(ValueError):
    def __init__(self, key):
        self.key = key
        super().__init__(m(key))


def check(condition, key):
    if not condition:
        raise ProfileError(key)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def bounded_json(response, size):
    data = response.read(size + 1)
    check(len(data) <= size, "size")
    return json.loads(data.decode("utf-8-sig"))


def lan_base(address):
    p = urlsplit(address)
    check(p.scheme in ("http", "https") and p.hostname and not p.username and not p.password
          and not p.query and not p.fragment and p.path in ("", "/"), "address")
    ip = ipaddress.ip_address(p.hostname)
    check((ip.is_private or ip.is_loopback) and not ip.is_multicast and not ip.is_unspecified, "lan_ip")
    return p.scheme + "://" + p.netloc


def get_json(base, path):
    request = Request(base + "/api/v1/" + path, headers={"Accept": "application/json"})
    with local_http.open(request, timeout=15) as response:
        return bounded_json(response, 4 * LIMIT)


def collection(value, field):
    if isinstance(value, dict):
        value = value.get(field, value.get("data"))
    check(isinstance(value, list), "invalid_data")
    return value


def clean_text(value, limit):
    check(isinstance(value, str) and len(value) <= limit, "invalid_data")
    return value.strip()


def integer(value, limit):
    check(type(value) is int and 0 <= value <= limit, "number_range")
    return value


def instant(value):
    check(isinstance(value, str), "invalid_time")
    d = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    check(d.tzinfo is not None, "invalid_time")
    return d.astimezone(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def award(raw):
    check(raw.get("grade") in (*GRADES, "unknown") and type(raw.get("earned")) is bool, "award_state")
    out = {"id": integer(raw["id"], 65535), "grade": raw["grade"], "earned": raw["earned"]}
    for key, limit in (("name", 512), ("detail", 4096)):
        if raw.get(key):
            out[key] = clean_text(raw[key], limit)
    if raw.get("hidden") is True:
        out["hidden"] = True
    if out["earned"] and raw.get("earnedAt"):
        out["earnedAt"] = instant(raw["earnedAt"])
    return out


def validate(doc):
    check(isinstance(doc, dict) and doc.get("schema") == SCHEMA, "schema")
    clean = {"schema": SCHEMA, "capturedAt": instant(doc.get("capturedAt")),
             "profileName": clean_text(doc.get("profileName") or "PS5 玩家", 120), "games": []}
    raw_games = doc.get("games")
    check(isinstance(raw_games, list) and len(raw_games) <= 500, "games_limit")
    seen = set()
    for g in raw_games:
        tid = clean_text(g["titleId"], 32).upper()
        check((TITLE.fullmatch(tid) or PACK.fullmatch(tid)) and tid not in seen, "game_id")
        check(g["platform"] in ("ps4", "ps5"), "platform")
        seen.add(tid)
        out = {"titleId": tid, "name": clean_text(g["name"], 512), "platform": g["platform"],
               "playtimeSec": integer(g["playtimeSec"], 10**9)}
        if g.get("npwr"):
            check(PACK.fullmatch(g["npwr"]), "set_id")
            out["npwr"] = g["npwr"]
        if PACK.fullmatch(tid) or g.get("trophyOnly") is True:
            out["trophyOnly"] = True
        if g.get("lastPlayed"):
            out["lastPlayed"] = instant(g["lastPlayed"])
        if "dailyPlaytime" in g:
            check(len(g["dailyPlaytime"]) <= 90, "days_limit")
            out["dailyPlaytime"] = [{"date": dt.date.fromisoformat(r["date"]).isoformat(),
                                     "seconds": integer(r["seconds"], 86400)} for r in g["dailyPlaytime"]]
        if "sessions" in g:
            check(len(g["sessions"]) <= 200, "sessions_limit")
            out["sessions"] = [{"start": instant(r["start"]), "end": instant(r["end"]),
                                "durationSec": integer(r["durationSec"], 86400)} for r in g["sessions"]]
        if g.get("trophies") is not None:
            t = g["trophies"]
            check(type(t["supported"]) is bool and isinstance(t["list"], list) and len(t["list"]) <= 400, "trophy_list")
            items = [award(r) for r in t["list"]]
            check(len({r["id"] for r in items}) == len(items), "duplicate")
            out["trophies"] = {"supported": t["supported"], "total": integer(t["total"], 400), "list": items}
            if "earned" in t:
                out["trophies"]["earned"] = integer(t["earned"], t["total"])
            if "counts" in t:
                out["trophies"]["counts"] = {grade: integer(t["counts"][grade], t["total"]) for grade in GRADES}
        clean["games"].append(out)
    check(len(encoded(clean)) <= LIMIT, "profile_size")
    return clean


def fetch_profile(console, include_hidden=False, expected_user=None):
    base = lan_base(console)
    health = get_json(base, "health")
    check(health.get("source") == "console" and health.get("ok") is True, "service")
    user = get_json(base, "profile").get("user") or {}
    check(user.get("id") and (expected_user is None or user["id"] == expected_user), "player_changed")
    games = []
    for raw in collection(get_json(base, "games"), "games"):
        tid = raw.get("titleId", "")
        if (raw.get("hidden") and not include_hidden) or not TITLE.fullmatch(tid):
            continue
        g = {"titleId": tid, "name": raw["name"], "platform": "ps4" if tid.startswith("CUSA") else "ps5",
             "playtimeSec": raw["playtimeSeconds"], "lastPlayed": raw["lastPlayedAt"]}
        sid = raw.get("trophySetId")
        if sid:
            check(PACK.fullmatch(sid), "set_id")
            info = get_json(base, "trophy-sets/" + sid)
            raw_rows = collection(get_json(base, "trophy-sets/" + sid + "/trophies"), "trophies")
            check(info.get("id") == sid and len(raw_rows) == info["total"], "incomplete")
            g["npwr"] = sid
            g["trophies"] = {"supported": True, "total": info["total"], "earned": info["earned"],
                             "list": [dict(t, detail=t.get("description")) for t in raw_rows]}
        games.append(g)
    check((get_json(base, "profile").get("user") or {}).get("id") == user["id"], "player_changed")
    return validate({"schema": SCHEMA, "capturedAt": health["capturedAt"], "profileName": user["name"], "games": games}), user["id"]


def post(path, payload, token=None):
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(SERVER + "/api/device/" + path, data=encoded(payload), headers=headers)
    with site_http.open(request, timeout=35) as response:
        return response.status, bounded_json(response, 8192)


def pair(lang="en"):
    _, challenge = post("start", {})
    code = challenge["userCode"]
    check(re.fullmatch("[A-HJ-NP-Z2-9]{8}", code), "code")
    print(m("pair_intro", lang), code, "\n" + SERVER + "/#/connect/" + code, flush=True)
    deadline = time.monotonic() + min(challenge["expiresIn"], 600)
    while time.monotonic() < deadline:
        status, result = post("poll", {"deviceCode": challenge["deviceCode"]})
        if status == 200 and result.get("token"):
            return result["token"]
        check(status == 202, "unconfirmed")
        time.sleep(max(2, min(10, challenge.get("interval", 4))))
    raise ProfileError("expired")


def main(argv=None):
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    probe = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    probe.add_argument("--lang", default="en")
    preference, _ = probe.parse_known_args(raw_argv)
    requested = preference.lang if preference.lang in LANG_CODES else "en"
    parser = argparse.ArgumentParser(description=m("description", requested))
    parser.add_argument("--lang", choices=LANG_CODES, default=requested, help=m("language", requested))
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--console", help=m("console_help", requested))
    inputs.add_argument("--input", type=Path, help=m("input_help", requested))
    parser.add_argument("--output", type=Path, help=m("output_help", requested))
    parser.add_argument("--sync", action="store_true", help=m("sync_help", requested))
    parser.add_argument("--watch", action="store_true", help=m("watch_help", requested))
    parser.add_argument("--include-hidden", action="store_true", help=m("include_help", requested))
    a = parser.parse_args(argv)
    if a.watch and not (a.console and a.sync):
        parser.error(m("watch_error", a.lang))
    try:
        if a.console:
            doc, user = fetch_profile(a.console, a.include_hidden)
        else:
            with a.input.open("rb") as f:
                doc = validate(bounded_json(f, LIMIT))
        if a.output:
            a.output.write_bytes(encoded(doc))
        print(m("summary", a.lang).format(name=doc['profileName'], games=len(doc['games']), bytes=len(encoded(doc))))
        if not a.sync:
            if not a.output:
                print(json.dumps(doc, ensure_ascii=False, indent=2))
            return 0
        print(m("send", a.lang) + (" " + m("send_watch", a.lang) if a.watch else ""))
        if input(m("confirm", a.lang)).strip() != "YES":
            return 0
        token = pair(a.lang)
        while True:
            post("sync", doc, token)
            print(m("synced", a.lang), flush=True)
            if not a.watch:
                break
            while True:
                time.sleep(900)
                try:
                    newer, _ = fetch_profile(a.console, a.include_hidden, user)
                except (URLError, TimeoutError):
                    print(m("retry_later", a.lang), flush=True)
                    continue
                if newer["games"] != doc["games"] or newer["profileName"] != doc["profileName"]:
                    doc = newer
                    break
        return 0
    except KeyboardInterrupt:
        return 0
    except HTTPError as exc:
        print(m("http_error", a.lang).format(code=exc.code), file=sys.stderr)
    except ProfileError as exc:
        print(m("failed", a.lang), m(exc.key, a.lang), file=sys.stderr)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(m("failed", a.lang), str(exc), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
