"""Collect Amazon Merch US references for a selected product profile."""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
from dataclasses import asdict, dataclass, field
from amazon_related import RELATED_BLOCK_SCRIPT, risk_reason, select_related_rows
from pathlib import Path
from typing import Any

import requests
from selenium import webdriver
from selenium.common.exceptions import TimeoutException, WebDriverException
from selenium.webdriver.common.by import By
from selenium.webdriver.edge.options import Options as EdgeOptions
from selenium.webdriver.support.ui import WebDriverWait

AMAZON_ORIGIN = "https://www.amazon.com"
PRODUCT_PROFILES = json.loads((Path(__file__).resolve().parent.parent / "src" / "marketplace" / "product-profiles.json").read_text(encoding="utf-8"))
REFERENCE_ZIP = "10001"
AMAZON_SORTS = {
    "featured": "relevanceblender",
    "price_low": "price-asc-rank",
    "price_high": "price-desc-rank",
    "reviews": "review-rank",
    "newest": "date-desc-rank",
    "best_sellers": "exact-aware-popularity-rank",
}
GENERIC_TOKENS = {
    "shirt", "shirts", "tee", "tees", "tshirt", "tshirts", "apparel", "clothing",
    "outfit", "outfits", "design", "designs", "gift", "gifts", "birthday", "bday",
    "party", "kid", "kids", "boy", "boys", "girl", "girls", "men", "women",
    "adult", "adults", "funny", "cute", "cool", "the", "and", "for", "with",
    "sweatshirt", "sweatshirts", "hoodie", "hoodies", "long", "sleeve", "neck", "raglan", "baseball",
    "tank", "top", "popsocket", "popsockets", "popgrip", "phone", "case", "cases", "throw", "pillow", "pillows", "tote", "bag", "bags",
    "from", "your", "you", "my", "me", "its", "this", "that", "to", "of", "in",
}


@dataclass
class Candidate:
    productId: str
    productUrl: str
    imageUrl: str
    originalImageUrl: str
    title: str
    brand: str
    rank: int
    query: str
    page: int
    isMerch: bool | None
    price: float | None
    reviewCount: int | None
    sales30d: int | None
    rating: float | None
    directCompetitorCount: int | None
    filterProfile: str | None
    passesFilter: bool | None
    filterFailures: list[str]
    directCompetitorCountRelation: str = "eq"
    relatedSourceProductIds: list[str] = field(default_factory=list)
    relatedPosition: int | None = None
    relatedSponsored: bool = False


def clean(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def original_amazon_image_url(url: str) -> str:
    value = re.sub(r"\\([_*])", r"\1", clean(url))
    if not re.search(r"(?:amazon\.[^/]+|media-amazon\.com)/images/I/", value, flags=re.IGNORECASE):
        return value
    if re.search(r"CLa%7C", value, flags=re.IGNORECASE):
        value = re.sub(r"\.\*CLa", "._CLa", value, flags=re.IGNORECASE)
        value = re.sub(r"(?:\*)?\._AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$", r"._AC_SX1000_.\1", value, flags=re.IGNORECASE)
        value = re.sub(r"_AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$", r"_AC_SX1000_.\1", value, flags=re.IGNORECASE)
        value = re.sub(r"\*\.(jpe?g|png|webp)(?:\?.*)?$", r"._AC_SX1000_.\1", value, flags=re.IGNORECASE)
        return value
    return re.sub(r"\._[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$", r".\1", value, flags=re.IGNORECASE)


def tokens(value: str) -> set[str]:
    return {token for token in re.findall(r"[a-z0-9]+", value.lower()) if len(token) > 1}


def strong_query_tokens(query: str) -> set[str]:
    positive_query = re.sub(r'-"[^"]+"|-\S+', " ", query)
    return {token for token in tokens(positive_query) if token not in GENERIC_TOKENS and not token.isdigit()}


def normalized_phrase(value: str) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", clean(value).lower()))


def numeric_count(value: str) -> int | None:
    match = re.search(r"([\d,.]+)\s*([KkMm]?)", clean(value))
    if not match:
        return None
    number = float(match.group(1).replace(",", ""))
    multiplier = {"k": 1_000, "m": 1_000_000}.get(match.group(2).lower(), 1)
    return int(number * multiplier)


def extract_market_signals(card, raw_text: str) -> dict[str, Any]:
    price_text = element_text(card, ["span.a-price span.a-offscreen", "span.a-price-whole"])
    price_match = re.search(r"\$\s*([\d,.]+)", price_text)
    rating_text = element_text(card, ["span.a-icon-alt", "i.a-icon-star-small span.a-icon-alt"])
    rating_match = re.search(r"([0-5](?:\.\d+)?)\s+out of", rating_text, flags=re.IGNORECASE)
    review_text = element_text(card, ["span.a-size-base.s-underline-text", "a[href*='customerReviews'] span"])
    sales_match = re.search(r"([\d,.]+\s*[KkMm]?)\+?\s+bought in past month", raw_text, flags=re.IGNORECASE)
    return {
        "price": float(price_match.group(1).replace(",", "")) if price_match else None,
        "reviewCount": numeric_count(review_text),
        "sales30d": numeric_count(sales_match.group(1)) if sales_match else None,
        "rating": float(rating_match.group(1)) if rating_match else None,
    }


def passes_market_profile(candidate: Candidate, profile: dict[str, Any], require_competition: bool = False) -> bool:
    if not profile.get("id", "").startswith("potential_"):
        return True
    if profile.get("is_merch_required") and not candidate.isMerch:
        return False
    price_min = profile.get("price_min_exclusive")
    if price_min is not None and (candidate.price is None or candidate.price <= float(price_min)):
        return False
    review_max = profile.get("review_count_max_exclusive")
    if review_max is not None and (candidate.reviewCount is None or candidate.reviewCount >= int(review_max)):
        return False
    if profile.get("sales_30d_required") and (candidate.sales30d is None or candidate.sales30d <= 0):
        return False
    sales_min = profile.get("sales_30d_min")
    if sales_min is not None and (candidate.sales30d is None or candidate.sales30d < int(sales_min)):
        return False
    rating_min = profile.get("rating_min")
    if rating_min is not None and (candidate.rating is None or candidate.rating < float(rating_min)):
        return False
    return not require_competition or not competition_filter_failures(candidate, profile)


COMPETITION_FIELDS = (
    "direct_competitor_count_max_exclusive", "direct_competitor_count_min_exclusive",
    "direct_competitor_count_max_inclusive", "direct_competitor_count_min_inclusive",
)


def competition_filter_failures(candidate: Candidate, profile: dict[str, Any]) -> list[str]:
    count, relation = candidate.directCompetitorCount, candidate.directCompetitorCountRelation
    failures = []
    for field in COMPETITION_FIELDS:
        threshold = profile.get(field)
        if threshold is None:
            continue
        threshold = int(threshold)
        valid = count is not None and relation in {"eq", "gt", "gte"}
        lowest = count + (1 if relation == "gt" else 0) if count is not None else None
        if field == "direct_competitor_count_max_inclusive":
            valid = valid and relation == "eq" and count <= threshold
            operator = "≤"
        elif field == "direct_competitor_count_min_inclusive":
            valid = valid and lowest >= threshold
            operator = "≥"
        elif field == "direct_competitor_count_max_exclusive":
            valid = valid and relation == "eq" and count < threshold
            operator = "<"
        else:
            valid = valid and lowest > threshold
            operator = ">"
        if not valid:
            failures.append(f"exact-title {operator} {threshold} not verified (count={count}, relation={relation})")
    return failures


def passes_serp_prefilter(candidate: Candidate, profile: dict[str, Any]) -> bool:
    if not profile.get("id", "").startswith("potential_"):
        return True
    price_min = profile.get("price_min_exclusive")
    if price_min is not None and candidate.price is not None and candidate.price <= float(price_min):
        return False
    review_max = profile.get("review_count_max_exclusive")
    if review_max is not None and candidate.reviewCount is not None and candidate.reviewCount >= int(review_max):
        return False
    if profile.get("sales_30d_required") and (candidate.sales30d is None or candidate.sales30d <= 0):
        return False
    sales_min = profile.get("sales_30d_min")
    if sales_min is not None and (candidate.sales30d is None or candidate.sales30d < int(sales_min)):
        return False
    rating_min = profile.get("rating_min")
    if rating_min is not None and candidate.rating is not None and candidate.rating < float(rating_min):
        return False
    return True


def market_filter_failures(candidate: Candidate, profile: dict[str, Any], require_competition: bool = True) -> list[str]:
    failures: list[str] = []
    if profile.get("is_merch_required") and candidate.isMerch is not True:
        failures.append("is_merch is not verified")
    price_min = profile.get("price_min_exclusive")
    if price_min is not None and (candidate.price is None or candidate.price <= float(price_min)):
        failures.append(f"price {candidate.price} <= {price_min}")
    review_max = profile.get("review_count_max_exclusive")
    if review_max is not None and (candidate.reviewCount is None or candidate.reviewCount >= int(review_max)):
        failures.append(f"review_count {candidate.reviewCount} >= {review_max}")
    if profile.get("sales_30d_required") and (candidate.sales30d is None or candidate.sales30d <= 0):
        failures.append("sales_30d not available")
    sales_min = profile.get("sales_30d_min")
    if sales_min is not None and (candidate.sales30d is None or candidate.sales30d < int(sales_min)):
        failures.append(f"sales_30d {candidate.sales30d} < {sales_min}")
    rating_min = profile.get("rating_min")
    if rating_min is not None and (candidate.rating is None or candidate.rating < float(rating_min)):
        failures.append(f"rating {candidate.rating} < {rating_min}")
    if require_competition:
        failures.extend(competition_filter_failures(candidate, profile))
    return failures


def parse_result_count(value: str) -> int | None:
    return parse_result_count_evidence(value)[0]


def parse_result_count_evidence(value: str) -> tuple[int | None, str]:
    normalized = clean(value)
    patterns = [r"\bof\s+(over\s+)?([\d,]+)(\+)?\s+results?\b", r"\b(over\s+)?([\d,]+)(\+)?\s+results?\s+for\b"]
    for pattern in patterns:
        match = re.search(pattern, normalized, flags=re.IGNORECASE)
        if match:
            relation = "gt" if match.group(1) else "gte" if match.group(3) else "eq"
            return int(match.group(2).replace(",", "")), relation
    return None, "eq"


def matches_query(
    query: str,
    title: str,
    brand: str = "",
    filter_profile: dict[str, Any] | None = None,
    anchor_keyword: str = "",
) -> bool:
    profile = filter_profile or {}
    strong = strong_query_tokens(query)
    reference = tokens(f"{title} {brand}")
    overlap = strong & reference
    if profile.get("exactAnchorPhrase"):
        phrase = normalized_phrase(anchor_keyword)
        return bool(phrase) and f" {phrase} " in f" {normalized_phrase(title)} "
    if not strong:
        return True
    requested_matches = max(1, int(profile.get("minStrongMatches", 2)))
    required_matches = min(len(strong), requested_matches)
    coverage = len(overlap) / len(strong)
    return len(overlap) >= required_matches and coverage >= float(profile.get("minCoverage", 0) or 0)


def is_standard_tshirt(title: str) -> bool:
    return matches_product_title(title, "standard-t-shirt")


def resolve_product_profile(product_type: str = "standard-t-shirt") -> dict[str, Any]:
    return next((profile for profile in PRODUCT_PROFILES if profile["id"] == product_type), PRODUCT_PROFILES[0])


def matches_product_title(title: str, product_type: str = "standard-t-shirt") -> bool:
    profile = resolve_product_profile(product_type)
    normalized = re.sub(r"\s*\|\s*(?:Straight|Classic|Regular|Relaxed|Slim) Fit\b.*$", "", clean(title), flags=re.I)
    return bool(re.search(profile["titlePattern"], normalized, flags=re.IGNORECASE)) and not (
        profile.get("excludePattern") and re.search(profile["excludePattern"], normalized, flags=re.IGNORECASE)
    )


def build_search_url(query: str, page: int = 1, hidden_keywords: bool = True, sort: str = "featured", product_type: str = "standard-t-shirt") -> str:
    profile = resolve_product_profile(product_type)
    params = {
        "i": profile["index"],
        "rh": "p_6:ATVPDKIKX0DER",
        "ref": f"sr_pg_{page}",
        "hidden-keywords" if hidden_keywords else "k": clean(query),
        "s": AMAZON_SORTS.get(sort, AMAZON_SORTS["featured"]),
    }
    if profile.get("browseNode"):
        params["bbn"] = profile["browseNode"]
    if page > 1:
        params["page"] = str(page)
    return f"{AMAZON_ORIGIN}/s?{urllib.parse.urlencode(params)}"


def search_result_page_url(value: str, offset: int = 0) -> str:
    """Keep every pasted SERP filter while moving to the requested result page."""
    parsed = urllib.parse.urlparse(clean(value))
    host = (parsed.hostname or "").lower().removeprefix("www.")
    if parsed.scheme != "https" or host != "amazon.com" or not re.match(r"^/s(?:/|$)", parsed.path, flags=re.IGNORECASE):
        raise ValueError("Search URL must be an https://www.amazon.com/s result page")
    params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
    try:
        first_page = max(1, int((params.get("page") or ["1"])[0]))
    except (TypeError, ValueError):
        first_page = 1
    target_page = first_page + max(0, int(offset))
    params.pop("qid", None)
    if target_page <= 1:
        params.pop("page", None)
    else:
        params["page"] = [str(target_page)]
    params["ref"] = [f"sr_pg_{target_page}"]
    query = urllib.parse.urlencode(params, doseq=True)
    return urllib.parse.urlunparse(("https", "www.amazon.com", parsed.path, "", query, ""))


def navigate(driver, url: str, timeout_seconds: int = 35) -> bool:
    """Navigate without allowing an Amazon tab to spin forever."""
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


def load_search_page(driver, query: str, page: int = 1, verification_wait: int = 45, sort: str = "featured", product_type: str = "standard-t-shirt") -> tuple[str, str]:
    """Load Merch SERP and retry invalid Amazon pages with regular `k`."""
    for hidden_keywords in (True, False):
        mode = "hidden-keywords" if hidden_keywords else "k-fallback"
        if not navigate(driver, build_search_url(query, page, hidden_keywords, sort, product_type)):
            return "NAVIGATION_ERROR", mode
        resolve_continue_shopping(driver)
        state = page_state(driver)
        if state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
            deadline = time.time() + verification_wait
            while time.time() < deadline and page_state(driver) in {"CAPTCHA", "CONTINUE_SHOPPING"}:
                time.sleep(1)
            state = page_state(driver)
        if state == "OK":
            try:
                WebDriverWait(driver, 12).until(
                    lambda current: current.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]')
                    or page_state(current) != "OK"
                )
            except Exception:
                pass
            state = page_state(driver)
            if state == "OK" and not driver.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]'):
                state = "EMPTY_INVALID"
        if state not in {"DOGS_ERROR", "SORRY_ERROR", "EMPTY_INVALID"} or not hidden_keywords:
            return state, mode
    return state, "k-fallback"


def load_search_result_page(driver, base_url: str, offset: int = 0, verification_wait: int = 45) -> tuple[str, str]:
    """Load an exact pasted Amazon SERP and retain its filters across pagination."""
    target_url = search_result_page_url(base_url, offset)
    attempts = [(target_url, "search-url")]
    parsed = urllib.parse.urlparse(target_url)
    params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
    if params.get("hidden-keywords"):
        fallback = dict(params)
        fallback["k"] = fallback.pop("hidden-keywords")
        attempts.append((urllib.parse.urlunparse(parsed._replace(query=urllib.parse.urlencode(fallback, doseq=True))), "search-url-k-fallback"))
    for url, mode in attempts:
        if not navigate(driver, url):
            return "NAVIGATION_ERROR", mode
        resolve_continue_shopping(driver)
        state = page_state(driver)
        if state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
            deadline = time.time() + verification_wait
            while time.time() < deadline and page_state(driver) in {"CAPTCHA", "CONTINUE_SHOPPING"}:
                time.sleep(1)
            state = page_state(driver)
        if state == "OK":
            try:
                WebDriverWait(driver, 12).until(
                    lambda current: current.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]')
                    or page_state(current) != "OK"
                )
            except Exception:
                pass
            state = page_state(driver)
            if state == "OK" and not driver.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]'):
                state = "EMPTY_INVALID"
        if state not in {"DOGS_ERROR", "SORRY_ERROR", "EMPTY_INVALID"} or mode.endswith("k-fallback"):
            return state, mode
    return state, attempts[-1][1]


def canonical_product_url(asin: str, href: str = "") -> str:
    return f"{AMAZON_ORIGIN}/dp/{clean(asin)}" if clean(asin) else clean(href)


def page_state(driver) -> str:
    try:
        html = (driver.page_source or "").lower()
        url = (driver.current_url or "").lower()
        title = clean(getattr(driver, "title", "")).lower()
    except WebDriverException:
        return "DRIVER_ERROR"
    if "dogsofamazon" in url or "meet the dogs of amazon" in html:
        return "DOGS_ERROR"
    if "sorry! something went wrong" in title or "sorry! something went wrong" in html:
        return "SORRY_ERROR"
    if "captcha" in html or "bm-verify" in html or "validatecaptcha" in url:
        return "CAPTCHA"
    if (
        ("continue shopping" in html and "button below" in html)
        or "to continue shopping" in html
        or ("ap/signin" in html and "continue shopping" in html)
    ):
        return "CONTINUE_SHOPPING"
    if "no results for your search query" in html or "no results for" in html:
        return "NO_RESULTS"
    return "OK"


def click_first_visible(driver, selectors: list[tuple[str, str]]) -> bool:
    for by, selector in selectors:
        try:
            elements = driver.find_elements(by, selector)
        except Exception:
            continue
        for element in elements:
            try:
                if not element.is_displayed():
                    continue
                driver.execute_script("arguments[0].click();", element)
                return True
            except Exception:
                continue
    return False


def dismiss_continue_shopping(driver) -> bool:
    selectors = [
        (By.XPATH, "//form//*[self::button or self::a or self::span][contains(translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue shopping')]"),
        (By.XPATH, "//button[contains(translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue shopping')]"),
        (By.XPATH, "//a[contains(translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue shopping')]"),
        (By.XPATH, "//input[@type='submit' and contains(translate(@value, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue shopping')]"),
        (By.XPATH, "//input[@type='submit' and contains(translate(@aria-label, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue shopping')]"),
        (By.XPATH, "//*[@role='button'][contains(translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue shopping')]"),
        (By.XPATH, "//*[self::button or self::a][contains(translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'continue')]"),
    ]
    for by, selector in selectors:
        try:
            for element in driver.find_elements(by, selector):
                if not element.is_displayed():
                    continue
                try:
                    driver.execute_script("arguments[0].scrollIntoView({block:'center'});", element)
                except Exception:
                    pass
                clicked = False
                for mode in ("js", "native", "enter"):
                    try:
                        if mode == "js":
                            driver.execute_script("arguments[0].click();", element)
                        elif mode == "native":
                            element.click()
                        else:
                            element.send_keys("\n")
                        clicked = True
                        time.sleep(1.2)
                        if page_state(driver) != "CONTINUE_SHOPPING":
                            return True
                    except Exception:
                        continue
                if clicked:
                    return True
        except Exception:
            continue
    return False


def resolve_continue_shopping(driver, attempts: int = 6) -> bool:
    handled = False
    for _ in range(max(1, attempts)):
        if page_state(driver) != "CONTINUE_SHOPPING":
            return handled
        clicked = dismiss_continue_shopping(driver)
        handled = handled or clicked
        time.sleep(1.2 if clicked else 0.8)
        if page_state(driver) != "CONTINUE_SHOPPING":
            return True
        try:
            driver.refresh()
        except Exception:
            pass
        time.sleep(1.5)
    return handled and page_state(driver) != "CONTINUE_SHOPPING"


def read_location_text(driver) -> str:
    for by, selector in [
        (By.ID, "nav-global-location-popover-link"),
        (By.ID, "glow-ingress-line2"),
        (By.ID, "glow-ingress-block"),
        (By.ID, "nav-global-location-slot"),
    ]:
        try:
            value = clean(driver.find_element(by, selector).text)
            if value:
                return value
        except Exception:
            continue
    return ""


def location_is_us(location_text: str) -> bool:
    lowered = clean(location_text).lower()
    return bool(re.search(r"\b\d{5}\b", lowered)) or "united states" in lowered


def browser_session(driver) -> requests.Session:
    session = requests.Session()
    for cookie in driver.get_cookies():
        session.cookies.set(
            cookie["name"], cookie["value"],
            domain=cookie.get("domain") or "www.amazon.com",
            path=cookie.get("path") or "/",
        )
    try:
        user_agent = clean(driver.execute_script("return navigator.userAgent"))
    except Exception:
        user_agent = ""
    session.headers.update({"Accept-Language": "en-US,en;q=0.9"})
    if user_agent:
        session.headers["User-Agent"] = user_agent
    return session


def apply_zip_via_ajax(driver, zip_code: str) -> bool:
    try:
        source = driver.page_source or ""
        token_match = re.search(r'anti-csrftoken-a2z&quot;:&quot;([^&]+)&quot;', source)
        fallback_match = re.search(r'id="glowValidationToken"[^>]*value="([^"]+)"', source)
        token = token_match.group(1) if token_match else (fallback_match.group(1) if fallback_match else "")
        session = browser_session(driver)
        response = session.post(
            f"{AMAZON_ORIGIN}/gp/delivery/ajax/address-change.html",
            headers={
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "Origin": AMAZON_ORIGIN,
                "Referer": f"{AMAZON_ORIGIN}/",
                "anti-csrftoken-a2z": token,
                "X-Requested-With": "XMLHttpRequest",
            },
            data={
                "locationType": "LOCATION_INPUT",
                "zipCode": zip_code,
                "storeContext": "generic",
                "deviceType": "web",
                "pageType": "Gateway",
                "actionSource": "glow",
                "almBrandId": "undefined",
            },
            timeout=30,
        )
        if response.status_code != 200:
            return False
        body = response.json()
        updated = bool(body.get("successful") and body.get("isAddressUpdated"))
        if updated:
            # requests receives the address cookies; copy them back into the
            # Selenium browser or the next SERP still uses the old country.
            for cookie in session.cookies:
                try:
                    driver.add_cookie({
                        "name": cookie.name,
                        "value": cookie.value,
                        "path": cookie.path or "/",
                        "domain": cookie.domain or ".amazon.com",
                    })
                except Exception:
                    continue
        return updated
    except Exception:
        return False


def apply_zip_via_ui(driver, zip_code: str) -> bool:
    try:
        trigger = WebDriverWait(driver, 12).until(
            lambda current: current.find_element(By.ID, "nav-global-location-popover-link")
        )
        driver.execute_script("arguments[0].click();", trigger)
        WebDriverWait(driver, 10).until(
            lambda current: current.find_elements(By.ID, "GLUXZipUpdateInput")
        )
    except Exception:
        return False
    input_selectors = [
        (By.ID, "GLUXZipUpdateInput"),
        (By.CSS_SELECTOR, "input[aria-label*='zip code' i]"),
        (By.XPATH, "//input[contains(translate(@placeholder, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'zip code') or contains(translate(@aria-label, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'zip code')]"),
    ]
    zip_input = None
    for by, selector in input_selectors:
        try:
            for element in driver.find_elements(by, selector):
                if (element.tag_name or "").lower() == "input" and (element.get_attribute("type") or "").lower() in {"text", "tel", "search", ""}:
                    zip_input = element
                    break
            if zip_input is not None:
                break
        except Exception:
            continue
    if zip_input is None:
        return False
    try:
        zip_input.clear()
        zip_input.send_keys(zip_code)
        time.sleep(0.5)
    except Exception:
        return False
    try:
        apply_input = driver.find_element(By.CSS_SELECTOR, "#GLUXZipUpdate input[type='submit']")
        driver.execute_script("arguments[0].click();", apply_input)
    except Exception:
        apply_selectors = [
            (By.ID, "GLUXZipUpdate"),
            (By.XPATH, "//span[normalize-space()='Apply']/ancestor::*[self::button or self::span][1]"),
            (By.XPATH, "//input[@type='submit' and contains(@aria-labelledby, 'GLUXZipUpdate')]"),
        ]
        if not click_first_visible(driver, apply_selectors):
            return False
    time.sleep(2)
    # Amazon may show an intermediate country confirmation after accepting a
    # US ZIP. Its real submit input is visually hidden, so Selenium's normal
    # visibility check skips it; dispatch the click through the DOM instead.
    try:
        confirms = driver.find_elements(By.ID, "GLUXConfirmClose")
        if confirms:
            driver.execute_script("arguments[0].click();", confirms[0])
            time.sleep(2)
    except Exception:
        pass
    # Existing US sessions normally show Done directly; new international
    # sessions can show Continue first and Done after it.
    click_first_visible(driver, [
        (By.XPATH, "//button[normalize-space()='Done']"),
        (By.XPATH, "//span[normalize-space()='Done']/ancestor::*[self::button or self::span][1]"),
        (By.XPATH, "//*[self::button or self::input or self::span][contains(translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'done')]"),
    ])
    time.sleep(2)
    try:
        navigate(driver, AMAZON_ORIGIN)
        time.sleep(2)
    except Exception:
        pass
    return location_is_us(read_location_text(driver))


def set_us_location(driver, zip_code: str = REFERENCE_ZIP) -> bool:
    for _ in range(3):
        try:
            if not navigate(driver, AMAZON_ORIGIN):
                continue
            resolve_continue_shopping(driver)
            time.sleep(1.5)
            if location_is_us(read_location_text(driver)):
                return True
            if apply_zip_via_ajax(driver, zip_code):
                if not navigate(driver, AMAZON_ORIGIN):
                    continue
                resolve_continue_shopping(driver)
                time.sleep(1.5)
                if location_is_us(read_location_text(driver)):
                    return True
            if apply_zip_via_ui(driver, zip_code):
                return True
        except Exception:
            pass
        time.sleep(1)
    return False


def element_text(card, selectors: list[str]) -> str:
    for selector in selectors:
        try:
            elements = card.find_elements(By.CSS_SELECTOR, selector)
            if elements:
                value = clean(elements[0].text or elements[0].get_attribute("aria-label") or elements[0].get_attribute("textContent"))
                if value:
                    return value
        except Exception:
            continue
    return ""


def element_attribute(card, selectors: list[str], attribute: str) -> str:
    for selector in selectors:
        try:
            elements = card.find_elements(By.CSS_SELECTOR, selector)
            if elements:
                value = clean(elements[0].get_attribute(attribute))
                if value:
                    return value
        except Exception:
            continue
    return ""


def extract_cards(
    driver,
    query: str,
    page: int,
    start_rank: int,
    limit: int,
    filter_profile: dict[str, Any] | None = None,
    anchor_keyword: str = "",
    diagnostics: dict[str, int] | None = None,
    product_type: str = "standard-t-shirt",
    risk_terms: list[str] | None = None,
) -> list[Candidate]:
    cards = driver.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]')
    stats = diagnostics if diagnostics is not None else {}
    stats["cardsScanned"] = len(cards)
    candidates: list[Candidate] = []
    for index, card in enumerate(cards[: max(limit * 8, 48)]):
        raw_text = clean(card.text)
        ad_href = element_attribute(card, ["a[href*='/sspa/click']", "a[href*='sponsored-ads.amazon']"], "href")
        if re.search(r"/sspa/click|sponsored-ads\.amazon\.|slredirect", ad_href, re.I) or re.search(r"\bSponsored\b", raw_text, flags=re.IGNORECASE):
            stats["sponsoredRejected"] = stats.get("sponsoredRejected", 0) + 1
            continue
        # New Amazon cards put the BRAND in h2 and the real title in a
        # sibling line-clamped link. Prefer that observed product-title link.
        title = element_text(card, ["a.s-line-clamp-3", "a.s-line-clamp-2", "h2 a span", "h2 span", '[data-cy="title-recipe"] h2'])
        if not title or not matches_product_title(title, product_type):
            stats["productTypeRejected"] = stats.get("productTypeRejected", 0) + 1
            continue
        lines = [clean(line) for line in (card.text or "").splitlines() if clean(line)]
        noise = [
            r"^\+\d+\s+other colors/patterns$", r"^(see options|limited time deal)$",
            r"^(free delivery|or fastest delivery|delivery|list:|\$\d)",
            r"^\d+(?:\.\d+)?\s*out of 5", r"^\(\d+\)$", r"^(join prime|prime)$",
        ]
        filtered_lines = [line for line in lines if not any(re.search(pattern, line, flags=re.IGNORECASE) for pattern in noise)]
        brand = filtered_lines[0] if filtered_lines and filtered_lines[0] != title else ""
        if risk_terms and risk_reason(title, brand, risk_terms):
            stats["riskRejected"] = stats.get("riskRejected", 0) + 1
            continue
        if not matches_query(query, title, brand, filter_profile, anchor_keyword):
            stats["queryMismatchRejected"] = stats.get("queryMismatchRejected", 0) + 1
            continue
        signals = extract_market_signals(card, raw_text)
        asin = clean(card.get_attribute("data-asin"))
        href = canonical_product_url(
            asin,
            element_attribute(card, ["h2 a", "a.a-link-normal.s-line-clamp-2"], "href"),
        )
        image = element_attribute(card, ["img.s-image"], "src")
        if not asin and not href:
            continue
        candidate = Candidate(
            productId=asin,
            productUrl=href,
            imageUrl=image,
            originalImageUrl=original_amazon_image_url(image),
            title=title,
            brand=brand,
            rank=start_rank + index,
            query=query,
            page=page,
            isMerch=None,
            price=signals["price"],
            reviewCount=signals["reviewCount"],
            sales30d=signals["sales30d"],
            rating=signals["rating"],
            directCompetitorCount=None,
            filterProfile=filter_profile.get("id") if filter_profile else None,
            passesFilter=None,
            filterFailures=[],
        )
        if not passes_serp_prefilter(candidate, filter_profile or {}):
            stats["profilePrefilterRejected"] = stats.get("profilePrefilterRejected", 0) + 1
            if candidate.sales30d is None:
                stats["salesSignalMissing"] = stats.get("salesSignalMissing", 0) + 1
            continue
        candidates.append(candidate)
        if len(candidates) >= limit:
            break
    return candidates


def wait_for_search_cards_stable(driver, timeout_seconds: int = 14) -> int:
    """Wait for Amazon's client-rendered result grid instead of reading its first hydration chunk."""
    started_at = time.time()
    deadline = time.time() + max(3, timeout_seconds)
    last_count = -1
    stable_reads = 0
    best_count = 0
    scroll_stage = 0
    while time.time() < deadline:
        try:
            count = len(driver.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]'))
        except WebDriverException:
            break
        best_count = max(best_count, count)
        stable_reads = stable_reads + 1 if count == last_count and count > 0 else 0
        last_count = count
        # A normal desktop Merch page commonly exposes 40–48 cards. For shorter
        # pages, four unchanged reads are enough to avoid waiting the full timeout.
        if (count >= 40 and stable_reads >= 1) or (stable_reads >= 5 and time.time() - started_at >= 3):
            break
        try:
            if scroll_stage == 0 and count > 0:
                driver.execute_script("window.scrollTo(0, Math.floor(document.body.scrollHeight * 0.65));")
                scroll_stage = 1
            elif scroll_stage == 1:
                driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")
                scroll_stage = 2
        except WebDriverException:
            pass
        time.sleep(0.55)
    try:
        driver.execute_script("window.scrollTo(0, 0);")
    except WebDriverException:
        pass
    return best_count


def enrich_candidate_from_pdp(driver, candidate: Candidate, verification_wait: int = 45) -> str:
    if not navigate(driver, candidate.productUrl):
        return "NAVIGATION_ERROR"
    resolve_continue_shopping(driver)
    state = page_state(driver)
    if state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
        deadline = time.time() + verification_wait
        while time.time() < deadline and page_state(driver) in {"CAPTCHA", "CONTINUE_SHOPPING"}:
            time.sleep(1)
        state = page_state(driver)
    if state != "OK":
        return state
    try:
        WebDriverWait(driver, 12).until(lambda current: current.find_elements(By.CSS_SELECTOR, "#productTitle"))
    except Exception:
        pass
    time.sleep(1.2)
    title = element_text(driver, ["#productTitle"])
    if not title:
        return "PDP_CONTENT_MISSING"
    candidate.title = title
    brand = element_text(driver, ["#bylineInfo", "#brand"])
    if brand:
        candidate.brand = clean(re.sub(r"^(Visit the |Brand:\s*)| Store$", "", brand, flags=re.I))
    image = element_attribute(driver, ["#landingImage", "#imgBlkFront"], "data-old-hires") or element_attribute(driver, ["#landingImage", "#imgBlkFront"], "src")
    if image:
        candidate.imageUrl = image
        candidate.originalImageUrl = original_amazon_image_url(image)
    price_text = element_text(driver, [
        "#corePrice_feature_div .a-offscreen",
        "#corePriceDisplay_desktop_feature_div .a-offscreen",
        "#apex_desktop .priceToPay .a-offscreen",
        "#apex_desktop .a-price .a-offscreen",
    ])
    price_match = re.search(r"\$\s*([\d,.]+)", price_text)
    if price_match:
        candidate.price = float(price_match.group(1).replace(",", ""))
    review_text = element_text(driver, ["#acrCustomerReviewText"])
    review_count = numeric_count(review_text)
    if review_count is not None:
        candidate.reviewCount = review_count
    rating_text = element_text(driver, ['span[data-hook="rating-out-of-text"]', "#acrPopover"])
    rating_match = re.search(r"([0-5](?:\.\d+)?)\s+out of", rating_text, flags=re.IGNORECASE)
    if rating_match:
        candidate.rating = float(rating_match.group(1))
    sales_text = element_text(driver, ["#socialProofingAsinFaceout_feature_div .social-proofing-faceout", ".social-proofing-faceout"])
    sales_match = re.search(r"([\d,.]+\s*[KkMm]?)\+?\s+bought in past month", sales_text, flags=re.IGNORECASE)
    if sales_match:
        candidate.sales30d = numeric_count(sales_match.group(1))
    parsed_url = urllib.parse.urlparse(driver.current_url)
    params = urllib.parse.parse_qs(parsed_url.query)
    # Only the primary product's branding can prove Merch. Logos in sponsored
    # recommendations must not turn a normal shirt/ornament into a Merch product.
    has_merch_logo = bool(driver.find_elements(By.CSS_SELECTOR, '#merchByAmazonBranding_feature_div img, #merchByAmazonBranding_feature_div [aria-label*="Merch on Demand"]'))
    token = (params.get("customizationToken") or [""])[0]
    candidate.isMerch = token.startswith("MC_Assembly_") or has_merch_logo
    return "OK"


def exact_title_competitor_count(driver, title: str, verification_wait: int = 45, product_type: str = "standard-t-shirt", evidence: dict | None = None) -> tuple[int | None, str]:
    if evidence is not None:
        evidence["relation"] = "eq"
    state, _search_mode = load_search_page(driver, f'"{clean(title)}"', 1, verification_wait, product_type=product_type)
    if state == "NO_RESULTS":
        return 0, "OK"
    if state != "OK":
        return None, state
    try:
        WebDriverWait(driver, 10).until(
            lambda current: current.find_elements(By.CSS_SELECTOR, '[data-component-type="s-search-result"]')
            or re.search(r"\bresults?\b", current.page_source or "", flags=re.IGNORECASE)
        )
    except Exception:
        pass
    try:
        body_text = driver.find_element(By.TAG_NAME, "body").text
    except Exception:
        body_text = ""
    count, relation = parse_result_count_evidence(body_text)
    if evidence is not None:
        evidence["relation"] = relation
    if count is None and re.search(r"\bno results for\b", body_text, flags=re.IGNORECASE):
        count = 0
    return count, "OK"


def collect_related_products(driver, sources: list[Candidate], config: dict, statuses: list[dict], verify_wait: int) -> tuple[list[Candidate], bool]:
    profile = config.get("filterProfile") or {}
    product_type = config.get("productProfile", "standard-t-shirt")
    risk_terms = config.get("relatedRiskTerms") or []
    limit = min(800, max(1, int(config.get("limit", 30))))
    found, by_asin = [], {}
    # A bounded, one-hop traversal. No recursive mining or clicking ad links.
    for source_index, source in enumerate(sources, 1):
        if len(found) >= limit:
            break
        if risk_reason(source.title, source.brand, risk_terms):
            statuses.append({"stage": "RELATED_SOURCE", "productId": source.productId, "status": "SOURCE_RISK_REJECTED"})
            continue
        state = enrich_candidate_from_pdp(driver, source, min(60, verify_wait))
        if state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
            statuses.append({"stage": "RELATED_SOURCE", "status": state, "productId": source.productId})
            return found, True
        if state != "OK":
            statuses.append({"stage": "RELATED_SOURCE", "status": state, "productId": source.productId})
            continue
        if risk_reason(source.title, source.brand, risk_terms):
            statuses.append({"stage": "RELATED_SOURCE", "status": "SOURCE_RISK_REJECTED", "productId": source.productId})
            continue
        # Lazy-load only the named block, never product/ad links.
        driver.execute_script("""
          const anchor=document.querySelector('#sp_detail,[data-feature-name="sp_detail"]')
            || document.querySelector('#voyagerAccordian_feature_div,#feature-bullets,#productOverview_feature_div,#centerCol');
          if(anchor) anchor.scrollIntoView({block:'end'});
          else window.scrollBy(0,800);
        """)
        try:
            scroll_steps = 0
            def related_heading_ready(current):
                nonlocal scroll_steps
                headings = current.find_elements(By.XPATH,
                    "//*[self::h2 or self::h3 or @role='heading'][contains(normalize-space(.), 'Products related to this item') or contains(normalize-space(.), 'Deals on related products') or contains(normalize-space(.), 'Related products with free delivery')]")
                if not headings and scroll_steps < 4:
                    # The recommendation placeholder can be just below the
                    # details fold; its lazy loader needs to enter the viewport.
                    current.execute_script("window.scrollBy(0, 400);")
                    scroll_steps += 1
                return headings
            heading = WebDriverWait(driver, 15, poll_frequency=0.75).until(related_heading_ready)
        except Exception:
            heading = []
        if heading:
            driver.execute_script("arguments[0].scrollIntoView({block:'center'});", heading[0])
            time.sleep(1.5)
        block = driver.execute_script(RELATED_BLOCK_SCRIPT) or {"status": "RELATED_BLOCK_NOT_FOUND", "items": []}
        first_items = block.get("items") or []
        if block.get("status") == "OK" and 0 < len(first_items) < 8:
            # A desktop carousel can display seven cards. Read only the missing
            # positions on its next page, not an extra eight products.
            before = [item.get("productId") for item in first_items]
            paging = driver.execute_script(RELATED_BLOCK_SCRIPT, "NEXT_PAGE") or {}
            if paging.get("status") == "PAGED":
                def next_page_ready(current):
                    current_block = current.execute_script(RELATED_BLOCK_SCRIPT) or {}
                    items = current_block.get("items") or []
                    return current_block if items and any(item.get("productId") for item in items) and [item.get("productId") for item in items] != before else False
                try:
                    next_block = WebDriverWait(driver, 8).until(next_page_ready)
                    if isinstance(next_block, dict):
                        combined = first_items + [{**item, "position": len(first_items)+index+1} for index,item in enumerate(next_block.get("items") or [])]
                        block["items"] = combined[:8]
                except Exception:
                    pass  # Preserve the available first-page items.
        diagnostics = {}
        rows = select_related_rows(block, risk_terms, source.productId, diagnostics, allow_sponsored=True)
        status = {"stage": "RELATED_SOURCE", "productId": source.productId, "sourceIndex": source_index,
                  "sourceTitle": source.title, "heading": block.get("heading"),
                  "blockDiagnostics": block.get("diagnostics"),
                  "sourceTotal": len(sources), "status": block.get("status"), "reason": block.get("reason"), "found": 0, **diagnostics}
        statuses.append(status)
        for raw in rows:
            asin = raw["productId"]
            audit = next(item for item in status["items"] if item["productId"] == asin and item["decision"] == "PENDING_PDP")
            if asin in by_asin:
                audit.update(decision="DUPLICATE", reason="ALREADY_ACCEPTED_FROM_OTHER_SOURCE")
                previous = by_asin[asin]
                if source.productId not in previous.relatedSourceProductIds:
                    previous.relatedSourceProductIds.append(source.productId)
                status["duplicatesRejected"] = status.get("duplicatesRejected", 0) + 1
                continue
            # Card captions can be truncated or omit the product suffix. Check
            # the full primary PDP title instead of rejecting valid tees here.
            candidate = Candidate(productId=asin, productUrl=canonical_product_url(asin), imageUrl=raw["imageUrl"],
                originalImageUrl=original_amazon_image_url(raw["imageUrl"]), title=raw["title"], brand=raw.get("brand", ""),
                rank=len(found)+1, query=source.query, page=source.page, isMerch=None, price=None, reviewCount=None,
                sales30d=None, rating=None, directCompetitorCount=None, filterProfile=profile.get("id"),
                passesFilter=None, filterFailures=[], relatedSourceProductIds=[source.productId], relatedPosition=raw.get("position"), relatedSponsored=bool(raw.get("sponsored")))
            state = enrich_candidate_from_pdp(driver, candidate, min(60, verify_wait))
            if state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
                audit.update(decision="INTERRUPTED", reason=state)
                status["status"] = state
                return found, True
            reason = risk_reason(candidate.title, candidate.brand, risk_terms)
            if state != "OK" or candidate.isMerch is not True or not matches_product_title(candidate.title, product_type) or reason:
                failure = reason or (state if state != "OK" else "NOT_MERCH" if candidate.isMerch is not True else "WRONG_PRODUCT_TYPE")
                audit.update(decision="REJECTED", reason=failure, title=candidate.title, brand=candidate.brand)
                status["pdpRejected"] = status.get("pdpRejected", 0) + 1
                continue
            if profile.get("id") in {"focused", "exact_phrase"} and not matches_query(source.query, candidate.title, candidate.brand, profile, config.get("anchorKeyword", "")):
                audit.update(decision="REJECTED", reason="QUERY_PROFILE_MISMATCH")
                status["queryMismatchRejected"] = status.get("queryMismatchRejected", 0) + 1
                continue
            if not passes_market_profile(candidate, profile):
                audit.update(decision="REJECTED", reason="MARKET_PROFILE_MISMATCH")
                status["profileRejected"] = status.get("profileRejected", 0) + 1
                continue
            found.append(candidate)
            audit.update(decision="ACCEPTED", title=candidate.title, brand=candidate.brand)
            by_asin[asin] = candidate
            status["found"] += 1
            if len(found) >= limit:
                break
            time.sleep(0.5)
    return found, False


def create_driver(headless: bool = False):
    options = EdgeOptions()
    options.use_chromium = True
    # Full load can wait indefinitely for an ad/iframe. Returning at DOM ready
    # lets the explicit title/cards/related waits finish without window.stop()
    # aborting recommendation requests on otherwise usable product pages.
    options.page_load_strategy = "eager"
    options.add_argument("--disable-blink-features=AutomationControlled")
    options.add_argument("--window-size=1600,1200")
    options.add_argument("--log-level=3")
    # Keep Edge's real UA/client hints. A frozen Chrome UA that disagrees with
    # the running Edge version makes Amazon return Dogs/Sorry error pages.
    if headless:
        options.add_argument("--headless=new")
    return webdriver.Edge(options=options)


def collect(config: dict[str, Any]) -> dict[str, Any]:
    queries = [clean(item) for item in config.get("queries", []) if clean(item)][:6]
    search_urls = [clean(item) for item in config.get("searchUrls", []) if clean(item)][:6]
    if not queries and not search_urls:
        raise ValueError("At least one query is required")
    pages = min(10, max(1, int(config.get("pages", 2))))
    related = config.get("collectionMode") == "related_products"
    source_limit = min(100, max(1, int(config.get("sourceListingLimit", config.get("limit", 30)))))
    limit = source_limit * 8 if related else min(100, max(1, int(config.get("limit", 30))))
    verify_wait = min(180, max(15, int(config.get("verificationWaitSeconds", 90))))
    filter_profile = config.get("filterProfile") or {}
    product_profile = resolve_product_profile(config.get("productProfile", "standard-t-shirt"))
    anchor_keyword = clean(config.get("anchorKeyword"))
    driver = None
    collected: list[Candidate] = []
    statuses: list[dict[str, Any]] = []
    blocked = False
    try:
        driver = create_driver(bool(config.get("headless", False)))
        location_ready = set_us_location(driver)
        location_text = read_location_text(driver)
        if not location_ready:
            return {
                "status": "BLOCKED",
                "blocked": True,
                "locationReady": False,
                "locationText": location_text,
                "referenceZip": REFERENCE_ZIP,
                "productProfile": product_profile["id"],
                "productLabel": product_profile["label"],
                "filterProfile": filter_profile.get("id", "balanced"),
                "filterProfileLabel": filter_profile.get("label", "Cân bằng"),
                "total": 0,
                "queries": queries,
                "pages": pages,
                "statuses": [{"stage": "LOCATION", "status": "US_ZIP_NOT_CONFIRMED"}],
                "items": [],
            }
        seen: set[str] = set()
        potential_profile = filter_profile.get("id", "").startswith("potential_")
        scan_limit = source_limit if related else min(100, max(limit, limit * 2 if potential_profile else limit))
        targets = list(zip(queries, search_urls)) if search_urls else [(query, None) for query in queries]
        for query, search_url in targets:
            if len(collected) >= scan_limit or blocked:
                break
            for page_offset in range(pages):
                page = page_offset + 1
                state, search_mode = (load_search_result_page(driver, search_url, page_offset, verify_wait)
                    if search_url else load_search_page(driver, query, page, verify_wait, config.get("sort", "featured"), product_profile["id"]))
                if state != "OK":
                    statuses.append({"query": query, "searchUrl": search_url, "page": page, "status": state, "searchMode": search_mode})
                    blocked = state in {"CAPTCHA", "CONTINUE_SHOPPING"}
                    if blocked:
                        break
                    continue
                stable_card_count = wait_for_search_cards_stable(driver)
                diagnostics: dict[str, int] = {}
                found = extract_cards(
                    driver, query, page, ((page - 1) * 48) + 1, scan_limit - len(collected),
                    {"id": "balanced"} if related else filter_profile, anchor_keyword, diagnostics, product_type=product_profile["id"],
                    risk_terms=config.get("relatedRiskTerms") if related else None,
                )
                added = 0
                for candidate in found:
                    identity = candidate.productId or candidate.productUrl
                    if identity and identity not in seen:
                        seen.add(identity)
                        collected.append(candidate)
                        added += 1
                statuses.append({"query": query, "searchUrl": search_url, "page": page, "status": "OK", "searchMode": search_mode, "found": added, "stableCardCount": stable_card_count, **diagnostics})
                if len(collected) >= scan_limit:
                    break
        serp_candidate_count = len(collected)
        if related and collected and not blocked:
            collected, blocked = collect_related_products(driver, collected, config, statuses, verify_wait)
        if potential_profile and collected and not blocked and not related:
            enriched: list[Candidate] = []
            for index, candidate in enumerate(collected, start=1):
                pdp_state = enrich_candidate_from_pdp(driver, candidate, min(60, verify_wait))
                if pdp_state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
                    statuses.append({
                        "stage": "PDP_VERIFICATION", "index": index, "total": len(collected),
                        "productId": candidate.productId, "status": pdp_state,
                    })
                    blocked = True
                    break
                candidate.filterFailures = market_filter_failures(candidate, filter_profile, require_competition=False)
                statuses.append({
                    "stage": "PDP_VERIFICATION", "index": index, "total": len(collected),
                    "productId": candidate.productId, "status": pdp_state,
                    "isMerch": candidate.isMerch, "price": candidate.price, "reviewCount": candidate.reviewCount,
                    "sales30d": candidate.sales30d, "rating": candidate.rating, "filterFailures": candidate.filterFailures,
                })
                if not candidate.filterFailures:
                    enriched.append(candidate)
            collected = enriched
        competition_required = any(filter_profile.get(field) is not None for field in COMPETITION_FIELDS)
        if competition_required and collected and not blocked:
            checked: list[Candidate] = []
            for index, candidate in enumerate(collected, start=1):
                evidence = {}
                count, competition_state = exact_title_competitor_count(driver, candidate.title, min(60, verify_wait), product_type=product_profile["id"], evidence=evidence)
                candidate.directCompetitorCount = count
                candidate.directCompetitorCountRelation = evidence.get("relation", "eq")
                statuses.append({
                    "stage": "EXACT_TITLE_COMPETITION", "index": index, "total": len(collected),
                    "productId": candidate.productId, "count": count, "relation": candidate.directCompetitorCountRelation, "status": competition_state,
                })
                if competition_state in {"CAPTCHA", "CONTINUE_SHOPPING"}:
                    blocked = True
                    break
                candidate.filterFailures = market_filter_failures(candidate, filter_profile, require_competition=True)
                candidate.passesFilter = not candidate.filterFailures
                statuses[-1]["passesFilter"] = candidate.passesFilter
                statuses[-1]["filterFailures"] = candidate.filterFailures
                if candidate.passesFilter:
                    checked.append(candidate)
                time.sleep(0.35)
            collected = checked
        elif potential_profile:
            for candidate in collected:
                candidate.filterFailures = market_filter_failures(candidate, filter_profile, require_competition=competition_required)
                candidate.passesFilter = not candidate.filterFailures
        if potential_profile:
            # In particular, a verification interruption must not leak related
            # products whose required exact-title check never completed.
            collected = [candidate for candidate in collected if candidate.passesFilter is True]
        # Filtering preserves Amazon's requested order; do not re-rank by sales.
        collected = collected[:limit]
        cards_scanned = sum(int(item.get("cardsScanned", 0) or 0) for item in statuses)
        return {
            "status": "BLOCKED" if blocked else "OK",
            "blocked": blocked,
            "locationReady": location_ready,
            "locationText": location_text,
            "referenceZip": REFERENCE_ZIP,
            "productProfile": product_profile["id"],
            "productLabel": product_profile["label"],
            "filterProfile": filter_profile.get("id", "balanced"),
            "filterProfileLabel": filter_profile.get("label", "Cân bằng"),
            "collectionMode": "related_products" if related else "search_results",
            "relatedPerListing": 8 if related else None,
            "total": len(collected),
            "funnel": {
                "cardsScanned": cards_scanned,
                "serpCandidates": serp_candidate_count,
                "relatedSlotsRead": sum(int(item.get("relatedSlotsRead", 0)) for item in statuses),
                "relatedSponsoredBlocks": sum(int(item.get("relatedSponsoredBlocks", 0)) for item in statuses),
                "targetSourceListings": source_limit if related else None,
                "qualifiedCandidates": len(collected),
                "targetCandidates": limit,
                "targetReached": len(collected) >= limit,
            },
            "queries": queries,
            "searchUrls": search_urls,
            "pages": pages,
            "statuses": statuses,
            "items": [asdict(candidate) for candidate in collected],
        }
    except WebDriverException as error:
        return {"status": "ERROR", "blocked": False, "error": f"Edge WebDriver: {type(error).__name__}", "items": []}
    finally:
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass


def main() -> int:
    try:
        config = json.loads(sys.stdin.read() or "{}")
        print(json.dumps(collect(config), ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({"status": "ERROR", "error": str(error), "items": []}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
