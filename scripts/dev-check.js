/**
 * Проверка парсера ленты и локальный сервер для предпросмотра.
 *
 *   node scripts/dev-check.js          — прогоняет парсер на живых данных канала и проверяет
 *                                        результат assert-ами (в том числе санитизацию).
 *   node scripts/dev-check.js --serve  — поднимает на :8844 статику проекта плюс маршрут
 *                                        /api/tg-feed через тот же обработчик, что и на Vercel.
 *                                        Нужен потому, что python -m http.server serverless-функции
 *                                        не умеет и лента локально осталась бы пустой.
 */

const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const feedApi = require("../api/tg-feed.js");

const ROOT = path.join(__dirname, "..");
const PORT = 8844;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".mp4": "video/mp4",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

async function check() {
  const response = await fetch(feedApi.SOURCE_URL, {
    headers: { "user-agent": feedApi.USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.ok, true, "t.me/s/ должен отвечать 200");

  const { channel, posts } = feedApi.parseFeed(await response.text());

  assert.ok(posts.length >= 5, `постов должно быть не меньше 5, получено ${posts.length}`);
  assert.ok(channel.title, "не разобрано название канала");
  assert.match(channel.subscribers, /^[\d.,KkМM ]+$/, `не разобран счётчик подписчиков: "${channel.subscribers}"`);
  assert.ok(channel.description.length > 20, "не разобрано описание канала");
  assert.ok(channel.tags.length >= 3, `тем канала должно быть не меньше 3, получено ${channel.tags.length}`);
  for (const { tag, url } of channel.tags) {
    assert.match(tag, /^#[\wА-Яа-яЁё]+$/u, `битая тема: ${tag}`);
    assert.match(url, /^https:\/\/t\.me\/s\/\w+\?q=%23/, `битая ссылка темы: ${url}`);
  }

  for (const post of posts) {
    assert.ok(Number.isInteger(post.id) && post.id > 0, `битый id поста: ${post.id}`);
    assert.match(post.url, /^https:\/\/t\.me\/[\w]+\/\d+$/, `битая ссылка: ${post.url}`);
    assert.ok(post.title.length > 0, `пустой заголовок у поста ${post.id}`);

    // Санитизация: в тексте не должно остаться ничего исполняемого.
    assert.doesNotMatch(post.html, /<script|<iframe|<img|javascript:|\son\w+=/i, `опасный HTML в посте ${post.id}`);
    for (const tag of post.html.match(/<\/?([a-zA-Z][\w-]*)/g) || []) {
      assert.match(
        tag.replace(/<\/?/, ""),
        /^(b|strong|i|em|u|s|del|code|pre|br|blockquote|a)$/,
        `недопустимый тег ${tag} в посте ${post.id}`
      );
    }
    if (post.video && post.video.duration) {
      assert.match(post.video.duration, /^\d+:\d{2}$/, `битая длительность видео в посте ${post.id}`);
    }
    for (const href of post.html.match(/href="([^"]*)"/g) || []) {
      assert.match(href, /href="(https?:|tg:)/, `непроверенная ссылка ${href} в посте ${post.id}`);
    }
  }

  assert.ok(
    posts.some((post) => post.photos.length || post.video),
    "ни у одного поста не нашлось медиа — вероятно, сломался разбор картинок"
  );
  assert.ok(
    posts.some((post) => /<b>|<a /.test(post.html)),
    "ни у одного поста не сохранилось форматирование — вероятно, санитайзер срезает лишнее"
  );

  const sanitized = feedApi.sanitize(
    '<i class="emoji" style="background-image:url(\'x\')"><b>💫</b></i>Текст' +
      '<a href="javascript:alert(1)">плохая</a><a href="https://ok.ru">хорошая</a>' +
      '<script>alert(1)</script><b onclick="x()">жирный</b>'
  );
  assert.equal(
    sanitized,
    '💫Текстплохая<a href="https://ok.ru" target="_blank" rel="noopener nofollow">хорошая</a>alert(1)<b>жирный</b>'
  );

  console.log(`OK: ${posts.length} постов, канал «${channel.title}» (${channel.subscribers} подписчиков)`);
  console.log(`Пример заголовка: ${posts[posts.length - 1].title}`);
}

function serve() {
  http
    .createServer(async (req, res) => {
      const url = new URL(req.url, `http://localhost:${PORT}`);

      if (url.pathname === "/api/tg-feed") {
        // Мини-эмуляция res.status(...).end(...) из окружения Vercel.
        res.status = (code) => ((res.statusCode = code), res);
        return feedApi(req, res);
      }

      const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).slice(1);
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    })
    .listen(PORT, () => console.log(`Превью с лентой: http://localhost:${PORT}`));
}

if (process.argv.includes("--serve")) {
  serve();
} else {
  check().catch((error) => {
    console.error("ПРОВЕРКА НЕ ПРОШЛА:", error.message);
    process.exit(1);
  });
}
