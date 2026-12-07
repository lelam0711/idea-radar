import unittest

from etsy_spy_collector import canonical_listing_url, full_size_etsy_image_url, is_sale_card, listing_filter_reason, normalize_filters, parse_interest, parse_shop_name, search_page_url, shop_page_url, should_open_listing_detail, storefront_referral_url


class EtsyCollectorTests(unittest.TestCase):
    def test_extracts_shop_from_search_card(self):
        self.assertEqual(parse_shop_name("Vintage Tee By ExampleShop From shop ExampleShop Sale Price $12"), "ExampleShop")

    def test_parses_views_and_cart_signals(self):
        signals = parse_interest("20+ views in the last 24 hours · Over 20 people have this in their cart")
        self.assertEqual(signals["views24h"], 20)
        self.assertEqual(signals["carts"], 20)
        self.assertEqual(parse_interest("32 views in last 24 hours")["views24h"], 32)
        self.assertEqual(parse_interest("In 7 carts")["carts"], 7)
        self.assertEqual(parse_interest("In demand. 3 people bought this in the last 24 hours.")["sales24h"], 3)

    def test_builds_deterministic_search_and_recent_shop_pages(self):
        self.assertEqual(search_page_url("christmas shirt", 2), "https://www.etsy.com/search?q=christmas+shirt&page=2")
        self.assertEqual(shop_page_url("ExampleShop", 3), "https://www.etsy.com/shop/ExampleShop?sort_order=date_desc&page=3")
        self.assertEqual(shop_page_url("ExampleShop", 2, "custom"), "https://www.etsy.com/shop/ExampleShop?sort_order=custom&page=2")

    def test_normalizes_listing_and_detects_sale(self):
        self.assertEqual(canonical_listing_url("https://www.etsy.com/listing/123/example?ref=shop_home"), "https://www.etsy.com/listing/123/example")
        self.assertEqual(
            storefront_referral_url({"productUrl": "https://www.etsy.com/listing/123/example?ignored=1", "shopRank": 4}),
            "https://www.etsy.com/listing/123/example?pf_from=shop_home&ref=shop_home_active_4",
        )
        self.assertTrue(is_sale_card("Sale Price $12 Original Price $20 (40% off)"))
        self.assertFalse(is_sale_card("Price $20"))

    def test_rejects_embroidered_apparel_before_collection(self):
        filters = normalize_filters({})
        self.assertEqual(
            listing_filter_reason({"title": "Embroidered Cycling Sweatshirt"}, filters),
            {"category": "UNRELATED_PRODUCT", "term": "embroidered"},
        )

    def test_opens_sale_cards_and_only_interesting_ordinary_cards(self):
        self.assertTrue(should_open_listing_detail("Sale Price $12 Original Price $20"))
        self.assertTrue(should_open_listing_detail("Price $20 · 9 people have this in their cart"))
        self.assertFalse(should_open_listing_detail("Price $20 · Free shipping"))

    def test_upgrades_card_image_without_opening_an_ordinary_listing(self):
        card = "https://i.etsystatic.com/44225587/r/il/4e7c5a/8504614218/il_340x270.8504614218_9omr.jpg?version=0"
        self.assertEqual(full_size_etsy_image_url(card), "https://i.etsystatic.com/44225587/r/il/4e7c5a/8504614218/il_fullxfull.8504614218_9omr.jpg")


if __name__ == "__main__":
    unittest.main()
