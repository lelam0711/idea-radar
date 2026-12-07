import unittest

from etsy_spy_collector import (
    parse_shop_total_sales,
    listing_filter_reason,
    merge_refreshed_listing,
    merge_storefront_and_detail,
    normalize_filters,
    storefront_card_detail,
)


class ShopTotalSalesTest(unittest.TestCase):
    def test_lifetime_sales_prefer_full_count_and_never_treat_missing_as_zero(self):
        self.assertEqual(parse_shop_total_sales("20.7k sales 20737 Sales")["totalSales"], 20737)
        self.assertFalse(parse_shop_total_sales("20.7k sales 20737 Sales")["totalSalesApproximate"])
        self.assertEqual(parse_shop_total_sales("0 sales")["totalSales"], 0)
        self.assertIsNone(parse_shop_total_sales("3 people bought this in the last 24 hours"))


class EtsySpyFilterTests(unittest.TestCase):
    def test_default_filters_reject_risky_and_unrelated_listings(self):
        filters = normalize_filters({})
        self.assertEqual(
            listing_filter_reason({"title": "Star Wars World Tour Shirt"}, filters),
            {"category": "COPYRIGHT_RISK", "term": "star wars"},
        )
        self.assertEqual(
            listing_filter_reason({"title": "Personalized Epoxy Wood Resin Lamp"}, filters),
            {"category": "UNRELATED_PRODUCT", "term": "personalized"},
        )
        self.assertIsNone(listing_filter_reason({"title": "Funny Cat Graphic Shirt"}, filters))
        self.assertEqual(
            listing_filter_reason({"title": "Funny Kitchen Sign"}, filters),
            {"category": "NON_APPAREL", "term": "missing apparel signal"},
        )
        self.assertEqual(
            listing_filter_reason({"title": "Vintage Hawaiian Shirts"}, filters),
            {"category": "UNRELATED_PRODUCT", "term": "hawaiian shirt"},
        )

    def test_filter_terms_use_complete_word_or_phrase_boundaries(self):
        filters = normalize_filters({
            "copyrightTerms": ["cap"],
            "unrelatedProductTerms": [],
        })
        self.assertIsNone(listing_filter_reason({"title": "Graduation Captain Shirt"}, filters))
        self.assertEqual(
            listing_filter_reason({"title": "Vintage Cap"}, filters),
            {"category": "COPYRIGHT_RISK", "term": "cap"},
        )

    def test_refresh_merge_replaces_live_signals_but_preserves_listing_identity(self):
        merged = merge_refreshed_listing(
            {
                "listingId": "123",
                "productUrl": "https://www.etsy.com/listing/123/cat-shirt?ref=shop_home",
                "title": "Old Cat Shirt",
                "imageUrl": "https://i.etsystatic.com/old.jpg",
                "shopName": "OldShop",
                "views24h": 10,
            },
            {
                "status": "OK",
                "title": "New Cat Shirt",
                "imageUrl": "https://i.etsystatic.com/new.jpg",
                "shopName": "NewShop",
                "views24h": None,
                "carts": 7,
                "interestSignals": ["7 people have this in their cart"],
            },
        )
        self.assertEqual(merged["listingId"], "123")
        self.assertEqual(merged["productUrl"], "https://www.etsy.com/listing/123/cat-shirt")
        self.assertEqual(merged["title"], "New Cat Shirt")
        self.assertIsNone(merged["views24h"])
        self.assertEqual(merged["carts"], 7)

    def test_direct_refresh_fallback_does_not_erase_storefront_only_signals(self):
        merged = merge_refreshed_listing(
            {
                "listingId": "123",
                "productUrl": "https://www.etsy.com/listing/123/cat-shirt",
                "title": "Cat Shirt",
                "imageUrl": "https://i.etsystatic.com/old.jpg",
                "views24h": 18,
                "carts": 6,
                "interestSignals": ["18 views in the last 24 hours", "In 6 carts"],
            },
            {"status": "OK", "title": "Cat Shirt", "views24h": None, "carts": None, "interestSignals": []},
            preserve_missing_interest=True,
        )
        self.assertEqual(merged["views24h"], 18)
        self.assertEqual(merged["carts"], 6)
        self.assertEqual(len(merged["interestSignals"]), 2)

    def test_storefront_card_is_the_authoritative_interest_source(self):
        card = storefront_card_detail(
            {
                "text": "Cat Shirt 24 views in the last 24 hours In 7 carts",
                "title": "Cat Shirt",
                "imageUrl": "https://i.etsystatic.com/1/r/il/1/2/il_340x270.2_x.jpg",
                "imageAlt": "Cat Shirt",
            },
            "SignalShop",
            2,
            4,
        )
        combined = merge_storefront_and_detail(card, {
            "status": "OK",
            "title": "Cat Shirt New Title",
            "views24h": None,
            "carts": None,
            "interestSignals": [],
        })
        self.assertEqual(combined["views24h"], 24)
        self.assertEqual(combined["carts"], 7)
        self.assertEqual(combined["shopPage"], 2)
        self.assertEqual(combined["shopRank"], 4)
        self.assertEqual(combined["title"], "Cat Shirt New Title")


if __name__ == "__main__":
    unittest.main()
