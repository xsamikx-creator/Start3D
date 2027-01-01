import { ORDER_WIDGET } from './widget.js';
// Start3D server: site assets + order API + Telegram bot webhook.
// Runs on Cloudflare Workers with a D1 database bound as DB.
//
// Secrets (Workers → Settings → Variables and Secrets):
//   BOT_TOKEN       — token from @BotFather
//   WEBHOOK_SECRET  — any long random string, protects /tg/webhook and /tg/setup
// Variables (wrangler.jsonc "vars"):
//   BOT_USERNAME    — bot username without @
//   ADMIN_TG_ID     — Telegram user ID of the owner (who may bind the operator chat)
//   CARD_TEXT       — card details shown to clients for the 50% deposit
//   DEPOSIT_PCT     — deposit percent
//   TL_CHAT_ID      — optional: a separate Telegram chat/channel for timelapses (default: the operators chat)

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS orders (
     id TEXT PRIMARY KEY, code TEXT NOT NULL, status TEXT NOT NULL,
     client TEXT NOT NULL, contact TEXT, ch TEXT, email TEXT, lang TEXT,
     tg_chat_id INTEGER, op_msg_id INTEGER,
     price INTEGER, lo INTEGER, hi INTEGER, reason TEXT,
     data TEXT, created_at INTEGER, updated_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS orders_chat ON orders(tg_chat_id)`,
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS phones (phone TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, name TEXT, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS free_apps (
     id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL, contact TEXT,
     link TEXT, idea TEXT, lang TEXT, status TEXT NOT NULL, tg_chat_id INTEGER, op_msg_id INTEGER, order_id TEXT, created_at INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS free_day_phone ON free_apps(day, phone)`,
  `CREATE TABLE IF NOT EXISTS cam_chunks (pid TEXT NOT NULL, t0 INTEGER NOT NULL, dur INTEGER, at INTEGER, data BLOB, PRIMARY KEY (pid, t0))`,
  `CREATE TABLE IF NOT EXISTS vid_seg (pid TEXT NOT NULL, n INTEGER NOT NULL, sess INTEGER, disc INTEGER, dur REAL, at INTEGER, data BLOB, PRIMARY KEY (pid, n))`,
  `CREATE TABLE IF NOT EXISTS vid_init (pid TEXT NOT NULL, sess INTEGER NOT NULL, at INTEGER, data BLOB, PRIMARY KEY (pid, sess))`,
  `CREATE TABLE IF NOT EXISTS timelapses (id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT, order_id TEXT, file_id TEXT, thumb_id TEXT, size INTEGER, dur REAL,
     started INTEGER, ended INTEGER, state TEXT, task TEXT, sent INTEGER DEFAULT 0, created_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS timelapses_order ON timelapses(order_id)`,
  `CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, pid TEXT NOT NULL, status TEXT NOT NULL, file_id TEXT, file_name TEXT,
     mat TEXT, color TEXT, qty INTEGER, grams REAL, minutes INTEGER, msg TEXT, op_msg_id INTEGER, created_at INTEGER, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS printers (id TEXT PRIMARY KEY, status TEXT, order_id TEXT, frame BLOB, frame_at INTEGER, watched_at INTEGER, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS hits (day TEXT NOT NULL, vid TEXT NOT NULL, src TEXT, live INTEGER DEFAULT 0, PRIMARY KEY (day, vid))`,
  `CREATE TABLE IF NOT EXISTS prints (id INTEGER PRIMARY KEY AUTOINCREMENT, pid TEXT, order_id TEXT, state TEXT, ended INTEGER)`,
  // shop and kids' courses: items filled in by operators in the panel; requests go to the operators' group
  `CREATE TABLE IF NOT EXISTS shop_items (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, cat TEXT, title TEXT NOT NULL, descr TEXT,
    price REAL, deposit REAL, days INTEGER, stock INTEGER, visible INTEGER DEFAULT 1, sort INTEGER DEFAULT 0, photo BLOB, photo_v INTEGER DEFAULT 0, updated_at INTEGER)`,
  // variants of one item (nozzle 0.2 / 0.4 / 0.8…): each with its own price, stock and photo
  `CREATE TABLE IF NOT EXISTS shop_vars (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, label TEXT NOT NULL, price REAL, stock INTEGER, photo BLOB, photo_v INTEGER DEFAULT 0, sort INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS shop_reqs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, data TEXT, created_at INTEGER)`,
  // an item's or course's title, description and photo in one language (az/ru/uk/en); an empty field falls back to the main one
  `CREATE TABLE IF NOT EXISTS shop_i18n (item_id INTEGER NOT NULL, lang TEXT NOT NULL, title TEXT, descr TEXT, photo BLOB, photo_v INTEGER DEFAULT 0, PRIMARY KEY (item_id, lang))`,
];
// Rate limits for what visitors can send (orders, files, applications): per IP address and time window.
const LIMITS = { shop: [[5, 3600e3], [15, 864e5]], hit: [[40, 3600e3]], order: [[6, 3600e3], [20, 864e5]], file: [[40, 3600e3]], free: [[3, 3600e3]], small: [[20, 3600e3]], tg: [[60, 3600e3]] };
async function limited(env, req, bucket) {
  const ip = req.headers.get('cf-connecting-ip') || 'x', t = now();
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM rl WHERE exp < ?').bind(t).run();
  for (const [max, win] of LIMITS[bucket]) {
    const w = Math.floor(t / win);
    const r = await env.DB.prepare('INSERT INTO rl(k,n,exp) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1 RETURNING n').bind(`${bucket}:${win}:${ip}:${w}`, (w + 1) * win).first();
    if (r.n > max) return json({ error: 'too_many', retry: Math.ceil(((w + 1) * win - t) / 60e3) }, 429);
  }
  return null;
}
let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  // columns added later to existing tables (an error just means the column is already there)
  for (const q of ['ALTER TABLE shop_items ADD COLUMN form TEXT']) await env.DB.prepare(q).run().catch(() => {});
  ready = true;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const now = () => Date.now();
const rnd = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const LANGS = ['az', 'ru', 'uk', 'en'];

/* ---------- bot texts [az, ru, uk, en] ---------- */
const TX = {
  hello: ['Salam! Bu Start3D botudur. Sifarişinizin statusları bura gələcək.\nSizin Telegram ID: {id}', 'Привет! Это бот Start3D. Сюда будут приходить статусы ваших заказов.\nВаш Telegram ID: {id}', 'Привіт! Це бот Start3D. Сюди надходитимуть статуси ваших замовлень.\nВаш Telegram ID: {id}', 'Hi! This is the Start3D bot. Your order updates will arrive here.\nYour Telegram ID: {id}'],
  linked: ['✅ Bot {id} sifarişinə qoşuldu. Hazırkı status: {st}.', '✅ Бот подключён к заказу {id}. Сейчас: {st}.', '✅ Бот підключено до замовлення {id}. Зараз: {st}.', '✅ The bot is linked to order {id}. Current status: {st}.'],
  bad_link: ['Bu link köhnədir və ya səhvdir. Sifariş səhifəsindən yenidən açın.', 'Ссылка устарела или неверна. Откройте её заново со страницы заказа.', 'Посилання застаріле або неправильне. Відкрийте його знову зі сторінки замовлення.', 'This link is outdated or wrong. Open it again from your order page.'],
  confirmed: ['💬 {id}: qiymət {p} AZN.\nÇapa başlamaq üçün {d} AZN köçürün:\n{card}\nTəyinatda yazın: {id}\nKöçürdükdən sonra çekin şəklini bura göndərin.', '💬 {id}: цена {p} AZN.\nЧтобы начать печать, переведите {d} AZN:\n{card}\nВ назначении укажите: {id}\nПосле перевода пришлите сюда фото чека.', '💬 {id}: ціна {p} AZN.\nЩоб почати друк, переказуйте {d} AZN:\n{card}\nУ призначенні вкажіть: {id}\nПісля переказу надішліть сюди фото чека.', '💬 {id}: price {p} AZN.\nTo start printing, transfer {d} AZN:\n{card}\nReference: {id}\nThen send a photo of the receipt here.'],
  receipt_ok: ['🧾 Çek alındı, operator yoxlayır.', '🧾 Чек получен, оператор проверяет.', '🧾 Чек отримано, оператор перевіряє.', '🧾 Receipt received; the operator is checking it.'],
  no_pay: ['Ödəniş gözləyən sifariş tapılmadı.', 'Не нашёл заказа, который ждёт оплаты.', 'Не знайшов замовлення, яке чекає оплати.', 'No order is waiting for payment.'],
  paid: ['✅ {id}: ödəniş alındı, sifariş növbədədir.', '✅ {id}: оплата получена, заказ в очереди.', '✅ {id}: оплату отримано, замовлення в черзі.', '✅ {id}: payment received, your order is queued.'],
  printing: ['🖨 {id}: çap başladı! Canlı baxın: {link}', '🖨 {id}: печать началась! Смотрите вживую: {link}', '🖨 {id}: друк почався! Дивіться наживо: {link}', '🖨 {id}: printing started! Watch live: {link}'],
  shot_client: ['📷 {id}: çap bitdi — kameradan son kadr. Operator detalı çıxarıb yoxlayır, tezliklə yazacağıq.', '📷 {id}: печать завершена — последний кадр с камеры. Оператор снимает деталь и проверяет её, скоро напишем.', '📷 {id}: друк завершено — останній кадр з камери. Оператор знімає деталь і перевіряє її, скоро напишемо.', '📷 {id}: printing is done — the camera\'s last frame. The operator is taking the part off and checking it, we will write soon.'],
  restarted: ['🔁 {id}: çapı yenidən başlatdıq ki, detal qüsursuz alınsın. Eyni linkdən canlı izləyin: {link}', '🔁 {id}: перезапустили печать, чтобы деталь вышла без брака. Следите вживую по той же ссылке: {link}', '🔁 {id}: перезапустили друк, щоб деталь вийшла без браку. Стежте наживо за тим самим посиланням: {link}', '🔁 {id}: we restarted the print so the part comes out flawless. Watch live at the same link: {link}'],
  ready: ['📦 {id} hazırdır! Təhvil zamanı qalıq: {r} AZN.', '📦 {id} готов! Остаток при получении: {r} AZN.', '📦 {id} готове! Залишок під час отримання: {r} AZN.', '📦 {id} is ready! Balance on collection: {r} AZN.'],
  done: ['🙏 {id} təhvil verildi. Təşəkkür edirik!', '🙏 {id} выдан. Спасибо!', '🙏 {id} видано. Дякуємо!', '🙏 {id} collected. Thank you!'],
  rejected: ['❌ {id} rədd edildi: {w}.', '❌ {id} отклонён: {w}.', '❌ {id} відхилено: {w}.', '❌ {id} rejected: {w}.'],
  hello_hint: ['Sifarişi qoşmaq üçün sifariş səhifəsindəki düyməni basın və ya mənə sifariş kodunu göndərin, məsələn: S3D-1032 abc123', 'Чтобы подключить заказ, нажмите кнопку на странице заказа или пришлите мне код заказа, например: S3D-1032 abc123', 'Щоб підключити замовлення, натисніть кнопку на сторінці замовлення або надішліть мені код, наприклад: S3D-1032 abc123', 'To link an order, press the button on the order page or send me the order code, e.g. S3D-1032 abc123'],
  tl_caption: ['🎞 {id}: çapınızın timelapse-i', '🎞 {id}: таймлапс вашей печати', '🎞 {id}: таймлапс вашого друку', '🎞 {id}: timelapse of your print'],
  ready_photo: ['📦 {id} hazırdır! Budur hazır detal. Təhvil zamanı qalıq: {r} AZN.', '📦 {id} готов! Вот ваша деталь. Остаток при получении: {r} AZN.', '📦 {id} готове! Ось ваша деталь. Залишок під час отримання: {r} AZN.', '📦 {id} is ready! Here is your part. Balance on collection: {r} AZN.'],
  phone_ask: ['📞 Nömrənizlə Start3D-də sifariş verildi: {id} «{name}», ad: {client}. Bu sizsiniz?', '📞 На ваш номер оформлен заказ в Start3D: {id} «{name}», имя: {client}. Это вы?', '📞 На ваш номер оформлено замовлення в Start3D: {id} «{name}», ім\'я: {client}. Це ви?', '📞 An order was placed at Start3D with your number: {id} "{name}", name: {client}. Was it you?'],
  phone_yes: ['Bəli, mənimdir', 'Да, это мой заказ', 'Так, це моє', 'Yes, it is mine'],
  phone_no: ['Xeyr, mən deyiləm', 'Нет, это не я', 'Ні, це не я', 'No, not me'],
  linked_other: ['Bu sifariş artıq başqa Telegram hesabına bağlanıb. Sizinkidirsə, operatora yazın: @strt3d', 'Этот заказ уже привязан к другому аккаунту Telegram. Если заказ ваш — напишите оператору: @strt3d', 'Це замовлення вже прив\'язане до іншого акаунта Telegram. Якщо воно ваше — напишіть оператору: @strt3d', 'This order is already linked to another Telegram account. If it is yours, message the operator: @strt3d'],
  received: ['📥 {id} sifarişi alındı: {name}. Operator 2 saat ərzində yoxlayacaq.', '📥 Заказ {id} принят: {name}. Оператор проверит его в течение 2 часов.', '📥 Замовлення {id} прийнято: {name}. Оператор перевірить його протягом 2 годин.', '📥 Order {id} received: {name}. An operator will check it within 2 hours.'],
  ask_phone: ['Nömrənizi paylaşın — bu nömrə ilə bütün sifarişlər avtomatik bura gələcək, linksiz.', 'Поделитесь номером — тогда все заказы на этот номер будут приходить сюда автоматически, без ссылок.', 'Поділіться номером — тоді всі замовлення на цей номер надходитимуть сюди автоматично, без посилань.', 'Share your number and every order with this number will arrive here automatically, no links needed.'],
  share_btn: ['📱 Nömrəni paylaş', '📱 Поделиться номером', '📱 Поділитися номером', '📱 Share my number'],
  phone_ok: ['✅ Nömrə yadda saxlanıldı. {n} nömrəsinə olan sifarişlər bura gələcək.', '✅ Номер сохранён. Заказы на номер {n} будут приходить сюда.', '✅ Номер збережено. Замовлення на номер {n} надходитимуть сюди.', '✅ Number saved. Orders with {n} will arrive here.'],
  phone_own: ['Yalnız öz nömrənizi düymə ilə göndərin.', 'Отправьте свой номер кнопкой ниже.', 'Надішліть свій номер кнопкою нижче.', 'Please send your own number with the button below.'],
  accept_btn: ['✅ Qəbul edirəm', '✅ Принимаю', '✅ Приймаю', '✅ Accept'],
  question_btn: ['❓ Sualım var', '❓ Есть вопрос', '❓ Є запитання', '❓ I have a question'],
  ask_question: ['Nə xoşunuza gəlmədi? Bu mesaja cavab olaraq yazın.', 'Что не так? Напишите ответом на это сообщение.', 'Що не так? Напишіть відповіддю на це повідомлення.', 'What’s wrong? Reply to this message.'],
  accepted: ['Təşəkkürlər! Qəbul qeyd olundu.', 'Спасибо! Приёмку отметили.', 'Дякуємо! Приймання відмічено.', 'Thanks! Marked as accepted.'],
  question_sent: ['Sualınız operatora göndərildi, cavab bura gələcək.', 'Вопрос отправлен оператору, ответ придёт сюда.', 'Запитання надіслано оператору, відповідь надійде сюди.', 'Your question was sent; the answer will arrive here.'],
  op_answer: ['💬 Operator ({id}): {t}', '💬 Оператор ({id}): {t}', '💬 Оператор ({id}): {t}', '💬 Operator ({id}): {t}'],
  reprint: ['🔁 {id} pulsuz yenidən çap olunacaq, sifariş yenə növbədədir.', '🔁 {id} перепечатаем бесплатно, заказ снова в очереди.', '🔁 {id} передрукуємо безкоштовно, замовлення знову в черзі.', '🔁 We will reprint {id} for free; it is back in the queue.'],
  none: ['Hələ sifarişiniz yoxdur.', 'Заказов пока нет.', 'Замовлень поки немає.', 'No orders yet.'],
  open: ['Sifarişi aç', 'Открыть заказ', 'Відкрити замовлення', 'Open order'],
  st_review: ['yoxlamada', 'на проверке', 'на перевірці', 'in review'],
  st_pay: ['ödəniş gözləyir', 'ждёт оплаты', 'чекає оплати', 'awaiting payment'],
  st_paycheck: ['ödəniş yoxlanır', 'проверка оплаты', 'перевірка оплати', 'checking payment'],
  st_queue: ['növbədə', 'в очереди', 'у черзі', 'queued'],
  st_printing: ['çap olunur', 'печатается', 'друкується', 'printing'],
  st_post: ['emal', 'постобработка', 'обробка', 'finishing'],
  st_ready: ['hazır', 'готов', 'готове', 'ready'],
  st_done: ['təhvil verildi', 'выдан', 'видано', 'collected'],
  st_rejected: ['rədd edildi', 'отклонён', 'відхилено', 'rejected'],
  free_ok: ['🎁 Pulsuz çap üçün müraciətiniz №{n} qəbul edildi. Qalibi bu gün saat 20:00-da seçirik — nəticə bura gələcək.', '🎁 Заявка №{n} на бесплатную печать принята. Победителя выбираем сегодня в 20:00 — результат придёт сюда.', '🎁 Заявку №{n} на безкоштовний друк прийнято. Переможця обираємо сьогодні о 20:00 — результат надійде сюди.', '🎁 Free print application #{n} received. We draw the winner today at 20:00 Baku time — the result will arrive here.'],
  free_won: ['🎉 Təbrik edirik! Bu günün pulsuz çapını siz qazandınız. Sifariş {id} növbəyə əlavə olundu — çapa canlı baxa bilərsiniz.', '🎉 Поздравляем! Бесплатная печать дня — ваша. Заказ {id} уже в очереди, печать можно будет смотреть вживую.', '🎉 Вітаємо! Безкоштовний друк дня — ваш. Замовлення {id} уже в черзі, друк можна буде дивитися наживо.', '🎉 Congratulations! Today\'s free print is yours. Order {id} is queued — you can watch it print live.'],
  free_approved: ['✅ Müraciətiniz №{n} təsdiqləndi və {d} saat 20:00 seçiminə daxil edildi. Qalibi seçən kimi cavab bura gələcək. Uğurlar! 🍀', '✅ Ваша заявка №{n} одобрена и участвует в розыгрыше {d} в 20:00. Как только выберем победителя — вы получите ответ сюда. Желаем удачи! 🍀', '✅ Вашу заявку №{n} схвалено, вона бере участь у розіграші {d} о 20:00. Щойно оберемо переможця — ви отримаєте відповідь сюди. Бажаємо удачі! 🍀', '✅ Your application #{n} is approved and is in the {d} draw at 20:00. As soon as we pick the winner, you\'ll get an answer here. Good luck! 🍀'],
  free_lost: ['Bu gün qalib başqası oldu. Sabah yenidən müraciət edin — hər gün yeni qalib! Məsləhət: kiçik, maraqlı model şansı artırır.', 'Сегодня повезло другому. Подайте заявку завтра — каждый день новый победитель! Совет: небольшая интересная модель повышает шансы.', 'Сьогодні пощастило іншому. Подайте заявку завтра — щодня новий переможець! Порада: невелика цікава модель підвищує шанси.', 'Someone else won today. Apply again tomorrow — a new winner every day! Tip: a small, interesting model improves your chances.'],
  free_moved: ['Bu gün cəmi bir iştirakçı oldu, ona görə tirajı sabaha keçirdik — müraciətiniz sabahkı tirajda iştirak edir.', 'Сегодня был всего один участник, поэтому розыгрыш перенесён на завтра — ваша заявка участвует в завтрашнем розыгрыше.', 'Сьогодні був лише один учасник, тому розіграш перенесено на завтра — ваша заявка бере участь у завтрашньому розіграші.', 'There was only one entry today, so the draw moves to tomorrow — your entry takes part in tomorrow\'s draw.'],
  free_no: ['Bu günün müraciəti qaydalara uyğun gəlmədi (ölçü, çəki və ya məzmun). Sabah başqa modellə cəhd edin.', 'Сегодняшняя заявка не подошла под правила (размер, вес или содержание). Попробуйте завтра с другой моделью.', 'Сьогоднішня заявка не підійшла під правила (розмір, вага чи зміст). Спробуйте завтра з іншою моделлю.', 'Today\'s application didn\'t fit the rules (size, weight or content). Try again tomorrow with another model.'],
  me_phone: ['Botda saxlanmış nömrəniz: {p}. Bu nömrə ilə sifarişlər avtomatik bura gəlir (indi qoşulu: {n}). Saytda eyni nömrəni yazın.', 'Ваш номер в боте: {p}. Заказы на этот номер приходят сюда автоматически (сейчас привязано: {n}). На сайте указывайте этот же номер.', 'Ваш номер у боті: {p}. Замовлення на цей номер надходять сюди автоматично (зараз прив\'язано: {n}). На сайті вказуйте цей самий номер.', 'Your number in the bot: {p}. Orders with this number arrive here automatically (linked now: {n}). Use the same number on the site.'],
  me_none: ['Nömrəniz hələ saxlanmayıb. Aşağıdakı düyməni basın — bundan sonra bu nömrəyə olan sifarişlər özü gələcək.', 'Номер ещё не сохранён. Нажмите кнопку ниже — после этого заказы на ваш номер будут приходить сами.', 'Номер ще не збережено. Натисніть кнопку нижче — після цього замовлення на ваш номер надходитимуть самі.', 'Your number is not saved yet. Press the button below — then orders with your number will arrive by themselves.'],
  rj_geo: ['model çapa yararsızdır', 'модель непригодна для печати', 'модель непридатна для друку', 'model is not printable'],
};
const tx = (k, lang, v = {}) => {
  let s = (TX[k] || [k])[Math.max(0, LANGS.indexOf(lang))] ?? TX[k][1];
  for (const [a, b] of Object.entries(v)) s = s.split('{' + a + '}').join(b);
  return s;
};
// Azerbaijani numbers compared by their last 9 digits: +994 50 123 45 67 = 050 123 45 67 = 501234567.
const normPhone = (p) => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('994')) d = d.slice(3); return d.replace(/^0+/, '').slice(-9); };
/* ---------- live order card in the client's chat (Telegram HTML widget, Bot API 10.4) ---------- */
const WIDGET_L = {
  az: { order: 'Sifariş', pcs: 'əd.', paused: 'Fasilə', printed: 'Çap olundu', ready: 'Hazırdır', done: 'Verildi', layer: 'qat', going: 'çap gedir', left: 'qalıb', h: 'saat', min: 'dəq', check: 'Operator detalı çıxarıb yoxlayır', pick: 'Götürə bilərsiniz', restart: 'Çapı yenidən başladırıq', steps: ['Çap', 'Yoxlama', 'Hazır'], open: 'Sifarişi aç', upd: 'yeniləndi' },
  ru: { order: 'Заказ', pcs: 'шт.', paused: 'Пауза', printed: 'Напечатано', ready: 'Готов', done: 'Выдан', layer: 'слой', going: 'идёт печать', left: 'осталось', h: 'ч', min: 'мин', check: 'Оператор снимает и проверяет деталь', pick: 'Можно забирать', restart: 'Перезапускаем печать', steps: ['Печать', 'Проверка', 'Готов'], open: 'Открыть заказ', upd: 'обновлено' },
  uk: { order: 'Замовлення', pcs: 'шт.', paused: 'Пауза', printed: 'Надруковано', ready: 'Готово', done: 'Видано', layer: 'шар', going: 'іде друк', left: 'залишилось', h: 'год', min: 'хв', check: 'Оператор знімає і перевіряє деталь', pick: 'Можна забирати', restart: 'Перезапускаємо друк', steps: ['Друк', 'Перевірка', 'Готово'], open: 'Відкрити замовлення', upd: 'оновлено' },
  en: { order: 'Order', pcs: 'pcs', paused: 'Paused', printed: 'Printed', ready: 'Ready', done: 'Handed over', layer: 'layer', going: 'printing', left: 'left', h: 'h', min: 'min', check: 'The operator is taking the part off and checking it', pick: 'Ready for pick-up', restart: 'Restarting the print', steps: ['Print', 'Check', 'Ready'], open: 'Open order', upd: 'updated' },
};
// What the card shows (chat_data, ≤1024 bytes): the order and, while printing, the printer's live state.
async function widgetData(env, origin, o) {
  const d = JSON.parse(o.data || '{}');
  const x = { id: o.id, n: clip(d.name || '', 40), m: d.mat || '', q: d.qty || 1, pr: d.printer ? printerName(d.printer) : '', u: `${origin}/?t=${o.id}-${o.code}`, t: now() };
  x.s = ['printing', 'post', 'ready', 'done'].includes(o.status) ? o.status : 'done';
  if (o.status === 'printing' && d.printer) {
    const r = await env.DB.prepare('SELECT status, order_id FROM printers WHERE id=?').bind(d.printer).first();
    const st = r?.order_id === o.id ? JSON.parse(r.status || '{}') : {};
    x.p = st.percent || 0; x.l = st.layer || 0; x.L = st.layers || 0; x.r = Math.round(st.remaining || 0);
    if (['FAILED', 'PAUSE'].includes(st.state)) x.s = 'failed';
  }
  return JSON.stringify(x);
}
// Sent once when printing starts (next to the usual text message, which stays for older Telegram apps).
async function widgetSend(env, origin, o) {
  if (!o.tg_chat_id) return;
  const L = WIDGET_L[langOf(o.lang)];
  const r = await tg(env, 'sendWidget', { chat_id: o.tg_chat_id, html: ORDER_WIDGET.replace('__L__', JSON.stringify(L)), allow_queries: true,
    caption: `🖨 ${o.id}: ${L.going} — ${env.PUBLIC_ORIGIN || origin}/?t=${o.id}-${o.code}`, chat_data: await widgetData(env, origin, o) });
  if (!r.ok) { // tell the owner once per kind of error, so a refusal by Telegram doesn't go unnoticed
    console.log('sendWidget', o.id, r.description);
    const adm = await adminId(env), was = await kvGet(env, 'wdg_err');
    await kvSet(env, 'wdg_err', r.description || '?');
    if (adm && was !== (r.description || '?')) await tg(env, 'sendMessage', { chat_id: Number(adm), text: `⚠️ Карточка заказа ${o.id} в Telegram не отправилась: ${r.description || r.error_code}\nКлиент получил обычное сообщение со ссылкой. Проверка: /widget` });
    return;
  }
  await kvSet(env, 'wdg:' + o.id, JSON.stringify({ c: o.tg_chat_id, m: r.result.message_id, at: now() }));
  await kvSet(env, `wdgm:${o.tg_chat_id}:${r.result.message_id}`, o.id);
}
// Keeps the card current: on every status change, and while printing at most every 20 s.
async function widgetUpdate(env, origin, o, force = false) {
  const w = JSON.parse((await kvGet(env, 'wdg:' + o.id)) || 'null');
  if (!w || (!force && now() - w.at < 20000)) return;
  w.at = now(); await kvSet(env, 'wdg:' + o.id, JSON.stringify(w));
  await tg(env, 'editMessageWidgetData', { chat_id: w.c, message_id: w.m, chat_data: await widgetData(env, origin, o) });
}
// The card's ↻ button and its quiet refresh when it appears on screen.
async function onWidgetQuery(env, q, origin) {
  const id = await kvGet(env, `wdgm:${q.chat?.id}:${q.message_id}`);
  const o = id && (await getOrder(env, id));
  const data = o && String(o.tg_chat_id) === String(q.from?.id) ? await widgetData(env, origin, o) : '';
  await tg(env, 'answerWidgetQuery', { widget_query_id: q.id, data });
}
const langOf = (code) => (LANGS.includes((code || '').slice(0, 2)) ? code.slice(0, 2) : 'ru');

/* ---------- Telegram API ---------- */
async function tg(env, method, body) {
  if (!env.BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN is not set' };
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}
async function kvGet(env, k) { const r = await env.DB.prepare('SELECT v FROM kv WHERE k=?').bind(k).first(); return r ? r.v : null; }
async function kvSet(env, k, v) { await env.DB.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, String(v)).run(); }

const MIN_ORDER = 10; // AZN, the smallest paid order (Dec 2026: 10 AZN)
// catalog price list (AZN) — the site shows the same numbers, but only these are charged
const CATALOG_PRICES = { cat_stand: 15, cat_hooks: 15, cat_pot: 22, cat_esp: 15, cat_mdb: 16, cat_head: 18 };
const deposit = (env, price) => Math.round((price * (Number(env.DEPOSIT_PCT) || 50)) / 100);
const orderUrl = (origin, o) => `${origin}/#track-${o.id}-${o.code}`;
// "Open" buttons in clients' private chats open the site inside Telegram (Mini App); ?t= survives Telegram's own #tgWebAppData hash.
const openBtn = (origin, o, lang) => ({ text: tx('open', lang ?? o.lang), web_app: { url: `${origin}/?t=${o.id}-${o.code}` } });
// Telegram Mini App launch data: valid only when signed with our bot token (and not older than a day).
async function tgInitUser(env, init) {
  if (!init || !env.BOT_TOKEN) return null;
  const q = new URLSearchParams(String(init)), hash = q.get('hash'); if (!hash) return null;
  q.delete('hash');
  const dcs = [...q.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const enc = new TextEncoder(), hm = async (key, msg) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), typeof msg === 'string' ? enc.encode(msg) : msg));
  const sig = [...(await hm(enc.encode('WebAppData'), env.BOT_TOKEN).then((k) => hm(k, dcs)))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sig !== hash || now() / 1000 - (+q.get('auth_date') || 0) > 86400) return null;
  try { const u = JSON.parse(q.get('user') || 'null'); return u?.id ? u : null; } catch { return null; }
}
async function isOpMember(env, uid) {
  if (String(uid) === String(await adminId(env))) return true;
  const opChat = await kvGet(env, 'operator_chat');
  if (!opChat) return false;
  const cm = await tg(env, 'getChatMember', { chat_id: Number(opChat), user_id: uid });
  return cm.ok && ['creator', 'administrator', 'member'].includes(cm.result.status);
}
const OP_TOKEN_DAYS = 7; // a panel login lasts a week; inside Telegram it renews itself on every open
async function newOpToken(env, u) {
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'optok:%' AND json_extract(v,'$.exp') < ?").bind(now()).run();
  const tok = rnd(24);
  await kvSet(env, 'optok:' + tok, JSON.stringify({ name: clip(u.first_name || 'Оператор', 30), uid: u.id, exp: now() + OP_TOKEN_DAYS * 864e5, chk: now() }));
  return tok;
}
// The panel opened as a Mini App: Telegram vouches for the user, the operators group decides access.
async function tgOpAuth(env, req) {
  const b = await req.json().catch(() => ({}));
  const u = await tgInitUser(env, b.init);
  if (!u) return json({ error: 'bad_init' }, 403);
  if (!(await isOpMember(env, u.id))) return json({ error: 'Панель доступна только участникам группы операторов' }, 403);
  return json({ ok: true, tok: await newOpToken(env, u), name: u.first_name || '' });
}
// Operators get a «Панель» button next to the message field in their private chat with the bot (Telegram allows
// such Mini App buttons only in private chats). Set once per person: when they write in the operators group or to the bot.
async function opMenuButton(env, origin, chat, from) {
  if (!from.id || from.is_bot) return;
  const opChat = await kvGet(env, 'operator_chat');
  const inGroup = opChat && String(chat.id) === String(opChat);
  if (!inGroup && chat.type !== 'private') return;
  const k = 'opmenu:' + from.id, v = +((await kvGet(env, k)) || 0);
  if (v > 0 || (v < 0 && now() + v < 864e5)) return; // done, or checked within a day and not an operator
  if (!inGroup && !(await isOpMember(env, from.id))) return kvSet(env, k, -now());
  const r = await tg(env, 'setChatMenuButton', { chat_id: from.id, menu_button: { type: 'web_app', text: '🖥 Панель', web_app: { url: `${origin}/?ops=1` } } });
  if (r.ok) await kvSet(env, k, now());
}
async function tgMyOrders(env, req) {
  const b = await req.json().catch(() => ({}));
  const u = await tgInitUser(env, b.init);
  if (!u) return json({ error: 'bad_init' }, 403);
  const rs = await env.DB.prepare("SELECT id, code FROM orders WHERE tg_chat_id=? AND status!='rejected' ORDER BY created_at DESC LIMIT 20").bind(u.id).all();
  return json({ ok: true, name: u.first_name || '', orders: rs.results });
}

async function getOrder(env, id) { return env.DB.prepare('SELECT * FROM orders WHERE id=?').bind(id).first(); }
async function setStatus(env, id, fields) {
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE orders SET ${keys.map((k) => k + '=?').join(', ')}, updated_at=? WHERE id=?`)
    .bind(...keys.map((k) => fields[k]), now(), id).run();
  return getOrder(env, id);
}

async function notifyClient(env, origin, o, key, extra = {}) {
  if (!o.tg_chat_id) return;
  const rest = o.price ? o.price - deposit(env, o.price) : 0;
  const text = tx(key, o.lang, {
    id: o.id, p: o.price ?? '', d: o.price ? deposit(env, o.price) : '', r: rest,
    card: env.CARD_TEXT || '(реквизиты уточнит оператор)', link: orderUrl(origin, o), ...extra,
  });
  await tg(env, 'sendMessage', {
    chat_id: o.tg_chat_id, text,
    reply_markup: { inline_keyboard: [[openBtn(origin, o)]] },
  });
}

/* ---------- operator chat ---------- */
function opText(o) {
  const d = JSON.parse(o.data || '{}');
  const price = o.price ? `${o.price} AZN` : o.lo ? `${o.lo}–${o.hi} AZN (оценка сайта — проверьте в слайсере)` : 'считает оператор';
  return [
    `<b>${esc(o.id)}</b> · ${esc(statusRu(o.status))}`,
    `${esc(d.name || '—')} · ${esc(d.mat || '')} ${esc(d.colorName || '')} · ${d.qty || 1} шт.`,
    d.grams ? `≈ ${Math.round(d.grams)} г · ≈ ${(d.hours || 0).toFixed(1)} ч` : '',
    d.check ? `Проверка: ${esc(d.check)}` : '',
    d.scale ? `📐 <b>Масштаб ${d.scale}%</b> (равномерно по всем осям) — большая сторона ≈ ${d.sizeMm} мм. Файл загружен в исходном размере: задайте масштаб в слайсере.` : '',
    d.byOp ? `🧮 Создал оператор ${esc(d.byOp)} по расчёту из слайсера: ${d.grams || 0} г, ${d.hours || 0} ч${d.calc?.cost ? `, себестоимость ≈ ${d.calc.cost} AZN` : ''}` : '',
    d.link ? `🔗 <a href="${esc(d.link).replace(/"/g, '&quot;')}">Модель по ссылке</a> — скачайте, проверьте лицензию (модели с запретом коммерческого использования за деньги печатать нельзя)` : '',
    d.comment ? `Комментарий: «${esc(d.comment)}»` : '',
    d.files?.length ? `📎 Файлы: ${d.files.map((f) => esc(f.name)).join(', ')} (ниже в чате)` : '',
    d.receipt ? '🧾 Чек приложен (ниже в чате)' : '',
    d.sup ? '🧩 По модели нужны поддержки (сайт заложил +12% пластика)' : '',
    d.deliv ? '🚚 Курьер по Баку: +3 AZN (входит в цену)' : '🏠 Самовывоз',
    d.free ? '🎁 <b>Бесплатная печать дня</b> — цена 0, лимит 108 г / 4 ч, PLA' : '',
    d.phoneAsk ? '📞 Telegram по номеру ещё не подтвердил, что заказ его' : '',
    d.phoneDenied ? '⚠️ <b>Владелец номера ответил, что заказ не его</b>' : '',
    d.disc ? `Скидка, заявленная клиентом: −${d.discPct || 0}% (${esc(d.disc)}) — проверьте` : '',
    d.nth ? (d.nth % 5 === 0 ? `🎉 <b>${d.nth}-й заказ клиента</b> — положена скидка −30%` : `Заказ клиента №${d.nth} по этому номеру`) : '',
    d.kids ? '🧸 Детская игрушка (−15%)' : '',
    d.student ? '🎓 Студент (−15%) — проверить студенческий при выдаче' : '',
    `Клиент: ${esc(o.client)} · ${esc(o.contact || '')}`,
    `Уведомления: ${o.ch === 'email' ? 'email ' + esc(o.email || '') : o.tg_chat_id ? 'Telegram ✓' : 'Telegram (бот ещё не подключён)'}`,
    `Цена: <b>${price}</b>`,
    d.printer ? `Принтер: ${esc(printerName(d.printer))}` : '',
    o.reason ? `Причина отказа: ${esc(o.reason)}` : '',
    d.accept === 'ok' ? '✅ Клиент принял деталь' : d.accept === 'issue' ? `❓ Вопрос клиента: «${esc(d.issueText)}»` : d.accept === 'reprint' ? `🔁 Перепечатка №${d.reprints || 1}` : '',
    d.answer ? `💬 Ответ: ${esc(d.answer)}` : '',
  ].filter(Boolean).join('\n');
}
// Print farm. Ids must match "id" in bridge/config.json on the workshop computer.
const PRINTERS = [
  { id: 'a1-1', name: 'A1', auto: true }, // 192.168.0.107, own camera 192.168.0.102
  { id: 'a1-2', name: 'A2', auto: true }, // 192.168.0.111 (the first printer), Imou camera 192.168.0.110
  { id: 'a2l', name: 'A2L' }, // 192.168.0.116, Tapo C110 camera 192.168.0.115 (it was on the Ender 3 V3)
  { id: 'a1-mini', name: 'A1 Mini' }, // on the way: add ip/serial/access code in bridge/config.json when it arrives
  // Ender 3 V3 sold (Dec 2026). K2 Plus sold (Dec 2026); the site still offers big parts and ABS/ASA (done on a closed printer)
];
const SOLD = { ender: 'Ender 3 V3', k2: 'K2 Plus' }; // names for their old orders
const printerName = (pid) => PRINTERS.find((p) => p.id === pid)?.name || SOLD[pid] || pid;
const STATUS_RU = { review: 'ждёт проверки', pay: 'ждёт оплаты', paycheck: 'проверить оплату', queue: 'в очереди', printing: 'печатается', post: 'постобработка', ready: 'готов к выдаче', done: 'выдан', rejected: 'отклонён' };
const statusRu = (s) => STATUS_RU[s] || s;
function opButtons(o) {
  const b = (text, data) => ({ text, callback_data: `${data}:${o.id}` });
  const p = o.price || (o.lo ? Math.round((o.lo + o.hi) / 2) : 20);
  switch (o.status) {
    case 'review': return [[b('−2', 'm'), b(`✅ Подтвердить ${p} AZN`, 'c'), b('+2', 'pl')], [b('✏️ Своя цена', 'pe'), b('❌ Отклонить', 'r')]];
    case 'pay': case 'paycheck': return [[b('💰 Оплата получена', 'p')]];
    case 'queue': return [[b('🖨 Печать началась', 's')]]; // auto print ('a') is switched off for now
    case 'printing': return [[b('📸 Готово — сделать фото', 'd')], [b('🔁 Перезапустить печать', 'rs')]];
    case 'post': return [[b('📸 Готово — сделать фото', 'd'), b('Без фото', 'dn')], [b('🔁 Перезапустить печать', 'rs')]];
    case 'ready': return [[b('🙏 Выдан', 'g'), b('🔁 Перепечатать', 'rp')]];
    default: return [];
  }
}
// Show the model page preview (picture, title) for link orders; no preview otherwise.
function linkPreview(o) {
  const link = JSON.parse(o.data || '{}').link;
  return link ? { url: link, prefer_large_media: true, show_above_text: true } : { is_disabled: true };
}
async function postToOperators(env, o) {
  const chat = await kvGet(env, 'operator_chat');
  if (!chat) return;
  const r = await tg(env, 'sendMessage', { chat_id: Number(chat), text: opText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: opButtons(o) }, link_preview_options: linkPreview(o) });
  if (r.ok) await env.DB.prepare('UPDATE orders SET op_msg_id=? WHERE id=?').bind(r.result.message_id, o.id).run();
}
async function refreshOperatorMsg(env, o) {
  const chat = await kvGet(env, 'operator_chat');
  if (!chat || !o.op_msg_id) return postToOperators(env, o);
  await tg(env, 'editMessageText', { chat_id: Number(chat), message_id: o.op_msg_id, text: opText(o), parse_mode: 'HTML', reply_markup: { inline_keyboard: opButtons(o) }, link_preview_options: linkPreview(o) });
}

/* ---------- API ---------- */
async function createOrder(env, req, origin) {
  const b = await req.json().catch(() => null);
  if (!b) return json({ error: 'bad_json' }, 400);
  const client = clip(b.client, 16), contact = clip(b.contact, 40);
  if (!client) return json({ error: 'need_name' }, 400);
  if (contact.replace(/\D/g, '').length < 7) return json({ error: 'need_contact' }, 400);
  const ch = b.ch === 'email' ? 'email' : 'tg';
  const email = ch === 'email' ? clip(b.email, 120) : null;
  if (ch === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'need_email' }, 400);
  const seq = await env.DB.prepare("INSERT INTO kv(k,v) VALUES('seq','1031') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1 RETURNING v").first();
  const id = 'S3D-' + seq.v, code = rnd(12), t = now();
  const data = {
    name: clip(b.name, 80), mat: ['PLA', 'PETG', 'ABS', 'ASA', 'TPU'].includes(b.mat) ? b.mat : 'PLA', colorName: clip(b.colorName, 20), color: Math.max(0, Math.min(7, +b.color || 0)), layers: Math.max(1, Math.min(5000, +b.layers || 200)), qty: Math.max(1, Math.min(500, +b.qty || 1)), sup: !!b.sup,
    grams: +b.grams || 0, hours: +b.hours || 0, check: clip(b.check, 200), comment: clip(b.comment, 500),
    scale: +b.scale > 0 && +b.scale <= 1000 ? Math.round(+b.scale * 10) / 10 : 0, sizeMm: Math.max(0, Math.min(5000, Math.round(+b.sizeMm || 0))),
    pub: !!b.pub, copy: !!b.copy, gift: b.gift ? clip(b.gift, 16) : null, urgent: !!b.urgent, student: !!b.student, kids: !!b.kids,
    disc: clip(b.disc, 120) || null, discPct: Math.max(0, Math.min(30, Math.round(+b.discPct || 0))), phone9: normPhone(contact),
    deliv: !!b.deliv, kind: ['photo', 'link'].includes(b.kind) ? b.kind : 'file', file: clip(b.file, 120),
    link: /^https?:\/\/[^\s"<>]+$/.test(String(b.link || '')) ? clip(b.link, 400) : null,
  };
  // n-th order of this phone number (every 5th one gets −30%); free prints and rejected orders don't count
  const prev = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE status <> 'rejected' AND json_extract(data,'$.phone9') = ? AND json_extract(data,'$.free') IS NULL").bind(data.phone9).first();
  data.nth = (prev?.c || 0) + 1;
  // A ready price (skip the operator's review) is only ever worked out here: a catalog item from our own price list,
  // or a repeat of the client's finished order. Whatever price the browser sends is ignored.
  const loy = data.nth % 5 === 0 ? 0.7 : 1;
  let fixed = null;
  if (CATALOG_PRICES[b.cat]) { fixed = Math.max(MIN_ORDER, Math.round(CATALOG_PRICES[b.cat] * loy)); data.qty = 1; data.cat = b.cat; }
  else if (b.repeat && b.repeatCode) {
    const src = await env.DB.prepare("SELECT price, data FROM orders WHERE id=? AND code=? AND status IN ('ready','done')").bind(String(b.repeat), String(b.repeatCode)).first();
    const sq = src ? JSON.parse(src.data || '{}').qty || 1 : 0;
    if (src?.price) { fixed = Math.max(MIN_ORDER, Math.round((src.price / sq) * data.qty * loy)); data.check = 'repeat ' + clip(b.repeat, 20); }
  }
  await env.DB.prepare(`INSERT INTO orders (id, code, status, client, contact, ch, email, lang, price, lo, hi, data, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(
    id, code, fixed ? 'pay' : 'review', client, contact, ch, email, langOf(b.lang), fixed,
    Number.isFinite(+b.lo) ? Math.round(+b.lo) : null, Number.isFinite(+b.hi) ? Math.round(+b.hi) : null,
    JSON.stringify(data), t, t).run();
  if (ch === 'tg') {
    // The number belongs to someone we know in Telegram — but anyone can type any number, so we ask that person first
    // and only link the order (and send its updates) after they confirm it is theirs.
    const known = await env.DB.prepare('SELECT chat_id FROM phones WHERE phone=?').bind(normPhone(contact)).first();
    const viaApp = await tgInitUser(env, req.headers.get('x-tg-init'));
    if (known && !(viaApp && String(viaApp.id) === String(known.chat_id))) {
      const L = langOf(b.lang);
      const ask = await tg(env, 'sendMessage', { chat_id: known.chat_id, text: tx('phone_ask', L, { id, name: data.name || '—', client }),
        reply_markup: { inline_keyboard: [[{ text: tx('phone_yes', L), callback_data: 'pc:' + id }, { text: tx('phone_no', L), callback_data: 'pn:' + id }]] } });
      if (ask.ok) { data.phoneAsk = known.chat_id; await env.DB.prepare('UPDATE orders SET data=? WHERE id=?').bind(JSON.stringify(data), id).run(); }
    }
    else console.log('order', id, 'phone not linked yet', normPhone(contact).replace(/\d(?=\d{4})/g, '•'));
  }
  // made inside the Telegram Mini App: Telegram vouches for the account, so link the order right away
  const tu = await tgInitUser(env, req.headers.get('x-tg-init'));
  if (tu) await env.DB.prepare('UPDATE orders SET tg_chat_id=? WHERE id=?').bind(tu.id, id).run();
  const o = await getOrder(env, id);
  await postToOperators(env, o);
  if (o.tg_chat_id) {
    await notifyClient(env, origin, o, 'received', { name: data.name || o.id });
    if (o.status === 'pay') await notifyClient(env, origin, o, 'confirmed');
  }
  return json({ id, code, status: o.status, price: o.price, tgLinked: !!o.tg_chat_id, bot: env.BOT_USERNAME || null });
}

function publicOrder(env, o, live) {
  const d = JSON.parse(o.data || '{}');
  return {
    printer: d.printer || null, printerName: d.printer ? printerName(d.printer) : null, live: live || null,
    id: o.id, status: o.status, price: o.price, lo: o.lo, hi: o.hi, reason: o.reason,
    deposit: o.price ? deposit(env, o.price) : null, tgLinked: !!o.tg_chat_id, ch: o.ch, updated: o.updated_at,
    name: d.name, mat: d.mat, color: d.color ?? 0, qty: d.qty, layers: d.layers, hours: d.hours, grams: d.grams,
    pub: !!d.pub, client: o.client, created: o.created_at, photos: (d.photos || []).length,
    card: ['pay', 'paycheck'].includes(o.status) ? (env.CARD_TEXT || null) : null,
    accept: d.accept || null, issueText: d.issueText || null, answer: d.answer || null, tl: d.tl || null,
    shot: d.shotPub ? d.shotAt : 0,
  };
}
// Guessing order codes: after 30 wrong ones from an address within an hour, that address gets nothing more for the hour.
async function codeGuard(env, req, fail) {
  const ip = req.headers.get('cf-connecting-ip') || 'x', w = Math.floor(now() / 3600e3), k = `badcode:${ip}:${w}`;
  if (fail) { await env.DB.prepare('INSERT INTO rl(k,n,exp) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1').bind(k, (w + 1) * 3600e3).run(); return false; }
  const r = await env.DB.prepare('SELECT n FROM rl WHERE k=?').bind(k).first();
  return (r?.n || 0) >= 30;
}
async function readOrder(env, id, code, req) {
  if (req && (await codeGuard(env, req))) return json({ error: 'too_many' }, 429);
  const o = await getOrder(env, id);
  if (!o || o.code !== code) { if (req) await codeGuard(env, req, true); return json({ error: 'not_found' }, 404); }
  return json(publicOrder(env, o, await liveFor(env, o)));
}
// Frames arrive about once a minute while nobody watches, so a frame counts as live for 2.5 minutes.
const CAM_FRESH_MS = 150000;
// Delayed stream: the site plays recorded chunks this far behind real time; chunks are kept a bit longer than that.
const STREAM_DELAY_MS = 0, STREAM_KEEP_MS = 120000, CHUNK_DELAY_MS = 3000; // video is shown as it arrives
async function liveFor(env, o) {
  const pid = JSON.parse(o.data || '{}').printer;
  if (!pid || o.status !== 'printing') return null;
  const r = await env.DB.prepare('SELECT status, order_id, frame_at FROM printers WHERE id=?').bind(pid).first();
  if (!r || r.order_id !== o.id) return null;
  const st = JSON.parse(r.status || '{}');
  const sc = await env.DB.prepare('SELECT MAX(at) AS at FROM cam_chunks WHERE pid=?').bind(pid).first();
  const vd = await videoState(env, pid);
  return { ...st, frameAt: r.frame_at, cam: !!r.frame_at && now() - r.frame_at < CAM_FRESH_MS, stream: !vd.on && !!sc?.at && now() - sc.at < 30000, delay: CHUNK_DELAY_MS, video: vd.on ? vd : null };
}

/* ---------- workshop bridge ---------- */
const bridgeOk = (env, req) => !!env.BRIDGE_KEY && req.headers.get('authorization') === `Bearer ${env.BRIDGE_KEY}`;
async function bridgeStatus(env, req, origin, pid) {
  if (!PRINTERS.some((p) => p.id === pid)) return json({ error: 'unknown_printer' }, 400);
  const b = await req.json().catch(() => ({}));
  const st = {
    state: clip(b.state, 16), percent: Math.max(0, Math.min(100, +b.percent || 0)), layer: +b.layer || 0, layers: +b.layers || 0,
    remaining: +b.remaining || 0, error: b.error ? clip(b.error, 120) : null, task: clip(b.task, 80), hours: +b.hours || null, at: now(),
  };
  const prev = (await env.DB.prepare('SELECT status, order_id FROM printers WHERE id=?').bind(pid).first()) || {};
  await env.DB.prepare('INSERT INTO printers(id, status, updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at')
    .bind(pid, JSON.stringify(st), now()).run();
  const was = JSON.parse(prev?.status || '{}').state;
  // A print started outside the site (from the slicer or the printer's screen): show it as its own order, so the
  // printer is "busy" in the panel and the print has a page with progress and camera that can be shared.
  if (st.state === 'RUNNING') {
    let cur = prev?.order_id ? await getOrder(env, prev.order_id) : null;
    if (cur && cur.status !== 'printing' && was !== 'RUNNING') cur = null; // that order already finished: this is a new print
    if (!cur) prev.order_id = await extOrderStart(env, origin, pid, st);
    else if (JSON.parse(cur.data || '{}').ext && st.task) { const d = JSON.parse(cur.data || '{}'); if (d.name !== st.task && d.autoName) { d.name = st.task; await setStatus(env, cur.id, { data: JSON.stringify(d) }); } }
  }
  // every print that ends (with or without an order) goes into the counter on the operators' page
  if (was && was !== st.state && ['FINISH', 'FAILED'].includes(st.state) && ['RUNNING', 'PAUSE', 'PREPARE', 'SLICING'].includes(was))
    await env.DB.prepare('INSERT INTO prints(pid, order_id, state, ended) VALUES(?,?,?,?)').bind(pid, prev?.order_id || null, st.state, now()).run();
  // The print just finished or failed: tell operators, using the order card flow.
  if (prev?.order_id && was && was !== st.state && ['FINISH', 'FAILED'].includes(st.state)) {
    const opChat = await kvGet(env, 'operator_chat');
    const o = await getOrder(env, prev.order_id);
    if (o && o.status === 'printing' && JSON.parse(o.data || '{}').ext) await extOrderEnd(env, pid, o, st);
    else if (opChat && o && o.status === 'printing') {
      if (st.state === 'FINISH') {
        const r = await tg(env, 'sendMessage', { chat_id: Number(opChat),
          text: `✅ ${printerName(pid)} закончил ${o.id} (${o.client}). Снимите деталь и пришлите 1–3 фото ОТВЕТОМ на это сообщение.`,
          reply_markup: { inline_keyboard: [[{ text: 'Готово без фото', callback_data: `dn:${o.id}` }]] } });
        if (r.ok) await kvSet(env, 'photo_wait:' + r.result.message_id, o.id);
        await setStatus(env, o.id, { status: 'post' });
      } else {
        await tg(env, 'sendMessage', { chat_id: Number(opChat),
          text: `⚠️ ${printerName(pid)}: печать ${o.id} остановилась с ошибкой${st.error ? ': ' + st.error : ''}. Проверьте принтер.\nЗапустите печать заново на принтере и нажмите «Перезапустить» — у клиента останется та же ссылка, он увидит новую печать.`,
          reply_markup: { inline_keyboard: [[{ text: `🔁 Перезапустить на ${printerName(pid)}`, callback_data: `rr:${pid}|${o.id}` }], [{ text: '🖨 На другом принтере', callback_data: `rs:${o.id}` }]] } });
      }
    }
  }
  // the client's live card in Telegram follows the print (throttled; at once when the state changes)
  if (prev?.order_id && (await kvGet(env, 'wdg:' + prev.order_id))) { const o = await getOrder(env, prev.order_id); if (o) await widgetUpdate(env, origin, o, was !== st.state); }
  return json({ ok: true });
}
async function extOrderStart(env, origin, pid, st) {
  const seq = await env.DB.prepare("INSERT INTO kv(k,v) VALUES('seq','1031') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1 RETURNING v").first();
  const id = 'S3D-' + seq.v, code = rnd(12), t = now();
  const data = { name: st.task || 'Печать вне сайта', autoName: true, ext: true, printer: pid, qty: 1, mat: '' };
  await env.DB.prepare(`INSERT INTO orders (id, code, status, client, contact, ch, email, lang, price, lo, hi, data, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, code, 'printing', 'Вне сайта', '', 'tg', null, 'ru', null, null, null, JSON.stringify(data), t, t).run();
  await env.DB.prepare('UPDATE printers SET order_id=? WHERE id=?').bind(id, pid).run();
  const opChat = await kvGet(env, 'operator_chat');
  if (opChat) await tg(env, 'sendMessage', { chat_id: Number(opChat), text: `🖨 ${printerName(pid)} печатает вне сайта: «${data.name}» (${id}).\nСмотреть и поделиться: ${orderUrl(env.PUBLIC_ORIGIN || origin, { id, code })}\nЕсли это печать заказа с сайта — нажмите в его карточке «Печать началась» и выберите ${printerName(pid)}: печать привяжется к заказу вместе с прогрессом, камерой и таймлапсом.`, link_preview_options: { is_disabled: true } });
  return id;
}
// the outside print ended: it is closed on its own (no photos, no client); a failure is still reported
async function extOrderEnd(env, pid, o, st) {
  const d = JSON.parse(o.data || '{}'); d.extEnd = st.state;
  await freePrinter(env, o.id);
  await setStatus(env, o.id, { status: 'done', data: JSON.stringify(d) });
  const opChat = await kvGet(env, 'operator_chat');
  if (opChat && st.state === 'FAILED') await tg(env, 'sendMessage', { chat_id: Number(opChat), text: `⚠️ ${printerName(pid)}: печать вне сайта «${d.name}» (${o.id}) остановилась с ошибкой${st.error ? ': ' + st.error : ''}.` });
}
// a site order is put on a printer that is busy with an outside print: that print's page is closed
async function closeExtOn(env, pid, newId) {
  const r = await env.DB.prepare('SELECT order_id FROM printers WHERE id=?').bind(pid).first();
  const o = r?.order_id && (await getOrder(env, r.order_id));
  if (o && o.status === 'printing' && JSON.parse(o.data || '{}').ext) { const d = JSON.parse(o.data || '{}'); d.extEnd = 'replaced'; d.movedTo = newId || null; await setStatus(env, o.id, { status: 'done', data: JSON.stringify(d) }); }
}
// an outside print that was linked to a site order: its recordings belong to that order
async function followMoved(env, o) {
  const to = o && JSON.parse(o.data || '{}').movedTo;
  return to ? (await getOrder(env, to)) || o : o;
}
async function bridgeFrame(env, req, pid) {
  if (!PRINTERS.some((p) => p.id === pid)) return json({ error: 'unknown_printer' }, 400);
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 100 || buf.byteLength > 900000) return json({ error: 'bad_size' }, 400);
  await env.DB.prepare('INSERT INTO printers(id, frame, frame_at, updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET frame=excluded.frame, frame_at=excluded.frame_at')
    .bind(pid, buf, now(), now()).run();
  const r = await env.DB.prepare('SELECT watched_at FROM printers WHERE id=?').bind(pid).first();
  // The bridge sends a frame every few seconds while someone watches, otherwise about once a minute.
  return json({ watched: !!r?.watched_at && now() - r.watched_at < 30000 });
}

async function bridgeChunk(env, req, url, pid) {
  if (!PRINTERS.some((p) => p.id === pid)) return json({ error: 'unknown_printer' }, 400);
  const t0 = Math.round(+url.searchParams.get('t0')), dur = Math.round(+url.searchParams.get('dur') || 0);
  const buf = await req.arrayBuffer();
  if (!Number.isFinite(t0) || buf.byteLength < 20 || buf.byteLength > 1900000) return json({ error: 'bad_chunk' }, 400);
  await env.DB.prepare('INSERT OR REPLACE INTO cam_chunks (pid, t0, dur, at, data) VALUES (?,?,?,?,?)').bind(pid, t0, dur, now(), buf).run();
  await env.DB.prepare('DELETE FROM cam_chunks WHERE pid=? AND (t0 < ? OR at < ?)').bind(pid, t0 - STREAM_KEEP_MS, now() - STREAM_KEEP_MS - 60000).run();
  return json({ ok: true });
}

/* ---------- real video (IP camera → ffmpeg → fragmented MP4 segments) ----------
   The bridge uploads an init segment per ffmpeg session and ~4 s media segments. Viewers only see segments
   that arrived at least DELAY ago, so playback always has footage ready and stays smooth. */
const delayOf = (env, preview) => preview || env.STREAM_DELAY_MS === undefined || env.STREAM_DELAY_MS === '' ? STREAM_DELAY_MS : Number(env.STREAM_DELAY_MS) || 0;
// The IP camera can be moved to another printer: /camto a1-mini — viewers of A1 Mini then get the video the bridge sends as a1-2.
const CAM_HOME = 'a1-2'; // the Imou camera that can be moved with /camto
// Where the IP camera stands now (default: on A2); /camto in the operators chat changes it.
const CAM_AT_DEFAULT = 'a1-2'; // …and it films A2
async function camSrc(env, pid) {
  const v = await kvGet(env, 'camsrc2:' + pid);
  if (v) return v;
  if (pid === CAM_AT_DEFAULT && pid !== CAM_HOME) return CAM_HOME; // the camera films this printer
  if (pid === CAM_HOME && CAM_AT_DEFAULT !== CAM_HOME) return '-'; // …so A2 has no video of its own
  return pid;
}
async function videoState(env, pid, preview) { return memo(`vstate:${pid}:${preview ? 1 : 0}`, 2000, () => videoState0(env, pid, preview)); }
async function videoState0(env, pid, preview) {
  pid = await camSrc(env, pid); if (pid === '-') return { on: false };
  const r = await env.DB.prepare('SELECT MIN(at) AS first, MAX(at) AS last FROM vid_seg WHERE pid=?').bind(pid).first();
  if (!r?.last || now() - r.last > 30000) return { on: false };
  const d = delayOf(env, preview);
  return { on: true, wait: Math.max(0, Math.ceil((d - (now() - r.first)) / 1000)), delay: d };
}
async function bridgeVInit(env, req, url, pid) {
  const sess = Math.round(+url.searchParams.get('sess'));
  const buf = await req.arrayBuffer();
  if (!Number.isFinite(sess) || buf.byteLength < 8 || buf.byteLength > 200000) return json({ error: 'bad_init' }, 400);
  await env.DB.prepare('INSERT OR REPLACE INTO vid_init (pid, sess, at, data) VALUES (?,?,?,?)').bind(pid, sess, now(), buf).run();
  return json({ ok: true });
}
async function bridgeVSeg(env, req, url, pid) {
  const sess = Math.round(+url.searchParams.get('sess')), dur = Math.max(.1, Math.min(20, +url.searchParams.get('dur') || 4));
  const buf = await req.arrayBuffer();
  if (!Number.isFinite(sess) || buf.byteLength < 8 || buf.byteLength > 1900000) return json({ error: 'bad_seg' }, 400);
  const last = await env.DB.prepare('SELECT n, sess, disc, at FROM vid_seg WHERE pid=? ORDER BY n DESC LIMIT 1').bind(pid).first();
  // pieces from an OLDER recording while a newer one is live = two bridges (or a stuck ffmpeg) sending the same camera.
  // Mixing them made the picture jump between now and a few seconds ago: keep only the newest recording.
  if (last && sess < last.sess && now() - last.at < 20000) {
    if (now() - Number(await kvGet(env, 'twobridges:' + pid) || 0) > 3600000) { // at most once an hour
      await kvSet(env, 'twobridges:' + pid, now());
      const adm = await adminId(env);
      if (adm) await tg(env, 'sendMessage', { chat_id: Number(adm), text: `⚠️ Камеру ${pid} присылают сразу две записи — похоже, на ноутбуке запущено два моста (например, старая копия из OneDrive и новая из C:\\start3D). Закройте все окна моста и запустите один.` });
    }
    return json({ error: 'old_sess' }, 409);
  }
  const n = Number(await kvGet(env, 'vseq:' + pid) || 0) + 1;
  let disc = Number(await kvGet(env, 'vdisc:' + pid) || 0);
  if (last && last.sess !== sess) { disc++; await kvSet(env, 'vdisc:' + pid, disc); }
  await kvSet(env, 'vseq:' + pid, n);
  await env.DB.prepare('INSERT OR REPLACE INTO vid_seg (pid, n, sess, disc, dur, at, data) VALUES (?,?,?,?,?,?,?)').bind(pid, n, sess, disc, dur, now(), buf).run();
  const old = now() - delayOf(env) - 120000;
  await env.DB.prepare('DELETE FROM vid_seg WHERE pid=? AND at < ?').bind(pid, old).run();
  await env.DB.prepare('DELETE FROM vid_init WHERE pid=? AND at < ? AND sess NOT IN (SELECT sess FROM vid_seg WHERE pid=?)').bind(pid, old, pid).run();
  return json({ ok: true, n });
}
// Camera rotation per printer; operators change it with /rotate in the operators chat.
const DEFAULT_ROTATE = { 'a1-2': 'ccw' }; // the Imou camera on A2 hangs rotated
// Which printers have an order that is printing right now (the bridge records video only for those).
const ago = (t) => { if (!t) return 'никогда'; const s = Math.round((now() - +t) / 1000); return s < 90 ? `${s} с назад` : s < 5400 ? `${Math.round(s / 60)} мин назад` : `${Math.round(s / 3600)} ч назад`; };
// buttons under /bridge: restart, update (owner), refresh the status in place
const BRIDGE_KB = { inline_keyboard: [[{ text: '🔄 Перезапустить мост', callback_data: 'br:r' }, { text: '↻ Обновить статус', callback_data: 'br:s' }], [{ text: '⬆️ Установить новую версию', callback_data: 'br:u' }]] };
const bridgeUpdateText = (u) => `🔐 Обновление моста на компьютере мастерской\nВерсия: ${u.sha.slice(0, 7)} от ${new Date(u.date).toLocaleString('ru-RU', { timeZone: 'Asia/Baku' })}\nАвтор: ${u.author}\nИзменение: ${u.msg}\n\nУстанавливайте, только если это изменение вы ожидали. Мост скачает файлы именно этой версии и сверит их отпечатки (SHA-256).`;
const bridgeUpdateKb = (u) => ({ inline_keyboard: [[{ text: '✅ Установить эту версию', callback_data: 'bu:' + u.sha.slice(0, 12) }], [{ text: 'Отмена', callback_data: 'bu:-' }]] });
async function bridgeReport(env) {
  const seen = await kvGet(env, 'bridge_seen'), start = await kvGet(env, 'bridge_start');
  const online = seen && now() - +seen < 30000;
  const lines = [online ? `🟢 Мост на связи (${ago(seen)}), запущен ${ago(start)}` : `🔴 Мост не на связи: последний раз ${ago(seen)}.\nПроверьте, что ноутбук не спит, есть интернет и открыто окно start.bat.`];
  for (const pr of PRINTERS) {
    const r = await env.DB.prepare('SELECT status, frame_at, updated_at FROM printers WHERE id=?').bind(pr.id).first();
    const v = await env.DB.prepare('SELECT MAX(at) AS at FROM vid_seg WHERE pid=?').bind(pr.id).first();
    if (!r && !v?.at) continue;
    const st = JSON.parse(r?.status || '{}');
    lines.push(`${pr.name}: ${st.state || '—'} (статус ${ago(st.at || r?.updated_at)}), кадр ${ago(r?.frame_at)}${v?.at ? `, видео ${ago(v.at)}` : ''}`);
  }
  return lines.join('\n');
}
// Bridge updates run code on the workshop laptop, so they never happen by themselves: the owner sees the exact commit,
// approves it, and the bridge downloads that commit's files and checks them against the SHA-256 computed here.
const REPO = 'xsamikx-creator/Start3D';
const sha256hex = async (buf) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((x) => x.toString(16).padStart(2, '0')).join('');
async function bridgeUpdateOffer(env) {
  const H = { 'user-agent': 'start3d-worker', accept: 'application/vnd.github+json' };
  let c = await fetch(`https://api.github.com/repos/${REPO}/commits?path=bridge&per_page=1`, { headers: H }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!c?.[0]?.sha) {
    // GitHub's API often refuses Cloudflare's shared addresses (rate limit): read the public commits feed instead
    const x = await fetch(`https://github.com/${REPO}/commits/main.atom`, { headers: { 'user-agent': 'start3d-worker' } }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
    const e = x.split('<entry>')[1] || '';
    const sha = (e.match(/Commit\/([0-9a-f]{40})/) || [])[1];
    const unx = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    if (sha) c = [{ sha, commit: { message: unx((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').trim(), author: { name: unx((e.match(/<name>([\s\S]*?)<\/name>/) || [])[1] || '?'), date: (e.match(/<updated>([^<]+)/) || [])[1] } } }];
  }
  if (!c?.[0]?.sha) return { error: 'не удалось узнать последнюю версию на GitHub' };
  const sha = c[0].sha;
  const get = (f) => fetch(`https://raw.githubusercontent.com/${REPO}/${sha}/bridge/${f}`).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
  const [b, st] = await Promise.all([get('bridge.mjs'), get('start.bat')]);
  if (!b || !st) return { error: 'не удалось скачать файлы моста' };
  const u = { sha, hb: await sha256hex(b), hs: await sha256hex(st), msg: clip((c[0].commit?.message || '').split('\n')[0], 120), author: clip(c[0].commit?.author?.name || '?', 40), date: c[0].commit?.author?.date, at: now() };
  await kvSet(env, 'bridge_upd_pending', JSON.stringify(u));
  return u;
}
// Nov 2026: ids now follow the names (a1-1 = A1 .107, a1-2 = A2 .111). Before that the first printer (now A2) was
// a1-1, so its history is moved over once: orders, timelapses, printer rows, camera rotation.
async function swapA1Ids(env) {
  if (await kvGet(env, 'pid_swap_a1')) return;
  await kvSet(env, 'pid_swap_a1', now());
  const sw = (col) => `CASE ${col} WHEN 'a1-1' THEN 'a1-2' ELSE 'a1-1' END`;
  await env.DB.batch([
    env.DB.prepare("UPDATE printers SET id='__a1' WHERE id='a1-1'"),
    env.DB.prepare("UPDATE printers SET id='a1-1' WHERE id='a1-2'"),
    env.DB.prepare("UPDATE printers SET id='a1-2' WHERE id='__a1'"),
    env.DB.prepare(`UPDATE orders SET data=json_set(data,'$.printer',${sw("json_extract(data,'$.printer')")}) WHERE json_extract(data,'$.printer') IN ('a1-1','a1-2')`),
    env.DB.prepare(`UPDATE timelapses SET pid=${sw('pid')} WHERE pid IN ('a1-1','a1-2')`),
    env.DB.prepare(`UPDATE jobs SET pid=${sw('pid')} WHERE pid IN ('a1-1','a1-2')`),
    env.DB.prepare("DELETE FROM vid_seg WHERE pid IN ('a1-1','a1-2')"),
    env.DB.prepare("DELETE FROM vid_init WHERE pid IN ('a1-1','a1-2')"),
    env.DB.prepare("DELETE FROM cam_chunks WHERE pid IN ('a1-1','a1-2')"),
    env.DB.prepare("DELETE FROM kv WHERE k IN ('vseq:a1-1','vseq:a1-2','vdisc:a1-1','vdisc:a1-2','campreview:a1-1','campreview:a1-2') OR k LIKE 'camsrc2:%'"),
    env.DB.prepare("UPDATE kv SET k='rotate:__a1' WHERE k='rotate:a1-1'"),
    env.DB.prepare("UPDATE kv SET k='rotate:a1-1' WHERE k='rotate:a1-2'"),
    env.DB.prepare("UPDATE kv SET k='rotate:a1-2' WHERE k='rotate:__a1'"),
  ]);
}
// Every 5 minutes: if the bridge on the workshop laptop has gone quiet, tell the operators once; and once more when it's back.
const BRIDGE_LOST_MS = 5 * 60e3;
const bakuTime = (t) => new Date(t).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Baku', hour: '2-digit', minute: '2-digit' });
async function bridgeWatch(env) {
  const seen = +(await kvGet(env, 'bridge_seen')) || 0, down = await kvGet(env, 'bridge_down');
  if (!seen || down || now() - seen < BRIDGE_LOST_MS) return;
  await kvSet(env, 'bridge_down', String(seen));
  const chat = await kvGet(env, 'operator_chat'); if (!chat) return;
  const busy = (await env.DB.prepare("SELECT p.id, o.id AS oid FROM printers p JOIN orders o ON o.id = p.order_id WHERE o.status='printing'").all()).results;
  await tg(env, 'sendMessage', { chat_id: Number(chat), text: `⚠️ Мост не на связи с ${bakuTime(seen)} — ноутбук уснул, выключен или пропал интернет.\n${busy.length ? `Сейчас печатается: ${busy.map((r) => `${printerName(r.id)} (${r.oid})`).join(', ')} — клиенты не видят прогресс и камеру.\n` : ''}Разбудите ноутбук или проверьте интернет; мост подключится сам. Если окно моста закрыто — запустите start.bat.` });
}
async function bridgeBack(env) {
  const down = await kvGet(env, 'bridge_down'); if (!down) return;
  await env.DB.prepare("DELETE FROM kv WHERE k='bridge_down'").run();
  const chat = await kvGet(env, 'operator_chat');
  if (chat) await tg(env, 'sendMessage', { chat_id: Number(chat), text: `✅ Мост снова на связи (не было ${Math.max(1, Math.round((now() - +down) / 60e3))} мин).` });
}
// Dec 2026: the Ender 3 V3 is sold, its Tapo camera films the A2L. Once: the camera keeps its rotation, the Ender's row
// goes away, and if the movable IP camera stood on either of them it returns to its home printer.
async function retireEnder(env) {
  if (await kvGet(env, 'ender_sold')) return;
  await kvSet(env, 'ender_sold', now());
  const moved = await env.DB.prepare("SELECT k FROM kv WHERE k IN ('camsrc2:ender','camsrc2:a2l') AND v=?").bind(CAM_HOME).first();
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO kv(k,v) SELECT 'rotate:a2l', v FROM kv WHERE k='rotate:ender'"),
    // an outside print still open on it will never report its end
    env.DB.prepare("UPDATE orders SET status='done' WHERE status='printing' AND json_extract(data,'$.ext') AND id IN (SELECT order_id FROM printers WHERE id='ender')"),
    env.DB.prepare("DELETE FROM printers WHERE id='ender'"),
    env.DB.prepare("DELETE FROM vid_seg WHERE pid='ender'"),
    env.DB.prepare("DELETE FROM vid_init WHERE pid='ender'"),
    env.DB.prepare("DELETE FROM cam_chunks WHERE pid='ender'"),
    env.DB.prepare("DELETE FROM kv WHERE k IN ('rotate:ender','camsrc2:ender','vseq:ender','vdisc:ender','campreview:ender')"),
    ...(moved ? [env.DB.prepare("DELETE FROM kv WHERE k LIKE 'camsrc2:%'")] : []),
  ]);
}
async function bridgeBusy(env, req) {
  await swapA1Ids(env);
  await retireEnder(env);
  await kvSet(env, 'bridge_seen', now());
  await bridgeBack(env);
  // a new bridge instance: remember when the server first saw it (server clock, the laptop's clock may differ)
  const bs = req?.headers.get('x-bridge-start') || '';
  if (bs && bs !== (await kvGet(env, 'bridge_inst'))) { await kvSet(env, 'bridge_inst', bs); await kvSet(env, 'bridge_start', now()); }
  const rs = await env.DB.prepare("SELECT p.id, p.order_id FROM printers p JOIN orders o ON o.id = p.order_id WHERE o.status='printing'").all();
  const orders = Object.fromEntries(rs.results.map((r) => [r.id, r.order_id]));
  const pv = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'campreview:%'").all();
  const busy = new Set(rs.results.map((r) => r.id));
  for (const x of pv.results) if (Number(x.v) > now()) busy.add(x.k.slice(11));
  const camfor = {}; // camera id → the printer it films now
  for (const pr of PRINTERS) { const src = await camSrc(env, pr.id); if (src !== pr.id && src !== '-') { camfor[src] = pr.id; if (busy.has(pr.id)) { busy.add(src); if (orders[pr.id]) orders[src] = orders[pr.id]; } } }
  const rotate = {};
  for (const pr of PRINTERS) rotate[pr.id] = (await kvGet(env, 'rotate:' + pr.id)) || DEFAULT_ROTATE[pr.id] || '0';
  // the moved camera keeps the rotation set for the printer it now films
  for (const pr of PRINTERS) { const src = await camSrc(env, pr.id); if (src !== pr.id && src !== '-') { const r = await kvGet(env, 'rotate:' + pr.id); if (r) rotate[src] = r; } }
  // Nov 27: the laptop got the current bridge by hand; forget older approvals so it isn't sent back to them
  if (!(await kvGet(env, 'bridge_upd_reset1'))) { await env.DB.prepare("DELETE FROM kv WHERE k IN ('bridge_update','bridge_upd_pending')").run(); await kvSet(env, 'bridge_upd_reset1', now()); }
  // Dec 17: an old approval kept pulling the laptop back to an older bridge: forget it once
  if (!(await kvGet(env, 'bridge_upd_reset2'))) { await env.DB.prepare("DELETE FROM kv WHERE k IN ('bridge_update','bridge_upd_pending')").run(); await kvSet(env, 'bridge_upd_reset2', now()); }
  let upd = JSON.parse((await kvGet(env, 'bridge_update')) || 'null');
  const mySha = req?.headers.get('x-bridge-sha') || '';
  // an approval is one-shot: once the bridge runs that version it is forgotten, so a newer file put by hand is never downgraded
  if (upd && upd.hb === mySha) { await env.DB.prepare("DELETE FROM kv WHERE k='bridge_update'").run(); upd = null; }
  const update = upd && upd.hb !== mySha && now() - (upd.okAt || upd.at || 0) < 3600000 ? upd : undefined;
  return json({ busy: [...busy], rotate, orders, camfor, update, jobs: await jobsForBridge(env), restart: +((await kvGet(env, 'bridge_restart')) || 0) > +((await kvGet(env, 'bridge_start')) || 0) });
}
/* ---------- many viewers, little load ----------
   Everyone watching a camera asks for the same things every few seconds. Short-lived copies (memory of this server
   instance, and Cloudflare's cache for the video pieces) let 50 viewers cost about as much as one. */
const MEM = new Map();
async function memo(key, ttl, fn) {
  const e = MEM.get(key), t = Date.now();
  if (e && e.exp > t) return e.v;
  const v = await fn();
  if (MEM.size > 400) MEM.clear();
  MEM.set(key, { v, exp: t + ttl });
  return v;
}
// immutable blobs (video pieces): Cloudflare cache in this city, D1 only on the first request
async function cachedBlob(key, ttlSec, load) {
  const c = caches.default, k = new Request('https://start3d.az/__cache/' + key);
  const hit = await c.match(k).catch(() => null);
  if (hit) return hit.arrayBuffer();
  const buf = await load();
  if (buf) await c.put(k, new Response(buf, { headers: { 'cache-control': `public, max-age=${ttlSec}` } })).catch(() => {});
  return buf;
}
// the recent visible pieces of a camera, shared by all viewers for a second and a half
const recentSegs = async (env, pid, preview) => {
  const src = await camSrc(env, pid);
  return memo(`segs:${src}:${preview ? 1 : 0}`, 700, async () => (await env.DB.prepare('SELECT n, sess, disc, dur FROM vid_seg WHERE pid=? AND at <= ? ORDER BY n DESC LIMIT 40').bind(src, now() - delayOf(env, preview)).all()).results.reverse());
};
const visibleSegs = async (env, pid, since, preview) => ({ results: (await recentSegs(env, pid, preview)).filter((x) => x.n > since) });
async function camVList(env, url, pid) {
  const a = await camAccess(env, url, pid); if (a.deny) return a.deny;
  const rs = await visibleSegs(env, pid, Math.round(+url.searchParams.get('since') || 0), a.preview);
  return json({ segs: rs.results, ...(await videoState(env, pid, a.preview)) });
}
async function camVInit(env, url, pid, sess) {
  const a = await camAccess(env, url, pid); if (a.deny) return a.deny;
  const src = await camSrc(env, pid);
  const buf = await cachedBlob(`vinit/${src}/${sess}`, 3600, async () => { const r = await env.DB.prepare('SELECT data FROM vid_init WHERE pid=? AND sess=?').bind(src, sess).first(); return r && new Uint8Array(r.data); });
  if (!buf) return new Response('gone', { status: 404 });
  return new Response(buf, { headers: { 'content-type': 'video/mp4', 'cache-control': 'private, max-age=3600' } });
}
async function camVSeg(env, url, pid, n) {
  const a = await camAccess(env, url, pid); if (a.deny) return a.deny;
  const src = await camSrc(env, pid);
  const buf = await cachedBlob(`vseg/${src}/${n}/${(await memo('vd:' + src, 5000, () => kvGet(env, 'vdisc:' + src))) || 0}`, 600, async () => { const r = await env.DB.prepare('SELECT data FROM vid_seg WHERE pid=? AND n=?').bind(src, n).first(); return r && new Uint8Array(r.data); });
  if (!buf) return new Response('gone', { status: 404 });
  return new Response(buf, { headers: { 'content-type': 'video/iso.segment', 'cache-control': 'private, max-age=600' } });
}
// HLS playlist for Safari / iPhone (native player). The bridge sends 1-second pieces; Apple's player stutters on
// such short segments, so here every 3 pieces form one 3-second segment (fMP4 fragments simply join end to end).
const GRP = 3;
async function camM3u8(env, url, pid) {
  const a = await camAccess(env, url, pid); if (a.deny) return a.deny;
  const all = (await visibleSegs(env, pid, 0, a.preview)).results;
  const lastN = all.length ? all[all.length - 1].n : 0, groups = [];
  for (const x of all) {
    const g = Math.floor(x.n / GRP);
    if (g >= Math.floor(lastN / GRP) && lastN % GRP !== GRP - 1) continue; // the newest group is not complete yet
    const cur = groups[groups.length - 1];
    if (cur && cur.g === g) { if (x.sess === cur.sess) cur.dur += x.dur; continue; } // a new recording mid-group: the rest waits for the next group
    groups.push({ g, sess: x.sess, disc: x.disc, dur: x.dur });
  }
  const segs = groups.slice(-6); // ~18 s window
  const sp = url.searchParams, q = sp.get('tok') ? `?tok=${encodeURIComponent(sp.get('tok'))}` : sp.get('order') ? `?order=${encodeURIComponent(sp.get('order'))}&code=${encodeURIComponent(sp.get('code') || '')}` : '';
  const out = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(GRP, ...segs.map((x) => x.dur)))}`, `#EXT-X-MEDIA-SEQUENCE:${segs[0]?.g || 0}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${segs[0]?.disc || 0}`];
  let sess = null;
  for (const x of segs) {
    if (x.sess !== sess) { if (sess !== null) out.push('#EXT-X-DISCONTINUITY'); out.push(`#EXT-X-MAP:URI="/api/cam/${pid}/vinit/${x.sess}${q}"`); sess = x.sess; }
    out.push(`#EXTINF:${x.dur.toFixed(3)},`, `/api/cam/${pid}/vgrp/${x.g}${q}`);
  }
  return new Response(out.join('\n') + '\n', { headers: { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' } });
}
async function camVGrp(env, url, pid, g) {
  const a = await camAccess(env, url, pid); if (a.deny) return a.deny;
  const src = await camSrc(env, pid);
  const buf = await cachedBlob(`vgrp/${src}/${g}/${(await memo('vd:' + src, 5000, () => kvGet(env, 'vdisc:' + src))) || 0}`, 600, async () => {
    const rs = (await env.DB.prepare('SELECT sess, data FROM vid_seg WHERE pid=? AND n BETWEEN ? AND ? ORDER BY n').bind(src, g * GRP, g * GRP + GRP - 1).all()).results;
    const parts = rs.filter((r) => r.sess === rs[0]?.sess).map((r) => new Uint8Array(r.data));
    if (!parts.length) return null;
    const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0)); let o = 0;
    for (const x of parts) { out.set(x, o); o += x.length; }
    return out.buffer;
  });
  if (!buf) return new Response('gone', { status: 404 });
  return new Response(buf, { headers: { 'content-type': 'video/iso.segment', 'cache-control': 'private, max-age=600' } });
}

/* ---------- camera for viewers ---------- */
// Who may watch printer pid: anyone for a public order, the owner (order + code) for a private one.
async function camAccess(env, url, pid) {
  const sp = url.searchParams;
  // a Response can be sent only once, so the shared copy keeps just its status and text
  const a = await memo(`acc:${pid}:${sp.get('tok') || ''}:${sp.get('order') || ''}:${sp.get('code') || ''}`, 4000, async () => {
    const x = await camAccess0(env, url, pid);
    return x.deny ? { denyStatus: x.deny.status, denyText: await x.deny.text() } : x;
  });
  return a.denyStatus ? { deny: new Response(a.denyText, { status: a.denyStatus }) } : a;
}
async function camAccess0(env, url, pid) {
  const tok = url.searchParams.get('tok');
  if (tok) { // operator preview link from /cam: any time, no order needed
    const v = JSON.parse((await kvGet(env, 'camtok:' + tok)) || 'null');
    if (!v || v.pid !== pid || v.exp < now()) return { deny: new Response('expired', { status: 403 }) };
    const until = Number(await kvGet(env, 'campreview:' + pid) || 0);
    if (until - now() < 4 * 60000) await kvSet(env, 'campreview:' + pid, now() + 5 * 60000);
    const r = await env.DB.prepare('SELECT order_id, frame_at, watched_at FROM printers WHERE id=?').bind(pid).first();
    return { r: r || {}, preview: true };
  }
  const r = await env.DB.prepare('SELECT order_id, frame_at, watched_at FROM printers WHERE id=?').bind(pid).first();
  if (!r || !r.order_id) return { deny: new Response('no camera', { status: 404 }) };
  const o = await getOrder(env, r.order_id);
  const pub = o && JSON.parse(o.data || '{}').pub;
  const own = o && url.searchParams.get('order') === o.id && url.searchParams.get('code') === o.code;
  if (!o || o.status !== 'printing' || !(pub || own)) return { deny: new Response('forbidden', { status: 403 }) };
  if (!r.watched_at || now() - r.watched_at > 10000) await env.DB.prepare('UPDATE printers SET watched_at=? WHERE id=?').bind(now(), pid).run();
  return { r };
}
async function camChunks(env, url, pid) {
  const a = await camAccess(env, url, pid);
  if (a.deny) return a.deny;
  const since = Math.round(+url.searchParams.get('since') || 0);
  const rs = await env.DB.prepare('SELECT t0, dur FROM cam_chunks WHERE pid=? AND t0 > ? ORDER BY t0').bind(pid, since).all();
  return json({ delay: CHUNK_DELAY_MS, chunks: rs.results });
}
async function camChunk(env, url, pid, t0) {
  const a = await camAccess(env, url, pid);
  if (a.deny) return a.deny;
  const c = await env.DB.prepare('SELECT data FROM cam_chunks WHERE pid=? AND t0=?').bind(pid, t0).first();
  if (!c) return new Response('gone', { status: 404 });
  return new Response(new Uint8Array(c.data), { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, max-age=600' } });
}
async function camFrame(env, url, pid) {
  const a = await camAccess(env, url, pid);
  if (a.deny) return a.deny;
  // the latest frame is shared by all viewers for 2 s (D1 returns BLOBs as arrays of numbers: wrap them)
  const r = await memo('frame:' + pid, 2000, async () => { const x = await env.DB.prepare('SELECT frame, frame_at FROM printers WHERE id=?').bind(pid).first(); return x?.frame ? { frame: new Uint8Array(x.frame), at: x.frame_at } : null; });
  if (!r) return new Response('no frame', { status: 404 });
  return new Response(r.frame, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store', 'x-frame-at': String(r.at) } });
}
// Operators (x-op) also see private prints, with the order code so the panel can open the full order page.
async function liveList(env, req, url) {
  const op = req && req.headers.get('x-op') ? await memo('opok:' + req.headers.get('x-op'), 60000, async () => !!(await opAuth(env, req, url))) : false;
  return json(await memo(op ? 'live-op' : 'live', 4000, async () => (await liveList0(env, op)).json()));
}
async function liveList0(env, op) {
  const rs = await env.DB.prepare("SELECT p.id AS pid, p.status, p.frame_at, o.id, o.code, o.client, o.data FROM printers p JOIN orders o ON o.id = p.order_id WHERE o.status='printing'").all();
  const list = rs.results.filter((r) => op || JSON.parse(r.data || '{}').pub).map((r) => {
    const d = JSON.parse(r.data || '{}'), st = JSON.parse(r.status || '{}');
    return { id: r.id, name: d.name, client: r.client, mat: d.mat, color: d.color ?? 0, printer: r.pid, printerName: printerName(r.pid), percent: st.percent || 0, layer: st.layer || 0, layers: st.layers || 0, remaining: st.remaining || 0, cam: !!r.frame_at && now() - r.frame_at < CAM_FRESH_MS };
  });
  for (const x of list) x.video = (await videoState(env, x.printer)).on;
  if (op) for (const x of list) { const r = rs.results.find((y) => y.id === x.id); x.code = r.code; x.priv = !JSON.parse(r.data || '{}').pub; }
  return json(list);
}
async function orderPhoto(env, id, code, n) {
  const o = await getOrder(env, id);
  if (!o || o.code !== code) return json({ error: 'not_found' }, 404);
  const fileId = (JSON.parse(o.data || '{}').photos || [])[n];
  if (!fileId) return json({ error: 'not_found' }, 404);
  const f = await tg(env, 'getFile', { file_id: fileId });
  if (!f.ok) return json({ error: 'not_found' }, 404);
  const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  return new Response(img.body, { headers: { 'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
}

// Client accepts the finished part or asks a question (from the site or the bot).
async function feedback(env, origin, o, question) {
  const d = JSON.parse(o.data || '{}');
  const opChat = await kvGet(env, 'operator_chat');
  if (question) { d.accept = 'issue'; d.issueText = clip(question, 500); } else d.accept = 'ok';
  const n = await setStatus(env, o.id, { data: JSON.stringify(d) });
  if (opChat) {
    if (question) {
      const r = await tg(env, 'sendMessage', { chat_id: Number(opChat),
        text: `❓ Вопрос по ${n.id} от ${n.client}:\n«${d.issueText}»\n\nОтветьте на это сообщение — ответ уйдёт клиенту.`,
        reply_markup: { inline_keyboard: [[{ text: '🔁 Перепечатать бесплатно', callback_data: `rp:${n.id}` }]] } });
      if (r.ok) await kvSet(env, 'reply_wait:' + r.result.message_id, n.id);
    } else {
      await tg(env, 'sendMessage', { chat_id: Number(opChat), text: `✅ ${n.client} принял ${n.id}` });
    }
  }
  await refreshOperatorMsg(env, n);
  return n;
}
async function clientFeedback(env, req, origin, id, code) {
  const o = await getOrder(env, id);
  if (!o || o.code !== code) return json({ error: 'not_found' }, 404);
  const b = await req.json().catch(() => ({}));
  if (!['ready', 'done'].includes(o.status)) return json(publicOrder(env, o));
  const q = clip(b.question, 500);
  return json(publicOrder(env, await feedback(env, origin, o, q || null)));
}

// Telegram upload (multipart): files from the site go to the operators group, Telegram stores them.
async function tgForm(env, method, fields, fileField, blob, filename, extra = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  fd.append(fileField, blob, filename);
  for (const [f, b, n] of extra) fd.append(f, b, n);
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', body: fd });
  return r.json().catch(() => ({ ok: false }));
}
const MAX_UPLOAD = 45 * 1024 * 1024;
// What a visitor's file really is, by its bytes (not its name): only models, pictures and PDFs reach the operators,
// and the saved name gets the extension of the detected type — "model.stl.exe" or a renamed program never gets through.
function sniffFile(buf, kind) {
  const u = new Uint8Array(buf), n = u.length, at = (i, ...b) => b.every((x, j) => u[i + j] === x);
  const head = new TextDecoder('latin1').decode(u.subarray(0, Math.min(n, 4096)));
  const textish = () => { for (let i = 0; i < Math.min(n, 65536); i++) if (u[i] === 0) return false; return true; };
  if (kind === 'model') {
    // binary STL: some programs add a few bytes at the end or write a wrong triangle count — still an STL
    if (n >= 84) { const cnt = new DataView(buf).getUint32(80, true); if ((cnt > 0 && n >= 84 + cnt * 50 && n <= 84 + cnt * 50 + 4096) || (n > 134 && (n - 84) % 50 === 0 && !textish())) return 'stl'; }
    if (/^\s*solid\b/i.test(head) && textish() && /facet\s+normal/i.test(head)) return 'stl';
    if (at(0, 0x50, 0x4b, 0x03, 0x04) && new TextDecoder('latin1').decode(u).includes('3D/3dmodel.model')) return '3mf';
    if (/^\s*ISO-10303-21/.test(head)) return 'step';
    if (textish() && /^v\s+-?[\d.]/m.test(new TextDecoder('latin1').decode(u.subarray(0, Math.min(n, 262144))))) return 'obj'; // comments can be long before the first vertex
    return null;
  }
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'png';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'webp';
  if (at(4, 0x66, 0x74, 0x79, 0x70) && /^(heic|heix|mif1|msf1|hevc)/.test(head.slice(8, 12))) return 'heic';
  if (kind === 'receipt' && at(0, 0x25, 0x50, 0x44, 0x46)) return 'pdf';
  return null;
}
const withExt = (name, ext) => name.replace(/\.[^.]{1,8}$/, '').replace(/\.+$/, '').slice(0, 100) + '.' + ext;
const safeName = (s) => String(s || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120);
// A file that did not reach the operators: they get a note under the order card, so nobody waits for it in silence.
const FILE_FAIL = { bad_ext: 'тип файла не распознан', bad_photo: 'это не фото', too_big: 'файл больше 45 МБ', telegram_failed: 'Telegram не принял файл', network: 'у клиента оборвалась связь при загрузке', too_many: 'больше 8 файлов' };
async function fileFailNote(env, o, name, why) {
  const chat = await kvGet(env, 'operator_chat'); if (!chat) return;
  await tg(env, 'sendMessage', { chat_id: Number(chat), parse_mode: 'HTML', text: `⚠️ <b>${o.id}</b>: файл «${esc(clip(name, 100))}» не дошёл — ${esc(FILE_FAIL[why] || why)}.\nПопросите клиента прислать его в Telegram или WhatsApp.`,
    reply_parameters: o.op_msg_id ? { message_id: o.op_msg_id, allow_sending_without_reply: true } : undefined });
}
async function orderFileFail(env, req, url, id) {
  const o = await getOrder(env, id);
  if (!o || o.code !== url.searchParams.get('code')) return json({ error: 'not_found' }, 404);
  const b = await req.json().catch(() => ({}));
  const k = 'filefail:' + id; if (Number(await kvGet(env, k) || 0) >= 5) return json({ ok: true }); // a few notes per order at most
  await kvSet(env, k, String(Number(await kvGet(env, k) || 0) + 1));
  await fileFailNote(env, o, String(b.name || 'файл'), String(b.reason || 'network').slice(0, 40));
  return json({ ok: true });
}
// Model file or a reference photo attached to an order: forwarded under the order card in the operators chat.
async function orderFile(env, req, url, id) {
  const o = await getOrder(env, id);
  if (!o || o.code !== url.searchParams.get('code')) return json({ error: 'not_found' }, 404);
  const kind = ['photo', 'preview'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'model';
  let name = safeName(decodeURIComponent(req.headers.get('x-file-name') || (kind === 'photo' ? 'photo.jpg' : 'model.stl')));
  if (+req.headers.get('content-length') > MAX_UPLOAD) { await fileFailNote(env, o, name, 'too_big'); return json({ error: 'too_big' }, 413); }
  const d = JSON.parse(o.data || '{}'); d.files = d.files || [];
  if (d.files.length >= 8) return json({ error: 'too_many' }, 400);
  const buf = await req.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > MAX_UPLOAD) return json({ error: 'too_big' }, 413);
  const ext = sniffFile(buf, kind === 'preview' ? 'photo' : kind);
  if (!ext && kind === 'preview') return json({ error: 'bad_photo' }, 415); // the site's own picture: nothing to tell the operators
  if (!ext) { await fileFailNote(env, o, name, kind === 'photo' ? 'bad_photo' : 'bad_ext'); return json({ error: kind === 'photo' ? 'bad_photo' : 'bad_ext' }, 415); }
  name = withExt(name, ext);
  const chat = await kvGet(env, 'operator_chat');
  if (!chat) return json({ error: 'no_operators' }, 503);
  // the 3D view from the site is sent as a picture (seen right in the chat); models and photos as files
  const pv = kind === 'preview', info = pv ? [d.grams && `≈ ${Math.round(d.grams)} г`, d.hours && `≈ ${(+d.hours).toFixed(1)} ч`, d.qty > 1 && `${d.qty} шт.`].filter(Boolean).join(' · ') : '';
  const r = await tgForm(env, pv ? 'sendPhoto' : 'sendDocument', { chat_id: chat, caption: pv ? `👁 Так модель выглядит на сайте · ${o.id} · ${o.client}${info ? '\n' + info : ''}` : `${kind === 'photo' ? '🖼 Фото для моделирования' : '📎 Файл модели'} · ${o.id} · ${o.client}\n${name}`,
    reply_parameters: o.op_msg_id ? { message_id: o.op_msg_id, allow_sending_without_reply: true } : undefined }, pv ? 'photo' : 'document', new Blob([buf]), name);
  if (!r.ok) { console.log('file to telegram failed', id, r.description); if (!pv) await fileFailNote(env, o, name, 'telegram_failed'); return json({ error: 'telegram_failed' }, 502); }
  const doc = r.result.document || (r.result.photo || []).slice(-1)[0] || {};
  d.files.push({ kind, name, size: buf.byteLength, fid: doc.file_id, mid: r.result.message_id });
  await setStatus(env, id, { data: JSON.stringify(d) });
  return json({ ok: true });
}
// "I've paid" with a receipt picture: the receipt goes to the operators with the "payment received" button.
async function orderReceipt(env, req, url, id) {
  const o = await getOrder(env, id);
  if (!o || o.code !== url.searchParams.get('code')) return json({ error: 'not_found' }, 404);
  if (!['pay', 'paycheck'].includes(o.status)) return json(publicOrder(env, o));
  const buf = await req.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > 15 * 1024 * 1024) return json({ error: 'too_big' }, 413);
  const rext = sniffFile(buf, 'receipt');
  if (!rext) return json({ error: 'bad_photo' }, 415);
  const name = withExt(safeName(decodeURIComponent(req.headers.get('x-file-name') || 'receipt.jpg')), rext);
  const chat = await kvGet(env, 'operator_chat');
  const d = JSON.parse(o.data || '{}');
  if (chat) {
    const r = await tgForm(env, 'sendDocument', { chat_id: chat, caption: `🧾 Чек по ${o.id} от ${o.client} (с сайта) · ${o.price || '?'} AZN`,
      reply_markup: { inline_keyboard: [[{ text: '💰 Оплата получена', callback_data: `p:${o.id}` }]] } }, 'document', new Blob([buf]), name);
    if (r.ok) { const doc = r.result.document || (r.result.photo || []).slice(-1)[0] || {}; d.receipt = { name, fid: doc.file_id, mid: r.result.message_id }; }
  }
  const n = await setStatus(env, id, { status: 'paycheck', data: JSON.stringify(d) });
  await refreshOperatorMsg(env, n);
  return json(publicOrder(env, n));
}

async function clientPaid(env, id, code) {
  const o = await getOrder(env, id);
  if (!o || o.code !== code) return json({ error: 'not_found' }, 404);
  if (o.status !== 'pay') return json(publicOrder(env, o));
  const n = await setStatus(env, id, { status: 'paycheck' });
  await refreshOperatorMsg(env, n);
  return json(publicOrder(env, n));
}

/* ---------- Telegram webhook ---------- */
async function onUpdate(env, u, origin) {
  if (u.callback_query) return onCallback(env, u.callback_query, origin);
  if (u.widget_query) return onWidgetQuery(env, u.widget_query, origin);
  const m = u.message;
  if (!m) return;
  const chat = m.chat, from = m.from || {}, lang = langOf(from.language_code);
  const text = (m.text || '').trim();
  const say = (t, extra = {}) => tg(env, 'sendMessage', { chat_id: chat.id, text: t, ...extra });
  await opMenuButton(env, origin, chat, from);

  if (/^\/admin(@\w+)?$/.test(text) && chat.type === 'private') {
    const cur = await adminId(env);
    if (cur && String(cur) !== String(from.id)) return say('Владелец уже назначен.');
    // claiming the owner role is for the very first setup only; once the shop works it is fixed (ADMIN_TG_ID or kv)
    if (!cur && (await env.DB.prepare('SELECT COUNT(*) AS c FROM orders').first())?.c > 0) return say('Владелец задаётся только при первой настройке. Обратитесь к владельцу Start3D.');
    if (!cur) await kvSet(env, 'admin', from.id);
    await botCommands(env);
    return say('✅ Вы владелец Start3D.\nТеперь создайте группу для операторов, добавьте туда бота и напишите в группе /operator');
  }
  if (/^\/operator(@\w+)?$/.test(text)) {
    if (String(from.id) !== String(await adminId(env))) return say('Только владелец может назначить операторский чат. Сначала напишите боту в личку /admin');
    await kvSet(env, 'operator_chat', chat.id);
    await botCommands(env);
    return say('✅ Этот чат теперь операторский. Новые заказы будут приходить сюда.');
  }
  if (/^\/draw(@\w+)?$/.test(text)) {
    if (String(chat.id) !== String(await kvGet(env, 'operator_chat')) && String(from.id) !== String(await adminId(env))) return;
    const r = await drawFree(env, origin, bakuDay(now()), true);
    return r.posted ? undefined : say(r.msg);
  }
  const ct = text.match(/^\/camto(?:@\w+)?(?:\s+(\S+))?$/i);
  if (ct) {
    if (String(chat.id) !== String(await kvGet(env, 'operator_chat')) && String(from.id) !== String(await adminId(env))) return;
    const arg = String(ct[1] || '').toLowerCase().replace(/\s/g, ''), pr = PRINTERS.find((x) => x.id === arg || x.name.toLowerCase().replace(/[\s#]/g, '') === arg.replace('#', ''));
    if (!pr) return say(`IP-камера сейчас у: ${await (async () => { for (const x of PRINTERS) if ((await camSrc(env, x.id)) === CAM_HOME && x.id !== CAM_HOME) return x.name; return printerName(CAM_HOME); })()}\nПеренести: /camto a1-1 · /camto a1-mini · вернуть: /camto ${CAM_HOME}`);
    for (const x of PRINTERS) await kvSet(env, 'camsrc2:' + x.id, x.id === pr.id ? CAM_HOME : x.id === CAM_HOME ? '-' : x.id);
    return say(pr.id === CAM_HOME ? `📷 IP-камера снова снимает ${pr.name}.` : `📷 IP-камера теперь показывает ${pr.name}: клиент заказа на ${pr.name} увидит видео, когда заказ «Печатается».\nПоставьте камеру на ${pr.name}; поворот картинки: /rotate ${pr.id} …\nВернуть: /camto ${CAM_HOME}`);
  }
  // /widget (owner and operators): sends a test live card to the owner and shows Telegram's answer
  if (/^\/widget(@\w+)?\s*$/i.test(text) && (await isOpMember(env, from.id))) {
    const L = WIDGET_L.ru;
    const data = JSON.stringify({ id: 'S3D-TEST', n: 'Тестовая карточка', m: 'PLA', q: 1, pr: 'A1', u: `${origin}/`, t: now(), s: 'printing', p: 42, l: 84, L: 200, r: 35 });
    const r = await tg(env, 'sendWidget', { chat_id: chat.id, html: ORDER_WIDGET.replace('__L__', JSON.stringify(L)), chat_data: data, caption: '🖨 Тестовая карточка заказа' });
    return say(r.ok ? '✅ Telegram принял карточку. Если выше видно только подпись без карточки — ваше приложение Telegram её пока не показывает (обновите его).' : `❌ Telegram не принял карточку: ${r.description || r.error_code}`);
  }
  // /stats [вчера]: the day's numbers now (operators)
  const stm = text.match(/^\/stats(?:@\w+)?(?:\s+(вчера|yesterday))?$/i);
  if (stm && (await isOpMember(env, from.id))) return say(await dayReport(env, bakuDay(now() - (stm[1] ? 864e5 : 0))));
  // /sitepass <пароль> (only in a private chat with the bot): the team password for the site before the launch
  const sp = text.match(/^\/sitepass(?:@\w+)?(?:\s+(\S{4,64}))?$/i);
  if (sp && chat.type === 'private' && (await isOpMember(env, from.id))) {
    if (!sp[1]) return say('Пароль для входа на сайт до запуска: /sitepass ваш_пароль (от 4 символов). Сообщение с паролем лучше потом удалить.');
    await kvSet(env, 'gate_pass', await passHash(sp[1]));
    await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'gate:%'").run(); // old passes stop working
    return say('🔑 Пароль сайта сохранён. Все прежние входы закрыты. На start3d.az внизу заставки — «Для команды». Удалите сообщение с паролем из чата.');
  }
  // /launch opens the site to everyone; /soon closes it again (team and order links keep working)
  if (/^\/(launch|soon)(@\w+)?$/i.test(text) && (String(from.id) === String(await adminId(env)) || String(chat.id) === String(await kvGet(env, 'operator_chat')))) {
    if (/^\/launch/i.test(text)) { await kvSet(env, 'launched', now()); return say('🚀 Сайт открыт для всех. Закрыть снова: /soon'); }
    await env.DB.prepare("DELETE FROM kv WHERE k='launched'").run();
    return say('🔒 Сайт закрыт: посетители видят «Скоро». Команда (вход в панель из Telegram) и ссылки клиентов на их заказы работают. Открыть для всех: /launch');
  }
  const br = text.replace(/^(\/bridge\w*)@\w+/i, '$1').replace(/^\/bridge_(restart|update)$/i, '/bridge $1').match(/^\/bridge(?:@\w+)?(?:\s+(restart|update))?$/i);
  if (br) {
    if (String(chat.id) !== String(await kvGet(env, 'operator_chat')) && String(from.id) !== String(await adminId(env))) return;
    if (br[1]?.toLowerCase() === 'update') {
      if (String(from.id) !== String(await adminId(env))) return say('Обновлять мост может только владелец.');
      const u = await bridgeUpdateOffer(env);
      if (u.error) return say('⚠️ ' + u.error);
      return say(bridgeUpdateText(u), { reply_markup: bridgeUpdateKb(u) });
    }
    if (br[1]) { await kvSet(env, 'bridge_restart', now()); return say('🔄 Команда отправлена: мост перезапустится в течение 10 секунд. Проверить: /bridge'); }
    return say(await bridgeReport(env), { reply_markup: BRIDGE_KB });
  }
  const rot = text.match(/^\/rotate(?:@\w+)?(?:\s+(\S+))?(?:\s+(0|ccw|cw|180))?$/i);
  if (rot) {
    if (String(chat.id) !== String(await kvGet(env, 'operator_chat')) && String(from.id) !== String(await adminId(env))) return;
    const pid = (rot[1] || '').toLowerCase(), dir = (rot[2] || '').toLowerCase();
    if (!PRINTERS.some((x) => x.id === pid) || !dir) {
      const cur = [];
      for (const pr of PRINTERS) cur.push(`${pr.id}: ${(await kvGet(env, 'rotate:' + pr.id)) || DEFAULT_ROTATE[pr.id] || '0'}`);
      return say('Поворот камеры: /rotate <принтер> <0|ccw|cw|180>\nccw — 90° против часовой, cw — по часовой.\nНапример: /rotate a1-1 ccw\n\nСейчас:\n' + cur.join('\n'));
    }
    await kvSet(env, 'rotate:' + pid, dir);
    return say(`✅ Камера ${printerName(pid)}: поворот ${dir}. Мост применит его в течение 10 секунд.`);
  }
  if (/^\/panel(@\w+)?$/.test(text)) {
    // Only members of the operators group (or the owner) get a link, and only in a private chat with the bot.
    if (!(await isOpMember(env, from.id))) return chat.type === 'private' ? say('Панель доступна только участникам группы операторов.') : undefined;
    if (chat.type !== 'private') { // one tap in the group opens the panel inside Telegram (needs the bot's Mini App switched on in @BotFather)
      const bu = (await kvGet(env, 'bot_username')) || env.BOT_USERNAME;
      await say('🖥 Панель оператора — нажмите, она откроется прямо в Telegram. Закрепите это сообщение, чтобы кнопка всегда была под рукой.', { reply_markup: { inline_keyboard: [[{ text: '🖥 Открыть панель', url: `https://t.me/${bu}?startapp=ops` }]] } });
    }
    const tok = await newOpToken(env, from);
    // in the operator's private chat the button next to the message field opens the panel
    await tg(env, 'setChatMenuButton', { chat_id: from.id, menu_button: { type: 'web_app', text: '🖥 Панель', web_app: { url: `${origin}/?ops=1` } } });
    const dm = await tg(env, 'sendMessage', { chat_id: from.id,
      text: `🔐 Ваш вход в панель оператора: кнопка ниже открывает её прямо в Telegram (и кнопка «Панель» слева от поля ввода). Вторая — для браузера на компьютере, ссылка действует 7 дней, никому её не пересылайте.\nЗакрыть все входы: /logout_all (только владелец).`,
      reply_markup: { inline_keyboard: [[{ text: '🖥 Открыть в Telegram', web_app: { url: `${origin}/?ops=1` } }], [{ text: '🌐 Ссылка для браузера', url: `${origin}/#op-${tok}` }]] } });
    if (!dm.ok) { await env.DB.prepare('DELETE FROM kv WHERE k=?').bind('optok:' + tok).run(); if (chat.type !== 'private') return; return say(`${from.first_name || ''}, сначала откройте личный чат с ботом (@${(await kvGet(env, 'bot_username')) || env.BOT_USERNAME}) и нажмите «Старт», потом снова /panel.`); }
    return;
  }
  if (/^\/logout_all(@\w+)?$/.test(text)) {
    if (String(from.id) !== String(await adminId(env))) return;
    const r = await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'optok:%' OR k LIKE 'camtok:%'").run();
    return say(`🔒 Все входы в панель и ссылки на камеры закрыты (${r.meta?.changes ?? 'все'}). Операторам нужно снова написать /panel.`);
  }
  if (/^\/cam(@\w+)?$/.test(text)) {
    if (String(chat.id) !== String(await kvGet(env, 'operator_chat')) && String(from.id) !== String(await adminId(env))) return;
    await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'camtok:%' AND json_extract(v,'$.exp') < ?").bind(now()).run();
    const rows = [];
    for (const pr of PRINTERS) {
      const tok = rnd(16);
      await kvSet(env, 'camtok:' + tok, JSON.stringify({ pid: pr.id, exp: now() + 2 * 3600e3 }));
      rows.push([{ text: '📹 ' + pr.name, url: `${origin}/#cam-${pr.id}-${tok}` }]);
    }
    return say('📹 Камеры принтеров — смотреть можно в любой момент, задержка ~10 с. Ссылки действуют 2 часа, не пересылайте их клиентам.\nЕсли у принтера нет видеокамеры в config.json моста, будет только фото раз в минуту.', { reply_markup: { inline_keyboard: rows } });
  }
  if (/^\/id(@\w+)?$/.test(text)) return say(`Telegram ID: ${from.id}\nChat ID: ${chat.id}`);
  if (chat.type !== 'private') {
    const opChat = await kvGet(env, 'operator_chat');
    if (String(chat.id) !== String(opChat)) return;
    if (!m.photo && text && m.reply_to_message) {
      const pw = await kvGet(env, 'price_wait:' + m.reply_to_message.message_id);
      if (pw) {
        const o = await getOrder(env, pw);
        if (!o) return;
        if (o.status !== 'review') return say(`Цена для ${o.id} уже подтверждена (${o.price} AZN)`);
        const v = Math.round(parseFloat(text.replace(',', '.').replace(/[^\d.]/g, '')));
        if (!Number.isFinite(v) || v <= 0) return say('Не понял цену. Напишите число, например 27');
        const r = await opAction(env, origin, o, 'c', { price: v });
        if (r.error) return say('❌ ' + r.error);
        await env.DB.prepare('DELETE FROM kv WHERE k=?').bind('price_wait:' + m.reply_to_message.message_id).run();
        const n = await getOrder(env, o.id);
        return say(`✅ ${o.id}: ${n.price} AZN отправлено клиенту на утверждение${v < MIN_ORDER && !JSON.parse(o.data || '{}').free ? ` (поднято до минимума ${MIN_ORDER} AZN)` : ''}`);
      }
      const rid = await kvGet(env, 'reply_wait:' + m.reply_to_message.message_id);
      if (!rid) return;
      const o = await getOrder(env, rid);
      if (!o) return;
      const d = JSON.parse(o.data || '{}'); d.answer = clip(text, 1000);
      const n = await setStatus(env, rid, { data: JSON.stringify(d) });
      if (n.tg_chat_id) await notifyClient(env, origin, n, 'op_answer', { t: d.answer });
      return say(n.tg_chat_id ? `✅ Ответ отправлен клиенту ${n.client}` : `✅ Ответ сохранён — клиент увидит его на странице заказа (бот не подключён)`);
    }
    if (m.document && m.reply_to_message) {
      const o = await env.DB.prepare('SELECT * FROM orders WHERE op_msg_id=?').bind(m.reply_to_message.message_id).first();
      const nm = safeName(m.document.file_name || 'model.stl');
      if (!o || !MODEL_EXT.test(nm)) return;
      const d = JSON.parse(o.data || '{}'); d.files = (d.files || []).concat({ kind: 'model', name: nm, size: m.document.file_size || 0, fid: m.document.file_id, mid: m.message_id, op: true });
      await setStatus(env, o.id, { data: JSON.stringify(d) });
      return say(`📎 ${nm} прикреплён к ${o.id} — его возьмёт автопечать`);
    }
    if (!m.photo) return;
    let id = m.reply_to_message ? await kvGet(env, 'photo_wait:' + m.reply_to_message.message_id) : null;
    if (!id) { const c = (m.caption || '').match(/S3D-\d+/i); id = c ? c[0].toUpperCase() : null; }
    if (!id) return;
    return operatorPhoto(env, origin, id, m.photo[m.photo.length - 1].file_id, say);
  }

  if (m.contact) {
    if (m.contact.user_id !== from.id) return say(tx('phone_own', lang), phoneKeyboard(lang));
    const phone = normPhone(m.contact.phone_number);
    await env.DB.prepare('INSERT INTO phones(phone, chat_id, name, updated_at) VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET chat_id=excluded.chat_id, name=excluded.name, updated_at=excluded.updated_at')
      .bind(phone, chat.id, clip(m.contact.first_name, 40), now()).run();
    await say(tx('phone_ok', lang, { n: phone.length === 9 ? `+994 ${phone.slice(0, 2)} ${phone.slice(2, 5)} ${phone.slice(5, 7)} ${phone.slice(7)}` : phone }), { reply_markup: { remove_keyboard: true } });
    const fa = await env.DB.prepare("SELECT * FROM free_apps WHERE phone=? AND tg_chat_id IS NULL AND status IN ('new','ok')").bind(phone).all();
    await env.DB.prepare("UPDATE free_apps SET tg_chat_id=? WHERE phone=? AND tg_chat_id IS NULL").bind(chat.id, phone).run();
    for (const a of fa.results) await say(a.status === 'ok' ? tx('free_approved', a.lang, { n: a.id, d: a.day }) : tx('free_ok', a.lang, { n: a.id }));
    await linkByPhone(env, origin, chat.id, phone, say);
    return;
  }
  if (text && m.reply_to_message) {
    const qid = await kvGet(env, 'cq_wait:' + m.reply_to_message.message_id);
    if (qid) {
      const o = await getOrder(env, qid);
      if (o && String(o.tg_chat_id) === String(chat.id)) { await feedback(env, origin, o, text); return say(tx('question_sent', o.lang)); }
    }
  }
  // An order code in any form: "/start S3D-1032_abc123", "S3D-1032 abc123", "S3D-1032-abc123".
  const code = text.match(/(S3D-\d+)[\s_-]+([a-z0-9]{6,16})\b/i);
  if (code) {
    const o = await getOrder(env, code[1].toUpperCase());
    if (!o || o.code !== code[2].toLowerCase()) return say(tx('bad_link', lang));
    if (o.tg_chat_id && String(o.tg_chat_id) !== String(chat.id)) { // the link only binds an order once
      const opc = await kvGet(env, 'operator_chat');
      if (opc) await tg(env, 'sendMessage', { chat_id: Number(opc), text: `⚠️ ${o.id}: по ссылке заказа пытались привязать другой Telegram (${from.first_name || ''} ${from.username ? '@' + from.username : ''}, id ${from.id}). Заказ остался у прежнего аккаунта. Если клиент сменил аккаунт — уточните у него.` });
      return say(tx('linked_other', lang));
    }
    const n = await setStatus(env, o.id, { tg_chat_id: chat.id });
    await refreshOperatorMsg(env, n);
    await say(tx('linked', n.lang, { id: n.id, st: tx('st_' + n.status, n.lang) }),
      { reply_markup: { inline_keyboard: [[openBtn(origin, n)]] } });
    if (n.status === 'pay') await notifyClient(env, origin, n, 'confirmed');
    if (n.status === 'printing') { await notifyClient(env, origin, n, 'printing'); await widgetSend(env, origin, n); }
    if (!(await hasPhone(env, chat.id))) await say(tx('ask_phone', n.lang), phoneKeyboard(n.lang));
    return;
  }
  if (/^\/me(@\w+)?$/.test(text) && chat.type === 'private') {
    const p = await env.DB.prepare('SELECT phone, updated_at FROM phones WHERE chat_id=? ORDER BY updated_at DESC LIMIT 1').bind(chat.id).first();
    const c = await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE tg_chat_id=?").bind(chat.id).first();
    if (!p) return say(tx('me_none', lang), phoneKeyboard(lang));
    return say(tx('me_phone', lang, { p: fmtPhone(p.phone), n: c?.c || 0 }));
  }
  if (/^\/(start|orders)/.test(text) && chat.type === 'private') await linkByPhone(env, origin, chat.id, null, say);
  if (/^\/start/.test(text)) {
    const has = await env.DB.prepare('SELECT COUNT(*) AS c FROM orders WHERE tg_chat_id=?').bind(chat.id).first();
    if (!has.c) {
      await say(tx('hello', lang, { id: from.id }) + '\n\n' + tx('hello_hint', lang));
      if (!(await hasPhone(env, chat.id))) await say(tx('ask_phone', lang), phoneKeyboard(lang));
      return;
    }
  }
  if (/^\/(orders|start)/.test(text)) {
    const rs = await env.DB.prepare('SELECT * FROM orders WHERE tg_chat_id=? ORDER BY created_at DESC LIMIT 10').bind(chat.id).all();
    if (!rs.results.length) return say(tx('none', lang));
    return say(rs.results.map((o) => `${o.id} · ${JSON.parse(o.data || '{}').name || ''} — ${tx('st_' + o.status, o.lang)}${o.price ? ` · ${o.price} AZN` : ''}`).join('\n'));
  }
  if (m.photo || m.document) {
    const o = await env.DB.prepare("SELECT * FROM orders WHERE tg_chat_id=? AND status IN ('pay','paycheck') ORDER BY created_at DESC LIMIT 1").bind(chat.id).first();
    if (!o) return say(tx('no_pay', lang));
    const n = await setStatus(env, o.id, { status: 'paycheck' });
    const opChat = await kvGet(env, 'operator_chat');
    if (opChat) {
      await tg(env, 'forwardMessage', { chat_id: Number(opChat), from_chat_id: chat.id, message_id: m.message_id });
      await tg(env, 'sendMessage', { chat_id: Number(opChat), text: `🧾 Чек по ${n.id} от ${n.client}`, reply_markup: { inline_keyboard: [[{ text: '💰 Оплата получена', callback_data: `p:${n.id}` }]] } });
    }
    await refreshOperatorMsg(env, n);
    return say(tx('receipt_ok', n.lang));
  }
  return say(tx('hello', lang, { id: from.id }));
}

// Link open orders placed with this phone number to the chat (the phone was confirmed by Telegram's "share contact").
async function linkByPhone(env, origin, chatId, phone, say) {
  if (!phone) { const p = await env.DB.prepare('SELECT phone FROM phones WHERE chat_id=? ORDER BY updated_at DESC LIMIT 1').bind(chatId).first(); phone = p?.phone; }
  if (!phone) return 0;
  const rs = await env.DB.prepare("SELECT * FROM orders WHERE tg_chat_id IS NULL AND ch='tg' AND status NOT IN ('done','rejected') AND created_at > ?").bind(now() - 60 * 864e5).all();
  let n = 0;
  for (const o of rs.results.filter((o) => normPhone(o.contact) === phone)) {
    const x = await setStatus(env, o.id, { tg_chat_id: chatId });
    await refreshOperatorMsg(env, x);
    await say(tx('linked', x.lang, { id: x.id, st: tx('st_' + x.status, x.lang) }), { reply_markup: { inline_keyboard: [[openBtn(origin, x)]] } });
    if (x.status === 'pay') await notifyClient(env, origin, x, 'confirmed');
    n++;
  }
  return n;
}
const fmtPhone = (p) => p && p.length === 9 ? `+994 ${p.slice(0, 2)} ${p.slice(2, 5)} ${p.slice(5, 7)} ${p.slice(7)}` : p || '';
const phoneKeyboard = (lang) => ({ reply_markup: { keyboard: [[{ text: tx('share_btn', lang), request_contact: true }]], resize_keyboard: true, one_time_keyboard: true } });
async function hasPhone(env, chatId) { return !!(await env.DB.prepare('SELECT 1 FROM phones WHERE chat_id=? LIMIT 1').bind(chatId).first()); }

/* ---------- auto print: operator presses "Автопечать" → the bridge slices with Bambu Studio and starts the printer ---------- */
const MODEL_EXT = /\.(stl|3mf|obj|step|stp)$/i;
const COLOR_HEX = ['#2A2D31', '#ECECE6', '#8C9198', '#E2702F', '#2F5FD0', '#3E9B5A', '#C8372D', '#D4E6EE']; // 7 = clear
const JOB_ACTIVE = ['new', 'slicing', 'hold', 'go', 'uploading'];
const jobLine = (j, o) => `🤖 ${o.id} · ${o.client} → ${printerName(j.pid)}`;
async function jobMsg(env, j, o, text, buttons) {
  const chat = await kvGet(env, 'operator_chat'); if (!chat) return;
  const body = { chat_id: Number(chat), text: `${jobLine(j, o)}\n${text}`, reply_markup: { inline_keyboard: buttons || [] } };
  if (j.op_msg_id) { const r = await tg(env, 'editMessageText', { ...body, message_id: j.op_msg_id }); if (r.ok || /not modified/.test(r.description || '')) return; }
  const r = await tg(env, 'sendMessage', { ...body, reply_parameters: o.op_msg_id ? { message_id: o.op_msg_id, allow_sending_without_reply: true } : undefined });
  if (r.ok) await env.DB.prepare('UPDATE jobs SET op_msg_id=? WHERE id=?').bind(r.result.message_id, j.id).run();
}
async function jobCreate(env, o, pid) {
  const pr = PRINTERS.find((p) => p.id === pid && p.auto);
  if (!pr) return { error: 'Этот принтер не умеет автопечать' };
  const d = JSON.parse(o.data || '{}');
  const f = (d.files || []).filter((x) => x.kind === 'model' && x.fid && MODEL_EXT.test(x.name || '')).pop();
  if (!f) return { error: 'Нет файла модели. Пришлите STL/3MF ответом на карточку заказа' };
  if (f.size > 20 * 1024 * 1024) return { error: 'Файл больше 20 МБ — бот не может его скачать, запустите вручную' };
  const act = await env.DB.prepare(`SELECT id FROM jobs WHERE order_id=? AND status IN (${JOB_ACTIVE.map(() => '?').join(',')})`).bind(o.id, ...JOB_ACTIVE).first();
  if (act) return { error: 'Автопечать этого заказа уже идёт' };
  const busy = await env.DB.prepare('SELECT order_id FROM printers WHERE id=?').bind(pid).first();
  if (busy?.order_id && busy.order_id !== o.id) return { error: `${pr.name} занят заказом ${busy.order_id}` };
  const t = now();
  const ins = await env.DB.prepare('INSERT INTO jobs(order_id, pid, status, file_id, file_name, mat, color, qty, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .bind(o.id, pid, 'new', f.fid, f.name, d.mat || 'PLA', COLOR_HEX[d.color ?? 0] || null, d.qty || 1, t, t).run();
  const j = await env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(ins.meta?.last_row_id).first();
  await jobMsg(env, j, o, `⏳ Жду мост… (${f.name}, ${d.mat || 'PLA'}, ${d.colorName || ''}${d.qty > 1 ? ', ' + d.qty + ' шт' : ''})`);
  return { ok: true, note: `Автопечать на ${pr.name}: мост нарежет и запустит` };
}
async function jobsForBridge(env) {
  // a job nobody picked up in 10 minutes: the bridge is off
  const old = await env.DB.prepare("SELECT * FROM jobs WHERE status='new' AND created_at < ?").bind(now() - 10 * 60e3).all();
  for (const j of old.results) await jobUpdate(env, j, { state: 'error', msg: 'мост не ответил за 10 минут — он запущен?' });
  const rs = await env.DB.prepare("SELECT id, order_id, pid, status, file_name, mat, color, qty FROM jobs WHERE status IN ('new','go') ORDER BY id").all();
  return rs.results.map((j) => ({ id: j.id, order: j.order_id, pid: j.pid, status: j.status, file: j.file_name, mat: j.mat, color: j.color, qty: j.qty }));
}
async function jobUpdate(env, j, b, origin) {
  const o = await getOrder(env, j.order_id); if (!o) return { error: 'no_order' };
  const d = JSON.parse(o.data || '{}'), msg = b.msg ? clip(b.msg, 300) : null;
  let status = j.status, text = '', buttons = null, out = { ok: true };
  if (b.state === 'slicing') { status = 'slicing'; text = `✂️ Нарезаю в Bambu Studio…${msg ? '\n' + msg : ''}`; }
  else if (b.state === 'sliced') {
    const g = +b.grams || 0, min = +b.minutes || 0;
    await env.DB.prepare('UPDATE jobs SET grams=?, minutes=? WHERE id=?').bind(g, min, j.id).run();
    const want = +d.grams || 0, over = j.status !== 'go' && want > 0 && g > want * 1.3 + 5; // 'go' = the operator already approved
    const line = `✂️ Нарезано: ${g} г, ${Math.floor(min / 60)} ч ${min % 60} мин${msg ? ' · ' + msg : ''}`;
    if (over) { status = 'hold'; text = `${line}\n⚠️ Клиент оплатил ~${Math.round(want)} г, вышло ${g} г. Печатать?`; buttons = [[{ text: '▶ Печатать', callback_data: `ag:${j.id}` }, { text: '✖ Отмена', callback_data: `ax:${j.id}` }]]; out.go = false; }
    else { status = 'go'; text = `${line}\n📤 Отправляю на принтер…`; out.go = true; }
  }
  else if (b.state === 'uploading') { status = 'uploading'; text = '📤 Отправляю файл на принтер…'; }
  else if (b.state === 'printing') {
    status = 'printing'; text = `🖨 Печать запущена${j.grams ? ` · ${j.grams} г · ${Math.floor((j.minutes || 0) / 60)} ч ${(j.minutes || 0) % 60} мин` : ''}`;
    if (o.status === 'queue') await opAction(env, origin || (await kvGet(env, 'origin')) || '', o, 'sp', { pid: j.pid });
  }
  else if (b.state === 'error') { status = 'error'; text = `❌ Не запустилось: ${msg || 'ошибка'}\nИсправьте и нажмите ещё раз, или запустите вручную.`; buttons = [[{ text: '🔁 Ещё раз', callback_data: `ap:${j.pid}|${o.id}` }]]; }
  else return { error: 'bad_state' };
  await env.DB.prepare('UPDATE jobs SET status=?, msg=?, updated_at=? WHERE id=?').bind(status, msg, now(), j.id).run();
  await jobMsg(env, { ...j, status }, o, text, buttons);
  return out;
}
async function jobDecide(env, id, go, who) {
  const j = await env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
  if (!j || j.status !== 'hold') return { error: 'Уже решено' };
  const o = await getOrder(env, j.order_id);
  await env.DB.prepare('UPDATE jobs SET status=?, updated_at=? WHERE id=?').bind(go ? 'go' : 'cancel', now(), id).run();
  await jobMsg(env, j, o, go ? `▶ ${who || 'Оператор'}: печатать. 📤 Отправляю на принтер…` : `✖ ${who || 'Оператор'} отменил автопечать`);
  return { ok: true, note: go ? 'Печатаем' : 'Отменено' };
}
async function bridgeJob(env, req, origin, id) {
  const j = await env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
  if (!j) return json({ error: 'not_found' }, 404);
  if (['cancel', 'printing'].includes(j.status)) return json({ ok: true, go: false });
  return json(await jobUpdate(env, j, await req.json().catch(() => ({})), origin));
}
async function bridgeJobFile(env, id) {
  const j = await env.DB.prepare('SELECT file_id FROM jobs WHERE id=?').bind(id).first();
  if (!j?.file_id) return json({ error: 'not_found' }, 404);
  const fp = await tgFilePath(env, j.file_id);
  if (!fp) return json({ error: 'too_big_or_missing' }, 404);
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${fp}`);
  return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/octet-stream' } });
}

/* ---------- timelapses: built by the bridge after each print, kept in Telegram ---------- */
const MAX_TL = 45 * 1024 * 1024;
async function tlChat(env) { return env.TL_CHAT_ID || (await kvGet(env, 'operator_chat')); }
async function bridgeTl(env, req, url, pid) {
  if (!PRINTERS.some((x) => x.id === pid)) return json({ error: 'unknown_printer' }, 400);
  const chat = await tlChat(env);
  if (!chat) return json({ error: 'no_chat' }, 503);
  const fd = await req.formData().catch(() => null);
  const video = fd && fd.get('video');
  if (!video || typeof video === 'string' || video.size < 1000 || video.size > MAX_TL) return json({ error: 'bad_size' }, 400);
  const q = (k) => fd.get(k) || url.searchParams.get(k);
  const started = +q('started') || 0, ended = +q('ended') || now(), state = clip(q('state') || 'FINISH', 12), task = clip(q('task'), 80), dur = +q('dur') || null;
  // Which order was on this printer: the one the bridge saw while printing, else the printer's current order, else the latest one sent to it.
  let o = null; const want = clip(q('order'), 20);
  if (want){ const x = await getOrder(env, want), xp = x && JSON.parse(x.data || '{}').printer; if (x && (xp === pid || (xp && (await camSrc(env, xp)) === pid))) o = x; }
  if (!o){ const pr = await env.DB.prepare('SELECT order_id FROM printers WHERE id=?').bind(pid).first(); if (pr?.order_id) o = await getOrder(env, pr.order_id); }
  o = await followMoved(env, o);
  if (!o && started) o = await env.DB.prepare("SELECT * FROM orders WHERE json_extract(data,'$.printer')=? AND status IN ('printing','post','ready','done') AND updated_at >= ? ORDER BY updated_at DESC LIMIT 1").bind(pid, started - 3600e3).first();
  const mins = started ? Math.round((ended - started) / 60000) : 0;
  const caption = `🎞 Таймлапс ${o ? `${o.id} · ${o.client}` : '(без заказа)'} · ${printerName(pid)}${task ? ' · ' + task : ''}${mins ? ` · ${Math.floor(mins / 60)} ч ${mins % 60} мин печати` : ''}${state === 'FAILED' ? ' · ⚠️ печать прервана' : ''}`;
  const extra = []; const poster = fd.get('poster');
  if (poster && typeof poster !== 'string' && poster.size < 200000) extra.push(['thumbfile', poster, 'thumb.jpg']);
  const r = await tgForm(env, 'sendVideo', { chat_id: Number(chat) || chat, caption: clip(caption, 1000), supports_streaming: true, duration: dur ? Math.round(dur) : undefined,
    width: +q('w') || undefined, height: +q('h') || undefined, thumbnail: extra.length ? 'attach://thumbfile' : undefined }, 'video', video, `${o ? o.id : pid}-timelapse.mp4`, extra);
  if (!r.ok) return json({ error: 'telegram', detail: r.description || null }, 502);
  const v = r.result.video || r.result.document || r.result.animation || {};
  const thumb = v.thumbnail || v.thumb || {};
  const ins = await env.DB.prepare('INSERT INTO timelapses(pid, order_id, file_id, thumb_id, size, dur, started, ended, state, task, sent, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,?)')
    .bind(pid, o?.id || null, v.file_id || null, thumb.file_id || null, video.size, dur, started, ended, state, task, now()).run();
  const id = ins.meta?.last_row_id;
  if (o && state === 'FINISH'){
    const d = JSON.parse(o.data || '{}'); d.tl = id;
    const n = await setStatus(env, o.id, { data: JSON.stringify(d) });
    if (['ready', 'done'].includes(n.status)) await tlToClient(env, n);
  }
  return json({ ok: true, id, order: o?.id || null });
}
// The camera's last frame when a print finishes: operators see how it ended right away (Telegram + the order in the
// panel) without opening the camera. Stored as a Telegram photo; served to whoever has the order's code.
async function bridgeShot(env, req, pid) {
  if (!PRINTERS.some((x) => x.id === pid)) return json({ error: 'unknown_printer' }, 400);
  const buf = await req.arrayBuffer();
  if (buf.byteLength < 500 || buf.byteLength > 3e6 || sniffFile(buf, 'photo') !== 'jpg') return json({ error: 'bad_image' }, 400);
  let o = null; const want = clip(req.headers.get('x-order') || '', 20);
  if (want) { const x = await getOrder(env, want), xp = x && JSON.parse(x.data || '{}').printer; if (x && (xp === pid || (xp && (await camSrc(env, xp)) === pid))) o = x; }
  if (!o) { const pr = await env.DB.prepare('SELECT order_id FROM printers WHERE id=?').bind(pid).first(); if (pr?.order_id) o = await getOrder(env, pr.order_id); }
  o = await followMoved(env, o);
  if (!o || !['printing', 'post', 'ready', 'done'].includes(o.status)) return json({ ok: true, order: null });
  const chat = await kvGet(env, 'operator_chat');
  if (!chat) return json({ error: 'no_chat' }, 503);
  const d = JSON.parse(o.data || '{}'), failed = req.headers.get('x-state') === 'FAILED', pn = printerName(d.printer || pid);
  const r = await tgForm(env, 'sendPhoto', failed
    ? { chat_id: Number(chat), caption: `⚠️ ${o.id} · ${o.client}: так выглядела печать на ${pn} в момент ошибки (кадр с камеры)`,
        reply_markup: { inline_keyboard: [[{ text: `🔁 Перезапустить на ${pn}`, callback_data: `rr:${d.printer || pid}|${o.id}` }], [{ text: '🖨 На другом принтере', callback_data: `rs:${o.id}` }]] } }
    : d.ext ? { chat_id: Number(chat), caption: `📷 ${pn}: так закончилась печать вне сайта «${d.name || ''}» (${o.id}). Кадр виден по ссылке на эту печать.` }
    : { chat_id: Number(chat), caption: `📷 ${o.id} · ${o.client}: так закончилась печать на ${pn} (кадр с камеры). Если всё хорошо — можно сразу показать клиенту.`,
        reply_markup: { inline_keyboard: [[{ text: '✅ Показать клиенту', callback_data: `sv:${o.id}` }]] } },
    'photo', new Blob([buf], { type: 'image/jpeg' }), `${o.id}-${failed ? 'error' : 'end'}.jpg`);
  if (!r.ok) return json({ error: 'telegram' }, 502);
  const ph = r.result.photo || []; d.shot = ph[ph.length - 1]?.file_id; d.shotAt = now(); d.shotFail = failed; delete d.shotPub; if (d.ext && !failed) d.shotPub = true; // an outside print has no client to wait for
  await setStatus(env, o.id, { data: JSON.stringify(d) });
  return json({ ok: true, order: o.id });
}
async function orderShot(env, req, url, id, code) {
  const o = await getOrder(env, id), d = JSON.parse(o?.data || '{}');
  const fileId = o && d.shot && ((o.code === code && d.shotPub) || (await opAuth(env, req, url))) ? d.shot : null;
  if (!fileId) return json({ error: 'not_found' }, 404);
  const f = await tg(env, 'getFile', { file_id: fileId });
  if (!f.ok) return json({ error: 'not_found' }, 404);
  const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
  return new Response(img.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
}
async function tlToClient(env, o) {
  if (!o?.tg_chat_id) return;
  const t = await env.DB.prepare("SELECT id, file_id FROM timelapses WHERE order_id=? AND state='FINISH' AND sent=0 AND file_id IS NOT NULL ORDER BY id DESC LIMIT 1").bind(o.id).first();
  if (!t) return;
  const r = await tg(env, 'sendVideo', { chat_id: o.tg_chat_id, video: t.file_id, caption: tx('tl_caption', o.lang, { id: o.id }), supports_streaming: true });
  if (r.ok) await env.DB.prepare('UPDATE timelapses SET sent=1 WHERE order_id=?').bind(o.id).run();
}
// Who may watch: anyone for public and free prints, the owner with the order code otherwise.
async function tlAccess(env, url, tid) {
  const t = await env.DB.prepare('SELECT * FROM timelapses WHERE id=?').bind(tid).first();
  if (!t || !t.order_id) return null;
  const o = await getOrder(env, t.order_id); if (!o) return null;
  const d = JSON.parse(o.data || '{}');
  if (d.pub || d.free || url.searchParams.get('code') === o.code) return { t, o, d };
  return null;
}
async function tgFilePath(env, fileId) {
  const k = 'tgpath:' + fileId, c = await kvGet(env, k);
  if (c){ const [at, fp] = c.split('|'); if (now() - +at < 50 * 60e3) return fp; }
  const f = await tg(env, 'getFile', { file_id: fileId });
  if (!f.ok) return null;
  await kvSet(env, k, `${now()}|${f.result.file_path}`);
  return f.result.file_path;
}
async function tlMedia(env, req, url, tid, kind) {
  const a = await tlAccess(env, url, tid);
  const fileId = a && (kind === 'poster' ? a.t.thumb_id : a.t.file_id);
  if (!fileId) return json({ error: 'not_found' }, 404);
  const fp = await tgFilePath(env, fileId);
  if (!fp) return json({ error: 'not_found' }, 404);
  const range = req.headers.get('range');
  const up = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${fp}`, { headers: range ? { range } : {} });
  if (!up.ok) return json({ error: 'not_found' }, 404);
  const type = kind === 'poster' ? 'image/jpeg' : 'video/mp4', cache = 'public, max-age=86400';
  if (kind === 'poster') return new Response(up.body, { headers: { 'content-type': type, 'cache-control': cache } });
  if (up.status === 206) return new Response(up.body, { status: 206, headers: { 'content-type': type, 'accept-ranges': 'bytes', 'content-range': up.headers.get('content-range'), 'content-length': up.headers.get('content-length'), 'cache-control': cache } });
  // Telegram ignored the range: cut the piece here (Safari plays video only with ranges).
  const m = range && range.match(/bytes=(\d*)-(\d*)/);
  if (!m) return new Response(up.body, { headers: { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': up.headers.get('content-length'), 'cache-control': cache } });
  const buf = new Uint8Array(await up.arrayBuffer()), size = buf.length;
  let a0 = m[1] === '' ? size - (+m[2] || 0) : +m[1], a1 = m[1] === '' || m[2] === '' ? size - 1 : Math.min(+m[2], size - 1);
  if (a0 < 0) a0 = 0;
  if (a0 >= size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  return new Response(buf.slice(a0, a1 + 1), { status: 206, headers: { 'content-type': type, 'accept-ranges': 'bytes', 'content-range': `bytes ${a0}-${a1}/${size}`, 'content-length': String(a1 - a0 + 1), 'cache-control': cache } });
}
// The public reel: finished public and free prints of the last 7 days.
// Hours of printing waiting in the workshop (paid or about to be paid, plus what is still printing).
async function etaInfo(env) {
  const rs = await env.DB.prepare("SELECT id, status, data FROM orders WHERE status IN ('pay','paycheck','queue','printing') AND updated_at > ?").bind(now() - 14 * 864e5).all();
  const pr = await env.DB.prepare('SELECT order_id, status FROM printers WHERE order_id IS NOT NULL').all();
  const left = Object.fromEntries(pr.results.map((r) => [r.order_id, (JSON.parse(r.status || '{}').remaining || 0) / 60]));
  let backlog = 0;
  for (const r of rs.results) { const d = JSON.parse(r.data || '{}'); backlog += r.status === 'printing' ? (left[r.id] ?? (+d.hours || 0) / 2) : (+d.hours || 0); }
  return new Response(JSON.stringify({ backlog: Math.round(backlog * 10) / 10, printers: PRINTERS.length }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } });
}
async function tlWeek(env) {
  const rs = await env.DB.prepare("SELECT t.id, t.pid, t.dur, t.created_at, t.ended, t.started, t.thumb_id, o.id AS oid, o.client, o.data FROM timelapses t JOIN orders o ON o.id = t.order_id WHERE t.state='FINISH' AND t.file_id IS NOT NULL AND t.created_at > ? ORDER BY t.id DESC LIMIT 40").bind(now() - 7 * 864e5).all();
  const out = [], seen = new Set();
  for (const r of rs.results) {
    const d = JSON.parse(r.data || '{}');
    if (!(d.pub || d.free) || seen.has(r.oid)) continue;
    seen.add(r.oid);
    out.push({ id: r.id, order: r.oid, name: d.title || d.name || r.oid, client: String(r.client || '').split(/\s+/)[0], printerName: printerName(r.pid), at: r.created_at,
      dur: r.dur, hours: r.started ? (r.ended - r.started) / 3600e3 : null, free: !!d.free, poster: !!r.thumb_id, mat: d.mat || null });
    if (out.length >= 12) break;
  }
  return json(out);
}

async function freePrinter(env, orderId) {
  await env.DB.prepare('UPDATE printers SET order_id=NULL WHERE order_id=?').bind(orderId).run();
}

async function operatorPhoto(env, origin, id, fileId, say) {
  const o = await getOrder(env, id);
  if (!o) return say('Заказ не найден');
  const d = JSON.parse(o.data || '{}');
  d.photos = (d.photos || []).concat(fileId).slice(-5);
  const first = o.status !== 'ready' && o.status !== 'done';
  if (first) await freePrinter(env, id);
  const n = await setStatus(env, id, first ? { data: JSON.stringify(d), status: 'ready' } : { data: JSON.stringify(d) });
  if (first) await widgetUpdate(env, origin, n, true);
  if (n.tg_chat_id) {
    const rest = n.price ? n.price - deposit(env, n.price) : 0;
    await tg(env, 'sendPhoto', {
      chat_id: n.tg_chat_id, photo: fileId,
      caption: first ? tx('ready_photo', n.lang, { id: n.id, r: rest }) : n.id,
      reply_markup: first ? { inline_keyboard: [
        [{ text: tx('accept_btn', n.lang), callback_data: `ka:${n.id}` }, { text: tx('question_btn', n.lang), callback_data: `kq:${n.id}` }],
        [openBtn(origin, n)]] } : undefined,
    });
  }
  if (first) await tlToClient(env, n);
  await refreshOperatorMsg(env, n);
  return say(`✅ Фото ${d.photos.length} добавлено к ${n.id}` + (n.tg_chat_id ? ' и отправлено клиенту' : ' (клиент ещё не подключил бота, фото будет видно на сайте)'));
}

async function onCallback(env, q, origin) {
  let [act, id] = String(q.data || '').split(/:(.+)/);
  let pid = null;
  if (act === 'sp' || act === 'ap' || act === 'rr') [pid, id] = String(id).split('|');
  const opChat = await kvGet(env, 'operator_chat');
  const allowed = (opChat && String(q.message?.chat?.id) === String(opChat)) || String(q.from.id) === String(await adminId(env));
  const answer = (text) => tg(env, 'answerCallbackQuery', { callback_query_id: q.id, text });
  if (act === 'noop') return answer('');
  if (act === 'pc' || act === 'pn') { // the phone's owner answers "was this order yours?"
    const o = await getOrder(env, id); const d = JSON.parse(o?.data || '{}');
    if (!o || String(d.phoneAsk) !== String(q.from.id)) return answer('—');
    delete d.phoneAsk;
    await doneMarkup(env, q, act === 'pc' ? tx('phone_yes', o.lang) + ' ✓' : tx('phone_no', o.lang) + ' ✓');
    if (act === 'pc') {
      await env.DB.prepare('UPDATE orders SET tg_chat_id=?, data=? WHERE id=?').bind(q.from.id, JSON.stringify(d), id).run();
      const n = await getOrder(env, id);
      await notifyClient(env, origin, n, 'received', { name: d.name || n.id });
      if (n.status === 'pay') await notifyClient(env, origin, n, 'confirmed');
      await refreshOperatorMsg(env, n);
      return answer('✅');
    }
    d.phoneDenied = true; await setStatus(env, id, { data: JSON.stringify(d) });
    const opc = await kvGet(env, 'operator_chat');
    if (opc) await tg(env, 'sendMessage', { chat_id: Number(opc), text: `⚠️ ${id}: владелец номера ${o.contact} ответил в Telegram, что этот заказ не его. Возможно, номер чужой — свяжитесь с клиентом другим способом или отклоните заказ.` });
    return answer('Спасибо, мы проверим');
  }
  if (act === 'br') { // the buttons under /bridge
    const owner = String(q.from.id) === String(await adminId(env));
    if (!owner && String(q.message?.chat?.id) !== String(await kvGet(env, 'operator_chat'))) return answer('Нет доступа');
    if (id === 'r') { await kvSet(env, 'bridge_restart', now()); await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: (await bridgeReport(env)) + '\n\n🔄 Перезапуск отправлен — мост перезапустится в течение 10 секунд. Нажмите «Обновить статус» через полминуты.', reply_markup: BRIDGE_KB }); return answer('Мост перезапускается'); }
    if (id === 's') { await tg(env, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: (await bridgeReport(env)) + `\n\nобновлено ${new Date().toLocaleTimeString('ru-RU', { timeZone: 'Asia/Baku', hour: '2-digit', minute: '2-digit', second: '2-digit' })}`, reply_markup: BRIDGE_KB }); return answer(''); }
    if (id === 'u') {
      if (!owner) return answer('Обновлять мост может только владелец');
      const u = await bridgeUpdateOffer(env);
      if (u.error) return answer('⚠️ ' + u.error);
      await tg(env, 'sendMessage', { chat_id: q.message.chat.id, text: bridgeUpdateText(u), reply_markup: bridgeUpdateKb(u) });
      return answer('');
    }
    return answer('');
  }
  if (act === 'bu') { // owner approved (or cancelled) a bridge update
    if (String(q.from.id) !== String(await adminId(env))) return answer('Только владелец');
    const pend = JSON.parse((await kvGet(env, 'bridge_upd_pending')) || 'null');
    await doneMarkup(env, q, id === '-' ? 'Отменено' : '✓ Обновление одобрено');
    if (id === '-' || !pend || !pend.sha.startsWith(id) || now() - pend.at > 30 * 60e3) return answer(id === '-' ? 'Отменено' : 'Предложение устарело — /bridge update ещё раз');
    await kvSet(env, 'bridge_update', JSON.stringify({ sha: pend.sha, hb: pend.hb, hs: pend.hs, okAt: now() }));
    await kvSet(env, 'bridge_restart', now());
    return answer('Мост обновится в течение минуты');
  }
  if (act === 'fo' || act === 'fx') {
    if (!allowed) return answer('—');
    const r = await freeDecide(env, +id, act === 'fo', q.from.first_name);
    return answer(r.error || r.note);
  }
  if (act === 'ka' || act === 'kq') {
    const o = await getOrder(env, id);
    if (!o || String(o.tg_chat_id) !== String(q.message?.chat?.id)) return answer('—');
    if (act === 'ka') { await feedback(env, origin, o, null); return answer(tx('accepted', o.lang)); }
    const r = await tg(env, 'sendMessage', { chat_id: o.tg_chat_id, text: `${o.id}: ${tx('ask_question', o.lang)}`, reply_markup: { force_reply: true } });
    if (r.ok) await kvSet(env, 'cq_wait:' + r.result.message_id, o.id);
    return answer('');
  }
  if (!allowed) return answer('Нет доступа');
  if (act === 'ag' || act === 'ax') { const r = await jobDecide(env, +id, act === 'ag', q.from.first_name); return answer(r.error || r.note); }
  const o = await getOrder(env, id);
  if (!o) return answer('Заказ не найден');
  if (act === 'pe') { // the operator types the exact price as a reply; it goes to the client right away
    if (o.status !== 'review') return answer('Цена уже подтверждена');
    const r = await tg(env, 'sendMessage', { chat_id: q.message.chat.id, text: `✏️ ${o.id}: напишите цену в AZN ответом на это сообщение (например 27). Она сразу уйдёт клиенту на утверждение.`,
      reply_parameters: { message_id: q.message.message_id, allow_sending_without_reply: true }, reply_markup: { force_reply: true, selective: true, input_field_placeholder: 'Цена, AZN' } });
    if (r.ok) await kvSet(env, 'price_wait:' + r.result.message_id, o.id);
    return answer('Напишите цену ответом');
  }
  if (act === 'm' || act === 'pl') {
    if (o.status !== 'review') return answer('Цена уже подтверждена');
    const base = o.price || (o.lo ? Math.round((o.lo + o.hi) / 2) : 20);
    let n = await setStatus(env, id, { price: Math.max(MIN_ORDER, base + (act === 'm' ? -2 : 2)) });
    n = { ...n, status: 'review' };
    await refreshOperatorMsg(env, n);
    return answer(`Цена: ${n.price} AZN`);
  }
  if (act === 'a' && o.status === 'queue') {
    const busy = await env.DB.prepare('SELECT id, order_id FROM printers WHERE order_id IS NOT NULL').all();
    const rows = PRINTERS.filter((p) => p.auto).map((p) => {
      const b = busy.results.find((r) => r.id === p.id);
      return [{ text: `🤖 ${p.name}${b ? ' · занят ' + b.order_id : ''}`, callback_data: `ap:${p.id}|${o.id}` }];
    });
    rows.push([{ text: '↩︎ Назад', callback_data: `bk:${o.id}` }]);
    await opChoice(env, q, o, rows);
    return answer('На каком принтере печатать?');
  }
  if (act === 'bk') { await refreshOperatorMsg(env, o); await tg(env, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: opButtons(o) } }); return answer(''); }
  if (act === 's' && o.status === 'queue') {
    const busy = await env.DB.prepare("SELECT p.id, p.order_id, json_extract(o.data,'$.ext') AS ext, o.status AS st FROM printers p LEFT JOIN orders o ON o.id = p.order_id WHERE p.order_id IS NOT NULL").all();
    const rows = PRINTERS.map((p) => {
      const b = busy.results.find((r) => r.id === p.id);
      const tag = !b ? '' : b.ext && b.st === 'printing' ? ' · идёт печать вне сайта → станет этим заказом' : ' · занят ' + b.order_id;
      return [{ text: `🖨 ${p.name}${tag}`, callback_data: `sp:${p.id}|${o.id}` }];
    });
    await opChoice(env, q, o, rows);
    return answer('На каком принтере?');
  }
  if (act === 'sv') { // the end-of-print camera frame goes to the client (page + Telegram)
    const d = JSON.parse(o.data || '{}');
    if (!d.shot || d.shotFail) return answer('Кадра нет');
    if (d.shotPub) return answer('Уже показан клиенту');
    d.shotPub = true; const n = await setStatus(env, o.id, { data: JSON.stringify(d) });
    if (n.tg_chat_id) await tg(env, 'sendPhoto', { chat_id: n.tg_chat_id, photo: d.shot, caption: tx('shot_client', n.lang, { id: n.id }), reply_markup: { inline_keyboard: [[openBtn(origin, n)]] } });
    await doneMarkup(env, q, '✓ Показано клиенту');
    return answer(n.tg_chat_id ? 'Клиент увидит кадр на странице заказа и в Telegram' : 'Клиент увидит кадр на странице заказа');
  }
  if (act === 'rs' && ['printing', 'post'].includes(o.status)) { // restart a failed print: pick the printer, the order and its link stay the same
    const cur = JSON.parse(o.data || '{}').printer;
    const busy = await env.DB.prepare('SELECT id, order_id FROM printers WHERE order_id IS NOT NULL').all();
    const rows = [...PRINTERS].sort((a, c) => (c.id === cur) - (a.id === cur)).map((p) => {
      const b = busy.results.find((r) => r.id === p.id && r.order_id !== o.id);
      return [{ text: `🔁 ${p.name}${p.id === cur ? ' (тот же)' : ''}${b ? ' · занят ' + b.order_id : ''}`, callback_data: `rr:${p.id}|${o.id}` }];
    });
    rows.push([{ text: '↩︎ Назад', callback_data: `bk:${o.id}` }]);
    await opChoice(env, q, o, rows);
    return answer('На каком принтере перезапускаете?');
  }
  const r = await opAction(env, origin, o, act, { pid, chatId: q.message?.chat?.id });
  // the choice was made in a private (ephemeral) list: replace that list with the result, for this operator only
  if (isEphemeral(q.message) && (r.note || r.error)) await tg(env, 'sendMessage', { chat_id: q.message.chat.id, text: r.error ? '⚠️ ' + r.error : `✓ ${o.id}: ${r.note}`,
    ephemeral_message_parameters: { receiver_user_id: q.from.id, callback_query_id: q.id, replace_callback_query_message: true } });
  return answer(r.error || r.note);
}
// Ephemeral messages (Bot API 10.2+): seen only by the operator who pressed. Printer lists and similar choices go
// there instead of rewriting the shared order card; older setups fall back to editing the card's buttons.
const isEphemeral = (m) => !!(m && (m.ephemeral_message_id || m.receiver_user));
async function opChoice(env, q, o, rows) {
  const r = await tg(env, 'sendMessage', { chat_id: q.message.chat.id, text: `${o.id} · ${o.client}: выберите (видно только вам)`,
    reply_markup: { inline_keyboard: rows.filter((row) => !String(row[0].callback_data).startsWith('bk:')) },
    ephemeral_message_parameters: { receiver_user_id: q.from.id, callback_query_id: q.id } });
  if (!r.ok) await tg(env, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: rows } });
}
// A grey button that can't be pressed (Bot API 10.3); older setups get a button that just answers.
async function doneMarkup(env, q, text) {
  const r = await tg(env, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text, disabled: {} }]] } });
  if (!r.ok) await tg(env, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text, callback_data: 'noop:x' }]] } });
}

// One place for order actions: used by the bot buttons and by the web operator panel.
async function opAction(env, origin, o, act, x = {}) {
  const raw = Number.isFinite(+x.price) && +x.price > 0 ? Math.round(+x.price) : (o.price || (o.lo ? Math.round((o.lo + o.hi) / 2) : 20));
  const id = o.id, base = JSON.parse(o.data || '{}').free ? raw : Math.max(MIN_ORDER, raw);
  let n = o, note = '';
  if (act === 'c' && o.status === 'review') { n = await setStatus(env, id, { status: 'pay', price: base }); await notifyClient(env, origin, n, 'confirmed'); note = `Цена подтверждена: ${base} AZN`; }
  else if (act === 'r' && o.status === 'review') { n = await setStatus(env, id, { status: 'rejected', reason: x.reason ? clip(x.reason, 200) : TX.rj_geo[1] }); await notifyClient(env, origin, n, 'rejected', { w: x.reason ? clip(x.reason, 200) : tx('rj_geo', n.lang) }); note = 'Отклонён'; }
  else if (act === 'p' && ['pay', 'paycheck'].includes(o.status)) { n = await setStatus(env, id, { status: 'queue' }); await notifyClient(env, origin, n, 'paid'); note = 'Оплата отмечена'; }
  else if (act === 'arc' && JSON.parse(o.data || '{}').ext && o.status !== 'done') { // an outside print the operator is done with (e.g. printed for himself): out of the active list
    const d = JSON.parse(o.data || '{}'); d.extEnd = d.extEnd || 'archived';
    // a print still running keeps its printer link, so the bridge doesn't open it again as a new outside print
    const pr = d.printer && (await env.DB.prepare('SELECT status FROM printers WHERE id=? AND order_id=?').bind(d.printer, id).first());
    if (JSON.parse(pr?.status || '{}').state !== 'RUNNING') await freePrinter(env, id);
    n = await setStatus(env, id, { status: 'done', data: JSON.stringify(d) }); note = 'Убрано в архив';
  }
  else if (act === 'sp' && o.status === 'queue' && PRINTERS.some((p) => p.id === x.pid)) {
    const d = JSON.parse(o.data || '{}'); d.printer = x.pid;
    n = await setStatus(env, id, { status: 'printing', data: JSON.stringify(d) });
    await closeExtOn(env, x.pid, id);
    await env.DB.prepare('INSERT INTO printers(id, order_id, updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET order_id=excluded.order_id').bind(x.pid, id, now()).run();
    await notifyClient(env, origin, n, 'printing'); await widgetSend(env, origin, n); note = `Печать на ${printerName(x.pid)}`;
  }
  else if (act === 'rr' && ['printing', 'post'].includes(o.status) && PRINTERS.some((p) => p.id === x.pid)) {
    // Same order, same link: the client keeps watching; live progress starts from zero on the chosen printer.
    const d = JSON.parse(o.data || '{}'); d.printer = x.pid; d.restarts = (d.restarts || 0) + 1;
    await freePrinter(env, id);
    n = await setStatus(env, id, { status: 'printing', data: JSON.stringify(d) });
    await closeExtOn(env, x.pid, id);
    await env.DB.prepare("INSERT INTO printers(id, order_id, status, updated_at) VALUES(?,?,'{}',?) ON CONFLICT(id) DO UPDATE SET order_id=excluded.order_id, status='{}'").bind(x.pid, id, now()).run();
    await notifyClient(env, origin, n, 'restarted'); await widgetUpdate(env, origin, n, true); note = `Перезапуск на ${printerName(x.pid)} · клиенту сообщили`;
  }
  else if (act === 'ap' && o.status === 'queue') {
    if (env.AUTO_PRINT !== 'on') return { error: 'Автопечать выключена' }; // switched off: prints are started by hand on the printer
    const r = await jobCreate(env, o, x.pid);
    if (r.error) return r;
    note = r.note;
  }
  else if (act === 'd' && ['printing', 'post'].includes(o.status)) {
    n = await setStatus(env, id, { status: 'post' });
    const chat = x.chatId || Number(await kvGet(env, 'operator_chat'));
    const r = chat ? await tg(env, 'sendMessage', { chat_id: chat,
      text: `📸 ${id}: пришлите 1–3 фото готовой детали ОТВЕТОМ на это сообщение (свайп влево по сообщению → фото). Первое фото сразу уйдёт клиенту.`,
      reply_markup: { inline_keyboard: [[{ text: 'Готово без фото', callback_data: `dn:${id}` }]] } }) : { ok: false };
    if (r.ok) await kvSet(env, 'photo_wait:' + r.result.message_id, id);
    note = 'Жду фото в Telegram';
  }
  else if (act === 'dn' && ['printing', 'post'].includes(o.status)) { await freePrinter(env, id); n = await setStatus(env, id, { status: 'ready' }); await notifyClient(env, origin, n, 'ready'); await widgetUpdate(env, origin, n, true); await tlToClient(env, n); note = 'Готов'; }
  else if (act === 'rp' && ['ready', 'done'].includes(o.status)) {
    const d = JSON.parse(o.data || '{}'); d.reprints = (d.reprints || 0) + 1; d.accept = 'reprint';
    n = await setStatus(env, id, { status: 'queue', data: JSON.stringify(d) });
    await notifyClient(env, origin, n, 'reprint'); note = 'Перепечатка в очереди';
  }
  else if (act === 'g' && o.status === 'ready') { n = await setStatus(env, id, { status: 'done' }); await notifyClient(env, origin, n, 'done'); await widgetUpdate(env, origin, n, true); note = 'Выдан'; }
  else return { error: 'Статус уже изменился' };
  await refreshOperatorMsg(env, n);
  return { ok: true, note, order: n };
}

// Registers the webhook once per origin, so no manual /tg/setup call is needed.
async function ensureWebhook(env, origin) {
  if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET || origin.includes('localhost')) return;
  // Keyed by origin + bot id, so swapping BOT_TOKEN for a new bot re-registers the webhook.
  const key = `${origin}|${String(env.BOT_TOKEN).split(':')[0]}|w1`; // |w1: widget queries added to the updates
  if ((await kvGet(env, 'cmds_v')) !== CMDS_V) { await botCommands(env); await kvSet(env, 'cmds_v', CMDS_V); }
  if ((await kvGet(env, 'webhook')) === key) return;
  const r = await tg(env, 'setWebhook', { url: `${origin}/tg/webhook`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query', 'widget_query'] });
  if (!r.ok) return console.error('setWebhook failed', r.description);
  await botCommands(env);
  const me = await tg(env, 'getMe', {});
  if (me.ok) await kvSet(env, 'bot_username', me.result.username);
  await kvSet(env, 'webhook', key);
}
/* ---------- daily numbers: visitors (and where from), live viewers, orders, prints ---------- */
// The site sends one anonymous mark per browser per day (a random id, no personal data), and one more when it plays video.
const HIT_SRC = ['instagram', 'telegram', 'google', 'whatsapp', 'tiktok', 'facebook', 'direct', 'other', 'soon'];
async function hit(env, req) {
  const b = await req.json().catch(() => ({}));
  const vid = String(b.vid || '').replace(/[^a-z0-9]/gi, '').slice(0, 24);
  if (vid.length < 8) return json({ ok: false });
  const src = HIT_SRC.includes(b.src) ? b.src : 'other', day = bakuDay(now());
  await env.DB.prepare('INSERT OR IGNORE INTO hits(day, vid, src, live) VALUES(?,?,?,0)').bind(day, vid, src).run();
  if (b.live) await env.DB.prepare('UPDATE hits SET live=1 WHERE day=? AND vid=?').bind(day, vid).run();
  return json({ ok: true });
}
const SRC_NAME = { instagram: 'Instagram', telegram: 'Telegram', google: 'Google', whatsapp: 'WhatsApp', tiktok: 'TikTok', facebook: 'Facebook', direct: 'прямые', other: 'другие', soon: 'заставка «Скоро»' };
async function dayReport(env, day) {
  const t0 = Date.parse(day + 'T00:00:00Z') - BAKU, t1 = t0 + 864e5;
  const by = (await env.DB.prepare('SELECT src, COUNT(*) AS n, SUM(live) AS lv FROM hits WHERE day=? GROUP BY src ORDER BY n DESC').bind(day).all()).results;
  const visitors = by.reduce((a, r) => a + r.n, 0), live = by.reduce((a, r) => a + (r.lv || 0), 0);
  const ord = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(status IN ('queue','printing','post','ready','done')) AS paid FROM orders WHERE created_at>=? AND created_at<? AND json_extract(data,'$.ext') IS NULL AND json_extract(data,'$.free') IS NULL").bind(t0, t1).first();
  const free = await env.DB.prepare('SELECT COUNT(*) AS n FROM free_apps WHERE day=?').bind(day).first();
  const pr = await env.DB.prepare("SELECT SUM(state='FINISH') AS ok, SUM(state='FAILED') AS bad FROM prints WHERE ended>=? AND ended<?").bind(t0, t1).first();
  const dd = new Date(t0 + BAKU).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  return [`📊 Итоги дня · ${dd}`,
    `👥 Посетители: ${visitors}${by.length ? ' (' + by.map((r) => `${SRC_NAME[r.src] || r.src} ${r.n}`).join(', ') + ')' : ''}`,
    `🎥 Смотрели эфир: ${live}`,
    `🧾 Новые заказы: ${ord?.n || 0}${ord?.n ? ` · оплачено: ${ord.paid || 0}` : ''}`,
    `🎁 Заявки на розыгрыш: ${free?.n || 0}`,
    `🖨 Печатей закончено: ${pr?.ok || 0}${pr?.bad ? ` · прервано: ${pr.bad}` : ''}`].join('\n');
}

/* ---------- before the launch: the site only for those with a pass ---------- */
const GATE_DAYS = 30;
const PAGE_HEADERS = { 'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
const FRAME_CSP = "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"; // Telegram Web opens the Mini App in a frame
const cookieOf = (req, name) => (String(req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([A-Za-z0-9]+)')) || [])[1];
async function gatePass(env, req) {
  const t = cookieOf(req, 's3d_gate');
  if (!t) return false;
  const exp = +(await kvGet(env, 'gate:' + t)) || 0;
  return exp > now();
}
const passHash = async (pwd) => sha256hex(new TextEncoder().encode('start3d-gate|' + pwd));
// gives a pass for: the team password, an operator login (panel link / Telegram), a client's own order link
async function gateOpen(env, req) {
  const b = await req.json().catch(() => ({}));
  let ok = false, why = '';
  if (b.pass) { const h = await kvGet(env, 'gate_pass'); ok = !!h && h === (await passHash(String(b.pass))); why = 'pass'; }
  else if (b.op) { const v = JSON.parse((await kvGet(env, 'optok:' + String(b.op).replace(/[^A-Za-z0-9]/g, ''))) || 'null'); ok = !!v && v.exp > now(); why = 'op'; }
  else if (b.init) { const u = await tgInitUser(env, b.init); ok = !!u && (await isOpMember(env, u.id)); why = 'tg'; }
  else if (b.id && b.code) { const o = await getOrder(env, clip(b.id, 20)); ok = !!o && o.code === String(b.code); why = 'order'; }
  if (!ok) return json({ error: 'wrong' }, 403);
  const t = rnd(32);
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'gate:%' AND CAST(v AS INTEGER) < ?").bind(now()).run();
  await kvSet(env, 'gate:' + t, String(now() + GATE_DAYS * 864e5));
  return new Response(JSON.stringify({ ok: true, why }), { headers: { 'content-type': 'application/json', 'set-cookie': `s3d_gate=${t}; Path=/; Max-Age=${GATE_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax` } });
}
const SOON_HTML = `<!doctype html><html lang="az"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Start3D — tezliklə</title><meta name="theme-color" content="#10162B"><style>
html,body{margin:0;min-height:100%;background:#0E1430}body{display:grid;place-items:center;min-height:100vh;padding:24px;box-sizing:border-box;background:radial-gradient(circle at 50% 30%,#26346B,#0E1430 70%);color:#F2F4FA;font-family:system-ui,-apple-system,sans-serif;text-align:center}
.m{display:grid;gap:9px;justify-items:center;margin:0 auto 26px}.m i{display:block;height:14px;border-radius:7px;background:#FF982F}
h1{font-size:clamp(34px,9vw,56px);margin:0 0 6px;letter-spacing:-1px}h1 b{color:#FF982F}p{margin:6px auto;max-width:440px;opacity:.85;line-height:1.45}
.s{display:inline-block;margin:14px 0 22px;padding:6px 14px;border:1px solid #FF982F;border-radius:99px;color:#FF982F;font-weight:700;letter-spacing:.08em;font-size:13px}
.l{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:22px}.l a{color:#10162B;background:#FF982F;padding:11px 18px;border-radius:12px;font-weight:700;text-decoration:none}.l a+a{background:#1F2A52;color:#F2F4FA}
details{margin-top:34px;opacity:.6;font-size:13px}details[open]{opacity:1}summary{cursor:pointer}form{display:flex;gap:8px;justify-content:center;margin-top:10px}
input{background:#1A2244;border:1px solid #33407A;color:#F2F4FA;border-radius:10px;padding:10px 12px;font:inherit;width:180px}button{background:#33407A;color:#F2F4FA;border:0;border-radius:10px;padding:10px 14px;font:inherit;font-weight:700}#e{color:#FF8A70;min-height:1.2em}
</style></head><body><div>
<div class="m" aria-hidden="true"><i style="width:44px"></i><i style="width:76px"></i><i style="width:108px"></i></div>
<h1>start<b>3d</b></h1><div class="s">TEZLİKLƏ · СКОРО</div>
<p>Bakıda 3D çap: modeli yükləyin — qiyməti dərhal hesablayaq, çapı canlı göstərək.</p>
<p>3D-печать в Баку: загрузите модель — сразу посчитаем цену и покажем печать в прямом эфире.</p>
<div class="l"><a href="https://instagram.com/start3d.az/" rel="noopener">Instagram</a><a href="https://t.me/strt3d" rel="noopener">Telegram</a><a href="tel:+994515000807">051-500-08-07</a></div>
<details><summary>Komanda üçün · Для команды</summary><form id="f"><input id="pw" type="password" autocomplete="current-password" aria-label="Пароль" placeholder="Пароль"><button>→</button></form><div id="e" role="status"></div></details>
</div><script src="/gate.js"></script></body></html>`;

// The "/" menu: clients see their two commands; the operators' group and the owner's private chat see every command.
const CMDS_V = '9';
const CLIENT_CMDS = [{ command: 'orders', description: 'Мои заказы' }, { command: 'me', description: 'Мой номер в боте' }];
const OP_CMDS = [
  { command: 'panel', description: 'Вход в панель оператора на сайте' },
  { command: 'bridge', description: 'Мост: состояние (с кнопками)' },
  { command: 'bridge_restart', description: 'Перезапустить мост' },
  { command: 'cam', description: 'Камеры принтеров' },
  { command: 'camto', description: 'Перенести камеру на принтер: /camto a1-mini' },
  { command: 'rotate', description: 'Поворот камеры: /rotate a2l cw' },
  { command: 'draw', description: 'Розыгрыш бесплатной печати сейчас' },
  { command: 'logout_all', description: 'Выйти из панели на всех устройствах' },
  { command: 'id', description: 'Telegram ID и ID чата' },
  { command: 'stats', description: 'Итоги дня: посетители, эфир, заказы (/stats вчера)' },
  { command: 'widget', description: 'Проверить живую карточку заказа' },
  { command: 'launch', description: 'Открыть сайт для всех (запуск)' },
  { command: 'soon', description: 'Закрыть сайт: посетители видят «Скоро»' },
];
async function botCommands(env) {
  const r = await tg(env, 'setMyCommands', { commands: CLIENT_CMDS });
  // the button next to the message field opens the site as a Mini App
  await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Start3D', web_app: { url: env.PUBLIC_ORIGIN || 'https://start3d.az' } } });
  const op = await kvGet(env, 'operator_chat'), adm = await adminId(env);
  if (op) await tg(env, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(op) }, commands: OP_CMDS });
  if (adm) await tg(env, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(adm) }, commands: [...CLIENT_CMDS, ...OP_CMDS] });
  return r;
}
// Owner: ADMIN_TG_ID var, or the first person who sends /admin to the bot.
async function adminId(env) { return env.ADMIN_TG_ID || (await kvGet(env, 'admin')); }

async function setup(env, origin) {
  const hook = await tg(env, 'setWebhook', {
    url: `${origin}/tg/webhook`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query', 'widget_query'], drop_pending_updates: true,
  });
  const cmds = await botCommands(env);
  const me = await tg(env, 'getMe', {});
  return json({ webhook: hook, commands: cmds.ok, bot: me.result ? '@' + me.result.username : me.description, operator_chat: (await kvGet(env, 'operator_chat')) ? 'set' : 'not set' });
}

/* ---------- daily free print ----------
   Applications made before 20:00 Baku time take part in that evening's draw, later ones in the next day's.
   The operator approves each one (fits the rules) or turns it down; at 20:00 a random approved one wins
   and becomes a free order in the queue. Limits: one application per number per day, one win per 30 days. */
const BAKU = 4 * 3600e3;
const bakuDay = (t) => new Date(t + BAKU).toISOString().slice(0, 10);
const entryDay = (t) => new Date(t + BAKU + 4 * 3600e3).toISOString().slice(0, 10); // after 20:00 → tomorrow
const FREE_STATUS = { new: '🕓 ждёт проверки', ok: '✅ допущена к розыгрышу', no: '❌ не подходит', won: '🎉 ПОБЕДИТЕЛЬ', lost: 'не выиграла' };
function freeText(a) {
  return [`🎁 <b>Бесплатная печать дня · заявка №${a.id}</b>`, `Розыгрыш: ${a.day} в 20:00 · ${FREE_STATUS[a.status] || a.status}`,
    `${esc(a.name)} · ${esc(a.contact || '')} · ${a.tg_chat_id ? 'Telegram ✓' : 'бот не подключён'}`,
    a.link ? `🔗 <a href="${esc(a.link).replace(/"/g, '&quot;')}">Модель</a>` : '', a.idea ? `«${esc(a.idea)}»` : '',
    a.status === 'new' ? 'Проверьте: до 108 г, до 4 ч печати, до 150 мм, PLA, 1 шт., без оружия и 18+.' : '',
    a.order_id ? `Заказ: ${a.order_id}` : ''].filter(Boolean).join('\n');
}
const freeButtons = (a) => ['new', 'ok', 'no'].includes(a.status) ? [[{ text: a.status === 'ok' ? '✅ Подходит ✓' : '✅ Подходит', callback_data: `fo:${a.id}` }, { text: a.status === 'no' ? '❌ Не подходит ✓' : '❌ Не подходит', callback_data: `fx:${a.id}` }]] : [];

// Operator approves (ok=true) or declines an application: from the bot buttons or the web panel.
async function freeDecide(env, appId, ok, whoName) {
  const a = await env.DB.prepare('SELECT * FROM free_apps WHERE id=?').bind(appId).first();
  if (!a) return { error: 'Заявка не найдена' };
  if (['won', 'lost'].includes(a.status)) return { error: 'Розыгрыш уже прошёл' };
  const st = ok ? 'ok' : 'no';
  if (st === a.status) return { note: ok ? 'Уже допущена' : 'Уже отклонена' };
  await env.DB.prepare('UPDATE free_apps SET status=? WHERE id=?').bind(st, a.id).run();
  const n = { ...a, status: st }, chat = await kvGet(env, 'operator_chat');
  if (chat && a.op_msg_id) await tg(env, 'editMessageText', { chat_id: Number(chat), message_id: a.op_msg_id, text: freeText(n), parse_mode: 'HTML', reply_markup: { inline_keyboard: freeButtons(n) }, link_preview_options: n.link ? { url: n.link, prefer_small_media: true } : { is_disabled: true } });
  if (a.tg_chat_id) await tg(env, 'sendMessage', { chat_id: a.tg_chat_id, text: ok ? tx('free_approved', a.lang, { n: a.id, d: a.day }) : tx('free_no', a.lang) });
  const who = esc(whoName || 'Оператор');
  if (chat) await tg(env, 'sendMessage', { chat_id: Number(chat), ...(a.op_msg_id ? { reply_parameters: { message_id: a.op_msg_id, allow_sending_without_reply: true } } : {}), parse_mode: 'HTML',
    text: ok
      ? `✅ ${who}: заявка №${a.id} (${esc(a.name)}) <b>допущена</b> к розыгрышу ${a.day} в 20:00. ${a.tg_chat_id ? 'Клиенту отправлено уведомление.' : 'Клиент не подключил бота — уведомить не можем.'}`
      : `❌ ${who}: заявка №${a.id} (${esc(a.name)}) <b>отклонена</b>. ${a.tg_chat_id ? 'Клиенту отправлено уведомление.' : 'Клиент не подключил бота.'}` });
  return { ok: true, note: ok ? '✅ Допущена к розыгрышу' : '❌ Отклонена' };
}

async function freeApply(env, req, origin) {
  const b = await req.json().catch(() => null);
  if (!b) return json({ error: 'bad_json' }, 400);
  const name = clip(b.name, 30), contact = clip(b.contact, 40), phone = normPhone(contact);
  const link = /^https?:\/\/[^\s"<>]+$/.test(String(b.link || '').trim()) ? clip(b.link, 400) : null, idea = clip(b.idea, 300);
  if (!name) return json({ error: 'need_name' }, 400);
  if (phone.length < 7) return json({ error: 'need_contact' }, 400);
  if (!link && idea.length < 10) return json({ error: 'need_model' }, 400);
  if (!b.agree) return json({ error: 'need_agree' }, 400);
  const won = await env.DB.prepare("SELECT 1 FROM free_apps WHERE phone=? AND status='won' AND created_at > ?").bind(phone, now() - 30 * 864e5).first();
  if (won) return json({ error: 'won_recently' }, 409);
  const day = entryDay(now()), known = await env.DB.prepare('SELECT chat_id FROM phones WHERE phone=?').bind(phone).first();
  let r;
  try {
    r = await env.DB.prepare('INSERT INTO free_apps (day, name, phone, contact, link, idea, lang, status, tg_chat_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *')
      .bind(day, name, phone, contact, link, idea || null, langOf(b.lang), 'new', known ? known.chat_id : null, now()).first();
  } catch (e) { return json({ error: 'already_today' }, 409); }
  const chat = await kvGet(env, 'operator_chat');
  if (chat) {
    const m = await tg(env, 'sendMessage', { chat_id: Number(chat), text: freeText(r), parse_mode: 'HTML', reply_markup: { inline_keyboard: freeButtons(r) }, link_preview_options: link ? { url: link, prefer_small_media: true } : { is_disabled: true } });
    if (m.ok) await env.DB.prepare('UPDATE free_apps SET op_msg_id=? WHERE id=?').bind(m.result.message_id, r.id).run();
  }
  if (r.tg_chat_id) await tg(env, 'sendMessage', { chat_id: r.tg_chat_id, text: tx('free_ok', r.lang, { n: r.id }) });
  const bot = (await kvGet(env, 'bot_username')) || env.BOT_USERNAME;
  return json({ ok: true, id: r.id, day, tgLinked: !!r.tg_chat_id, bot });
}

async function freeInfo(env) {
  const day = entryDay(now());
  const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM free_apps WHERE day=?').bind(day).first();
  const w = await env.DB.prepare("SELECT f.day, f.name, f.order_id, f.link, f.idea, o.status, o.data FROM free_apps f LEFT JOIN orders o ON o.id = f.order_id WHERE f.status='won' ORDER BY f.day DESC LIMIT 7").all();
  const winners = [];
  for (const x of w.results) {
    const d = JSON.parse(x.data || '{}');
    let host = null; try { host = x.link ? new URL(x.link).hostname.replace(/^www\./, '') : null; } catch {}
    const live = x.status === 'printing' && d.printer ? await liveFor(env, { id: x.order_id, status: x.status, data: x.data }) : null;
    winners.push({ day: x.day, name: String(x.name).split(/\s+/)[0], order: x.order_id, status: x.status || null,
      model: d.title || (x.idea ? clip(x.idea, 60) : host ? host : null), photos: (d.photos || []).length,
      printer: live ? d.printer : null, printerName: live ? printerName(d.printer) : null, video: !!live?.video, cam: !!live?.cam,
      percent: live?.percent || 0, tl: d.tl || null });
  }
  return json({ day, count: c?.c || 0, winners });
}
// Final photos of the free prints are public (winners agreed to publication).
async function freePhoto(env, id, n) {
  const o = await getOrder(env, id);
  if (!o || !JSON.parse(o.data || '{}').free) return json({ error: 'not_found' }, 404);
  return orderPhoto(env, id, o.code, n);
}

const FREE_MIN_ENTRIES = 2; // fewer approved entries → no draw that day
async function drawFree(env, origin, day, manual) {
  if (await kvGet(env, 'free_drawn:' + day)) return { msg: `Розыгрыш за ${day} уже проведён.` };
  const all = (await env.DB.prepare('SELECT * FROM free_apps WHERE day=?').bind(day).all()).results;
  const pool = all.filter((a) => a.status === 'ok');
  const chat = await kvGet(env, 'operator_chat');
  if (!pool.length) {
    const msg = `🎁 Розыгрыш ${day}: нет одобренных заявок (всего ${all.length}, ждут проверки ${all.filter((a) => a.status === 'new').length}).` + (manual ? '' : ' Одобрите заявки и отправьте /draw.');
    if (!manual && chat) await tg(env, 'sendMessage', { chat_id: Number(chat), text: msg });
    return { msg, posted: !manual };
  }
  // Samir, Jan 2027: no draw with a single participant — at least 2 approved entries. The evening draw moves today's
  // entries to tomorrow (their owners are told); a manual /draw only reports it.
  if (pool.length < FREE_MIN_ENTRIES) {
    if (manual) return { msg: `🎁 Розыгрыш ${day}: одобренных заявок ${pool.length}, нужно минимум ${FREE_MIN_ENTRIES}. Розыгрыш не проводится.` };
    const next = bakuDay(Date.parse(day + 'T12:00:00+04:00') + 864e5);
    const moved = [];
    for (const a of all.filter((x) => ['ok', 'new'].includes(x.status))) {
      const r = await env.DB.prepare('UPDATE OR IGNORE free_apps SET day=? WHERE id=?').bind(next, a.id).run(); // a second entry from the same phone tomorrow wins over the moved one
      if (r.meta?.changes) { moved.push(a); if (a.tg_chat_id) await tg(env, 'sendMessage', { chat_id: a.tg_chat_id, text: tx('free_moved', a.lang) }); }
    }
    const msg = `🎁 Розыгрыш ${day} не проведён: одобренных заявок ${pool.length}, нужно минимум ${FREE_MIN_ENTRIES}. ${moved.length ? `Заявки (${moved.length}) перенесены на ${next}.` : ''}`;
    if (chat) await tg(env, 'sendMessage', { chat_id: Number(chat), text: msg });
    return { msg, posted: true };
  }
  const win = pool[crypto.getRandomValues(new Uint32Array(1))[0] % pool.length];
  // claim the day atomically: of two draws running at the same moment only one gets the row
  const claim = await env.DB.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO NOTHING RETURNING k').bind('free_drawn:' + day, String(win.id)).first();
  if (!claim) return { msg: `Розыгрыш за ${day} уже проведён.` };
  const seq = await env.DB.prepare("INSERT INTO kv(k,v) VALUES('seq','1031') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1 RETURNING v").first();
  const id = 'S3D-' + seq.v, code = rnd(12), t = now();
  const data = { name: 'Бесплатная печать дня', title: null, mat: 'PLA', colorName: '', color: 0, layers: 200, qty: 1, grams: 0, hours: 0, comment: win.idea || '', pub: true, copy: false,
    free: true, kind: win.link ? 'link' : 'photo', link: win.link, phone9: win.phone };
  await env.DB.prepare(`INSERT INTO orders (id, code, status, client, contact, ch, email, lang, tg_chat_id, price, lo, hi, data, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, code, 'queue', win.name, win.contact, 'tg', null, win.lang, win.tg_chat_id, 0, null, null, JSON.stringify(data), t, t).run();
  await env.DB.prepare("UPDATE free_apps SET status='won', order_id=? WHERE id=?").bind(id, win.id).run();
  await env.DB.prepare("UPDATE free_apps SET status='lost' WHERE day=? AND id<>? AND status IN ('ok','new')").bind(day, win.id).run();
  for (const a of all) {
    const n = a.id === win.id ? { ...a, status: 'won', order_id: id } : (['ok', 'new'].includes(a.status) ? { ...a, status: 'lost' } : a);
    if (chat && a.op_msg_id && n.status !== a.status) await tg(env, 'editMessageText', { chat_id: Number(chat), message_id: a.op_msg_id, text: freeText(n), parse_mode: 'HTML', reply_markup: { inline_keyboard: [] }, link_preview_options: { is_disabled: true } });
    if (!a.tg_chat_id || a.status === 'no') continue;
    if (a.id === win.id) await tg(env, 'sendMessage', { chat_id: a.tg_chat_id, text: tx('free_won', a.lang, { id }), reply_markup: { inline_keyboard: [[{ text: tx('open', a.lang), url: `${origin}/#track-${id}-${code}` }]] } });
    else await tg(env, 'sendMessage', { chat_id: a.tg_chat_id, text: tx('free_lost', a.lang) });
  }
  if (chat) await tg(env, 'sendMessage', { chat_id: Number(chat), text: `🎉 Розыгрыш ${day}: победитель — ${win.name} (${win.contact}), заявка №${win.id} из ${pool.length} допущенных. Создан бесплатный заказ ${id} — он в очереди, назначьте принтер.` });
  const o = await getOrder(env, id);
  await postToOperators(env, o);
  return { msg: 'ok', posted: true };
}

/* ---------- operator web panel ----------
   Login: /panel in the operators chat gives a link with a 30-day token; the site keeps it in the browser.
   Every panel request carries the token (header x-op, or ?t= for file downloads). */
async function opAuth(env, req, url) {
  const tok = req.headers.get('x-op');
  if (!tok) return null;
  const v = JSON.parse((await kvGet(env, 'optok:' + tok)) || 'null');
  if (!v || v.exp <= now()) return null;
  // removed from the operators group → the panel closes within an hour, on every device
  if (v.uid && now() - (v.chk || 0) > 3600e3) {
    if (!(await isOpMember(env, v.uid))) { await env.DB.prepare('DELETE FROM kv WHERE k=?').bind('optok:' + tok).run(); return null; }
    v.chk = now(); await kvSet(env, 'optok:' + tok, JSON.stringify(v));
  }
  return v;
}
// Counter on the operators' page: prints that ended today / this week / this month / all time, per printer.
// Logged from the printers' own status since Nov 2026; earlier prints are taken from the timelapses once.
async function printStats(env) {
  if (!(await kvGet(env, 'prints_seeded'))) {
    await kvSet(env, 'prints_seeded', now());
    await env.DB.prepare("INSERT INTO prints(pid, order_id, state, ended) SELECT pid, order_id, state, COALESCE(ended, created_at) FROM timelapses WHERE state IN ('FINISH','FAILED') AND COALESCE(ended, created_at) < ?").bind(now()).run();
  }
  const bk = (t) => new Date(t + 4 * 3600e3); // Baku time
  const d0 = bk(now()); d0.setUTCHours(0, 0, 0, 0);
  const day = d0.getTime() - 4 * 3600e3, week = day - ((d0.getUTCDay() + 6) % 7) * 864e5, month = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), 1) - 4 * 3600e3;
  const rs = (await env.DB.prepare(`SELECT pid, state, SUM(ended >= ?) AS d, SUM(ended >= ?) AS w, SUM(ended >= ?) AS m, COUNT(*) AS a FROM prints GROUP BY pid, state`).bind(day, week, month).all()).results;
  const z = () => ({ d: 0, w: 0, m: 0, a: 0, fail: 0 }), tot = z(), by = {};
  for (const r of rs) {
    const x = (by[r.pid] = by[r.pid] || z());
    if (r.state === 'FAILED') { x.fail += r.a; tot.fail += r.a; continue; }
    for (const k of ['d', 'w', 'm', 'a']) { x[k] += r[k] || 0; tot[k] += r[k] || 0; }
  }
  const done = (await env.DB.prepare("SELECT COUNT(*) AS c FROM orders WHERE status IN ('ready','done') AND json_extract(data,'$.ext') IS NULL").first())?.c || 0;
  return { tot, by, orders: done };
}
async function opState(env) {
  const rs = await env.DB.prepare("SELECT * FROM orders WHERE status NOT IN ('done','rejected') OR updated_at > ? ORDER BY created_at DESC LIMIT 150").bind(now() - 14 * 864e5).all();
  const orders = rs.results.map((o) => {
    const d = JSON.parse(o.data || '{}');
    return { id: o.id, status: o.status, client: o.client, contact: o.contact, ch: o.ch, email: o.email, tg: !!o.tg_chat_id, price: o.price, lo: o.lo, hi: o.hi, reason: o.reason,
      name: d.name, mat: d.mat, color: d.color ?? 0, colorName: d.colorName, qty: d.qty || 1, grams: d.grams, hours: d.hours, check: d.check, comment: d.comment, link: d.link, kind: d.kind,
      pub: !!d.pub, urgent: !!d.urgent, deliv: !!d.deliv, student: !!d.student, kids: !!d.kids, disc: d.disc, discPct: d.discPct, nth: d.nth, free: !!d.free, gift: d.gift,
      printer: d.printer || null, files: (d.files || []).map((f) => ({ name: f.name, size: f.size, kind: f.kind })), receipt: !!d.receipt, photos: (d.photos || []).length,
      accept: d.accept, issueText: d.issueText, created: o.created_at, updated: o.updated_at, code: o.code, note: d.opNote || '', sup: !!d.sup, restarts: d.restarts || 0, shot: d.shotAt || 0, shotFail: !!d.shotFail, shotPub: !!d.shotPub, ext: !!d.ext };
  });
  const prs = (await env.DB.prepare('SELECT id, status, order_id, frame_at, updated_at FROM printers').all()).results;
  const printers = [];
  for (const p of PRINTERS) {
    const r = prs.find((x) => x.id === p.id) || {};
    const st = JSON.parse(r.status || '{}'), vd = await videoState(env, p.id, true);
    printers.push({ id: p.id, name: p.name, order: r.order_id || null, state: st.state || null, percent: st.percent || 0, layer: st.layer || 0, layers: st.layers || 0,
      remaining: st.remaining || 0, error: st.error || null, seen: st.at || null, /* last status from the bridge */ frame: !!r.frame_at && now() - r.frame_at < CAM_FRESH_MS, video: vd.on });
  }
  const day = entryDay(now());
  const fa = (await env.DB.prepare("SELECT id, day, name, contact, link, idea, status, tg_chat_id, order_id, created_at FROM free_apps WHERE day >= ? ORDER BY id DESC LIMIT 60").bind(bakuDay(now() - 864e5)).all()).results
    .map((a) => ({ ...a, tg: !!a.tg_chat_id, tg_chat_id: undefined }));
  return json({ orders, printers, stats: await printStats(env), free: fa, freeDay: day, drawn: !!(await kvGet(env, 'free_drawn:' + bakuDay(now()))) });
}
// An order made by an operator from the calculator (the model came by link and was sliced on the laptop):
// it starts ready for payment at the operator's price, and the panel gets the client's link to send.
async function opCreateOrder(env, req, origin, who) {
  const b = await req.json().catch(() => null);
  if (!b) return json({ error: 'bad_json' }, 400);
  const client = clip(b.client, 16), contact = clip(b.contact, 40), price = Math.round(+b.price || 0);
  if (!client) return json({ error: 'Укажите имя клиента' }, 400);
  if (contact.replace(/\D/g, '').length < 7) return json({ error: 'Укажите телефон клиента' }, 400);
  if (price < MIN_ORDER || price > 100000) return json({ error: `Цена от ${MIN_ORDER} AZN` }, 400);
  const seq = await env.DB.prepare("INSERT INTO kv(k,v) VALUES('seq','1031') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1 RETURNING v").first();
  const id = 'S3D-' + seq.v, code = rnd(12), t = now();
  const data = { name: clip(b.name, 80) || 'Модель', mat: ['PLA', 'PETG', 'ABS', 'ASA', 'TPU'].includes(b.mat) ? b.mat : 'PLA', colorName: clip(b.colorName, 20),
    qty: Math.max(1, Math.min(500, Math.round(+b.qty || 1))), grams: +b.grams || 0, hours: +b.hours || 0, phone9: normPhone(contact), kind: 'link',
    link: /^https?:\/\/[^\s"<>]+$/.test(String(b.link || '')) ? clip(b.link, 400) : null, comment: clip(b.comment, 500), opNote: clip(b.note, 300),
    byOp: who.name, calc: b.calc && typeof b.calc === 'object' ? Object.fromEntries(Object.entries(b.calc).filter(([k, v]) => /^[a-z]{1,12}$/i.test(k) && Number.isFinite(+v)).slice(0, 20).map(([k, v]) => [k, Math.round(+v * 100) / 100])) : null, deliv: !!b.deliv };
  await env.DB.prepare(`INSERT INTO orders (id, code, status, client, contact, ch, email, lang, price, lo, hi, data, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, code, 'pay', client, contact, 'tg', null, langOf(b.lang), price, price, price, JSON.stringify(data), t, t).run();
  const o = await getOrder(env, id);
  await postToOperators(env, o);
  return json({ ok: true, id, code, url: orderUrl(env.PUBLIC_ORIGIN || origin, o) });
}
/* ---------- shop and courses ----------
   Until /shop_open (or the panel switch) only operators see them: a test run before showing clients. */
const SHOP_CATS = ['goods', 'filament', 'parts', 'printers'];
const shopOpen = async (env) => (await kvGet(env, 'shop_open')) === '1';
const shopRow = (r) => ({ id: r.id, kind: r.kind, cat: r.cat, title: r.title, descr: r.descr || '', price: r.price, deposit: r.deposit, days: r.days,
  stock: r.stock, visible: !!r.visible, sort: r.sort || 0, form: r.form || '', photo: r.photo_v ? `/api/shop/photo/${r.id}?v=${r.photo_v}b` : '' });
async function shopList(env, req, url) {
  const op = req.headers.get('x-op') ? !!(await opAuth(env, req, url)) : false, open = await shopOpen(env);
  if (!open && !op) return json({ open: false, items: [] });
  const rs = await env.DB.prepare(`SELECT id, kind, cat, title, descr, price, deposit, days, stock, visible, sort, photo_v, form FROM shop_items ${op ? '' : 'WHERE visible=1'} ORDER BY sort, id`).all();
  const vs = (await env.DB.prepare('SELECT id, item_id, label, price, stock, photo_v FROM shop_vars ORDER BY sort, id').all()).results;
  const ts = (await env.DB.prepare('SELECT item_id, lang, title, descr, photo_v FROM shop_i18n').all()).results;
  const trOf = (id) => Object.fromEntries(ts.filter((x) => x.item_id === id).map((x) => [x.lang, { title: x.title || '', descr: x.descr || '', photo: x.photo_v ? `/api/shop/lphoto/${id}/${x.lang}?v=${x.photo_v}` : '' }]));
  return json({ open, op, items: rs.results.map((r) => ({ ...shopRow(r), tr: trOf(r.id), vars: vs.filter((v) => v.item_id === r.id).map(varRow) })) });
}
const TR_LANGS = ['az', 'ru', 'uk', 'en'];
// translations sent from the panel or the inbox: { az: {title, descr}, … } — the text is replaced, a language photo stays
async function shopSaveTr(env, id, tr) {
  if (!tr || typeof tr !== 'object') return;
  for (const l of TR_LANGS) {
    const x = tr[l]; if (!x || typeof x !== 'object') continue;
    await env.DB.prepare('INSERT INTO shop_i18n (item_id, lang, title, descr) VALUES (?,?,?,?) ON CONFLICT(item_id, lang) DO UPDATE SET title=excluded.title, descr=excluded.descr')
      .bind(id, l, clip(x.title, 120), clip(x.descr, 1500)).run();
  }
}
async function shopLangPhoto(env, id, l) {
  const r = await env.DB.prepare('SELECT photo FROM shop_i18n WHERE item_id=? AND lang=?').bind(id, l).first();
  if (!r || !r.photo) return new Response('none', { status: 404 });
  const u = new Uint8Array(r.photo), type = u[0] === 0x89 ? 'image/png' : u[0] === 0x52 ? 'image/webp' : 'image/jpeg';
  return new Response(u, { headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' } });
}
const varRow = (v) => ({ id: v.id, label: v.label, price: v.price, stock: v.stock, photo: v.photo_v ? `/api/shop/vphoto/${v.id}?v=${v.photo_v}` : '' });
async function shopPhoto(env, id, vr) {
  const r = await env.DB.prepare(`SELECT photo FROM ${vr ? 'shop_vars' : 'shop_items'} WHERE id=?`).bind(id).first();
  if (!r || !r.photo) return new Response('none', { status: 404 });
  // D1 returns a BLOB as a plain array of numbers: it must become bytes, or the browser gets the text "255,216,…"
  const u = new Uint8Array(r.photo), type = u[0] === 0x89 ? 'image/png' : u[0] === 0x52 ? 'image/webp' : 'image/jpeg';
  return new Response(u, { headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' } });
}
// A cart or a course sign-up from the site → one message to the operators' group (prices taken from the database).
async function shopRequest(env, req, url) {
  const op = req.headers.get('x-op') ? !!(await opAuth(env, req, url)) : false;
  if (!(await shopOpen(env)) && !op) return json({ error: 'closed' }, 403);
  const lim = await limited(env, req, 'shop'); if (lim) return lim;
  const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return json({ error: 'bad_json' }, 400);
  const name = clip(b.name, 60), phone = clip(b.phone, 30);
  if (!name || normPhone(phone).length < 9) return json({ error: 'need_contact' }, 400);
  const ids = (Array.isArray(b.items) ? b.items : []).slice(0, 30).map((x) => ({ id: Math.round(+x.id), v: Math.round(+x.v || 0), qty: Math.max(1, Math.min(99, Math.round(+x.qty || 1))) })).filter((x) => x.id > 0);
  if (!ids.length) return json({ error: 'empty' }, 400);
  const rows = (await env.DB.prepare(`SELECT id, kind, title, price, deposit, days, stock, form FROM shop_items WHERE visible=1 AND id IN (${ids.map(() => '?').join(',')})`).bind(...ids.map((x) => x.id)).all()).results;
  const vars = (await env.DB.prepare(`SELECT id, item_id, label, price, stock FROM shop_vars WHERE item_id IN (${ids.map(() => '?').join(',')})`).bind(...ids.map((x) => x.id)).all()).results;
  // an item with variants is bought as one variant: its own price, and a sold-out variant can't be ordered
  const lines = ids.map((x) => {
    const r0 = rows.find((r) => r.id === x.id); if (!r0) return null;
    const vs = vars.filter((v) => v.item_id === x.id); if (!vs.length) return { ...x, r: r0 };
    const v = vs.find((y) => y.id === x.v); if (!v || v.stock === 0) return null;
    return { ...x, r: { ...r0, title: `${r0.title} — ${v.label}`, price: v.price ?? r0.price } };
  }).filter(Boolean);
  if (!lines.length) return json({ error: 'empty' }, 400);
  const course = lines.some((x) => x.r.kind === 'course'), ws = lines.some((x) => x.r.form === 'workshop'), total = lines.reduce((s2, x) => s2 + (x.r.price || 0) * x.qty, 0);
  const deposit = lines.reduce((s2, x) => s2 + (x.r.kind === 'course' ? (x.r.deposit || 0) * x.qty : 0), 0);
  const data = { name, phone, contact: clip(b.contact, 60), note: clip(b.note, 500), deliv: clip(b.deliv, 20), addr: clip(b.addr, 200),
    child: clip(b.child, 60), age: clip(b.age, 10), start: clip(b.start, 20),
    fmt: clip(b.fmt, 40), org: clip(b.org, 100), count: clip(b.count, 5), ages: clip(b.ages, 20), time: clip(b.time, 10), item: clip(b.item, 40), lines: lines.map((x) => ({ id: x.id, v: x.v || undefined, qty: x.qty, title: x.r.title, price: x.r.price })), total, deposit, test: !(await shopOpen(env)) };
  const r = await env.DB.prepare('INSERT INTO shop_reqs (kind, data, created_at) VALUES (?,?,?) RETURNING id').bind(course ? 'course' : 'shop', JSON.stringify(data), now()).first();
  const chat = await kvGet(env, 'operator_chat');
  if (chat) {
    const L = [ws ? `🎉 <b>Заявка на мастер-класс #${r.id}</b>` : course ? `🎓 <b>Запись на курс #${r.id}</b>` : `🛒 <b>Заявка из магазина #${r.id}</b>`, data.test ? '<i>(тест: магазин пока виден только операторам)</i>' : ''];
    for (const x of lines) L.push(`• ${esc(x.r.title)} × ${x.qty} — ${x.r.price ?? '?'} AZN${x.r.kind === 'course' && x.r.days ? ` (${x.r.days} дн.)` : ''}`);
    L.push(`<b>Итого: ${Math.round(total * 100) / 100} AZN</b>${deposit ? ` + залог за принтер ${deposit} AZN (вернём после курса)` : ''}`);
    if (ws) L.push(`Формат: ${esc(data.fmt || '—')}`, `Участников: ${esc(data.count || '—')}, возраст: ${esc(data.ages || '—')}`,
      `Дата: ${esc(data.start || 'как договоримся')}`, `Что печатаем: ${esc(data.item || '—')}`);
    else if (course) L.push(`Ребёнок: ${esc(data.child || '—')}${data.age ? `, ${esc(data.age)} лет` : ''}`, `Начало: ${esc(data.start || 'как договоримся')}`);
    L.push(`Клиент: ${esc(name)}, <code>${esc(phone)}</code>${data.contact ? `, ${esc(data.contact)}` : ''}`);
    if (course) { if (data.addr) L.push(`${ws ? 'Адрес проведения' : 'Привезти принтер'}: ${esc(data.addr)}`); }
    else if (data.deliv || data.addr) L.push(`Получение: ${esc(data.deliv === 'pickup' ? 'самовывоз' : 'доставка')}${data.addr ? ` — ${esc(data.addr)}` : ''}`);
    if (data.note) L.push(`Комментарий: ${esc(data.note)}`);
    await tg(env, 'sendMessage', { chat_id: Number(chat), text: L.filter(Boolean).join('\n'), parse_mode: 'HTML' });
  }
  return json({ ok: true, id: r.id });
}
/* Shop inbox: items prepared in the repository (shop-inbox/index.json + photos, already without background) are
   imported into the shop after a deploy. Each entry has a "key"; an entry is imported again only when it changes, so
   later edits in the panel stay until the entry itself is edited. "delete": true removes the item. */
async function shopImport(env) {
  let r; try { r = await env.ASSETS.fetch(new Request('https://start3d.az/shop-inbox/index.json')); } catch (e) { return { error: 'no_inbox' }; }
  if (!r.ok) return { error: 'no_inbox' };
  const text = await r.text(), h = await sha256hex(new TextEncoder().encode(text));
  if ((await kvGet(env, 'shop_inbox_h')) === h) return JSON.parse((await kvGet(env, 'shop_inbox_st')) || '{}');
  let list; try { list = JSON.parse(text).items; } catch (e) { return { error: 'bad_json' }; }
  const num = (v) => (v === '' || v == null || !Number.isFinite(+v) ? null : Math.max(0, +v));
  const photo = async (path) => {
    if (!path) return null;
    const a = await env.ASSETS.fetch(new Request('https://start3d.az/' + String(path).replace(/^\/+/, '')));
    if (!a.ok) throw new Error('no photo ' + path);
    const buf = await a.arrayBuffer();
    if (buf.byteLength > 900000 || !['jpg', 'png', 'webp'].includes(sniffFile(buf, 'photo'))) throw new Error('bad photo ' + path);
    return buf;
  };
  const st = { at: now(), done: [], errors: [] };
  for (const e of Array.isArray(list) ? list : []) {
    const key = clip(e && e.key, 60); if (!key) continue;
    try {
      const eh = await sha256hex(new TextEncoder().encode(JSON.stringify(e))), prev = await kvGet(env, 'shopin:' + key);
      let id = prev ? +prev.split('|')[0] : 0;
      if (id && !(await env.DB.prepare('SELECT id FROM shop_items WHERE id=?').bind(id).first())) id = 0; // deleted in the panel
      if (e.delete) {
        if (id) { await env.DB.prepare('DELETE FROM shop_items WHERE id=?').bind(id).run(); await env.DB.prepare('DELETE FROM shop_vars WHERE item_id=?').bind(id).run(); await env.DB.prepare('DELETE FROM shop_i18n WHERE item_id=?').bind(id).run(); st.done.push(`🗑 ${key}`); }
        await env.DB.prepare('DELETE FROM kv WHERE k=?').bind('shopin:' + key).run(); continue;
      }
      if (prev && id && prev.split('|')[1] === eh) continue;
      const kind = e.kind === 'course' ? 'course' : 'item', title = clip(e.title, 120); if (!title) throw new Error('no title');
      const vals = [kind, kind === 'course' ? 'course' : SHOP_CATS.includes(e.cat) ? e.cat : 'goods', title, clip(e.descr, 1500), num(e.price), num(e.deposit), num(e.days), num(e.stock), e.visible === false ? 0 : 1, Math.round(+e.sort || 0), now(), e.form === 'workshop' ? 'workshop' : null];
      if (id) await env.DB.prepare('UPDATE shop_items SET kind=?, cat=?, title=?, descr=?, price=?, deposit=?, days=?, stock=?, visible=?, sort=?, updated_at=?, form=? WHERE id=?').bind(...vals, id).run();
      else id = (await env.DB.prepare('INSERT INTO shop_items (kind, cat, title, descr, price, deposit, days, stock, visible, sort, updated_at, form) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id').bind(...vals).first()).id;
      const p0 = await photo(e.photo); if (p0) await env.DB.prepare('UPDATE shop_items SET photo=?, photo_v=? WHERE id=?').bind(p0, now(), id).run();
      // "tr": { "az": { "title", "descr", "photo" }, … } — the same item in other languages
      if (e.tr && typeof e.tr === 'object') {
        await shopSaveTr(env, id, e.tr);
        for (const l of TR_LANGS) { const pl = e.tr[l] && (await photo(e.tr[l].photo)); if (pl) await env.DB.prepare('UPDATE shop_i18n SET photo=?, photo_v=? WHERE item_id=? AND lang=?').bind(pl, now(), id, l).run(); }
      }
      // variants are matched by their label, so a variant keeps its id (and carts) when only its price or stock changes
      const old = (await env.DB.prepare('SELECT id, label FROM shop_vars WHERE item_id=?').bind(id).all()).results, keep = [];
      for (const [i, v] of (Array.isArray(e.vars) ? e.vars : []).slice(0, 40).entries()) {
        const label = clip(v.label, 60); if (!label) continue;
        const stock = v.stock === '' || v.stock == null ? null : Math.round(num(v.stock) || 0);
        let vid = (old.find((o) => o.label === label) || {}).id;
        if (vid) await env.DB.prepare('UPDATE shop_vars SET price=?, stock=?, sort=? WHERE id=?').bind(num(v.price), stock, i, vid).run();
        else vid = (await env.DB.prepare('INSERT INTO shop_vars (item_id, label, price, stock, sort) VALUES (?,?,?,?,?) RETURNING id').bind(id, label, num(v.price), stock, i).first()).id;
        keep.push(vid);
        const pv = await photo(v.photo); if (pv) await env.DB.prepare('UPDATE shop_vars SET photo=?, photo_v=? WHERE id=?').bind(pv, now(), vid).run();
      }
      for (const o of old) if (!keep.includes(o.id)) await env.DB.prepare('DELETE FROM shop_vars WHERE id=?').bind(o.id).run();
      await kvSet(env, 'shopin:' + key, `${id}|${eh}`);
      st.done.push(`${prev ? '✏️' : '🆕'} ${title}${e.visible === false ? ' (скрыт)' : ''}`);
    } catch (err) { st.errors.push(`${key}: ${String(err.message || err).slice(0, 120)}`); }
  }
  await kvSet(env, 'shop_inbox_h', h); await kvSet(env, 'shop_inbox_st', JSON.stringify(st));
  const chat = await kvGet(env, 'operator_chat');
  if (chat && (st.done.length || st.errors.length))
    await tg(env, 'sendMessage', { chat_id: Number(chat), parse_mode: 'HTML', text: ['📦 <b>Магазин: загрузка товаров</b>', ...st.done.map(esc), ...st.errors.map((x) => '⚠️ ' + esc(x))].join('\n') }).catch(() => {});
  return st;
}
async function opShop(env, req, url, p) {
  if (p === '/api/op/shop/open' && req.method === 'POST') { const b = await req.json().catch(() => ({})); await kvSet(env, 'shop_open', b.open ? '1' : '0'); return json({ ok: true, open: !!b.open }); }
  let m = p.match(/^\/api\/op\/shop\/item(?:\/(\d+))?$/);
  if (m && req.method === 'POST') {
    const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return json({ error: 'bad_json' }, 400);
    const kind = b.kind === 'course' ? 'course' : 'item', title = clip(b.title, 120); if (!title) return json({ error: 'need_title' }, 400);
    const num = (v) => (v === '' || v == null || !Number.isFinite(+v) ? null : Math.max(0, +v));
    const vals = [kind, kind === 'course' ? 'course' : SHOP_CATS.includes(b.cat) ? b.cat : 'goods', title, clip(b.descr, 1500), num(b.price), num(b.deposit), num(b.days), num(b.stock), b.visible === false ? 0 : 1, Math.round(+b.sort || 0), now(), b.form === 'workshop' ? 'workshop' : null];
    let id = +m[1];
    if (id) await env.DB.prepare('UPDATE shop_items SET kind=?, cat=?, title=?, descr=?, price=?, deposit=?, days=?, stock=?, visible=?, sort=?, updated_at=?, form=? WHERE id=?').bind(...vals, id).run();
    else id = (await env.DB.prepare('INSERT INTO shop_items (kind, cat, title, descr, price, deposit, days, stock, visible, sort, updated_at, form) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id').bind(...vals).first()).id;
    await shopSaveTr(env, id, b.tr);
    // variants: the list sent replaces the old one (kept ones by id, so their photos stay); the answer gives their ids in order
    const varIds = [];
    if (Array.isArray(b.vars)) {
      const old = (await env.DB.prepare('SELECT id FROM shop_vars WHERE item_id=?').bind(id).all()).results.map((r) => r.id);
      const list = b.vars.slice(0, 40).map((v, i) => ({ id: old.includes(+v.id) ? +v.id : 0, label: clip(v.label, 60), price: num(v.price), stock: v.stock === '' || v.stock == null ? null : Math.round(num(v.stock)), sort: i })).filter((v) => v.label);
      const keep = list.filter((v) => v.id).map((v) => v.id);
      for (const o of old) if (!keep.includes(o)) await env.DB.prepare('DELETE FROM shop_vars WHERE id=?').bind(o).run();
      for (const v of list) {
        if (v.id) await env.DB.prepare('UPDATE shop_vars SET label=?, price=?, stock=?, sort=? WHERE id=?').bind(v.label, v.price, v.stock, v.sort, v.id).run();
        else v.id = (await env.DB.prepare('INSERT INTO shop_vars (item_id, label, price, stock, sort) VALUES (?,?,?,?,?) RETURNING id').bind(id, v.label, v.price, v.stock, v.sort).first()).id;
        varIds.push(v.id);
      }
    }
    return json({ ok: true, id, varIds });
  }
  if (m && m[1] && req.method === 'DELETE') { for (const q of ['DELETE FROM shop_items WHERE id=?', 'DELETE FROM shop_vars WHERE item_id=?', 'DELETE FROM shop_i18n WHERE item_id=?']) await env.DB.prepare(q).bind(+m[1]).run(); return json({ ok: true }); }
  // a photo for one language: POST uploads it, DELETE goes back to the main photo
  m = p.match(/^\/api\/op\/shop\/lphoto\/(\d+)\/(az|ru|uk|en)$/);
  if (m && req.method === 'DELETE') { await env.DB.prepare('UPDATE shop_i18n SET photo=NULL, photo_v=0 WHERE item_id=? AND lang=?').bind(+m[1], m[2]).run(); return json({ ok: true }); }
  if (m && req.method === 'POST') {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 900000) return json({ error: 'too_big' }, 413);
    if (!['jpg', 'png', 'webp'].includes(sniffFile(buf, 'photo'))) return json({ error: 'bad_type' }, 400);
    await env.DB.prepare('INSERT INTO shop_i18n (item_id, lang, photo, photo_v) VALUES (?,?,?,?) ON CONFLICT(item_id, lang) DO UPDATE SET photo=excluded.photo, photo_v=excluded.photo_v').bind(+m[1], m[2], buf, now()).run();
    return json({ ok: true });
  }
  m = p.match(/^\/api\/op\/shop\/(v?)photo\/(\d+)$/);
  if (m && req.method === 'POST') {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 900000) return json({ error: 'too_big' }, 413);
    if (!['jpg', 'png', 'webp'].includes(sniffFile(buf, 'photo'))) return json({ error: 'bad_type' }, 400);
    await env.DB.prepare(`UPDATE ${m[1] ? 'shop_vars' : 'shop_items'} SET photo=?, photo_v=? WHERE id=?`).bind(buf, now(), +m[2]).run();
    return json({ ok: true });
  }
  if (p === '/api/op/shop/reqs') return json({ reqs: (await env.DB.prepare('SELECT id, kind, data, created_at FROM shop_reqs ORDER BY id DESC LIMIT 30').all()).results.map((r) => ({ ...r, data: JSON.parse(r.data) })) });
  return json({ error: 'not_found' }, 404);
}
async function opApi(env, req, url, origin, p) {
  const who = await opAuth(env, req, url);
  if (!who) return json({ error: 'login' }, 401);
  if (p === '/api/op/me') return json({ ok: true, name: who.name });
  if (p === '/api/op/state') return opState(env);
  if (p === '/api/op/costcfg') { // the cost calculator's rates, shared by all operators
    if (req.method === 'POST') { const b = await req.json().catch(() => null); if (!b || typeof b !== 'object') return json({ error: 'bad_json' }, 400); const v = JSON.stringify(b); if (v.length > 4000) return json({ error: 'too_big' }, 400); await kvSet(env, 'costcfg', v); return json({ ok: true }); }
    return json({ ok: true, cfg: JSON.parse((await kvGet(env, 'costcfg')) || 'null') });
  }
  if (p === '/api/op/create' && req.method === 'POST') return opCreateOrder(env, req, origin, who);
  if (p.startsWith('/api/op/shop/')) return opShop(env, req, url, p);
  let m = p.match(/^\/api\/op\/(file|receipt|photo)\/(S3D-\d+)(?:\/(\d))?$/);
  if (m) { // download through the bot (Telegram lets bots fetch files up to 20 MB)
    const o = await getOrder(env, m[2]); if (!o) return json({ error: 'not_found' }, 404);
    const d = JSON.parse(o.data || '{}');
    const f = m[1] === 'file' ? (d.files || [])[+m[3] || 0] : m[1] === 'receipt' ? d.receipt : { fid: (d.photos || [])[+m[3] || 0], name: `${o.id}-${+m[3] || 0}.jpg` };
    if (!f || !f.fid) return json({ error: 'not_found' }, 404);
    const g = await tg(env, 'getFile', { file_id: f.fid });
    if (!g.ok) return new Response('Файл больше 20 МБ — скачайте его в Telegram, в группе операторов (сообщение под карточкой заказа).', { status: 413, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${g.result.file_path}`);
    return new Response(r.body, { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name || 'file')}`, 'cache-control': 'private, no-store' } });
  }
  if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
  const b = await req.json().catch(() => ({}));
  if (p === '/api/op/act') {
    const o = await getOrder(env, String(b.id || ''));
    if (!o) return json({ error: 'Заказ не найден' }, 404);
    const r = await opAction(env, origin, o, String(b.act || ''), { pid: b.pid, price: b.price, reason: b.reason });
    return json(r.error ? { error: r.error } : { ok: true, note: r.note });
  }
  if (p === '/api/op/edit') { // operator edits an active order from the web panel
    const o = await getOrder(env, String(b.id || ''));
    if (!o) return json({ error: 'Заказ не найден' }, 404);
    const d = JSON.parse(o.data || '{}'), set = {}, log = [];
    if (b.pub !== undefined && !!b.pub !== !!d.pub) { d.pub = !!b.pub; log.push(d.pub ? 'публичный' : 'скрыт'); }
    if (typeof b.name === 'string' && b.name.trim() && b.name.trim() !== d.name) { d.name = clip(b.name.trim(), 80); d.autoName = false; log.push('название'); } // a name typed by hand is no longer replaced by the slicer's file name
    if (typeof b.mat === 'string' && ['PLA', 'PETG', 'ABS', 'ASA', 'TPU'].includes(b.mat) && b.mat !== d.mat) { d.mat = b.mat; log.push('материал ' + b.mat); }
    if (b.color !== undefined && Number.isInteger(+b.color) && +b.color >= 0 && +b.color <= 7 && (+b.color !== (d.color ?? 0) || (b.colorName && b.colorName !== d.colorName))) { d.color = +b.color; if (b.colorName) d.colorName = clip(String(b.colorName), 30); log.push('цвет ' + (d.colorName || d.color)); }
    if (b.qty !== undefined && Number.isFinite(+b.qty) && +b.qty >= 1 && +b.qty <= 500 && +b.qty !== (d.qty || 1)) { d.qty = Math.round(+b.qty); log.push(d.qty + ' шт'); }
    if (typeof b.note === 'string' && b.note !== (d.opNote || '')) { d.opNote = clip(b.note, 300); log.push('заметка'); }
    if (d.ext && typeof b.client === 'string' && b.client.trim() && b.client.trim() !== o.client) { set.client = clip(b.client.trim(), 60); log.push('клиент'); }
    if (b.price !== undefined && Number.isFinite(+b.price) && +b.price > 0 && +b.price !== o.price) {
      if (!['review', 'pay', 'paycheck'].includes(o.status)) return json({ error: 'Цену можно менять только до оплаты' }, 400);
      set.price = Math.max(d.free ? 0 : MIN_ORDER, Math.round(+b.price)); log.push('цена ' + set.price + ' AZN');
    }
    if (!log.length) return json({ ok: true, note: 'Без изменений' });
    const n = await setStatus(env, o.id, { ...set, data: JSON.stringify(d) });
    await refreshOperatorMsg(env, n);
    const chat = await kvGet(env, 'operator_chat');
    if (chat) await tg(env, 'sendMessage', { chat_id: Number(chat), text: `✏️ ${who.name || 'Оператор'} изменил ${o.id}: ${log.join(', ')}`, reply_parameters: o.op_msg_id ? { message_id: o.op_msg_id, allow_sending_without_reply: true } : undefined });
    return json({ ok: true, note: 'Сохранено: ' + log.join(', ') });
  }
  if (p === '/api/op/free') { const r = await freeDecide(env, +b.id, !!b.ok, who.name); return json(r.error ? { error: r.error } : r); }
  if (p === '/api/op/draw') { const r = await drawFree(env, origin, bakuDay(now()), true); return json({ ok: r.msg === 'ok', note: r.msg === 'ok' ? 'Победитель выбран — смотрите группу операторов' : r.msg }); }
  if (p === '/api/op/camlink') {
    if (!PRINTERS.some((x) => x.id === b.pid)) return json({ error: 'bad_printer' }, 400);
    const tok = rnd(16); await kvSet(env, 'camtok:' + tok, JSON.stringify({ pid: b.pid, exp: now() + 2 * 3600e3 }));
    return json({ ok: true, url: `${origin}/#cam-${b.pid}-${tok}` });
  }
  if (p === '/api/op/logout') { await env.DB.prepare('DELETE FROM kv WHERE k=?').bind('optok:' + (req.headers.get('x-op') || '')).run(); return json({ ok: true }); }
  return json({ error: 'not_found' }, 404);
}

/* ---------- router ---------- */
let seenOrigin = '';
export default {
  // 16:00 UTC = 20:00 in Baku: the daily free-print draw
  async scheduled(ev, env, ctx) {
    await init(env);
    const origin = String(env.PUBLIC_ORIGIN || '').replace(/\/$/, '') || (await kvGet(env, 'origin')) || 'https://start3d.az';
    if (ev.cron === '*/5 * * * *') return ctx.waitUntil(Promise.all([bridgeWatch(env).catch((e) => console.error('watch', e)), shopImport(env).catch((e) => console.error('shop inbox', e))]));
    if (ev.cron === '55 19 * * *') return ctx.waitUntil((async () => { // 23:55 in Baku: the day's numbers to the operators
      const chat = await kvGet(env, 'operator_chat'); if (chat) await tg(env, 'sendMessage', { chat_id: Number(chat), text: await dayReport(env, bakuDay(now())) });
    })().catch((e) => console.error('report', e)));
    ctx.waitUntil(drawFree(env, origin, bakuDay(Date.now()), false).catch((e) => console.error('draw', e)));
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    // PUBLIC_ORIGIN (e.g. https://start3d.az) is the one address for links, the bot webhook and redirects.
    // Any other address of this worker (e.g. www) sends visitors to the main domain.
    const canon = String(env.PUBLIC_ORIGIN || '').replace(/\/$/, ''), origin = canon || url.origin;
    if (canon && url.origin !== canon && !p.startsWith('/api/') && !p.startsWith('/tg/') && (req.method === 'GET' || req.method === 'HEAD'))
      return Response.redirect(canon + p + url.search, 301);
    if (!p.startsWith('/api/') && !p.startsWith('/tg/')) {
      // Before the launch the site itself is not sent to visitors at all: they get the "coming soon" page.
      // A pass (cookie) comes from the team password, an operator login from Telegram, or a client's order link.
      if ((p === '/' || p === '/index.html') && !(await kvGet(env, 'launched')) && !(await gatePass(env, req)))
        return new Response(SOON_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', ...PAGE_HEADERS,
          'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; " + FRAME_CSP } });
      const r = await env.ASSETS.fetch(req);
      if (p !== '/' && p !== '/index.html') return r;
      const h = new Headers(r.headers); for (const [k, v] of Object.entries(PAGE_HEADERS)) h.set(k, v);
      h.set('content-security-policy', FRAME_CSP); // the rest of the policy is in the page itself
      return new Response(r.body, { status: r.status, headers: h });
    }
    try {
      await init(env);
      ctx.waitUntil(ensureWebhook(env, origin).catch((e) => console.error('webhook', e)));
      if (p === '/api/health') {
        const bot = await kvGet(env, 'bot_username');
        return json({ ok: true, soon: !(await kvGet(env, 'launched')), bot: bot || env.BOT_USERNAME || null, tg: !!env.BOT_TOKEN, webhook: (await kvGet(env, 'webhook')) === `${origin}|${String(env.BOT_TOKEN).split(':')[0]}`, admin: !!(await adminId(env)), operators: !!(await kvGet(env, 'operator_chat')) });
      }
      // visitors' POSTs are rate-limited per IP (the bridge, the bot webhook and the operators' panel are not)
      if (req.method === 'POST' && !p.startsWith('/api/bridge/') && !p.startsWith('/api/op/')) {
        const bucket = p === '/api/hit' ? 'hit' : p === '/api/orders' ? 'order' : /\/file$/.test(p) ? 'file' : p === '/api/free' ? 'free' : p.startsWith('/api/tg/') ? 'tg' : 'small';
        const lim = await limited(env, req, bucket);
        if (lim) return lim;
      }
      if (p === '/api/gate' && req.method === 'POST') return gateOpen(env, req);
      if (p === '/api/hit' && req.method === 'POST') return hit(env, req);
      if (p === '/api/orders' && req.method === 'POST') return createOrder(env, req, origin);
      if (p === '/api/tg/orders' && req.method === 'POST') return tgMyOrders(env, req);
      if (p === '/api/tg/opauth' && req.method === 'POST') return tgOpAuth(env, req);
      if (p.startsWith('/api/op/')) return opApi(env, req, url, origin, p);
      let fp = p.match(/^\/api\/free\/photo\/(S3D-\d+)\/(\d)$/);
      if (fp) return freePhoto(env, fp[1], +fp[2]);
      if (p === '/api/free') { if (req.method === 'POST') return freeApply(env, req, origin); return freeInfo(env); }
      if (seenOrigin !== origin){ seenOrigin = origin; ctx.waitUntil(kvSet(env, 'origin', origin)); }
      if (p === '/api/live') return liveList(env, req, url);
      if (p === '/api/shop/inbox') return json(await memo('shopinbox', 15000, () => shopImport(env)));
      if (p === '/api/shop') return req.method === 'POST' ? shopRequest(env, req, url) : shopList(env, req, url);
      { const sp = p.match(/^\/api\/shop\/(v?)photo\/(\d+)$/); if (sp) return shopPhoto(env, +sp[2], !!sp[1]); }
      { const lp = p.match(/^\/api\/shop\/lphoto\/(\d+)\/(az|ru|uk|en)$/); if (lp) return shopLangPhoto(env, +lp[1], lp[2]); }
      if (p === '/api/tl/week') return tlWeek(env);
      if (p === '/api/eta') return etaInfo(env);
      let tlm = p.match(/^\/api\/tl\/(\d+)\/(video|poster)$/);
      if (tlm) return tlMedia(env, req, url, +tlm[1], tlm[2]);
      tlm = p.match(/^\/api\/bridge\/job(file)?\/(\d+)$/);
      if (tlm) { if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403); return tlm[1] ? bridgeJobFile(env, +tlm[2]) : bridgeJob(env, req, origin, +tlm[2]); }
      tlm = p.match(/^\/api\/bridge\/tl\/([a-z0-9-]+)$/);
      if (tlm && req.method === 'POST') { if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403); return bridgeTl(env, req, url, tlm[1]); }
      let b = p.match(/^\/api\/cam\/([a-z0-9-]+)$/);
      if (b) return camFrame(env, url, b[1]);
      b = p.match(/^\/api\/cam\/([a-z0-9-]+)\/chunks$/);
      if (b) return camChunks(env, url, b[1]);
      b = p.match(/^\/api\/cam\/([a-z0-9-]+)\/chunk\/(\d+)$/);
      if (b) return camChunk(env, url, b[1], +b[2]);
      if (p === '/api/bridge/busy') { if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403); return bridgeBusy(env, req); }
      b = p.match(/^\/api\/bridge\/(vinit|vseg)\/([a-z0-9-]+)$/);
      if (b && req.method === 'POST') {
        if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403);
        if (!PRINTERS.some((x) => x.id === b[2])) return json({ error: 'unknown_printer' }, 400);
        return b[1] === 'vinit' ? bridgeVInit(env, req, url, b[2]) : bridgeVSeg(env, req, url, b[2]);
      }
      b = p.match(/^\/api\/cam\/([a-z0-9-]+)\/(vlist|live\.m3u8)$/);
      if (b) return b[2] === 'vlist' ? camVList(env, url, b[1]) : camM3u8(env, url, b[1]);
      b = p.match(/^\/api\/cam\/([a-z0-9-]+)\/vgrp\/(\d+)$/);
      if (b) return camVGrp(env, url, b[1], +b[2]);
      b = p.match(/^\/api\/cam\/([a-z0-9-]+)\/(vinit|vseg)\/(\d+)$/);
      if (b) return b[2] === 'vinit' ? camVInit(env, url, b[1], +b[3]) : camVSeg(env, url, b[1], +b[3]);
      b = p.match(/^\/api\/bridge\/chunk\/([a-z0-9-]+)$/);
      if (b && req.method === 'POST') { if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403); return bridgeChunk(env, req, url, b[1]); }
      b = p.match(/^\/api\/bridge\/shot\/([a-z0-9-]+)$/);
      if (b && req.method === 'POST') { if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403); return bridgeShot(env, req, b[1]); }
      b = p.match(/^\/api\/bridge\/(status|frame)\/([a-z0-9-]+)$/);
      if (b && req.method === 'POST') {
        if (!bridgeOk(env, req)) return json({ error: 'forbidden' }, 403);
        return b[1] === 'status' ? bridgeStatus(env, req, origin, b[2]) : bridgeFrame(env, req, b[2]);
      }
      let m = p.match(/^\/api\/orders\/(S3D-\d+)$/);
      if (m && req.method === 'GET') return readOrder(env, m[1], url.searchParams.get('code'), req);
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/shot$/);
      if (m) return orderShot(env, req, url, m[1], url.searchParams.get('code'));
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/photo\/(\d)$/);
      if (m) return orderPhoto(env, m[1], url.searchParams.get('code'), +m[2]);
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/feedback$/);
      if (m && req.method === 'POST') return clientFeedback(env, req, origin, m[1], url.searchParams.get('code'));
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/filefail$/);
      if (m && req.method === 'POST') return orderFileFail(env, req, url, m[1]);
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/file$/);
      if (m && req.method === 'POST') return orderFile(env, req, url, m[1]);
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/receipt$/);
      if (m && req.method === 'POST') return orderReceipt(env, req, url, m[1]);
      m = p.match(/^\/api\/orders\/(S3D-\d+)\/paid$/);
      if (m && req.method === 'POST') return clientPaid(env, m[1], url.searchParams.get('code'));
      if (p === '/tg/setup') {
        if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) return json({ error: 'forbidden' }, 403);
        return setup(env, origin);
      }
      if (p === '/tg/webhook' && req.method === 'POST') {
        if (!env.WEBHOOK_SECRET || req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
        const u = await req.json();
        ctx.waitUntil(onUpdate(env, u, origin).catch((e) => console.error('update failed', e)));
        return new Response('ok');
      }
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: 'server_error' }, 500);
    }
  },
};
