import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { loadDesktopConfig } from "../desktop/config.js";
import { openLocalDb } from "../desktop/db.js";
import { createEnricher, directFetch, parseHtmlMeta } from "../desktop/enricher.js";
import {
  copyImageToClipboard,
  ensureImagePreview,
  extractVideoPosterAndMeta,
  findFfmpegBinary,
  openExternal,
  openInExplorer,
  sendWindowsToast,
} from "../desktop/media.js";

const execFileAsync = promisify(execFile);

function createTempStore() {
  const root = mkdtempSync(path.join(tmpdir(), "dd-enrich-"));
  const config = loadDesktopConfig({
    envPath: path.join(root, "missing.env"),
    dropDir: path.join(root, "Drop"),
    dataDir: path.join(root, "Data"),
  });
  mkdirSync(config.videosDir, { recursive: true });
  mkdirSync(config.imagesDir, { recursive: true });
  mkdirSync(config.coversDir, { recursive: true });
  mkdirSync(config.previewsDir, { recursive: true });
  const store = openLocalDb(config.dbPath);

  return {
    root,
    config,
    store,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeMockResponse({
  status = 200,
  url = "https://example.com/",
  headers = {},
  body = "",
} = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");

  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get(name) {
        return normalizedHeaders.get(String(name).toLowerCase()) ?? null;
      },
    },
    async text() {
      return buf.toString("utf8");
    },
    async json() {
      return JSON.parse(buf.toString("utf8"));
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

test("parseHtmlMeta extracts og:title, og:description, og:image, msg_cdn_url, resolves relative URLs, and decodes HTML entities", () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Fallback &lt;Title&gt; &#39;Ignored&#39;</title>
      <meta content="深度拆解 &amp; 实战 &quot;AI工作流&quot;" property="og:title" />
      <meta property='og:description' content='第一行 &#x2014; 包含 &nbsp; 空格与 &lt;标签&gt;' />
      <script>
        var msg_cdn_url = "https://mmbiz.qpic.cn/mmbiz_jpg/cover123/0?wx_fmt=jpeg";
      </script>
    </head>
  </html>`;

  const meta = parseHtmlMeta(html, "https://mp.weixin.qq.com/s/abc");
  assert.equal(meta.title, '深度拆解 & 实战 "AI工作流"');
  assert.equal(meta.summary, "第一行 \u2014 包含 \u00a0 空格与 <标签>");
  assert.equal(
    meta.imageUrl,
    "https://mmbiz.qpic.cn/mmbiz_jpg/cover123/0?wx_fmt=jpeg",
  );

  const relHtml = `
    <title>Fallback &amp; Title &#25991;&#26723;</title>
    <meta name="description" content="Plain meta description &hellip;">
    <meta property="og:image" content="/assets/poster.webp">
  `;
  const relMeta = parseHtmlMeta(relHtml, "https://example.cn/post/1");
  assert.equal(relMeta.title, "Fallback & Title 文档");
  assert.equal(relMeta.summary, "Plain meta description \u2026");
  assert.equal(relMeta.imageUrl, "https://example.cn/assets/poster.webp");
});

test("enricher handles Bilibili b23.tv expansion, public view API metadata, and cover download", async () => {
  const env = createTempStore();
  const coverBytes = Buffer.from("fake-bili-jpg-bytes");
  const requestedUrls = [];

  const fetchMock = async (url) => {
    requestedUrls.push(String(url));
    if (String(url) === "https://b23.tv/short99") {
      return makeMockResponse({
        status: 200,
        url: "https://www.bilibili.com/video/BV1Ab411c7De/?spm_id_from=333",
        headers: { "content-type": "text/html" },
        body: "<html><title>redirected</title></html>",
      });
    }
    if (
      String(url) ===
      "https://api.bilibili.com/x/web-interface/view?bvid=BV1Ab411c7De"
    ) {
      return makeMockResponse({
        status: 200,
        headers: { "content-type": "application/json" },
        body: {
          code: 0,
          message: "0",
          data: {
            bvid: "BV1Ab411c7De",
            title: "10分钟搞懂本地同步架构",
            desc: "详细讲解 SQLite + Chunk 校验全链路",
            pic: "https://i0.hdslb.com/bfs/archive/bili-cover.jpg",
            owner: { name: "硬核UP主" },
          },
        },
      });
    }
    if (String(url) === "https://i0.hdslb.com/bfs/archive/bili-cover.jpg") {
      return makeMockResponse({
        status: 200,
        headers: { "content-type": "image/jpeg" },
        body: coverBytes,
      });
    }
    return makeMockResponse({ status: 404 });
  };

  try {
    const item = env.store.upsertItem({
      id: "bili-1",
      kind: "link",
      platform: "bilibili",
      title: "https://b23.tv/short99",
      url: "https://b23.tv/short99",
      enrich_status: "pending",
    });

    const updatedEvents = [];
    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      fetchImpl: fetchMock,
      onUpdated: (u) => updatedEvents.push(u),
    });

    const updated = await enricher.enrichNow(item);
    assert.equal(updated.enrich_status, "done");
    assert.equal(updated.title, "10分钟搞懂本地同步架构");
    assert.equal(updated.author, "硬核UP主");
    assert.equal(updated.summary, "详细讲解 SQLite + Chunk 校验全链路");
    assert.ok(updated.cover_path.startsWith(env.config.coversDir));
    assert.deepEqual(readFileSync(updated.cover_path), coverBytes);
    assert.equal(updatedEvents.length, 1);
    assert.equal(updatedEvents[0].id, "bili-1");
    assert.ok(
      requestedUrls.includes(
        "https://api.bilibili.com/x/web-interface/view?bvid=BV1Ab411c7De",
      ),
    );
  } finally {
    env.cleanup();
  }
});

test("enricher fetches WeChat article HTML directly, decodes meta/msg_cdn_url, and downloads cover", async () => {
  const env = createTempStore();
  const wxCover = Buffer.from("wechat-article-cover");

  const fetchMock = async (url) => {
    if (String(url) === "https://mp.weixin.qq.com/s/test-article") {
      return makeMockResponse({
        status: 200,
        url: "https://mp.weixin.qq.com/s/test-article",
        headers: { "content-type": "text/html; charset=utf-8" },
        body: `
          <html><head>
            <meta property="og:title" content="公众号长文 &amp; 架构笔记" />
            <meta property="og:description" content="这里有 &quot;双引号&quot; 和 &#39;单引号&#39;" />
            <meta name="author" content="技术专栏" />
            <script>var msg_cdn_url = "https://mmbiz.qpic.cn/mmbiz_png/wx123/0";</script>
          </head></html>
        `,
      });
    }
    if (String(url) === "https://mmbiz.qpic.cn/mmbiz_png/wx123/0") {
      return makeMockResponse({
        status: 200,
        headers: { "content-type": "image/png" },
        body: wxCover,
      });
    }
    return makeMockResponse({ status: 404 });
  };

  try {
    const item = env.store.upsertItem({
      id: "wx-art-1",
      kind: "link",
      platform: "wechat_article",
      title: "旧标题",
      url: "https://mp.weixin.qq.com/s/test-article",
      enrich_status: "pending",
    });

    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      fetchImpl: fetchMock,
    });

    const updated = await enricher.enrichNow(item);
    assert.equal(updated.enrich_status, "done");
    assert.equal(updated.title, "公众号长文 & 架构笔记");
    assert.equal(updated.summary, "这里有 \"双引号\" 和 '单引号'");
    assert.equal(updated.author, "技术专栏");
    assert.ok(updated.cover_path.endsWith(".png"));
    assert.deepEqual(readFileSync(updated.cover_path), wxCover);
  } finally {
    env.cleanup();
  }
});

test("enricher routes douyin and wechat_channel to runScraper with metadata/cover-only arguments", async () => {
  const env = createTempStore();
  const scraperCalls = [];

  const runScraperMock = async (platform, url, coverOutPath, timeoutSec) => {
    scraperCalls.push({ platform, url, coverOutPath, timeoutSec });
    writeFileSync(coverOutPath, "scraped-cover-bytes");
    return {
      ok: true,
      title: `${platform} 抓取标题`,
      summary: `${platform} 完整文案`,
      author: `${platform} 作者`,
      coverPath: coverOutPath,
      error: "",
    };
  };

  try {
    const dyItem = env.store.upsertItem({
      id: "dy-1",
      kind: "link",
      platform: "douyin",
      title: "原始分享文案",
      url: "https://v.douyin.com/iRNBho6/",
      enrich_status: "pending",
    });
    const wcItem = env.store.upsertItem({
      id: "wc-1",
      kind: "link",
      platform: "wechat_channel",
      title: "视频号初始标题",
      url: "https://channels.weixin.qq.com/sph/test123",
      enrich_status: "pending",
    });

    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      runScraper: runScraperMock,
    });

    const dyDone = await enricher.enrichNow(dyItem);
    const wcDone = await enricher.enrichNow(wcItem);

    assert.equal(scraperCalls.length, 2);
    assert.equal(scraperCalls[0].platform, "douyin");
    assert.equal(scraperCalls[0].url, "https://v.douyin.com/iRNBho6/");
    assert.ok(scraperCalls[0].coverOutPath.startsWith(env.config.coversDir));
    assert.ok(!scraperCalls[0].coverOutPath.includes(env.config.videosDir));
    assert.ok(scraperCalls[0].timeoutSec <= 15);

    assert.equal(scraperCalls[1].platform, "wechat_channel");
    assert.equal(scraperCalls[1].url, "https://channels.weixin.qq.com/sph/test123");
    assert.ok(scraperCalls[1].coverOutPath.startsWith(env.config.coversDir));

    assert.equal(dyDone.enrich_status, "done");
    assert.equal(dyDone.title, "douyin 抓取标题");
    assert.equal(dyDone.author, "douyin 作者");
    assert.equal(dyDone.cover_path, scraperCalls[0].coverOutPath);

    assert.equal(wcDone.enrich_status, "done");
    assert.equal(wcDone.title, "wechat_channel 抓取标题");
    assert.equal(wcDone.cover_path, scraperCalls[1].coverOutPath);
  } finally {
    env.cleanup();
  }
});

test("enricher marks failed without throwing and preserves original url, title, and pre-existing cover_path on timeout or captcha", async () => {
  const env = createTempStore();
  const phoneCoverPath = path.join(env.config.coversDir, "wc-phone.png");
  writeFileSync(phoneCoverPath, "phone-screenshot-cover");

  try {
    const dyTimeoutItem = env.store.upsertItem({
      id: "dy-timeout",
      kind: "link",
      platform: "douyin",
      title: "抖音原始标题",
      url: "https://v.douyin.com/timeout1/",
      cover_path: "",
      enrich_status: "pending",
    });
    const wcCaptchaItem = env.store.upsertItem({
      id: "wc-captcha",
      kind: "link",
      platform: "wechat_channel",
      title: "视频号原始标题",
      url: "https://channels.weixin.qq.com/sph/locked",
      cover_path: phoneCoverPath,
      enrich_status: "pending",
    });

    const updatedEvents = [];
    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      onUpdated: (u) => updatedEvents.push(u),
      runScraper: async (platform) => {
        if (platform === "douyin") {
          throw new Error("Scraper timed out after 15s");
        }
        return {
          ok: false,
          title: "",
          summary: "",
          author: "",
          coverPath: "",
          error: "captcha",
        };
      },
    });

    const resTimeout = await enricher.enrichNow(dyTimeoutItem);
    assert.equal(resTimeout.enrich_status, "failed");
    assert.match(resTimeout.enrich_error, /timed out/i);
    assert.equal(resTimeout.url, "https://v.douyin.com/timeout1/");
    assert.equal(resTimeout.title, "抖音原始标题");
    assert.equal(resTimeout.cover_path, "");

    const resCaptcha = await enricher.enrichNow(wcCaptchaItem);
    assert.equal(resCaptcha.enrich_status, "failed");
    assert.equal(resCaptcha.enrich_error, "captcha");
    assert.equal(resCaptcha.url, "https://channels.weixin.qq.com/sph/locked");
    assert.equal(resCaptcha.title, "视频号原始标题");
    assert.equal(resCaptcha.cover_path, phoneCoverPath);
    assert.equal(readFileSync(phoneCoverPath, "utf8"), "phone-screenshot-cover");

    assert.equal(updatedEvents.length, 2);
  } finally {
    env.cleanup();
  }
});

test("enricher falls back to generic scraper for xiaohongshu when direct HTTP lacks metadata or fails", async () => {
  const env = createTempStore();
  const scraperCalls = [];

  try {
    const xhsItem = env.store.upsertItem({
      id: "xhs-1",
      kind: "link",
      platform: "xiaohongshu",
      title: "小红书链接",
      url: "https://xhslink.com/o/demo123",
      enrich_status: "pending",
    });

    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      fetchImpl: async () =>
        makeMockResponse({
          status: 200,
          url: "https://www.xiaohongshu.com/explore/123",
          headers: { "content-type": "text/html" },
          body: "<html><head><title>小红书</title></head><body>请验证</body></html>",
        }),
      runScraper: async (platform, url, coverOutPath) => {
        scraperCalls.push({ platform, url, coverOutPath });
        writeFileSync(coverOutPath, "xhs-cover");
        return {
          ok: true,
          title: "小红书真实笔记标题",
          summary: "图文种草简介",
          author: "博主A",
          coverPath: coverOutPath,
          error: "",
        };
      },
    });

    const res = await enricher.enrichNow(xhsItem);
    assert.equal(scraperCalls.length, 1);
    assert.equal(scraperCalls[0].platform, "generic");
    assert.equal(res.enrich_status, "done");
    assert.equal(res.title, "小红书真实笔记标题");
    assert.equal(res.author, "博主A");
    assert.equal(res.cover_path, scraperCalls[0].coverOutPath);
  } finally {
    env.cleanup();
  }
});

test("enricher processes pure video and image items via injected mediaTools, emits onUpdated, and caps queue concurrency at 2", async () => {
  const env = createTempStore();

  try {
    const videoFile = path.join(env.config.videosDir, "clip.mp4");
    const imageFile = path.join(env.config.imagesDir, "pic.heic");
    writeFileSync(videoFile, "fake-video");
    writeFileSync(imageFile, "fake-heic");

    const vidItem = env.store.upsertItem({
      id: "vid-media-1",
      kind: "video",
      title: "我的视频",
      local_path: videoFile,
      enrich_status: "pending",
    });
    const imgItem = env.store.upsertItem({
      id: "img-media-1",
      kind: "image",
      title: "我的照片",
      local_path: imageFile,
      enrich_status: "pending",
    });

    const events = [];
    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      onUpdated: (item) => events.push(item),
      mediaTools: {
        async extractVideoPosterAndMeta(vPath, coverOut) {
          assert.equal(vPath, videoFile);
          assert.ok(coverOut.startsWith(env.config.coversDir));
          writeFileSync(coverOut, "poster-jpg");
          return {
            coverPath: coverOut,
            durationSec: 12.5,
            width: 1080,
            height: 1920,
          };
        },
        async ensureImagePreview(iPath, previewDir, itemId) {
          assert.equal(iPath, imageFile);
          assert.equal(previewDir, env.config.previewsDir);
          assert.equal(itemId, "img-media-1");
          const previewOut = path.join(previewDir, `${itemId}.jpg`);
          writeFileSync(previewOut, "converted-jpg");
          return {
            previewPath: previewOut,
            width: 4032,
            height: 3024,
          };
        },
      },
    });

    const vidDone = await enricher.enrichNow(vidItem);
    assert.equal(vidDone.enrich_status, "done");
    assert.ok(vidDone.cover_path.startsWith(env.config.coversDir));
    assert.equal(vidDone.duration_sec, 12.5);
    assert.equal(vidDone.width, 1080);
    assert.equal(vidDone.height, 1920);

    const imgDone = await enricher.enrichNow(imgItem);
    assert.equal(imgDone.enrich_status, "done");
    assert.equal(
      imgDone.preview_path,
      path.join(env.config.previewsDir, "img-media-1.jpg"),
    );
    assert.equal(imgDone.width, 4032);
    assert.equal(imgDone.height, 3024);
    assert.equal(events.length, 2);

    // Concurrency test: 5 queued jobs should never exceed 2 active concurrently
    let active = 0;
    let maxActive = 0;
    const queuedItems = [];
    for (let i = 0; i < 5; i += 1) {
      queuedItems.push(
        env.store.upsertItem({
          id: `conc-${i}`,
          kind: "video",
          local_path: videoFile,
          enrich_status: "pending",
        }),
      );
    }

    const concEnricher = createEnricher({
      config: env.config,
      store: env.store,
      mediaTools: {
        async extractVideoPosterAndMeta(_vPath, coverOut) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 40));
          active -= 1;
          return { coverPath: coverOut, durationSec: 1, width: 100, height: 100 };
        },
      },
    });

    await Promise.all(queuedItems.map((q) => concEnricher.enqueue(q)));
    assert.equal(maxActive, 2);
  } finally {
    env.cleanup();
  }
});

test("media.js: findFfmpegBinary, extractVideoPosterAndMeta, ensureImagePreview, and Windows action safety guards", async () => {
  const env = createTempStore();
  try {
    const ffmpegBin = findFfmpegBinary("ffmpeg");
    const ffprobeBin = findFfmpegBinary("ffprobe");
    assert.equal(findFfmpegBinary("nonexistent_ffmpeg_xyz_123"), null);

    // Real ffmpeg test on a 1s synthetic mp4 when ffmpeg/ffprobe are installed on host
    const synthVideo = path.join(env.config.videosDir, "synth.mp4");
    if (ffmpegBin && ffprobeBin) {
      assert.ok(existsSync(ffmpegBin));
      assert.ok(existsSync(ffprobeBin));
      const coverOut = path.join(env.config.coversDir, "synth.jpg");
      await execFileAsync(ffmpegBin, [
        "-f",
        "lavfi",
        "-i",
        "color=c=0xB85432:s=320x180:d=1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-y",
        synthVideo,
      ]);

      const videoMeta = await extractVideoPosterAndMeta(synthVideo, coverOut);
      assert.equal(videoMeta.coverPath, coverOut);
      assert.equal(existsSync(coverOut), true);
      assert.ok(videoMeta.durationSec > 0.5 && videoMeta.durationSec < 2.0);
      assert.equal(videoMeta.width, 320);
      assert.equal(videoMeta.height, 180);
    } else {
      writeFileSync(synthVideo, "mock-mp4-placeholder");
    }

    // Fallback to -ss 0 when -ss 00:00:00.5 fails in mocked extractVideoPosterAndMeta
    const shortCoverOut = path.join(env.config.coversDir, "short.jpg");
    const ffmpegCalls = [];
    const fallbackMeta = await extractVideoPosterAndMeta(synthVideo, shortCoverOut, {
      findBinaryImpl: (n) => n,
      execFileImpl: async (bin, args) => {
        ffmpegCalls.push({ bin, args });
        if (bin === "ffprobe") {
          return {
            stdout: JSON.stringify({
              format: { duration: "0.2" },
              streams: [{ codec_type: "video", width: 640, height: 360 }],
            }),
          };
        }
        if (args.includes("00:00:00.5")) {
          throw new Error("seek past EOF");
        }
        writeFileSync(shortCoverOut, "fallback-frame");
        return { stdout: "" };
      },
    });
    assert.equal(fallbackMeta.durationSec, 0.2);
    assert.equal(fallbackMeta.width, 640);
    assert.equal(fallbackMeta.height, 360);
    assert.equal(fallbackMeta.coverPath, shortCoverOut);
    assert.ok(ffmpegCalls.some((c) => c.bin === "ffmpeg" && c.args.includes("0")));

    // PNG header parsing (pure binary header, zero ffmpeg dependency) & broken HEIC graceful degradation
    const pngPath = path.join(env.config.imagesDir, "tiny.png");
    const pngHeader = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(13, 8);
    pngHeader.write("IHDR", 12, "ascii");
    pngHeader.writeUInt32BE(64, 16);
    pngHeader.writeUInt32BE(48, 20);
    writeFileSync(pngPath, pngHeader);
    const pngMeta = await ensureImagePreview(pngPath, env.config.previewsDir, "img-png");
    assert.equal(pngMeta.previewPath, "");
    assert.equal(pngMeta.width, 64);
    assert.equal(pngMeta.height, 48);

    const brokenHeic = path.join(env.config.imagesDir, "broken.heic");
    writeFileSync(brokenHeic, "not-a-real-heic-file");
    const heicMeta = await ensureImagePreview(
      brokenHeic,
      env.config.previewsDir,
      "img-broken-heic",
    );
    assert.equal(heicMeta.previewPath, "");

    // Security & parameter isolation checks for openInExplorer, openExternal, copyImageToClipboard
    const outsideFile = path.join(env.root, "outside.txt");
    writeFileSync(outsideFile, "secret");

    await assert.rejects(
      () => openInExplorer(outsideFile, [env.config.dropDir]),
      /outside|allowed/i,
    );
    await assert.rejects(
      () => openExternal("javascript:alert(1)", [env.config.dropDir]),
      /protocol|unsupported/i,
    );
    await assert.rejects(
      () => openExternal("file:///C:/Windows/win.ini", [env.config.dropDir]),
      /protocol|unsupported/i,
    );
    await assert.rejects(
      () => openExternal(outsideFile, [env.config.dropDir]),
      /outside|allowed/i,
    );
    await assert.rejects(
      () => copyImageToClipboard(outsideFile, [env.config.imagesDir]),
      /outside|allowed/i,
    );

    const capturedCmds = [];
    const mockExec = async (cmd, args, opts) => {
      capturedCmds.push({ cmd, args, opts });
    };

    await openInExplorer(pngPath, [env.config.dropDir], { execFileImpl: mockExec });
    assert.equal(capturedCmds[0].cmd, "explorer.exe");
    assert.deepEqual(capturedCmds[0].args, [`/select,${path.resolve(pngPath)}`]);

    await openExternal(
      "https://www.bilibili.com/video/BV1xx?p=1&t=30",
      [env.config.dropDir],
      { execFileImpl: mockExec },
    );
    assert.equal(capturedCmds[1].cmd, "powershell.exe");
    assert.equal(
      capturedCmds[1].opts.env.DROP_OPEN_TARGET,
      "https://www.bilibili.com/video/BV1xx?p=1&t=30",
    );
    assert.ok(!capturedCmds[1].args.join(" ").includes("bilibili.com"));

    await copyImageToClipboard(pngPath, [env.config.imagesDir], {
      execFileImpl: mockExec,
    });
    assert.equal(capturedCmds[2].cmd, "powershell.exe");
    assert.equal(capturedCmds[2].opts.env.DROP_CLIP_IMAGE, path.resolve(pngPath));
    assert.ok(capturedCmds[2].args.join(" ").includes("Clipboard"));

    // sendWindowsToast never throws even if spawnImpl throws
    assert.doesNotThrow(() =>
      sendWindowsToast("Title", "Body", {
        spawnImpl: () => {
          throw new Error("spawn failure");
        },
      }),
    );
  } finally {
    env.cleanup();
  }
});

test("enricher default directFetch follows redirects, decompresses gzip, and downloads cover without fetchImpl", async () => {
  const env = createTempStore();
  const coverBytes = Buffer.from("direct-fetch-cover-webp");
  const server = http.createServer((req, res) => {
    if (req.url === "/short") {
      res.writeHead(302, { location: "/article/1" });
      res.end();
      return;
    }
    if (req.url === "/article/1") {
      const html = `<!doctype html><html><head>
        <meta property="og:title" content="直连测试文章 &amp; Gzip" />
        <meta property="og:description" content="无代理直连摘要" />
        <script>var msg_cdn_url = "/cover.webp";</script>
      </head><body></body></html>`;
      const gz = zlib.gzipSync(Buffer.from(html, "utf8"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-encoding": "gzip",
      });
      res.end(gz);
      return;
    }
    if (req.url === "/cover.webp") {
      res.writeHead(200, { "content-type": "image/webp" });
      res.end(coverBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const item = env.store.upsertItem({
      id: "direct-1",
      kind: "link",
      platform: "web",
      title: "初始标题",
      url: `${baseUrl}/short`,
      enrich_status: "pending",
    });

    const enricher = createEnricher({
      config: env.config,
      store: env.store,
    });

    const updated = await enricher.enrichNow(item);
    assert.equal(updated.enrich_status, "done");
    assert.equal(updated.title, "直连测试文章 & Gzip");
    assert.equal(updated.summary, "无代理直连摘要");
    assert.ok(updated.cover_path.endsWith(".webp"));
    assert.deepEqual(readFileSync(updated.cover_path), coverBytes);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    env.cleanup();
  }
});

test("directFetch rejects cleanly on pre-aborted or mid-redirect-aborted AbortSignal without crashing or hanging", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => directFetch("http://127.0.0.1:1/never", { signal: preAborted.signal }),
    /aborted/i,
  );

  // Also simulate AbortSignal firing right between redirect hop 1 and hop 2
  const env = createTempStore();
  const midController = new AbortController();
  const server = http.createServer((req, res) => {
    if (req.url === "/hop1") {
      res.writeHead(302, { location: "/hop2" });
      res.end();
      midController.abort();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><title>hop2</title></html>");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await assert.rejects(
      () => directFetch(`${baseUrl}/hop1`, { signal: midController.signal }),
      /aborted/i,
    );

    // Verify enrichNow via directFetch degrades cleanly when target hangs past timeout budget
    const slowServer = http.createServer(() => {
      // intentionally never responds
    });
    await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const slowUrl = `http://127.0.0.1:${slowServer.address().port}/hang`;

    try {
      const slowItem = env.store.upsertItem({
        id: "direct-timeout-1",
        kind: "link",
        platform: "web",
        title: "保留原标题",
        url: slowUrl,
        enrich_status: "pending",
      });
      const enricher = createEnricher({
        config: env.config,
        store: env.store,
        scrapeTimeoutMs: 1200,
      });
      const res = await enricher.enrichNow(slowItem);
      assert.equal(res.enrich_status, "failed");
      assert.match(res.enrich_error, /timed out|aborted/i);
      assert.equal(res.title, "保留原标题");
      assert.equal(res.url, slowUrl);
    } finally {
      slowServer.closeAllConnections?.();
      await new Promise((resolve) => slowServer.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    env.cleanup();
  }
});

test("xiaohongshu/kuaishou fallback passes bounded remaining timeout within shared 15s budget and skips scraper if budget exhausted", async () => {
  const env = createTempStore();
  try {
    const kuaishouItem = env.store.upsertItem({
      id: "ks-budget-1",
      kind: "link",
      platform: "kuaishou",
      title: "快手原标题",
      url: "https://www.kuaishou.com/short-video/abc123",
      enrich_status: "pending",
    });

    const scraperTimeouts = [];
    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      scrapeTimeoutMs: 3000,
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 350));
        return makeMockResponse({
          status: 403,
          url: "https://www.kuaishou.com/short-video/abc123",
          body: "forbidden",
        });
      },
      runScraper: async (platform, _url, coverOutPath, timeoutSec) => {
        scraperTimeouts.push({ platform, timeoutSec });
        writeFileSync(coverOutPath, "ks-cover");
        return {
          ok: true,
          title: "快手真实标题",
          summary: "快手摘要",
          author: "快手作者",
          coverPath: coverOutPath,
          error: "",
        };
      },
    });

    const done = await enricher.enrichNow(kuaishouItem);
    assert.equal(done.enrich_status, "done");
    assert.equal(scraperTimeouts.length, 1);
    assert.equal(scraperTimeouts[0].platform, "generic");
    assert.ok(scraperTimeouts[0].timeoutSec > 0 && scraperTimeouts[0].timeoutSec < 2.8);

    // When directFetch exhausts the shared budget, runScraper must be skipped cleanly
    const xhsExhausted = env.store.upsertItem({
      id: "xhs-exhausted-1",
      kind: "link",
      platform: "xiaohongshu",
      title: "小红书原标题",
      url: "https://www.xiaohongshu.com/explore/exhausted",
      enrich_status: "pending",
    });

    let scraperCalledWhenExhausted = false;
    const exhaustedEnricher = createEnricher({
      config: env.config,
      store: env.store,
      scrapeTimeoutMs: 1000,
      fetchImpl: async (_url, init) => {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 1200);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
          });
        });
        throw new Error("Request timed out");
      },
      runScraper: async () => {
        scraperCalledWhenExhausted = true;
        return { ok: true, title: "should not run", summary: "", author: "", coverPath: "", error: "" };
      },
    });

    const failedRes = await exhaustedEnricher.enrichNow(xhsExhausted);
    assert.equal(scraperCalledWhenExhausted, false);
    assert.equal(failedRes.enrich_status, "failed");
    assert.match(failedRes.enrich_error, /timed out/i);
    assert.equal(failedRes.title, "小红书原标题");
  } finally {
    env.cleanup();
  }
});

test("directFetch connects directly to local HTTP server even when NODE_USE_ENV_PROXY=1 and HTTP_PROXY points to an unreachable port", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><title>Direct No-Proxy OK</title></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const targetUrl = `http://127.0.0.1:${server.address().port}/probe`;

  const enricherModuleUrl = new URL("../desktop/enricher.js", import.meta.url).href;
  const childScript = `
    import assert from "node:assert/strict";
    import http from "node:http";
    import { directFetch } from ${JSON.stringify(enricherModuleUrl)};

    // Confirm default globalAgent IS hijacked by NODE_USE_ENV_PROXY=1 + HTTP_PROXY
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const req = http.get(${JSON.stringify(targetUrl)}, (res) => resolve(res.statusCode));
        req.on("error", reject);
      }),
      (err) => {
        if (!err) return false;
        if (err.code === "ECONNREFUSED") return true;
        if (Array.isArray(err.errors)) {
          return err.errors.some((e) => e && e.code === "ECONNREFUSED");
        }
        return false;
      },
    );

    // Confirm directFetch bypasses env proxy via dedicated proxyEnv:{} agent
    const res = await directFetch(${JSON.stringify(targetUrl)});
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Direct No-Proxy OK/);
  `;

  try {
    const childEnv = {
      ...process.env,
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      http_proxy: "http://127.0.0.1:1",
      https_proxy: "http://127.0.0.1:1",
      NO_PROXY: "",
      no_proxy: "",
    };
    await execFileAsync(
      process.execPath,
      ["--input-type=module", "-e", childScript],
      { env: childEnv, timeout: 10_000, windowsHide: true },
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("enricher skips onUpdated broadcast when item was deleted before enrichment finishes", async () => {
  const env = createTempStore();
  try {
    const item = env.store.upsertItem({
      id: "deleted-mid-enrich",
      kind: "link",
      platform: "web",
      title: "待删除",
      url: "https://example.com/post",
      enrich_status: "pending",
    });

    const events = [];
    const enricher = createEnricher({
      config: env.config,
      store: env.store,
      onUpdated: (u) => events.push(u),
      fetchImpl: async () => {
        env.store.deleteItem(item.id);
        return makeMockResponse({
          status: 200,
          url: "https://example.com/post",
          headers: { "content-type": "text/html" },
          body: "<html><title>Late Result</title></html>",
        });
      },
    });

    const res = await enricher.enrichNow(item);
    assert.equal(res, null);
    assert.equal(events.length, 0);
  } finally {
    env.cleanup();
  }
});
