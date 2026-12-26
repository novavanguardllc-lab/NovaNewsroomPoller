// api/poll.js — Vercel serverless function, triggered by an external
// cron service (cron-job.org) instead of GitHub Actions' own scheduler.
// Same fetch/corroborate/classify logic as the original poll.js, but
// storage moves from local file writes + git commit to the GitHub
// Contents API, since a serverless function has no persistent disk
// between invocations.

const crypto = require("crypto");
const Parser = require("rss-parser");

const sources = require("../sources");
const { findCorroboratingItems } = require("../similarity");
const { classifyTier, classifyTopic } = require("../classify");

const GITHUB_TOKEN = process.env.GITHUB_TOKEN; // fine-grained PAT, Contents: read+write, scoped to this one repo
const GITHUB_REPO = process.env.GITHUB_REPO; // e.g. "novavanguardllc-lab/novanewsroompoller"
const NTFY_SERVER = process.env.NTFY_SERVER || "https://ntfy.sh";
const NTFY_TOPIC = process.env.NTFY_TOPIC;
const POLL_SECRET = process.env.POLL_SECRET; // shared secret — without this, anyone who finds this URL could trigger it repeatedly

const RETENTION_DAYS = 7;
const CORROBORATION_WINDOW_MINUTES = 90;
const LATEST_FEED_SIZE = 200;
// Feeds (DW, Politico, Semafor, even Reuters via Google News) keep listing
// articles that are weeks or years old. Anything older than this is ignored,
// otherwise it gets re-added (and pushed) every poll once retention deletes it.
const MAX_ENTRY_AGE_HOURS = 48;
// Only push alerts for stories this fresh; older ones still land in latest.json.
const ALERT_MAX_AGE_MINUTES = 60;
// ntfy.sh allows 250 messages a day per sender, so pushes are rationed.
const MAX_PUSHES_PER_POLL = 8;

const parser = new Parser({ timeout: 10000 });

async function githubGetFile(path) {
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`, {
    headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github+json" },
  });
  if (res.status === 404) return { content: null, sha: null };
  if (!res.ok) throw new Error(`GitHub GET ${path} failed: ${res.status}`);
  const data = await res.json();
  let raw;
  if (data.content) {
    raw = Buffer.from(data.content, "base64").toString("utf8").trim();
  } else if (data.size > 0) {
    // Files over 1 MB come back with an empty "content" field. Without this,
    // a big state.json was read as "no prior state", so every story looked new.
    const rawRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`, {
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github.raw" },
    });
    if (!rawRes.ok) throw new Error(`GitHub raw GET ${path} failed: ${rawRes.status}`);
    raw = (await rawRes.text()).trim();
  } else {
    raw = "";
  }
  if (!raw) return { content: null, sha: data.sha }; // file exists but is empty — treat like no prior state
  let content;
  try {
    content = JSON.parse(raw);
  } catch (err) {
    throw new Error(`GitHub GET ${path} returned invalid JSON: ${err.message}`);
  }
  return { content, sha: data.sha };
}

async function githubPutFile(path, content, sha, retriesLeft = 2) {
  const body = {
    message: `poll: ${new Date().toISOString()}`,
    content: Buffer.from(JSON.stringify(content, null, 2)).toString("base64"),
    ...(sha ? { sha } : {}),
  };
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (res.status === 409 && retriesLeft > 0) {
    // Another overlapping run (a manual test hitting the same window as a
    // scheduled one, most likely) updated this file between our GET and
    // PUT. Refetch the current sha and retry instead of failing outright.
    const { sha: freshSha } = await githubGetFile(path);
    return githubPutFile(path, content, freshSha, retriesLeft - 1);
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub PUT ${path} failed: ${res.status} ${text}`);
  }
}

function hashId(str) {
  return "story_" + crypto.createHash("sha1").update(str).digest("hex").slice(0, 16);
}

function extractImage(entry) {
  if (entry.enclosure?.url) return entry.enclosure.url;
  if (entry["media:content"]?.$?.url) return entry["media:content"].$.url;
  const match = (entry["content:encoded"] || entry.content || "").match(/<img[^>]+src="([^">]+)"/);
  return match ? match[1] : null;
}

// CourtListener docket feeds title every entry with just the case name, so
// build a readable headline from the link (/docket/<id>/<doc>/... = document
// number; #minute-entry = a text-only docket entry).
function docketHeadline(source, link) {
  const doc = (link.match(/\/docket\/\d+\/(\d+)(?:\/(\d+))?\//) || []);
  const label = doc[1] ? `Doc ${doc[1]}${doc[2] ? ` (attachment ${doc[2]})` : ""}` : "docket entry";
  return `New filing in ${source.caseName}: ${label}`;
}

async function pollSource(source, state, existingIds) {
  try {
    const feed = await parser.parseURL(source.url);
    state.sourceStatus[source.name] = { online: true, lastSuccess: new Date().toISOString() };

    const stored = [];
    for (const entry of feed.items || []) {
      const link = entry.link || entry.guid;
      if (!link) continue;
      const id = hashId(link);
      if (existingIds.has(id)) continue;
      if (entry.isoDate) {
        const ageMs = Date.now() - new Date(entry.isoDate).getTime();
        if (!(ageMs <= MAX_ENTRY_AGE_HOURS * 3600 * 1000)) continue; // old (or unparseable) date: skip
      }
      existingIds.add(id);

      const item = {
        id,
        source: source.name,
        sourceColor: source.color,
        headline: source.kind === "docket" ? docketHeadline(source, link) : entry.title || "(untitled)",
        snippet: (entry.contentSnippet || "").slice(0, 240),
        link,
        imageUrl: extractImage(entry),
        publishedAt: entry.isoDate || new Date().toISOString(),
        tier: "routine",
        topic: source.topic || "news",
        corroboratedCount: 1,
      };
      if (source.kind === "docket") item.kind = "docket";
      state.items.push(item);
      stored.push(item);
    }
    return stored;
  } catch (err) {
    state.sourceStatus[source.name] = {
      online: false,
      lastError: err.message,
      lastErrorAt: new Date().toISOString(),
    };
    return [];
  }
}

// HTTP headers can't hold curly quotes, long dashes or other non-Latin characters:
// fetch() throws and the alert is lost. The full headline still travels in the body.
function headerSafe(text) {
  return String(text || "")
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\u2026/g, "...")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim() || "Nova NewsRoom";
}

async function pushToNtfy(item) {
  if (!NTFY_TOPIC) return;
  try {
    const res = await fetch(`${NTFY_SERVER}/${NTFY_TOPIC}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Title": item.kind === "docket" ? "Court filing" : item.tier === "major" ? "Major breaking" : headerSafe(item.headline).slice(0, 60),
        "X-Priority": item.tier === "major" ? "5" : item.tier === "developing" ? "4" : "3",
      },
      body: JSON.stringify(item),
    });
    if (!res.ok) console.error(`ntfy push rejected: ${res.status} ${await res.text().catch(() => "")}`);
    return res.ok;
  } catch (err) {
    console.error("ntfy push failed:", err.message);
  }
}

module.exports = async (req, res) => {
  if (req.query.secret !== POLL_SECRET) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  try {
    const { content: existingState, sha: stateSha } = await githubGetFile("state.json");
    const state = existingState || { items: [], sourceStatus: {} };
    const now = new Date();
    const existingIds = new Set(state.items.map((i) => i.id));
    // Snapshot of which sources were online/offline BEFORE this poll, so we
    // can tell later whether anything the phone cares about actually changed
    // (lastSuccess timestamps change every run and must not count).
    const statusKey = (st) =>
      JSON.stringify(Object.keys(st || {}).sort().map((k) => [k, !!st[k].online, st[k].lastError || ""]));
    const prevStatusKey = statusKey(state.sourceStatus);
    const prevItemCount = state.items.length;

    // Docket feeds only alert once they've been seen before, so the first poll
    // after adding one doesn't push its whole recent history.
    const seenBefore = new Set(Object.keys(state.sourceStatus || {}).filter((k) => state.sourceStatus[k].lastSuccess));
    const results = await Promise.allSettled(sources.map((s) => pollSource(s, state, existingIds)));
    const newlyStoredItems = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
    // Forget sources that were removed from sources.js, so the phone stops
    // showing an "unavailable" banner for them.
    const activeNames = new Set(sources.map((s) => s.name));
    for (const name of Object.keys(state.sourceStatus || {})) {
      if (!activeNames.has(name)) delete state.sourceStatus[name];
    }

    const windowStart = now.getTime() - CORROBORATION_WINDOW_MINUTES * 60 * 1000;
    // Docket entries never count as corroboration for news stories.
    const recentItems = state.items.filter((i) => i.kind !== "docket" && new Date(i.publishedAt).getTime() >= windowStart);

    const rank = { routine: 0, developing: 1, major: 2, court: 1 };
    const toPush = [];
    const docketPushed = new Set();
    for (const item of newlyStoredItems) {
      if (item.kind === "docket") {
        // One alert per case per poll (the newest entry); the rest reach the
        // phone through latest.json.
        if (seenBefore.has(item.source) && !docketPushed.has(item.source)) {
          docketPushed.add(item.source);
          item.alertedTier = "court";
          toPush.push(item);
        }
        continue;
      }
      const others = recentItems.filter((r) => r.id !== item.id);
      const matches = findCorroboratingItems(item, others);

      item.corroboratedCount = new Set([item.source, ...matches.map((m) => m.source)]).size; // distinct outlets
      item.topic = item.topic === "legal" ? "legal" : classifyTopic(item.headline);
      item.tier = classifyTier({ item, matchingItems: matches });

      // Push only fresh alert-worthy stories, and only once per story at each
      // tier: if a matching story already alerted at this tier or higher, the
      // phone has heard about it. (A developing story that becomes major still
      // alerts once more.)
      const ageMin = (now.getTime() - new Date(item.publishedAt).getTime()) / 60000;
      const alreadyAlerted = matches.some((m) => rank[m.alertedTier || "routine"] >= rank[item.tier]);
      if (rank[item.tier] > 0 && ageMin <= ALERT_MAX_AGE_MINUTES && !alreadyAlerted) {
        item.alertedTier = item.tier;
        toPush.push(item);
      }
    }
    toPush.sort((a, b) => rank[b.tier] - rank[a.tier]);
    const pushing = toPush.slice(0, MAX_PUSHES_PER_POLL);
    for (const item of toPush.slice(MAX_PUSHES_PER_POLL)) delete item.alertedTier;

    const cutoff = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    state.items = state.items
      .filter((i) => new Date(i.publishedAt).getTime() >= cutoff)
      // Promise.allSettled across ~20 RSS feeds resolves in whatever order the
      // network returns them, not by story recency — without this sort,
      // latest.json (and the phone's fallback-sync backfill from it) ends up
      // in essentially random order instead of true publish-time order.
      .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

    // Only touch GitHub when something real changed. Every commit to the
    // repo can trigger a Vercel build, so a quiet poll (no new stories, no
    // source going on/offline, nothing aged out) now makes zero commits.
    const changed =
      newlyStoredItems.length > 0 ||
      state.items.length !== prevItemCount + newlyStoredItems.length ||
      statusKey(state.sourceStatus) !== prevStatusKey;

    if (changed) {
      await githubPutFile("state.json", state, stateSha);

      const { sha: latestSha } = await githubGetFile("latest.json");
      await githubPutFile(
        "latest.json",
        {
          updatedAt: now.toISOString(),
          sourceStatus: state.sourceStatus,
          items: state.items.slice(0, LATEST_FEED_SIZE), // state.items is now sorted newest-first
        },
        latestSha
      );
    }

    // Parallel rather than sequential — pushing 10+ new items one at a
    // time could by itself add several seconds, eating into the function's
    // time budget for no reason since these pushes are independent.
    // Only alert-worthy stories are pushed now (routine ones reach the phone
    // through latest.json). Pushing every new item blew through ntfy.sh's
    // daily limit and real alerts were being dropped.
    const pushResults = await Promise.all(pushing.map(pushToNtfy));
    res.status(200).json({
      ok: true,
      newItems: newlyStoredItems.length,
      pushed: pushResults.filter(Boolean).length,
      pushFailed: pushResults.filter((r) => !r).length,
      total: state.items.length,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// Vercel Hobby defaults to a 10-second timeout, which fetching ~20 feeds
// plus a couple of GitHub API round-trips can occasionally exceed on a
// slow run. 60 is the max Hobby allows without enabling Fluid compute.
module.exports.config = {
  maxDuration: 60,
};
