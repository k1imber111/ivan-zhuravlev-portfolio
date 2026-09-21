/**
 * Serverless-функция Vercel: отдаёт последние посты публичного Telegram-канала в виде JSON.
 *
 * Источник — веб-зеркало канала https://t.me/s/<username>. Оно публичное, токен бота не нужен
 * (Bot API всё равно не умеет читать историю канала). Зеркало отдаёт X-Frame-Options: SAMEORIGIN
 * и не отдаёт CORS-заголовков, поэтому забирать его должен сервер, а не браузер.
 *
 * Зависимостей нет: в проекте нет package.json, поэтому файл трактуется как CommonJS,
 * а глобальный fetch доступен начиная с Node 18.
 */

const CHANNEL = "Ai_zon";
const SOURCE_URL = `https://t.me/s/${CHANNEL}`;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const MAX_POSTS = 15;
const TITLE_LIMIT = 90;

/* ---------------------------------------------------------------- утилиты */

/** Минимальное декодирование HTML-сущностей — нужно только для plain-текста. */
function decodeEntities(str) {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/** Первое совпадение группы 1 или пустая строка. */
function pick(html, re) {
  const m = html.match(re);
  return m ? m[1] : "";
}

/**
 * Санитизация текста поста.
 *
 * Это граница доверия: HTML приходит из чужого источника и вставляется на наш домен,
 * поэтому пропускаем только белый список тегов, а у ссылок — только проверенный href.
 */
const ALLOWED_TAGS = new Set([
  "b", "strong", "i", "em", "u", "s", "del", "code", "pre", "br", "blockquote",
]);

function sanitize(html) {
  if (!html) return "";

  let out = html
    // <i class="emoji" style="background-image:..."><b>💫</b></i> → сам символ эмодзи,
    // иначе после срезания style на сайте окажется курсивно-жирный дубль.
    .replace(/<i class="emoji"[^>]*>\s*<b>([\s\S]*?)<\/b>\s*<\/i>/g, "$1")
    .replace(/<tg-emoji[^>]*>([\s\S]*?)<\/tg-emoji>/g, "$1");

  out = out.replace(
    /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g,
    (_match, slash, rawTag, attrs) => {
      const tag = rawTag.toLowerCase();

      if (tag === "a") {
        if (slash) return "</a>";
        const href = pick(attrs, /href="([^"]*)"/i);
        // Относительные ссылки в зеркале — это поиск по хештегам (?q=%23AI). Ссылкой их не
        // делаем: помечаем пару тегов на вырезание, текст хештега остаётся.
        if (!/^(https?:|tg:)/i.test(decodeEntities(href).trim())) return "<a data-strip>";
        return `<a href="${href}" target="_blank" rel="noopener nofollow">`;
      }

      if (ALLOWED_TAGS.has(tag)) return `<${slash}${tag}>`;
      return "";
    }
  );

  // Вложенных ссылок в Telegram не бывает, поэтому пару <a data-strip>…</a> безопасно
  // схлопнуть в её текст. Иначе непарный </a> закрыл бы предыдущую настоящую ссылку,
  // и она «поглотила» бы весь следующий текст.
  out = out.replace(/<a data-strip>([\s\S]*?)<\/a>/g, "$1").replace(/<a data-strip>/g, "");

  // Подстраховка от непарных тегов: лишние </a> выкидываем, незакрытые — дозакрываем.
  let depth = 0;
  out = out.replace(/<a [^>]*>|<\/a>/g, (tag) => {
    if (tag === "</a>") {
      if (depth === 0) return "";
      depth -= 1;
      return tag;
    }
    depth += 1;
    return tag;
  });

  return (out + "</a>".repeat(depth)).trim();
}

/** Plain-текст поста без тегов — для заголовка в бегущей строке. */
function toPlainText(html) {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/ /g, " ")
    .trim();
}

/** Короткий заголовок для бегущей строки: первая содержательная строка без ведущих эмодзи. */
function toTitle(plain) {
  const firstLine = plain
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 3);
  if (!firstLine) return "";

  const cleaned = firstLine
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned.length > TITLE_LIMIT
    ? cleaned.slice(0, TITLE_LIMIT).replace(/\s+\S*$/, "") + "…"
    : cleaned;
}

/** URL из инлайнового background-image:url('...'). */
function backgroundUrl(style) {
  const url = pick(style, /background-image:url\('([^']+)'\)/);
  if (!url) return "";
  return url.startsWith("//") ? `https:${url}` : url;
}

/* ---------------------------------------------------------------- парсинг */

/**
 * Темы канала — самые частые хештеги последних постов.
 *
 * Ссылка вида t.me/s/<канал>?q=%23AI открывает в Telegram подборку постов по теме,
 * поэтому теги полезнее счётчиков: они говорят, о чём канал, и ведут к нужным постам.
 */
function collectTags(posts) {
  const counts = new Map();
  for (const post of posts) {
    const found = toPlainText(post.html).match(/#[\p{L}\p{N}_]{2,24}/gu) || [];
    for (const tag of new Set(found)) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts.entries()]
    // Длинные теги вроде #ИскусственныйИнтеллект занимают на телефоне целую строку,
    // поэтому оставляем только короткие и не больше шести штук.
    .filter(([tag]) => tag.length <= 18)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([tag]) => ({ tag, url: `https://t.me/s/${CHANNEL}?q=${encodeURIComponent(tag)}` }));
}

function parseChannel(html) {
  const counters = {};
  const re = /counter_value">([^<]+)<\/span>\s*<span class="counter_type">([^<]+)</g;
  let m;
  while ((m = re.exec(html)) !== null) counters[m[2].trim()] = m[1].trim();

  return {
    username: CHANNEL,
    url: `https://t.me/${CHANNEL}`,
    title: toPlainText(pick(html, /tgme_channel_info_header_title"[^>]*>([\s\S]*?)<\/div>/)) || "AI Zone",
    description: toPlainText(
      pick(html, /tgme_channel_info_description"[^>]*>([\s\S]*?)<\/div>/)
    ),
    subscribers: counters.subscribers || counters.subscriber || "",
    photos: counters.photos || "",
    videos: counters.videos || "",
  };
}

function parsePost(block) {
  const id = pick(block, /data-post="[^/"]+\/(\d+)"/);
  if (!id) return null;

  const rawText = pick(
    block,
    /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<a class="tgme_widget_message_link_preview"|<div class="tgme_widget_message_footer|<\/div>)/
  ) || pick(block, /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);

  const plain = toPlainText(rawText);

  const photos = [];
  const photoRe = /<a class="tgme_widget_message_photo_wrap[^"]*"[^>]*style="([^"]*)"/g;
  let pm;
  while ((pm = photoRe.exec(block)) !== null) {
    const url = backgroundUrl(pm[1]);
    if (url) photos.push(url);
  }

  const videoThumb = backgroundUrl(
    pick(block, /tgme_widget_message_video_thumb"[^>]*style="([^"]*)"/)
  );

  // Пропорции медиа зеркало отдаёт как padding-top в процентах — забираем, чтобы
  // не кадрировать вертикальные скриншоты под чужое соотношение сторон.
  const ratioPercent = parseFloat(
    pick(block, /tgme_widget_message_(?:photo|video_wrap)"[^>]*style="[^"]*padding-top:([\d.]+)%/)
  );

  const previewTitle = toPlainText(pick(block, /link_preview_title"[^>]*>([\s\S]*?)<\/div>/));
  const previewDesc = toPlainText(pick(block, /link_preview_description"[^>]*>([\s\S]*?)<\/div>/));
  const previewSite = toPlainText(pick(block, /link_preview_site_name[^"]*"[^>]*>([\s\S]*?)<\/div>/));
  const previewUrl = pick(block, /<a class="tgme_widget_message_link_preview" href="([^"]+)"/);

  const html = sanitize(rawText);
  const title = toTitle(plain) || previewTitle || (videoThumb ? "Видео" : photos.length ? "Фото" : "");

  return {
    id: Number(id),
    url: `https://t.me/${CHANNEL}/${id}`,
    html,
    title,
    date: pick(block, /<time datetime="([^"]+)"/),
    views: toPlainText(pick(block, /tgme_widget_message_views">([\s\S]*?)<\/span>/)),
    photos: photos.slice(0, 3),
    video: videoThumb
      ? { thumb: videoThumb, duration: toPlainText(pick(block, /message_video_duration[^"]*"[^>]*>([\s\S]*?)<\//)) }
      : null,
    ratio: Number.isFinite(ratioPercent) ? Math.max(40, Math.min(ratioPercent, 125)) : 0,
    preview:
      previewTitle || previewDesc
        ? { title: previewTitle, description: previewDesc.slice(0, 180), site: previewSite, url: previewUrl }
        : null,
  };
}

/** Разбирает HTML веб-зеркала канала в {channel, posts}. Экспортируется для проверочного скрипта. */
function parseFeed(html) {
  const posts = html
    .split('<div class="tgme_widget_message_wrap')
    .slice(1)
    .map(parsePost)
    .filter((post) => post && (post.html || post.photos.length || post.video))
    .reverse()
    .slice(0, MAX_POSTS);

  const channel = parseChannel(html);
  channel.tags = collectTags(posts);
  return { channel, posts };
}

/* ---------------------------------------------------------------- handler */

module.exports = async (req, res) => {
  try {
    const response = await fetch(SOURCE_URL, {
      headers: { "user-agent": USER_AGENT, "accept-language": "ru,en;q=0.9" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`t.me ответил ${response.status}`);

    const feed = parseFeed(await response.text());
    if (!feed.posts.length) throw new Error("не удалось разобрать ни одного поста");

    // Кэш Vercel: свежим ответ считается 60 секунд, ещё 5 минут его можно отдать
    // устаревшим, пока в фоне идёт обновление. Окно stale-while-revalidate должно быть
    // коротким: на сайте с редкими посетителями первый заход после паузы получает
    // именно устаревшую копию — с окном в сутки это была лента суточной давности.
    // Если пауза длиннее окна, ответ собирается заново и всегда свежий.
    // max-age — кэш браузера, он короче интервала опроса на странице (90 секунд).
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60, stale-while-revalidate=300");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.status(200).end(JSON.stringify(feed));
  } catch (error) {
    res.setHeader("Cache-Control", "public, s-maxage=30");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.status(502).end(JSON.stringify({ error: String(error && error.message), posts: [] }));
  }
};

module.exports.parseFeed = parseFeed;
module.exports.sanitize = sanitize;
module.exports.SOURCE_URL = SOURCE_URL;
module.exports.USER_AGENT = USER_AGENT;
