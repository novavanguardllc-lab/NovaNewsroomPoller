// Tier classification (how urgently a story should interrupt you) and
// topic classification (which content tab it belongs in).
//
// CHANGED FROM THE FIREBASE VERSION: the old hasUrgencyKeyword() check has
// been removed entirely. It was promoting single-source, zero-corroboration
// stories straight to "major" purely because the headline contained a word
// like "arrested," "shooting," or "attack" — regardless of how many outlets
// had actually confirmed it. Tier is now derived ONLY from who's reporting
// it and how fast, never from headline text. This kills false-urgency at
// the source instead of trying to blacklist trigger words one at a time.

const WIRE_SOURCES = ["AP", "Reuters", "UPI"];

// Sports vocabulary for topic routing — unchanged from the original.
const SPORTS_KEYWORDS = [
  "nfl", "nba", "mlb", "nhl", "playoffs", "playoff", "touchdown",
  "quarterback", "trade deadline", "draft pick", "world series",
  "super bowl", "stanley cup", "olympics", "championship", "tournament",
  "clinch", "home run", "head coach", "grand slam", "final four",
  "world cup", "premier league", "fifa", "ncaa", "heisman",
];

function isSportsHeadline(headline) {
  const lower = headline.toLowerCase();
  return SPORTS_KEYWORDS.some((k) => lower.includes(k));
}

// tier: "major" | "developing" | "routine"
// Counts DISTINCT outlets (two items from the same outlet are one source).
// - major: 4+ outlets, OR 3+ outlets within 30 minutes (fast-breaking pattern).
// - developing: 2+ outlets.
// - routine: one outlet. Wire stories (AP/Reuters/UPI) no longer jump straight
//   to major on their own: AP and Reuters come in through a Google News search
//   that runs hours behind, so "wire alone = major" turned every stale wire
//   headline into a MAJOR BREAKING alert. They still count as corroboration.
function classifyTier({ item, matchingItems }) {
  const now = Date.now();
  const outlets = new Set([item.source, ...matchingItems.map((m) => m.source)]);
  const fast = new Set([
    item.source,
    ...matchingItems.filter((m) => now - new Date(m.publishedAt).getTime() <= 30 * 60 * 1000).map((m) => m.source),
  ]);
  if (outlets.size >= 4 || fast.size >= 3) return "major";
  if (outlets.size >= 2) return "developing";
  return "routine";
}

function classifyTopic(headline) {
  return isSportsHeadline(headline) ? "sports" : "news";
}

module.exports = { classifyTier, classifyTopic, WIRE_SOURCES };
