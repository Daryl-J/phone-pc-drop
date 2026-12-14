#!/usr/bin/env python3
"""
Anonymous headless Edge metadata & cover scraper for Desktop Drop.

Strictly extracts metadata and cover image ONLY (never downloads video streams),
bypassing local overseas proxies for domestic Chinese platforms.

Outputs exactly one JSON line to stdout:
  {"ok": bool, "title": str, "summary": str, "author": str, "coverPath": str, "error": str}
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
)
DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
)

CAPTCHA_RE = re.compile(
    r"(验证码|安全验证|环境异常|滑动验证|访问频次异常|请完成验证|captcha|verify\s*you\s*are\s*human)",
    re.IGNORECASE,
)


def make_result(
    *,
    ok: bool,
    title: str = "",
    summary: str = "",
    author: str = "",
    cover_path: str = "",
    error: str = "",
) -> dict[str, Any]:
    return {
        "ok": bool(ok),
        "title": str(title or ""),
        "summary": str(summary or ""),
        "author": str(author or ""),
        "coverPath": str(cover_path or ""),
        "error": str(error or ""),
    }


def single_line(text: str, max_len: int = 150) -> str:
    cleaned = re.sub(r"\s+", " ", text or "").strip()
    if len(cleaned) > max_len:
        return cleaned[: max_len - 1].rstrip() + "…"
    return cleaned


def direct_opener() -> urllib.request.OpenerDirector:
    """Bypass local proxies for direct domestic CDN/site connections."""
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def remaining_seconds(deadline: float, minimum: float = 1.0, maximum: float | None = None) -> float:
    rem = max(minimum, deadline - time.monotonic())
    if maximum is not None:
        return min(rem, maximum)
    return rem


def resolve_aweme_id(url: str, deadline: float) -> tuple[str, bool]:
    """Resolve short v.douyin.com URL directly without proxy to extract aweme_id."""
    direct_match = re.search(r"/(video|note|slides)/(\d{10,25})", url)
    if direct_match:
        return direct_match.group(2), direct_match.group(1) in ("note", "slides")

    opener = direct_opener()
    req = urllib.request.Request(url, headers={"User-Agent": MOBILE_UA})
    with opener.open(req, timeout=remaining_seconds(deadline, 2.0, 6.0)) as resp:
        final_url = resp.geturl()

    m = re.search(r"/(video|note|slides)/(\d{10,25})", final_url)
    if m:
        return m.group(2), m.group(1) in ("note", "slides")

    m2 = re.search(r"modal_id=(\d{10,25})", final_url)
    if m2:
        return m2.group(1), False

    raise ValueError(f"Could not extract aweme_id from resolved URL: {final_url}")


def download_cover_direct(
    cover_url: str,
    cover_out: str,
    *,
    referer: str,
    deadline: float,
) -> str:
    if not cover_url or not cover_out:
        return ""

    parsed = urllib.parse.urlparse(cover_url.strip())
    if parsed.scheme not in ("http", "https"):
        return ""

    opener = direct_opener()
    req = urllib.request.Request(
        cover_url.strip(),
        headers={"User-Agent": DESKTOP_UA, "Referer": referer},
    )
    with opener.open(req, timeout=remaining_seconds(deadline, 2.0, 8.0)) as resp:
        raw = resp.read()

    if not raw:
        return ""
    head = raw.lstrip()[:64].lower()
    if head.startswith((b"<!doctype", b"<html", b"<script")):
        return ""

    dest = Path(cover_out)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(raw)
    return str(dest)


def launch_anonymous_edge(playwright_instance: Any) -> tuple[Any, Any, Any]:
    browser = playwright_instance.chromium.launch(
        channel="msedge",
        headless=True,
        args=["--no-proxy-server", "--disable-blink-features=AutomationControlled"],
    )
    context = browser.new_context(
        viewport={"width": 1280, "height": 820},
        user_agent=DESKTOP_UA,
    )
    context.route(
        "**/*",
        lambda route: route.abort()
        if route.request.resource_type == "media"
        else route.continue_(),
    )
    page = context.new_page()
    return browser, context, page


def scrape_douyin(url: str, cover_out: str, deadline: float) -> dict[str, Any]:
    from playwright.sync_api import sync_playwright

    aweme_id = ""
    is_note = False
    try:
        aweme_id, is_note = resolve_aweme_id(url, deadline)
    except ValueError:
        # Fallback: let headless Edge navigate original share URL if regex didn't match redirect
        aweme_id = ""

    target_url = (
        f"https://www.douyin.com/{'note' if is_note else 'video'}/{aweme_id}"
        if aweme_id
        else url
    )

    captured: dict[str, Any] = {}
    with sync_playwright() as p:
        browser, context, page = launch_anonymous_edge(p)
        try:
            def on_resp(resp: Any) -> None:
                u = resp.url
                if "aweme/v1/web/aweme/detail" in u or "aweme/detail" in u:
                    try:
                        data = resp.json()
                        ad = data.get("aweme_detail")
                        if isinstance(ad, dict) and ad.get("aweme_id"):
                            captured["detail"] = ad
                    except Exception:
                        pass

            page.on("response", on_resp)
            goto_ms = int(remaining_seconds(deadline, 2.0, 10.0) * 1000)
            page.goto(target_url, wait_until="domcontentloaded", timeout=goto_ms)

            while "detail" not in captured and time.monotonic() < deadline - 1.5:
                page.wait_for_timeout(300)

            if "detail" not in captured and is_note and aweme_id and time.monotonic() < deadline - 2.0:
                fallback_ms = int(remaining_seconds(deadline, 1.5, 6.0) * 1000)
                page.goto(
                    f"https://www.douyin.com/video/{aweme_id}",
                    wait_until="domcontentloaded",
                    timeout=fallback_ms,
                )
                while "detail" not in captured and time.monotonic() < deadline - 1.2:
                    page.wait_for_timeout(300)

            page_title = ""
            try:
                page_title = page.title() or ""
            except Exception:
                pass
        finally:
            try:
                context.close()
            finally:
                browser.close()

    ad = captured.get("detail")
    if not ad:
        if CAPTCHA_RE.search(page_title):
            return make_result(ok=False, error="captcha or verification required")
        return make_result(
            ok=False,
            error="aweme_detail not captured (timeout, login wall, or removed)",
        )

    video_obj = ad.get("video") or {}
    images_raw = ad.get("images") or []
    slide_urls = [
        (img.get("url_list") or [None])[0]
        for img in images_raw
        if isinstance(img, dict) and (img.get("url_list") or [])
    ]
    cover_candidates = [
        ((video_obj.get("origin_cover") or {}).get("url_list") or [None])[0],
        ((video_obj.get("cover") or {}).get("url_list") or [None])[0],
        slide_urls[0] if slide_urls else None,
    ]
    desc = (ad.get("desc") or "").strip()
    author = ((ad.get("author") or {}).get("nickname") or "").strip()

    saved_cover = ""
    if cover_out:
        for candidate in cover_candidates:
            if not candidate:
                continue
            try:
                saved_cover = download_cover_direct(
                    candidate,
                    cover_out,
                    referer="https://www.douyin.com/",
                    deadline=deadline,
                )
                if saved_cover:
                    break
            except Exception:
                saved_cover = ""

    return make_result(
        ok=True,
        title=single_line(desc),
        summary=desc,
        author=author,
        cover_path=saved_cover,
    )


def scrape_wechat_channel(url: str, cover_out: str, deadline: float) -> dict[str, Any]:
    from playwright.sync_api import sync_playwright

    captured: dict[str, Any] = {}
    with sync_playwright() as p:
        browser, context, page = launch_anonymous_edge(p)
        try:
            def on_resp(resp: Any) -> None:
                if "get_feed_info" in resp.url:
                    try:
                        data = resp.json()
                        if data.get("errCode") == 0 and isinstance(data.get("data"), dict):
                            captured["data"] = data["data"]
                    except Exception:
                        pass

            page.on("response", on_resp)
            goto_ms = int(remaining_seconds(deadline, 2.0, 10.0) * 1000)
            page.goto(url, wait_until="domcontentloaded", timeout=goto_ms)

            while "data" not in captured and time.monotonic() < deadline - 1.5:
                page.wait_for_timeout(300)
        finally:
            try:
                context.close()
            finally:
                browser.close()

    payload = captured.get("data")
    if not payload:
        return make_result(
            ok=False,
            error="get_feed_info not captured (timeout or login wall)",
        )

    feed = payload.get("feedInfo") or {}
    author_info = payload.get("authorInfo") or {}
    desc = (feed.get("description") or "").strip()
    author = (author_info.get("nickname") or "").strip()
    cover_url = (feed.get("coverUrl") or "").strip()

    if not cover_url:
        pic_info = feed.get("picInfo") or []
        for img in pic_info:
            if isinstance(img, dict):
                candidate = (img.get("url") or img.get("thumbUrl") or "").strip()
                if candidate:
                    cover_url = candidate
                    break

    saved_cover = ""
    if cover_url and cover_out:
        try:
            saved_cover = download_cover_direct(
                cover_url,
                cover_out,
                referer="https://channels.weixin.qq.com/",
                deadline=deadline,
            )
        except Exception:
            saved_cover = ""

    return make_result(
        ok=True,
        title=single_line(desc),
        summary=desc,
        author=author,
        cover_path=saved_cover,
    )


def scrape_generic(url: str, cover_out: str, deadline: float) -> dict[str, Any]:
    from playwright.sync_api import sync_playwright

    meta: dict[str, str] = {}
    final_url = url
    with sync_playwright() as p:
        browser, context, page = launch_anonymous_edge(p)
        try:
            goto_ms = int(remaining_seconds(deadline, 2.0, 10.0) * 1000)
            page.goto(url, wait_until="domcontentloaded", timeout=goto_ms)

            # Give client-rendered pages up to ~2.5s (within deadline) to populate og:* tags
            wait_until_ts = min(deadline - 1.5, time.monotonic() + 2.5)
            while True:
                meta = page.evaluate(
                    """() => {
                        const pick = (selectors) => {
                            for (const sel of selectors) {
                                const el = document.querySelector(sel);
                                const val = el ? (el.getAttribute('content') || el.textContent || '').trim() : '';
                                if (val) return val;
                            }
                            return '';
                        };
                        return {
                            ogTitle: pick(['meta[property="og:title"]', 'meta[name="og:title"]', 'meta[name="twitter:title"]']),
                            docTitle: (document.title || '').trim(),
                            summary: pick(['meta[property="og:description"]', 'meta[name="description"]', 'meta[name="twitter:description"]']),
                            image: pick(['meta[property="og:image"]', 'meta[name="og:image"]', 'meta[name="twitter:image"]', 'meta[itemprop="image"]']),
                            author: pick(['meta[name="author"]', 'meta[property="article:author"]']),
                            bodySample: ((document.body && document.body.innerText) || '').slice(0, 400)
                        };
                    }"""
                )
                if (meta.get("ogTitle") and meta.get("image")) or time.monotonic() >= wait_until_ts:
                    break
                page.wait_for_timeout(300)

            final_url = page.url or url
        finally:
            try:
                context.close()
            finally:
                browser.close()

    raw_title = (meta.get("ogTitle") or meta.get("docTitle") or "").strip()
    summary = (meta.get("summary") or "").strip()
    author = (meta.get("author") or "").strip()
    raw_image = (meta.get("image") or "").strip()

    if not raw_image and CAPTCHA_RE.search(f"{raw_title} {meta.get('bodySample', '')}"):
        return make_result(ok=False, error="captcha or verification required")

    resolved_image = urllib.parse.urljoin(final_url, raw_image) if raw_image else ""
    saved_cover = ""
    if resolved_image and cover_out:
        try:
            saved_cover = download_cover_direct(
                resolved_image,
                cover_out,
                referer=final_url,
                deadline=deadline,
            )
        except Exception:
            saved_cover = ""

    if not raw_title and not saved_cover:
        return make_result(ok=False, error="no metadata or cover extracted")

    return make_result(
        ok=True,
        title=single_line(raw_title),
        summary=summary,
        author=author,
        cover_path=saved_cover,
    )


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise ValueError(message)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = JsonArgumentParser(add_help=False)
    parser.add_argument("--platform", required=True, choices=["douyin", "wechat_channel", "generic"])
    parser.add_argument("--url", required=True)
    parser.add_argument("--cover-out", required=True)
    parser.add_argument("--timeout", type=float, default=15.0)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    try:
        args = parse_args(argv if argv is not None else sys.argv[1:])
        parsed_url = urllib.parse.urlparse(args.url.strip())
        if parsed_url.scheme not in ("http", "https"):
            raise ValueError("Only http:// and https:// URLs are supported")

        timeout_sec = max(2.0, min(float(args.timeout or 15.0), 60.0))
        deadline = time.monotonic() + timeout_sec

        if args.platform == "douyin":
            result = scrape_douyin(args.url.strip(), args.cover_out, deadline)
        elif args.platform == "wechat_channel":
            result = scrape_wechat_channel(args.url.strip(), args.cover_out, deadline)
        else:
            result = scrape_generic(args.url.strip(), args.cover_out, deadline)
    except Exception as exc:
        result = make_result(ok=False, error=str(exc))

    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
