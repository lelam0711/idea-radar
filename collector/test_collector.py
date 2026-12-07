import unittest
import urllib.parse
import json
from pathlib import Path
from unittest.mock import patch, MagicMock

from selenium.common.exceptions import TimeoutException

from amazon_merch_collector import Candidate, build_search_url, canonical_product_url, is_standard_tshirt, location_is_us, matches_query, navigate, original_amazon_image_url, page_state, parse_result_count, passes_market_profile, search_result_page_url, strong_query_tokens
from amazon_merch_collector import PRODUCT_PROFILES, matches_product_title, extract_cards, load_search_page, parse_result_count_evidence, collect


class FakePage:
    def __init__(self, title="", html="", url="https://www.amazon.com/s"):
        self.title = title
        self.page_source = html
        self.current_url = url


class SlowPage:
    def __init__(self):
        self.stopped = False

    def set_page_load_timeout(self, _seconds):
        pass

    def get(self, _url):
        raise TimeoutException("still loading")

    def execute_script(self, script):
        self.stopped = script == "window.stop();"


class CollectorRulesTest(unittest.TestCase):
    def test_accessory_category_and_sort_survive_dogs_fallback(self):
        driver = MagicMock()
        with patch("amazon_merch_collector.navigate", return_value=True) as navigation, patch(
            "amazon_merch_collector.resolve_continue_shopping"
        ), patch("amazon_merch_collector.page_state", side_effect=["DOGS_ERROR", "OK", "OK"]), patch(
            "amazon_merch_collector.WebDriverWait"
        ):
            self.assertEqual(load_search_page(driver, "funny cat tote bag", sort="price_high", product_type="tote-bag"), ("OK", "k-fallback"))
            self.assertEqual(navigation.call_count, 2)
            for index, call in enumerate(navigation.call_args_list):
                params = urllib.parse.parse_qs(urllib.parse.urlparse(call.args[1]).query)
                self.assertEqual(params["i"], ["aps"])
                self.assertNotIn("bbn", params)
                self.assertEqual(params["s"], ["price-desc-rank"])
                self.assertIn("hidden-keywords" if index == 0 else "k", params)

    def test_product_profiles_match_only_selected_product(self):
        samples = json.loads((Path(__file__).resolve().parent.parent / "test" / "fixtures" / "amazon-product-titles.json").read_text(encoding="utf-8"))
        for profile in PRODUCT_PROFILES:
            for sample in samples:
                self.assertEqual(matches_product_title(sample["title"], profile["id"]), sample["id"] == profile["id"])
            for hidden in (True, False):
                params = urllib.parse.parse_qs(urllib.parse.urlparse(build_search_url("funny cat", 2, hidden, "newest", profile["id"])).query)
                self.assertEqual(params["i"], [profile["index"]])
                self.assertEqual(params.get("bbn"), [profile["browseNode"]] if profile["browseNode"] else None)
                self.assertEqual(params["s"], ["date-desc-rank"])

    def test_card_extraction_uses_selected_product_instead_of_hardcoded_tshirt(self):
        samples = json.loads((Path(__file__).resolve().parent.parent / "test" / "fixtures" / "amazon-product-titles.json").read_text(encoding="utf-8"))
        class Card:
            def __init__(self, sample):
                self.text, self.asin = sample["title"], sample["id"]
            def get_attribute(self, _name):
                return self.asin
        class Driver:
            def find_elements(self, *_args):
                return [Card(sample) for sample in samples]
        with patch("amazon_merch_collector.element_text", side_effect=lambda card, _selectors: card.text), patch(
            "amazon_merch_collector.element_attribute", return_value="https://m.media-amazon.com/images/I/test.jpg"
        ), patch("amazon_merch_collector.extract_market_signals", return_value={"price": 19.99, "reviewCount": 10, "sales30d": 50, "rating": 4.5}):
            for profile in PRODUCT_PROFILES:
                items = extract_cards(Driver(), "funny cat", 1, 1, 30, product_type=profile["id"])
                self.assertEqual([item.productId for item in items], [profile["id"]])

    def test_all_amazon_sorts_survive_pagination_and_regular_keyword_fallback(self):
        sorts = {
            "featured": "relevanceblender", "price_low": "price-asc-rank", "price_high": "price-desc-rank",
            "reviews": "review-rank", "newest": "date-desc-rank", "best_sellers": "exact-aware-popularity-rank",
        }
        for sort, amazon_value in sorts.items():
            for hidden in (True, False):
                url = build_search_url("funny cat", page=2, hidden_keywords=hidden, sort=sort)
                params = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
                self.assertEqual(params["s"], [amazon_value])
                self.assertEqual(params["page"], ["2"])
                self.assertIn("hidden-keywords" if hidden else "k", params)
        for sort in ("relevance", "unknown"):
            self.assertIn("s=relevanceblender", build_search_url("cat", sort=sort))

    def test_builds_filtered_merch_url(self):
        url = build_search_url("funny teacher shirt", page=2)
        self.assertIn("i=fashion-novelty", url)
        self.assertIn("bbn=12035955011", url)
        self.assertIn("rh=p_6%3AATVPDKIKX0DER", url)
        self.assertIn("hidden-keywords=funny+teacher+shirt", url)

    def test_builds_regular_keyword_fallback_for_dogs_error(self):
        url = build_search_url("cat meme fella fart shirt", page=1, hidden_keywords=False)
        self.assertIn("k=cat+meme+fella+fart+shirt", url)
        self.assertNotIn("hidden-keywords", url)
        self.assertNotIn("page=1", url)

    def test_paginates_a_pasted_search_url_without_losing_filters(self):
        source = "https://www.amazon.com/s?k=funny+frog+shirt&i=fashion-novelty&s=date-desc-rank&rh=p_6%3AATVPDKIKX0DER&qid=123"
        second = search_result_page_url(source, 1)
        self.assertIn("k=funny+frog+shirt", second)
        self.assertIn("s=date-desc-rank", second)
        self.assertIn("rh=p_6%3AATVPDKIKX0DER", second)
        self.assertIn("page=2", second)
        self.assertIn("ref=sr_pg_2", second)
        self.assertNotIn("qid=", second)

    def test_rejects_non_amazon_search_urls(self):
        with self.assertRaises(ValueError):
            search_result_page_url("https://example.com/s?k=shirt", 0)

    def test_classifies_amazon_error_and_real_empty_pages(self):
        self.assertEqual(page_state(FakePage(title="Sorry! Something went wrong!")), "SORRY_ERROR")
        self.assertEqual(page_state(FakePage(url="https://www.amazon.com/dogsofamazon")), "DOGS_ERROR")
        self.assertEqual(page_state(FakePage(html="No results for your search query in Clothing.")), "NO_RESULTS")

    def test_stops_a_page_that_never_finishes_loading(self):
        page = SlowPage()
        self.assertTrue(navigate(page, "https://www.amazon.com/s", timeout_seconds=10))
        self.assertTrue(page.stopped)

    def test_accepts_only_standard_tshirt_titles(self):
        self.assertTrue(is_standard_tshirt("Funny Teacher Apple Retro T-Shirt"))
        self.assertFalse(is_standard_tshirt("Funny Teacher Long Sleeve T-Shirt"))
        self.assertFalse(is_standard_tshirt("Funny Teacher Pullover Hoodie"))

    def test_relevance_ignores_negative_query_terms(self):
        self.assertNotIn("hoodie", strong_query_tokens("funny teacher shirt -hoodie"))
        self.assertTrue(matches_query("funny teacher shirt -hoodie", "Funny Teacher Apple T-Shirt"))

    def test_query_match_respects_filter_profiles(self):
        self.assertTrue(matches_query("silly goose first birthday shirt", "Silly Goose Party T-Shirt", filter_profile={"minStrongMatches": 1}))
        self.assertFalse(matches_query("silly goose first birthday shirt", "Silly Goose Party T-Shirt", filter_profile={"minStrongMatches": 2, "minCoverage": 0.67}))
        self.assertTrue(matches_query("silly goose shirt", "Silly Goose Birthday T-Shirt", filter_profile={"exactAnchorPhrase": True}, anchor_keyword="silly goose"))
        self.assertFalse(matches_query("silly goose shirt", "Goose Birthday T-Shirt", filter_profile={"exactAnchorPhrase": True}, anchor_keyword="silly goose"))

    def test_both_competition_directions_trigger_exact_title_collection(self):
        for profile_id, bound, success_count in (
            ("potential_standard", "direct_competitor_count_max_inclusive", 999),
            ("potential_strict", "direct_competitor_count_min_inclusive", 1001),
        ):
            profile = {"id": profile_id, "is_merch_required": True, "price_min_exclusive": 15,
                       "sales_30d_required": True, "sales_30d_min": 50, bound: 1000}
            wrong_side = 1001 if profile_id == "potential_standard" else 999
            for count, expected in ((success_count, 1), (1000, 1), (wrong_side, 0), (None, 0)):
                candidate = Candidate("A", "u", "i", "oi", "Cat T-Shirt", "Brand", 1, "cat", 1,
                                      True, 19.99, None, 50, None, None, profile_id, None, [])
                with patch("amazon_merch_collector.create_driver", return_value=MagicMock()), patch(
                    "amazon_merch_collector.set_us_location", return_value=True
                ), patch("amazon_merch_collector.read_location_text", return_value="US 10001"), patch(
                    "amazon_merch_collector.load_search_page", return_value=("OK", "hidden-keywords")
                ), patch("amazon_merch_collector.wait_for_search_cards_stable", return_value=1), patch(
                    "amazon_merch_collector.extract_cards", return_value=[candidate]
                ), patch("amazon_merch_collector.enrich_candidate_from_pdp", return_value="OK"), patch(
                    "amazon_merch_collector.exact_title_competitor_count", return_value=(count, "OK")
                ) as competition, patch("amazon_merch_collector.time.sleep"):
                    result = collect({"queries": ["cat"], "pages": 1, "limit": 1, "filterProfile": profile})
                    self.assertEqual(competition.call_count, 1)
                    self.assertEqual(result["total"], expected)

    def test_parses_exact_title_result_count(self):
        self.assertEqual(parse_result_count("1-48 of 287 results for exact title"), 287)
        self.assertEqual(parse_result_count("312 results for exact title"), 312)
        self.assertIsNone(parse_result_count("results for exact title"))
        self.assertEqual(parse_result_count_evidence("1-48 of over 1,000 results for exact title"), (1000, "gt"))
        self.assertEqual(parse_result_count_evidence("over 1,000 results for exact title"), (1000, "gt"))
        self.assertEqual(parse_result_count_evidence("1,000+ results for exact title"), (1000, "gte"))
        self.assertEqual(parse_result_count_evidence("1-48 of 1,000 results for exact title"), (1000, "eq"))

    def test_50_plus_price_and_monthly_sales_boundaries(self):
        profile = {
            "id": "potential_50_plus", "is_merch_required": True,
            "price_min_exclusive": 15, "sales_30d_required": True, "sales_30d_min": 50,
        }
        candidate = Candidate("A", "u", "i", "oi", "Cat T-Shirt", "Brand", 1, "cat", 1,
                              True, 15.01, None, 50, None, None, "potential_50_plus", None, [])
        self.assertTrue(passes_market_profile(candidate, profile, require_competition=True))
        candidate.reviewCount, candidate.rating = 10000, 1.0
        self.assertTrue(passes_market_profile(candidate, profile, require_competition=True))
        candidate.price = 15
        self.assertFalse(passes_market_profile(candidate, profile))
        candidate.price = 19.99
        for sales in (49, 0, None):
            candidate.sales30d = sales
            self.assertFalse(passes_market_profile(candidate, profile))
        candidate.sales30d = 50
        candidate.price = None
        self.assertFalse(passes_market_profile(candidate, profile))

    def test_product_url_can_be_derived_from_asin(self):
        self.assertEqual(canonical_product_url("B0DEMO1234"), "https://www.amazon.com/dp/B0DEMO1234")
        self.assertEqual(canonical_product_url("B0DEMO1234", "https://www.amazon.com/tracked"), "https://www.amazon.com/dp/B0DEMO1234")

    def test_removes_amazon_thumbnail_resize_suffix(self):
        self.assertEqual(
            original_amazon_image_url("https://m.media-amazon.com/images/I/demo._AC_UL320_.jpg"),
            "https://m.media-amazon.com/images/I/demo.jpg",
        )

    def test_preserves_composite_mockup_layers(self):
        layers = "2140%2C2000%7C815I%2BzC9xuL.png%7C0%2C0%2C2140%2C2000%2B0.0%2C0.0%2C2140.0%2C2000.0"
        sized = f"https://m.media-amazon.com/images/I/B1pppR4gVKL.*CLa%7C{layers}*._AC_SX466_.png"
        self.assertEqual(original_amazon_image_url(sized), f"https://m.media-amazon.com/images/I/B1pppR4gVKL._CLa%7C{layers}._AC_SX1000_.png")

    def test_recognizes_us_delivery_location(self):
        self.assertTrue(location_is_us("Delivering to New York 10001"))
        self.assertTrue(location_is_us("United States"))
        self.assertFalse(location_is_us("Delivering to Vietnam"))


if __name__ == "__main__":
    unittest.main()
