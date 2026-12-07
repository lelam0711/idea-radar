"""Discover Etsy shops and collect recent listings with live-interest signals."""

from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.parse
from typing import Any

from selenium import webdriver
from selenium.common.exceptions import TimeoutException, WebDriverException
from selenium.webdriver.common.by import By
from selenium.webdriver.edge.options import Options as EdgeOptions

ETSY_ORIGIN = "https://www.etsy.com"
HARD_EXCLUDED_PRODUCT_TERMS = ["embroidery", "embroidered"]

DEFAULT_FILTERS = {
    "excludeCopyrightRisk": True,
    "excludeUnrelatedProducts": True,
    "requireApparelProduct": True,
    "copyrightTerms": [
        "disney", "disneyland", "wdw", "mickey", "minnie", "goofy", "pooh", "winnie the pooh", "toy story", "hungry caterpillar", "haunted mansion",
        "universal kids resort", "shrek", "minion", "trolls", "spongebob", "star wars", "marvel", "grinch", "home alone", "christmas movie",
        "kpop demon hunters", "demon hunters", "huntrix", "saja girls", "camp rock", "jonas brothers", "hal jordan", "jon bernthal", "keegan michael key",
        "josh dun", "patrick mahomes", "travis kelce", "xavier worthy", "pinhead", "hellraiser", "chun li", "terrifier", "art the clown", "diet coke",
        "magic school bus", "miss frizzle", "beatles", "ice age", "sleeping beauty", "merida", "lord of the rings", "lotr", "hobbit", "mordor",
        "spaceballs", "the office", "audrey hepburn", "griswold", "project hail mary", "pac man", "sandlot", "sally o malley", "wkrp", "mike ditka",
        "chicago bears", "arsenal", "kansas city football", "buffalo football", "detroit football lion", "georgia football", "oklahoma football", "texas football",
        "florida football", "saints shirt", "music band", "rock band", "band tee", "band t-shirt", "concert tour", "world tour", "tour", "tours",
        "movie", "movie quote", "tv show", "bootleg", "fan merch", "celebrity", "album", "song lyrics",
    ],
    "unrelatedProductTerms": [
        "personalized", "personalised", "customized", "customised", "custom", "beanie", "cap", "ornament", "resin lamp", "epoxy wood", "dish", "hawaiian shirt",
        "bag", "rug", "carpet", "mug", "wall art", "wall art print", "art print", "newspaper art", "poster", "poster print", "digital download", "pdf download",
        "printable", "pin button", "button badge", "sticker", "decal", "tumbler", "candle", "blanket", "phone case", "pillow", "keychain", "necklace",
        "bracelet", "earrings", "canvas print", "wall decor", "digital file", "svg file", "png file", "instant download", "onesie", "bodysuit", "matching set",
        *HARD_EXCLUDED_PRODUCT_TERMS,
    ],
    "allowedProductTerms": ["shirt", "t-shirt", "tshirt", "tee", "sweatshirt", "hoodie", "crewneck", "long sleeve", "crop top", "boxy tee", "tank top"],
}


def clean(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def normalize_filter_text(value: Any) -> str:
    return re.sub(r"[^a-z0-9]+", " ", clean(value).lower()).strip()


def normalize_filters(value: Any) -> dict[str, Any]:
    source = value if isinstance(value, dict) else {}
    result = {
        "excludeCopyrightRisk": source.get("excludeCopyrightRisk") is not False,
        "excludeUnrelatedProducts": source.get("excludeUnrelatedProducts") is not False,
        "requireApparelProduct": source.get("requireApparelProduct") is not False,
    }
    for key in ("copyrightTerms", "unrelatedProductTerms", "allowedProductTerms"):
        raw = source.get(key, DEFAULT_FILTERS[key])
        if isinstance(raw, str):
            raw = re.split(r"[\n,;]+", raw)
        if not isinstance(raw, list):
            raw = DEFAULT_FILTERS[key]
        normalized = list(filter(None, (normalize_filter_text(item) for item in raw)))
        if key == "unrelatedProductTerms":
            normalized.extend(HARD_EXCLUDED_PRODUCT_TERMS)
        result[key] = list(dict.fromkeys(normalized))[:250]
    return result


def listing_filter_reason(item: dict[str, Any], filters: dict[str, Any]) -> dict[str, str] | None:
    corpus = normalize_filter_text(" ".join([clean(item.get("title")) or clean(item.get("imageAlt")), clean(item.get("primaryCategory"))]))
    padded = f" {corpus} "
    for term in ("embroidery", "embroidered"):
        if contains_filter_term(padded, term):
            return {"category": "UNRELATED_PRODUCT", "term": term}
    groups = (
        ("excludeCopyrightRisk", "copyrightTerms", "COPYRIGHT_RISK"),
        ("excludeUnrelatedProducts", "unrelatedProductTerms", "UNRELATED_PRODUCT"),
    )
    for enabled_key, terms_key, category in groups:
        if not filters.get(enabled_key, True):
            continue
        for term in filters.get(terms_key, []):
            if term and contains_filter_term(padded, term):
                return {"category": category, "term": term}
    if filters.get("requireApparelProduct", True) and not any(contains_filter_term(padded, term) for term in filters.get("allowedProductTerms", [])):
        return {"category": "NON_APPAREL", "term": "missing apparel signal"}
    return None


def contains_filter_term(padded_corpus: str, term: str) -> bool:
    needle = normalize_filter_text(term)
    if not needle:
        return False
    if f" {needle} " in padded_corpus:
        return True
    words = needle.split()
    last = words[-1]
    if last.endswith("y") and not re.search(r"[aeiou]y$", last):
        plural = f"{last[:-1]}ies"
    elif re.search(r"(?:s|x|z|ch|sh)$", last):
        plural = f"{last}es"
    else:
        plural = f"{last}s"
    return f" {' '.join([*words[:-1], plural])} " in padded_corpus


def emit(event_type: str, **payload: Any) -> None:
    print(json.dumps({"type": event_type, **payload}, ensure_ascii=False), flush=True)


def canonical_listing_url(value: str) -> str:
    match = re.search(r"https?://(?:www\.)?etsy\.com/listing/(\d+)(?:/([^?#]+))?", clean(value), re.I)
    if not match:
        return ""
    suffix = f"/{match.group(2).strip('/')}" if match.group(2) else ""
    return f"{ETSY_ORIGIN}/listing/{match.group(1)}{suffix}"


def storefront_referral_url(value: dict[str, Any]) -> str:
    """Rebuild the Etsy shop-home context without requiring a fragile DOM click."""
    url = canonical_listing_url(value.get("productUrl"))
    if not url:
        return ""
    try:
        rank = max(1, int(value.get("shopRank") or 1))
    except (TypeError, ValueError):
        rank = 1
    params = urllib.parse.urlencode({"pf_from": "shop_home", "ref": f"shop_home_active_{rank}"})
    return f"{url}?{params}"


def listing_id(value: str) -> str:
    match = re.search(r"/listing/(\d+)", clean(value), re.I)
    return match.group(1) if match else ""


def full_size_etsy_image_url(value: str) -> str:
    url = clean(value)
    if not re.match(r"https?://i\.etsystatic\.com/", url, re.I):
        return url
    return re.sub(r"/il_[^/.]+(\.[^/?#]+\.jpg)(?:\?.*)?$", r"/il_fullxfull\1", url, flags=re.I)


def shop_url(name: str) -> str:
    return f"{ETSY_ORIGIN}/shop/{urllib.parse.quote(clean(name), safe='')}"


def parse_shop_name(card_text: str) -> str:
    value = clean(card_text)
    for pattern in (r"\bFrom shop\s+([A-Za-z0-9_-]+)", r"\bBy\s+([A-Za-z0-9_-]+)(?:\s+(?:Sale Price|Price|\d))"):
        match = re.search(pattern, value, re.I)
        if match:
            return match.group(1)
    return ""


def parse_interest(value: str) -> dict[str, Any]:
    text = clean(value)
    views_match = re.search(r"(?:over\s+)?([\d,.]+)\+?\s+views?\s+in\s+(?:the\s+)?last\s+24\s+hours", text, re.I)
    carts_match = re.search(r"(?:over\s+)?([\d,.]+)\+?\s+people\s+have\s+this\s+in\s+their\s+cart", text, re.I)
    if not carts_match:
        carts_match = re.search(r"\bin\s+([\d,.]+)\+?\s+carts?\b", text, re.I)
    sales_match = re.search(r"(?:in\s+demand[.!]?\s*)?(?:over\s+)?([\d,.]+)\+?\s+(?:people|person)\s+(?:bought|purchased)\s+this(?:\s+item)?\s+in\s+(?:the\s+)?last\s+24\s+hours", text, re.I)
    views = int(float(views_match.group(1).replace(",", ""))) if views_match else None
    carts = int(float(carts_match.group(1).replace(",", ""))) if carts_match else None
    sales = int(float(sales_match.group(1).replace(",", ""))) if sales_match else None
    labels: list[str] = []
    if views is not None:
        labels.append(views_match.group(0))
    if carts is not None:
        labels.append(carts_match.group(0))
    if sales is not None:
        labels.append(sales_match.group(0))
    return {"views24h": views, "carts": carts, "sales24h": sales, "interestSignals": labels}


def has_interest(signals: dict[str, Any]) -> bool:
    return bool((signals.get("views24h") or 0) > 0 or (signals.get("carts") or 0) > 0 or (signals.get("sales24h") or 0) > 0)


def is_sale_card(value: str) -> bool:
    return bool(re.search(r"\bSale Price\b|\(\d+% off\)|\bsale ends\b", clean(value), re.I))


def should_open_listing_detail(card_text: str) -> bool:
    """Sale cards hide interest; ordinary cards only need detail when interest is visible."""
    return is_sale_card(card_text) or has_interest(parse_interest(card_text))


def create_driver(headless: bool = False):
    options = EdgeOptions()
    options.use_chromium = True
    options.add_argument("--window-size=1600,1200")
    options.add_argument("--log-level=3")
    options.add_argument("--lang=en-US")
    data_root = os.environ.get("IDEA_RADAR_DATA_DIR") or os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "IdeaRadar")
    profile_root = os.path.join(data_root, "etsy-edge-profile")
    os.makedirs(profile_root, exist_ok=True)
    options.add_argument(f"--user-data-dir={profile_root}")
    options.add_argument("--profile-directory=Default")
    if headless:
        options.add_argument("--headless=new")
    return webdriver.Edge(options=options)


def navigate(driver, url: str, timeout_seconds: int = 40) -> bool:
    try:
        driver.set_page_load_timeout(max(10, timeout_seconds))
        driver.get(url)
        return True
    except TimeoutException:
        try:
            driver.execute_script("window.stop();")
            return True
        except Exception:
            return False
    except WebDriverException:
        return False


def page_state(driver) -> str:
    try:
        title = clean(driver.title).lower()
        body = clean(driver.find_element(By.TAG_NAME, "body").text).lower()
        url = clean(driver.current_url).lower()
        source = clean(driver.page_source).lower()
    except Exception:
        return "NAVIGATION_ERROR"
    if "var dd=" in source or "datadome" in source or "geo.captcha-delivery.com" in source:
        return "BOT_CHALLENGE"
    if "captcha" in url or "captcha" in body or "are you a human" in body or "robot check" in body:
        return "CAPTCHA"
    if "etsy" not in url:
        return "UNEXPECTED_PAGE"
    if not body and (not title or title == "etsy.com"):
        return "EMPTY_PAGE"
    if "uh oh" in title and "page" in body:
        return "ERROR_PAGE"
    return "OK"


def is_blocked_state(value: Any) -> bool:
    return clean(value).upper() in {"CAPTCHA", "BOT_CHALLENGE"}


def settled_page_state(driver, retries: int = 2) -> str:
    """Allow Etsy's automatic browser verification to settle, without solving CAPTCHA."""
    state = page_state(driver)
    for _ in range(max(0, retries)):
        if state != "BOT_CHALLENGE":
            break
        time.sleep(5)
        try:
            driver.refresh()
        except WebDriverException:
            break
        time.sleep(1)
        state = page_state(driver)
    return state


def wait_cards(driver, timeout_seconds: int = 18) -> int:
    deadline = time.time() + max(3, timeout_seconds)
    last_count = -1
    stable = 0
    best = 0
    while time.time() < deadline:
        try:
            count = int(driver.execute_script(r"""
              const cards = document.querySelectorAll('.v2-listing-card').length;
              const listingIds = new Set([...document.querySelectorAll('a[href*="/listing/"]')]
                .map((anchor) => (anchor.href.match(/\/listing\/(\d+)/) || [])[1])
                .filter(Boolean));
              return Math.max(cards, listingIds.size);
            """) or 0)
        except Exception:
            break
        best = max(best, count)
        stable = stable + 1 if count == last_count and count > 0 else 0
        last_count = count
        if stable >= 3:
            break
        try:
            driver.execute_script("window.scrollTo(0, document.body.scrollHeight)")
        except Exception:
            pass
        time.sleep(0.7)
    try:
        driver.execute_script("window.scrollTo(0, 0)")
    except Exception:
        pass
    return best


def extract_cards(driver) -> list[dict[str, Any]]:
    script = r"""
      const listingAnchors = [...document.querySelectorAll('a[href*="/listing/"]')];
      const cardById = new Map();
      for (const anchor of listingAnchors) {
        const id = (anchor.href.match(/\/listing\/(\d+)/) || [])[1];
        if (!id || cardById.has(id)) continue;
        let card = anchor.closest('.v2-listing-card, [data-listing-id], article, li');
        if (!card) {
          let node = anchor;
          let best = anchor;
          for (let depth = 0; depth < 6 && node?.parentElement; depth += 1) {
            node = node.parentElement;
            const text = (node.innerText || '').trim();
            if (node.querySelector('img') && text.length > 10 && text.length < 1800) best = node;
          }
          card = best;
        }
        cardById.set(id, { card, anchor });
      }
      return [...cardById.values()].map(({ card, anchor }) => {
        const image = card.querySelector('img');
        return {
          href: anchor?.href || '',
          text: (card.innerText || '').replace(/\s+/g, ' ').trim(),
          title: (anchor?.getAttribute('title') || anchor?.getAttribute('aria-label') || card.querySelector('h3')?.innerText || '').replace(/\s+/g, ' ').trim(),
          imageUrl: image?.currentSrc || image?.src || '',
          imageAlt: image?.alt || ''
        };
      }).filter((item) => item.href);
    """
    try:
        return list(driver.execute_script(script) or [])
    except Exception:
        return []


def page_diagnostics(driver) -> dict[str, Any]:
    """Return compact diagnostics for a storefront that loaded without listing cards."""
    try:
        value = driver.execute_script(r"""
          return {
            url: location.href,
            title: document.title || '',
            listingLinks: document.querySelectorAll('a[href*="/listing/"]').length,
            body: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240)
          };
        """) or {}
        return {
            "url": clean(value.get("url")),
            "title": clean(value.get("title")),
            "listingLinks": int(value.get("listingLinks") or 0),
            "body": clean(value.get("body")),
        }
    except Exception:
        return {}


def search_page_url(keyword: str, page: int) -> str:
    params = {"q": clean(keyword)}
    if page > 1:
        params["page"] = str(page)
    return f"{ETSY_ORIGIN}/search?{urllib.parse.urlencode(params)}"


def normalize_shop_sort(value: Any) -> str:
    return "custom" if clean(value).lower() == "custom" else "date_desc"


def shop_page_url(name: str, page: int, shop_sort: str = "date_desc") -> str:
    return f"{shop_url(name)}?sort_order={normalize_shop_sort(shop_sort)}&page={page}"


def discover_shops(driver, keyword: str, pages: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    shops: dict[str, dict[str, Any]] = {}
    statuses: list[dict[str, Any]] = []
    blocked = False
    for page in range(1, pages + 1):
        emit("progress", stage="SEARCH", page=page, pages=pages, message=f"Đang đọc trang tìm kiếm Etsy {page}/{pages}")
        if not navigate(driver, search_page_url(keyword, page)):
            statuses.append({"stage": "SEARCH", "page": page, "status": "NAVIGATION_ERROR"})
            continue
        state = settled_page_state(driver)
        if state != "OK":
            statuses.append({"stage": "SEARCH", "page": page, "status": state})
            blocked = is_blocked_state(state)
            if blocked:
                break
            continue
        card_count = wait_cards(driver)
        page_shops: list[dict[str, Any]] = []
        for card in extract_cards(driver):
            name = parse_shop_name(card.get("text", ""))
            if not name:
                continue
            key = name.lower()
            item = {
                "shopName": name,
                "shopUrl": shop_url(name),
                "sourceQuery": keyword,
                "discoveredFrom": canonical_listing_url(card.get("href", "")),
                "searchPage": page,
            }
            shops.setdefault(key, item)
            page_shops.append(item)
        emit("shops", shops=page_shops)
        statuses.append({"stage": "SEARCH", "page": page, "status": "OK", "cards": card_count, "uniqueShops": len(shops)})
    return list(shops.values()), statuses, blocked


def listing_detail(driver, url: str) -> dict[str, Any]:
    if not navigate(driver, url):
        return {"status": "NAVIGATION_ERROR"}
    state = settled_page_state(driver)
    if state != "OK":
        return {"status": state}
    time.sleep(0.5)
    script = r"""
      const region=document.querySelector('.alp-primary__area--buybox,#listing-page-cart,[data-selector="listing-page-cart"],.listing-page-cart,[data-listing-page-buy-box]');
      const body = region?.innerText || [...document.querySelectorAll('#urgency_signal_accordion,[data-buy-box-region="urgency"],[data-buy-box-region="activity"]')].map(n=>n.innerText).join(' ');
      let product = null;
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const value = JSON.parse(script.textContent || 'null');
          const values = Array.isArray(value) ? value : [value];
          product = values.find((item) => item && item['@type'] === 'Product') || product;
        } catch {}
      }
      const productImage = Array.isArray(product?.image) ? product.image[0] : product?.image;
      return {
        body,
        title: document.querySelector('[data-buy-box-listing-title],h1')?.innerText || product?.name || '',
        imageUrl: productImage?.contentURL || productImage?.url || (typeof productImage === 'string' ? productImage : '') || document.querySelector('meta[property="og:image"]')?.content || '',
        shopName: product?.brand?.name || document.querySelector('a[href*="/shop/"]')?.innerText || '',
        rating: product?.aggregateRating?.ratingValue || null,
        reviewCount: product?.aggregateRating?.reviewCount || null
      };
    """
    try:
        value = dict(driver.execute_script(script) or {})
    except Exception:
        return {"status": "PARSE_ERROR"}
    return {"status": "OK", **value, **parse_interest(value.get("body", ""))}


def parse_shop_total_sales(value: str) -> dict[str, Any] | None:
    matches = list(re.finditer(r"\b([\d][\d,]*(?:\.\d+)?)\s*([kKmM]?)\s+sales\b", clean(value), re.I))
    match = next((item for item in matches if not item.group(2)), matches[0] if matches else None)
    if not match:
        return None
    count = float(match.group(1).replace(",", "")) * {"k": 1000, "m": 1000000}.get(match.group(2).lower(), 1)
    return {"totalSales": round(count), "totalSalesApproximate": bool(match.group(2)), "totalSalesText": match.group(0)}


def scan_shop(driver, shop: dict[str, Any], pages: int, shop_index: int, shop_total: int, filters: dict[str, Any], shop_sort: str = "date_desc", detail_limit: int = 10) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    name = clean(shop.get("shopName"))
    found: dict[str, dict[str, Any]] = {}
    statuses: list[dict[str, Any]] = []
    blocked = False
    for page in range(1, pages + 1):
        emit("progress", stage="SHOP", shopName=name, shopIndex=shop_index, shopTotal=shop_total, page=page, pages=pages,
             message=f"Đang quét {name} · trang {page}/{pages} · shop {shop_index}/{shop_total}")
        if not navigate(driver, shop_page_url(name, page, shop_sort)):
            statuses.append({"stage": "SHOP", "shopName": name, "page": page, "status": "NAVIGATION_ERROR"})
            continue
        state = settled_page_state(driver)
        if state != "OK":
            statuses.append({"stage": "SHOP", "shopName": name, "page": page, "status": state})
            blocked = is_blocked_state(state)
            if blocked:
                break
            continue
        card_count = wait_cards(driver)
        if page == 1:
            try:
                header_text = driver.execute_script("""
                  const nodes=[...document.querySelectorAll('[data-shop-sales], [data-sales-count], .shop-sales, .shop-info, .shop-home-header, [data-appears-component-name*="shop_home_header"]')];
                  const texts=nodes.map(n=>n.innerText||'');
                  const card=document.querySelector('[data-listing-id]');
                  if(card){const root=document.querySelector('main,[role="main"],#content')||document.body;const clean=t=>String(t||'').replace(/\\s+/g,' ').trim();const text=clean(root.innerText),first=clean(card.innerText);const i=first?text.indexOf(first):-1;if(i>=0)texts.push(text.slice(0,i).slice(0,8000));}
                  return texts.join(' ');
                """)
                sales = parse_shop_total_sales(header_text)
                if sales:
                    emit("shop_metadata", shop={"shopName": name, **sales})
            except Exception:
                pass
        cards = extract_cards(driver)
        detail_queue: list[dict[str, Any]] = []
        direct_matches = 0
        uninspected = 0
        for rank, card in enumerate(cards, start=1):
            url = canonical_listing_url(card.get("href", ""))
            identifier = listing_id(url)
            if not identifier or identifier in found:
                continue
            card_text = card.get("text", "")
            signals = parse_interest(card_text)
            sale = is_sale_card(card_text)
            item = {
                "listingId": identifier,
                "productUrl": url,
                "title": clean(card.get("title")) or clean(card.get("text")),
                "imageUrl": full_size_etsy_image_url(card.get("imageUrl", "")),
                "imageAlt": clean(card.get("imageAlt")),
                "shopName": name,
                "shopUrl": shop_url(name),
                "sourceQuery": clean(shop.get("sourceQuery")),
                "shopPage": page,
                "shopRank": rank,
                "saleOff": sale,
                **signals,
            }
            reason = listing_filter_reason(item, filters)
            if reason:
                emit("filtered", shopName=name, listingId=identifier, **reason)
                continue
            if not has_interest(signals):
                if len(detail_queue) < detail_limit:
                    detail_queue.append(item)
                else:
                    uninspected += 1
            else:
                item["originalImageUrl"] = item["imageUrl"]
                item["sourceUrl"] = item["productUrl"]
                item["rank"] = item["shopRank"]
                found[item["listingId"]] = item
                direct_matches += 1
                emit("candidate", listing=item)
        statuses.append({"stage": "SHOP", "shopName": name, "page": page, "status": "DETAIL_LIMIT" if uninspected else "OK", "cards": card_count, "directMatches": direct_matches, "detailChecks": len(detail_queue), "uninspected": uninspected})
        for detail_index, item in enumerate(detail_queue, start=1):
            emit("progress", stage="LISTING", shopName=name, shopIndex=shop_index, shopTotal=shop_total,
                 listingIndex=detail_index, listingTotal=len(detail_queue), message=f"Đang kiểm tra tín hiệu listing {detail_index}/{len(detail_queue)} của {name}")
            detail = listing_detail(driver, item["productUrl"])
            if is_blocked_state(detail.get("status")):
                blocked = True
                statuses.append({"stage": "LISTING", "shopName": name, "listingId": item["listingId"], "status": "CAPTCHA"})
                break
            if detail.get("status") == "OK":
                item.update({
                    "title": clean(detail.get("title")) or item["title"],
                    "imageUrl": clean(detail.get("imageUrl")) or item["imageUrl"],
                    "originalImageUrl": clean(detail.get("imageUrl")) or item["imageUrl"],
                    "shopName": clean(detail.get("shopName")) or item["shopName"],
                    "rating": float(detail["rating"]) if detail.get("rating") is not None else None,
                    "reviewCount": int(detail["reviewCount"]) if detail.get("reviewCount") is not None else None,
                    "views24h": detail.get("views24h") if detail.get("views24h") is not None else item.get("views24h"),
                    "carts": detail.get("carts") if detail.get("carts") is not None else item.get("carts"),
                    "sales24h": detail.get("sales24h") if detail.get("sales24h") is not None else item.get("sales24h"),
                    "interestSignals": list(dict.fromkeys([*(item.get("interestSignals") or []), *(detail.get("interestSignals") or [])])),
                })
            item.setdefault("originalImageUrl", item.get("imageUrl"))
            reason = listing_filter_reason(item, filters)
            if reason:
                emit("filtered", shopName=name, listingId=item["listingId"], **reason)
            elif has_interest(item):
                item["sourceUrl"] = item["productUrl"]
                item["rank"] = item["shopRank"]
                found[item["listingId"]] = item
                emit("candidate", listing=item)
            if blocked:
                break
        if blocked:
            break
    return list(found.values()), statuses, blocked


def merge_refreshed_listing(
    existing: dict[str, Any],
    detail: dict[str, Any],
    *,
    preserve_missing_interest: bool = False,
) -> dict[str, Any]:
    """Replace live fields while retaining stable library identity and source metadata.

    A direct listing page is not an authoritative source for Etsy's storefront-only
    views/cart badges. When it is used as a fallback, keep the previous badge values
    instead of turning a successful page load into a false zero-interest refresh.
    """
    views = detail.get("views24h")
    carts = detail.get("carts")
    sales = detail.get("sales24h")
    signals = list(dict.fromkeys(detail.get("interestSignals") or []))
    if preserve_missing_interest:
        if views is None:
            views = existing.get("views24h")
        if carts is None:
            carts = existing.get("carts")
        if sales is None:
            sales = existing.get("sales24h")
        if not signals:
            signals = list(dict.fromkeys(existing.get("interestSignals") or []))
    item = dict(existing)
    item.update({
        "title": clean(detail.get("title")) or clean(existing.get("title")),
        "imageUrl": full_size_etsy_image_url(detail.get("imageUrl")) or clean(existing.get("imageUrl")),
        "originalImageUrl": full_size_etsy_image_url(detail.get("imageUrl")) or clean(existing.get("originalImageUrl") or existing.get("imageUrl")),
        "shopName": clean(detail.get("shopName")) or clean(existing.get("shopName")),
        "rating": float(detail["rating"]) if detail.get("rating") is not None else None,
        "reviewCount": int(detail["reviewCount"]) if detail.get("reviewCount") is not None else None,
        "views24h": views,
        "carts": carts,
        "sales24h": sales,
        "interestSignals": signals,
    })
    item["productUrl"] = canonical_listing_url(existing.get("productUrl")) or clean(existing.get("productUrl"))
    item["sourceUrl"] = item["productUrl"]
    return item


def storefront_card_detail(card: dict[str, Any], shop_name: str, page: int, rank: int) -> dict[str, Any]:
    """Build an authoritative live-interest snapshot from a shop storefront card."""
    signals = parse_interest(card.get("text", ""))
    return {
        "status": "OK",
        "title": clean(card.get("title")) or clean(card.get("text")),
        "imageUrl": full_size_etsy_image_url(card.get("imageUrl", "")),
        "imageAlt": clean(card.get("imageAlt")),
        "shopName": clean(shop_name),
        "views24h": signals.get("views24h"),
        "carts": signals.get("carts"),
        "sales24h": signals.get("sales24h"),
        "interestSignals": signals.get("interestSignals") or [],
        "shopPage": page,
        "shopRank": rank,
        "storefrontSeen": True,
    }


def merge_storefront_and_detail(card_detail: dict[str, Any], detail: dict[str, Any]) -> dict[str, Any]:
    """Use listing detail for stable metadata but keep storefront badges authoritative."""
    if detail.get("status") != "OK":
        return card_detail
    result = {
        **card_detail,
        "title": clean(detail.get("title")) or card_detail.get("title"),
        "imageUrl": clean(detail.get("imageUrl")) or card_detail.get("imageUrl"),
        "shopName": clean(detail.get("shopName")) or card_detail.get("shopName"),
        "rating": float(detail["rating"]) if detail.get("rating") is not None else None,
        "reviewCount": int(detail["reviewCount"]) if detail.get("reviewCount") is not None else None,
    }
    if detail.get("views24h") is not None:
        result["views24h"] = detail.get("views24h")
    if detail.get("carts") is not None:
        result["carts"] = detail.get("carts")
    if detail.get("sales24h") is not None:
        result["sales24h"] = detail.get("sales24h")
    result["interestSignals"] = list(dict.fromkeys([
        *(card_detail.get("interestSignals") or []),
        *(detail.get("interestSignals") or []),
    ]))
    return result


def refresh_existing_listings(
    driver,
    existing: list[dict[str, Any]],
    filters: dict[str, Any],
    shop_pages: int = 3,
    shop_sort: str = "date_desc",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    refreshed: list[dict[str, Any]] = []
    statuses: list[dict[str, Any]] = []
    blocked = False
    total = len(existing)
    valid: dict[str, dict[str, Any]] = {}
    by_shop: dict[str, list[str]] = {}
    for original in existing:
        identifier = clean(original.get("listingId")) or listing_id(original.get("productUrl"))
        if not identifier or not canonical_listing_url(original.get("productUrl")):
            emit("listing_refresh", listingId=identifier, status="INVALID_URL")
            statuses.append({"stage": "EXISTING_LISTING", "listingId": identifier, "status": "INVALID_URL"})
            continue
        valid[identifier] = original
        name = clean(original.get("shopName"))
        if name:
            by_shop.setdefault(name, []).append(identifier)

    processed: set[str] = set()
    processed_count = 0
    for shop_index, (name, identifiers) in enumerate(by_shop.items(), start=1):
        targets = set(identifiers)
        for page in range(1, max(1, min(3, int(shop_pages))) + 1):
            emit(
                "progress",
                stage="EXISTING_STOREFRONT",
                shopName=name,
                shopIndex=shop_index,
                shopTotal=len(by_shop),
                page=page,
                pages=shop_pages,
                listingIndex=processed_count,
                listingTotal=total,
                message=f"Đang đối chiếu storefront {name} · trang {page}/{shop_pages}",
            )
            if not navigate(driver, shop_page_url(name, page, shop_sort)):
                statuses.append({"stage": "EXISTING_STOREFRONT", "shopName": name, "page": page, "status": "NAVIGATION_ERROR"})
                continue
            state = settled_page_state(driver)
            if state != "OK":
                statuses.append({"stage": "EXISTING_STOREFRONT", "shopName": name, "page": page, "status": state})
                if is_blocked_state(state):
                    blocked = True
                    break
                continue
            wait_cards(driver)
            cards = extract_cards(driver)
            page_status = {"stage": "EXISTING_STOREFRONT", "shopName": name, "page": page, "status": "OK", "cards": len(cards)}
            if not cards:
                page_status["diagnostics"] = page_diagnostics(driver)
            statuses.append(page_status)
            for rank, card in enumerate(cards, start=1):
                identifier = listing_id(card.get("href", ""))
                if identifier not in targets or identifier in processed:
                    continue
                original = valid[identifier]
                detail = storefront_card_detail(card, name, page, rank)
                # Sale badges can replace the interest badge on the card. Open the
                # referral-preserving storefront href, never the canonical direct URL.
                if not has_interest(detail):
                    detail = merge_storefront_and_detail(detail, listing_detail(driver, clean(card.get("href"))))
                item = merge_refreshed_listing(original, detail)
                reason = listing_filter_reason(item, filters)
                emit("listing_refresh", listingId=identifier, status="OK", listing=item, filterReason=reason, source="STOREFRONT")
                statuses.append({"stage": "EXISTING_LISTING", "listingId": identifier, "status": "OK", "source": "STOREFRONT", "filterReason": reason})
                refreshed.append(item)
                processed.add(identifier)
                processed_count += 1
            if targets.issubset(processed):
                break
            if not cards and not page_status.get("diagnostics", {}).get("body"):
                break
        if blocked:
            break

    # If Etsy does not render the shop grid (or the listing moved outside the first
    # three pages), rebuild the shop-home referral URL. Etsy exposes live views/cart
    # badges on that URL even though the same canonical product URL hides them.
    if not blocked:
        for identifier, original in valid.items():
            if identifier in processed:
                continue
            original = valid[identifier]
            processed_count += 1
            emit("progress", stage="EXISTING_LISTING", listingIndex=processed_count, listingTotal=total,
                 message=f"Đang đọc tín hiệu qua storefront ref {processed_count}/{total}")
            detail = listing_detail(driver, storefront_referral_url(original))
            status = clean(detail.get("status") or "ERROR").upper()
            if status == "OK":
                item = merge_refreshed_listing(original, detail)
                reason = listing_filter_reason(item, filters)
                emit("listing_refresh", listingId=identifier, status="OK", listing=item, filterReason=reason, source="STOREFRONT_REFERRAL_FALLBACK")
                statuses.append({"stage": "EXISTING_LISTING", "listingId": identifier, "status": "OK", "source": "STOREFRONT_REFERRAL_FALLBACK", "filterReason": reason})
                refreshed.append(item)
                processed.add(identifier)
            else:
                emit("listing_refresh", listingId=identifier, status=status)
                statuses.append({"stage": "EXISTING_LISTING", "listingId": identifier, "status": status})
                if is_blocked_state(status):
                    blocked = True
                    break
    return refreshed, statuses, blocked


def collect(config: dict[str, Any]) -> dict[str, Any]:
    keyword = clean(config.get("keyword"))
    scope = clean(config.get("scanScope") or "DISCOVERED").upper()
    if scope not in {"DISCOVERED", "ALL_TRACKED", "EXISTING_LISTINGS"}:
        raise ValueError("scanScope must be DISCOVERED, ALL_TRACKED or EXISTING_LISTINGS")
    if scope == "DISCOVERED" and not keyword:
        raise ValueError("Keyword is required when discovering Etsy shops")
    search_pages = min(3, max(1, int(config.get("searchPages", 3))))
    shop_pages = min(3, max(1, int(config.get("shopPages", 3))))
    shop_sort = normalize_shop_sort(config.get("shopSort"))
    filters = normalize_filters(config.get("filters"))
    existing = [item for item in config.get("trackedShops", []) if clean(item.get("shopName"))]
    existing_listings = [item for item in config.get("existingListings", []) if clean(item.get("listingId")) and clean(item.get("productUrl"))]
    driver = None
    statuses: list[dict[str, Any]] = []
    discovered: list[dict[str, Any]] = []
    listings: dict[str, dict[str, Any]] = {}
    blocked = False
    try:
        driver = create_driver(bool(config.get("headless", False)))
        if scope == "EXISTING_LISTINGS":
            refreshed, refresh_statuses, blocked = refresh_existing_listings(driver, existing_listings, filters, shop_pages, shop_sort)
            statuses.extend(refresh_statuses)
            result = {
                "status": "BLOCKED" if blocked else "OK",
                "blocked": blocked,
                "keyword": "",
                "scanScope": scope,
                "requestedListings": len(existing_listings),
                "listings": refreshed,
                "statuses": statuses,
            }
            emit("complete", result=result)
            return result
        if keyword:
            discovered, search_statuses, blocked = discover_shops(driver, keyword, search_pages)
            statuses.extend(search_statuses)
        by_name = {clean(item.get("shopName")).lower(): dict(item) for item in existing}
        for item in discovered:
            by_name[item["shopName"].lower()] = {**by_name.get(item["shopName"].lower(), {}), **item}
        targets = list(by_name.values()) if scope == "ALL_TRACKED" else discovered
        max_shops = int(config.get("maxShops") or 0)
        if max_shops > 0:
            targets = targets[:max_shops]
        if not blocked:
            for index, shop in enumerate(targets, start=1):
                found, shop_statuses, shop_blocked = scan_shop(driver, shop, shop_pages, index, len(targets), filters, shop_sort, max(0, min(60, int(config.get("detailProbeLimit", 10)))))
                statuses.extend(shop_statuses)
                for listing in found:
                    listings[listing["listingId"]] = listing
                shop_page_statuses = [item.get("status") for item in shop_statuses if item.get("stage") == "SHOP"]
                scan_status = "OK" if not shop_blocked and len(shop_page_statuses) == shop_pages and all(item == "OK" for item in shop_page_statuses) else "INCOMPLETE"
                emit("shop_complete", shopName=shop.get("shopName"), listings=len(found), status=scan_status, shopIndex=index, shopTotal=len(targets))
                if shop_blocked:
                    blocked = True
                    break
        result = {
            "status": "BLOCKED" if blocked else "OK",
            "blocked": blocked,
            "keyword": keyword,
            "scanScope": scope,
            "searchPages": search_pages,
            "shopPages": shop_pages,
            "discoveredShops": discovered,
            "trackedShopCount": len(by_name),
            "scannedShopCount": len({item.get("shopName") for item in statuses if item.get("stage") == "SHOP"}),
            "listings": list(listings.values()),
            "statuses": statuses,
        }
        emit("complete", result=result)
        return result
    except WebDriverException as error:
        result = {"status": "ERROR", "error": f"Edge WebDriver: {type(error).__name__}", "listings": [], "discoveredShops": discovered}
        emit("complete", result=result)
        return result
    finally:
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass


def main() -> int:
    try:
        config = json.loads(sys.stdin.read() or "{}")
        result = collect(config)
        return 0 if result.get("status") != "ERROR" else 1
    except Exception as error:
        emit("complete", result={"status": "ERROR", "error": str(error), "listings": [], "discoveredShops": []})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
