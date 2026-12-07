import { DEFAULT_ETSY_FILTERS } from "../etsy/etsy-spy-store.js";

// Deterministic title/brand screening, not a legal clearance or visual IP check.
export const RELATED_RISK_TERMS = Object.freeze([...new Set([...DEFAULT_ETSY_FILTERS.copyrightTerms.filter(term => term !== 'rock band'),
  "nike", "adidas", "puma", "reebok", "under armour", "lacoste", "levi's", "tommy hilfiger",
  "gucci", "louis vuitton", "supreme", "champion", "pokemon", "pikachu", "harry potter", "hogwarts",
  "batman", "superman", "spider man", "spiderman", "hello kitty", "sanrio", "nintendo", "mario",
  "sonic", "minecraft", "fortnite", "dragon ball", "naruto", "one piece", "netflix", "peanuts", "snoopy",
  "taylor swift", "bts", "blackpink", "metallica", "ac dc", "nfl", "nba", "nhl", "mlb", "ncaa",
  "officially licensed", "licensed merchandise",
  "my little pony", "little pony", "hasbro", "mattel", "barbie", "hot wheels", "care bears", "bluey",
  "toyota", "ford", "chevrolet", "chevy", "mercedes", "benz", "bmw", "volkswagen", "porsche", "ferrari", "tesla", "harley davidson",
])]);

export function relatedRiskReason(item, terms = RELATED_RISK_TERMS, { allowRelatedSponsored = false } = {}) {
  const fromRelatedBlock = Array.isArray(item.relatedSourceProductIds) && item.relatedSourceProductIds.length > 0
    && Number.isInteger(item.relatedPosition) && item.relatedPosition >= 1 && item.relatedPosition <= 8;
  if (item.sponsored === true && !(allowRelatedSponsored && fromRelatedBlock)) return "sponsored";
  const normalize = value => ` ${String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const corpus = normalize(`${item.title ?? ""} ${item.brand ?? ""}`);
  const term = terms.find(term => corpus.includes(normalize(term)));
  return term ? `brand/copyright: ${term}` : null;
}
