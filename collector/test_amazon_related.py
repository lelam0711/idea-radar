import unittest
from unittest.mock import patch
from amazon_related import select_related_rows, risk_reason, product_asin_from_link
from amazon_merch_collector import Candidate, collect_related_products, extract_cards, enrich_candidate_from_pdp, matches_product_title, create_driver

def raw(asin, **updates):
    return {"productId": asin, "title": "Funny Christmas Cat T-Shirt", "brand": "Cat Clothing", "imageUrl": "https://example.com/cat.png", "href": "https://www.amazon.com/dp/" + asin, "position": 1, **updates}

class RelatedTests(unittest.TestCase):
    def test_browser_does_not_wait_for_every_ad_before_primary_content(self):
        with patch("amazon_merch_collector.webdriver.Edge") as edge:
            create_driver()
            self.assertEqual(edge.call_args.kwargs["options"].page_load_strategy, "eager")

    def test_truncated_caption_is_checked_on_pdp_and_audited(self):
        source = Candidate("B100000001", "url", "img", "img", "Christmas T-Shirt", "Brand", 1, "through the snow", 1,
                           None, None, None, None, None, None, "balanced", None, [])
        block = {"status": "OK", "heading": "Deals on related products", "items": [
            raw("B000000001", title="Smashing Through The Snow Santa Baseball…"),
            raw("B000000002", title="Baseball Shirt…"), raw("B000000003", title="Christmas Ornament"),
            raw("B000000004", title="My Little Pony Christmas T-Shirt"),
        ]}
        class Driver:
            def execute_script(self, script, *args): return block
        def enrich(driver, candidate, wait):
            candidate.isMerch = candidate.productId != "B000000002"
            if candidate.productId == "B000000001": candidate.title = "Smashing Through The Snow Santa Baseball T-Shirts | Straight Fit"
            return "OK"
        statuses = []
        with patch("amazon_merch_collector.enrich_candidate_from_pdp", side_effect=enrich), patch("amazon_merch_collector.WebDriverWait") as wait, patch("amazon_merch_collector.time.sleep"):
            wait.return_value.until.return_value = []
            found, blocked = collect_related_products(Driver(), [source], {"limit": 8, "relatedRiskTerms": ["my little pony"]}, statuses, 15)
        self.assertFalse(blocked)
        self.assertEqual([c.productId for c in found], ["B000000001"])
        self.assertEqual(statuses[0]["heading"], "Deals on related products")
        self.assertEqual([item["decision"] for item in statuses[0]["items"]], ["ACCEPTED", "REJECTED", "REJECTED", "REJECTED"])
        self.assertEqual(statuses[0]["items"][1]["reason"], "NOT_MERCH")
        self.assertEqual(statuses[0]["items"][2]["reason"], "WRONG_PRODUCT_TYPE")

    def test_merch_evidence_must_belong_to_primary_product(self):
        class Driver:
            current_url = "https://www.amazon.com/dp/B000000001?customId=arbitrary"
            def find_elements(self, by, selector):
                # A Merch logo exists in a recommendation, not primary branding.
                return [object()] if selector.startswith('img[') else []
        candidate = Candidate("B000000001", "url", "img", "img", "Christmas T-Shirt", "Brand", 1, "christmas", 1,
                              None, None, None, None, None, None, "balanced", None, [])
        with patch("amazon_merch_collector.navigate", return_value=True), patch("amazon_merch_collector.resolve_continue_shopping"), patch("amazon_merch_collector.page_state", return_value="OK"), patch("amazon_merch_collector.WebDriverWait"), patch("amazon_merch_collector.time.sleep"), patch("amazon_merch_collector.element_text", side_effect=lambda driver, selectors: "Christmas T-Shirt" if selectors == ["#productTitle"] else ""), patch("amazon_merch_collector.element_attribute", return_value=""):
            self.assertEqual(enrich_candidate_from_pdp(Driver(), candidate), "OK")
            self.assertFalse(candidate.isMerch)
            driver = Driver()
            driver.current_url += "&customizationToken=MC_Assembly_1%23B0752XJYNL"
            self.assertEqual(enrich_candidate_from_pdp(driver, candidate), "OK")
            self.assertTrue(candidate.isMerch)

    def test_new_amazon_serp_uses_product_link_not_brand_h2(self):
        class Card:
            text = "Christmas Clothing Co\nFunny Christmas Cat T-Shirt"
            def get_attribute(self, name): return "B000000001" if name == "data-asin" else ""
        class Driver:
            def find_elements(self, *args): return [Card()]
        def text(card, selectors):
            return "Funny Christmas Cat T-Shirt" if selectors[0] == "a.s-line-clamp-3" else ""
        def attr(card, selectors, name):
            return "https://example.com/image.png" if name == "src" else ""
        with patch("amazon_merch_collector.element_text", side_effect=text), patch("amazon_merch_collector.element_attribute", side_effect=attr):
            found = extract_cards(Driver(), "funny christmas", 1, 1, 10)
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0].title, "Funny Christmas Cat T-Shirt")
    def test_eight_positions_before_filtering_no_backfill(self):
        items = [raw(f"B0{i:08d}", sponsored=True) for i in range(8)] + [raw("B099999999")]
        stats = {}
        selected = select_related_rows({"status": "OK", "items": items}, [], "SOURCE", stats)
        self.assertEqual(len(selected), 8)
        self.assertEqual(stats["relatedSlotsRead"], 8)
        self.assertTrue(all(item["sponsored"] for item in selected))

    def test_whole_sponsored_related_block_is_allowed_but_filters_still_apply(self):
        stats = {}
        selected = select_related_rows({"status": "SPONSORED_BLOCK", "items": [raw("B000000001"), raw("B000000002", title="Disney Christmas T-Shirt")]}, ["disney"], "SOURCE", stats)
        self.assertEqual([item["productId"] for item in selected], ["B000000001"])
        self.assertEqual(stats["relatedSponsoredBlocks"], 1)
        self.assertEqual(stats["riskRejected"], 1)
        self.assertEqual(select_related_rows({"blockSponsored": True, "items": [raw("B000000001")]}, [], "SOURCE", {}, allow_sponsored=False), [])

    def test_filter_trademark_ad_links_invalid_self_and_duplicates(self):
        items = [raw("B000000001"), raw("B000000001"), raw("B000000002", title="Disney Christmas T-Shirt"),
                 raw("B000000003", href="https://www.amazon.com/sspa/click?url=anything"), raw("INVALID"), raw("B000000004"),
                 raw("B000000005", href="https://sponsored-ads.amazon.com/click")]
        stats = {}
        selected = select_related_rows({"status": "OK", "items": items}, ["disney"], "B000000004", stats, allow_sponsored=False)
        self.assertEqual([r["productId"] for r in selected], ["B000000001"])
        self.assertEqual(stats["riskRejected"], 1)
        self.assertEqual(stats["duplicatesRejected"], 1)

    def test_term_matching_uses_word_boundaries(self):
        self.assertIsNone(risk_reason("Tourmaline Christmas T-Shirt", "", ["tour"]))
        self.assertIsNotNone(risk_reason("STAR-WARS Christmas T-Shirt", "", ["star wars"]))

    def test_resolves_asin_from_encoded_ad_target_without_visiting_ad_link(self):
        url = "https://www.amazon.com/sspa/click?spc=ignored&url=%2Fdp%2FB08HWHCBZF%2Fref%3Dsspa_dk_detail_0%3Fpsc%3D1"
        self.assertEqual(product_asin_from_link(url), "B08HWHCBZF")
        rows = select_related_rows({"blockSponsored": True, "items": [raw("", href=url)]}, [], "SOURCE", {})
        self.assertEqual(rows[0]["productId"], "B08HWHCBZF")
        self.assertEqual(product_asin_from_link("https://example.com/dp/B08HWHCBZF"), "")
        self.assertEqual(product_asin_from_link("https://www.amazon.com/sspa/click?url=https%3A%2F%2Fevil.example%2Fdp%2FB08HWHCBZF"), "")

    def test_search_result_sponsored_cards_still_rejected(self):
        class Card: text = "Sponsored\nFunny Christmas Cat T-Shirt"
        class Driver:
            def find_elements(self, *args): return [Card()]
        with patch("amazon_merch_collector.element_attribute", return_value=""):
            self.assertEqual(extract_cards(Driver(), "funny christmas", 1, 1, 10), [])

    def test_reads_only_eighth_item_from_next_carousel_page(self):
        source = Candidate("B100000001", "url", "img", "img", "Christmas T-Shirt", "Brand", 1, "funny christmas", 1,
                           None, None, None, None, None, None, "balanced", None, [])
        first = {"status": "OK", "items": [raw(f"B0{i:08d}") for i in range(7)]}
        second = {"status": "OK", "items": [raw(f"B0{i:08d}") for i in range(7,14)]}
        class Driver:
            def execute_script(self, script, *args): return {"status": "PAGED"} if args else first
        def enrich(driver, candidate, wait): candidate.isMerch = True; return "OK"
        with patch("amazon_merch_collector.enrich_candidate_from_pdp", side_effect=enrich), patch("amazon_merch_collector.WebDriverWait") as wait, patch("amazon_merch_collector.time.sleep"):
            wait.return_value.until.side_effect = [[], second]
            found, blocked = collect_related_products(Driver(), [source], {"limit": 8}, [], 15)
        self.assertFalse(blocked)
        self.assertEqual(len(found), 8)
        self.assertEqual(found[-1].productId, "B000000007")
        self.assertEqual(found[-1].relatedPosition, 8)

    def test_visits_all_requested_sources_even_when_children_outnumber_sources(self):
        sources = [Candidate(f"B1{i:08d}", "url", "img", "img", "Christmas T-Shirt", "Brand", i, "funny christmas", 1,
                             None, None, None, None, None, None, "balanced", None, []) for i in range(12)]
        class Driver:
            current_source = ""
            def execute_script(self, script, *args):
                index = int(self.current_source[2:])
                return {"status": "OK", "blockSponsored": True, "items": [raw(f"B0{index:04d}{child:04d}", sponsored=True) for child in range(8)]}
        driver, visited = Driver(), []
        def enrich(driver, candidate, wait):
            if candidate.productId.startswith("B1"):
                driver.current_source = candidate.productId; visited.append(candidate.productId)
            candidate.isMerch = True
            return "OK"
        with patch("amazon_merch_collector.enrich_candidate_from_pdp", side_effect=enrich), patch("amazon_merch_collector.WebDriverWait") as wait, patch("amazon_merch_collector.time.sleep"):
            wait.return_value.until.return_value = []
            found, blocked = collect_related_products(driver, sources, {"limit": 96}, [], 15)
        self.assertFalse(blocked)
        self.assertEqual(len(visited), 12)
        self.assertEqual(len(found), 96)
        self.assertTrue(all(candidate.relatedSponsored for candidate in found))

    def test_one_hop_pdp_validation_and_cross_source_dedup(self):
        sources = [Candidate(f"B01000000{i}", "url", "img", "img", "Christmas T-Shirt", "Brand", i, "funny christmas", 1,
                             None, None, None, None, None, None, "balanced", None, []) for i in (1,2)]
        block = {"status": "OK", "items": [raw("B000000001"), raw("B000000002")]}
        class Driver:
            def execute_script(self, script, *args): return block
        visits = []
        def enrich(driver, candidate, wait):
            visits.append(candidate.productId); candidate.isMerch = True
            if candidate.productId == "B000000002": candidate.title = "Nike Christmas T-Shirt"
            return "OK"
        statuses = []
        with patch("amazon_merch_collector.enrich_candidate_from_pdp", side_effect=enrich), patch("amazon_merch_collector.WebDriverWait") as wait, patch("amazon_merch_collector.time.sleep"):
            wait.return_value.until.return_value = []
            found, blocked = collect_related_products(Driver(), sources, {"limit": 30, "relatedRiskTerms": ["nike"]}, statuses, 15)
        self.assertFalse(blocked)
        self.assertEqual([c.productId for c in found], ["B000000001"])
        self.assertEqual(found[0].relatedSourceProductIds, ["B010000001", "B010000002"])
        self.assertEqual(visits.count("B000000001"), 1)
        self.assertFalse(any(c.productId in [s.productId for s in sources] for c in found))

if __name__ == "__main__": unittest.main()
