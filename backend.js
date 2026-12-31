const fs = require("fs");
const path = require("path");

const isValidGameId = (id) => !!id && /^\d{1,10}$/.test(String(id));

const chunk = (items, size) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const MAX_ENTRIES = 2500;
const PERSIST_INTERVAL_MS = 5 * 60 * 1000;
const MAX_FAILURES = 3;

class PersistentCache {
  entries = new Map();
  dirty = false;
  lastPersist = Date.now();
  failures = 0;

  constructor({ file, ttlMs, label, onError = null }) {
    Object.assign(this, { file, ttlMs, label, onError });
  }

  async load() {
    if (!this.file) return;
    try {
      this.entries = new Map(Object.entries(JSON.parse(await fs.promises.readFile(this.file, "utf8"))));
      console.log(`[MMM-SteamFriends] Loaded ${this.entries.size} cached ${this.label}`);
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`[MMM-SteamFriends] Could not load ${this.label} cache, starting fresh:`, error.message);
    }
  }

  get(key) {
    if (!this.entries.has(key)) return undefined;
    const value = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key, value) {
    this.entries.set(key, { ...value, cachedAt: Date.now() });
    this.dirty = true;
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value);
  }

  isStale(entry) {
    return !entry?.cachedAt || Date.now() - entry.cachedAt > this.ttlMs;
  }

  async maybePersist() {
    if (this.dirty && Date.now() - this.lastPersist >= PERSIST_INTERVAL_MS) await this.save();
  }

  async save() {
    if (!this.dirty || !this.file) return;
    const tempFile = this.file + ".tmp";
    this.dirty = false;
    try {
      await fs.promises.writeFile(tempFile, JSON.stringify(Object.fromEntries(this.entries)), "utf8");
      await fs.promises.rename(tempFile, this.file);
      this.lastPersist = Date.now();
      this.failures = 0;
    } catch (error) {
      console.error(`[MMM-SteamFriends] Could not save ${this.label} cache:`, error.message);
      this.dirty = true;
      this.failures++;
      if (this.failures >= MAX_FAILURES && this.onError) {
        this.onError("CACHE_ERROR", { filename: this.file, error: error.message, failures: this.failures });
      }
      await fs.promises.unlink(tempFile).catch(() => {});
    }
  }
}

const API = "https://api.steampowered.com";
const ART = "https://shared.akamai.steamstatic.com/store_item_assets/";
const ITEMS_PER_REQUEST = 50;

function toStoreItem({ appid, name, assets, reviews, best_purchase_option: offer }) {
  const art = (file) => (file && assets.asset_url_format ? ART + assets.asset_url_format.replace("${FILENAME}", file) : undefined);
  return {
    gameId: String(appid),
    name,
    art: assets && { small: art(assets.small_capsule), large: art(assets.header) },
    score: reviews?.summary_filtered?.percent_positive,
    reviewCount: reviews?.summary_filtered?.review_count,
    pct: offer?.discount_pct || 0,
    price: offer?.formatted_final_price,
    until: offer?.active_discounts?.[0]?.discount_end_date
  };
}

class SteamClient {
  constructor(http, key) {
    this.http = http;
    this.key = key;
  }

  async get(url, params) {
    return (await this.http.get(url, { params })).data;
  }

  api(method, params) {
    return this.get(`${API}/${method}/`, { key: this.key, ...params });
  }

  async friendList(steamid) {
    const friends = (await this.api("ISteamUser/GetFriendList/v0001", { steamid, relationship: "friend" }))?.friendslist?.friends;
    if (!Array.isArray(friends)) throw new Error("Steam sent no friend list");
    return friends;
  }

  async players(steamIds) {
    const players = (await this.api("ISteamUser/GetPlayerSummaries/v0002", { steamids: steamIds.join(",") }))?.response?.players;
    if (!Array.isArray(players)) throw new Error("Steam sent no player list");
    return players;
  }

  async ownedGames(steamid, { withInfo = false } = {}) {
    const params = { steamid, include_played_free_games: 1, ...(withInfo && { include_appinfo: 1 }), format: "json" };
    return (await this.api("IPlayerService/GetOwnedGames/v0001", params))?.response;
  }

  async achievements(steamid, appid, { names = false } = {}) {
    return (await this.api("ISteamUserStats/GetPlayerAchievements/v1", { steamid, appid, ...(names && { l: "english" }) }))?.playerstats?.achievements;
  }

  async steamLevel(steamid) {
    return (await this.api("IPlayerService/GetSteamLevel/v1", { steamid }))?.response?.player_level;
  }

  async currentPlayers(appid) {
    return (await this.get(`${API}/ISteamUserStats/GetNumberOfCurrentPlayers/v1/`, { appid }))?.response?.player_count;
  }

  async storeItems(gameIds, country) {
    const out = [];
    for (const ids of chunk(gameIds, ITEMS_PER_REQUEST)) {
      const input_json = JSON.stringify({
        ids: ids.map(id => ({ appid: Number(id) })),
        context: { language: "english", country_code: country },
        data_request: { include_assets: true, include_reviews: true }
      });
      const items = (await this.get(`${API}/IStoreBrowseService/GetItems/v1/`, { input_json }))?.response?.store_items;
      if (!Array.isArray(items)) throw new Error("Steam sent no store items");
      out.push(...items.filter(i => i.success === 1).map(toStoreItem));
    }
    return out;
  }

  async wishlist(steamid) {
    const { response } = (await this.get(`${API}/IWishlistService/GetWishlist/v1/`, { steamid })) ?? {};
    if (!response) throw new Error("Steam sent no wishlist");
    return response.items || [];
  }
}

const PLATFORM_FLAGS = {
  WEB: 256,
  MOBILE: 512,
  BIG_PICTURE: 1024,
  PROTON: 8192
};

const PERSONA_STATES = ["Offline", "Online", "Busy", "Away", "Snooze", "Looking to trade", "Looking to play"];

const statusRank = (status) => PERSONA_STATES.indexOf(status) || PERSONA_STATES.length;

function detectPlatform(flags, inGame) {
  if (!inGame) return null;
  if (flags & PLATFORM_FLAGS.WEB) return "web";
  if (flags & PLATFORM_FLAGS.MOBILE) return "mobile";
  return (flags & PLATFORM_FLAGS.BIG_PICTURE) && (flags & PLATFORM_FLAGS.PROTON) ? "deck" : "pc";
}

function toFriend(player, { avatarSize, showJoinable } = {}) {
  const avatar = avatarSize === "small" ? player.avatar
    : avatarSize === "full" ? player.avatarfull
    : player.avatarmedium;
  return {
    id: player.steamid,
    name: player.personaname || player.steamid,
    avatar,
    status: PERSONA_STATES[player.personastate] || "Offline",
    inGame: !!player.gameid,
    game: player.gameextrainfo || "",
    gameId: player.gameid || null,
    country: (player.loccountrycode || "xx").toLowerCase(),
    lastLogOff: player.lastlogoff,
    platform: detectPlatform(player.personastateflags || 0, !!player.gameid),
    ...(showJoinable && { joinable: Boolean(player.gameid && player.lobbysteamid) })
  };
}

function compareFriends(method) {
  const byName = (a, b) => a.name.localeCompare(b.name);
  const tieBreak = method === "recentActivity" ? (a, b) => (b.lastLogOff || 0) - (a.lastLogOff || 0) || byName(a, b)
    : method === "totalPlaytime" ? (a, b) => (b.totalPlaytime || 0) - (a.totalPlaytime || 0) || byName(a, b)
    : byName;
  return (a, b) =>
    (b.inGame ? 1 : 0) - (a.inGame ? 1 : 0) ||
    statusRank(a.status) - statusRank(b.status) ||
    tieBreak(a, b);
}

const FALLBACK_INTERVAL = 300000;
const MIN_ACTIVE_INTERVAL = 10000;
const IDLE_AFTER_FACTOR = 5;

function nextInterval({ base, errorCount, sinceChange }) {
  const longest = Math.max(FALLBACK_INTERVAL, base);
  if (errorCount > 0) return Math.min(longest, base * 2 ** (errorCount - 1));
  if (sinceChange < base * IDLE_AFTER_FACTOR) return Math.max(MIN_ACTIVE_INTERVAL, Math.floor(base * 0.5));
  return Math.min(longest, base * IDLE_AFTER_FACTOR);
}

const SESSION_GRACE_MS = 2 * 60 * 1000;

class Sessions {
  constructor() {
    this.byId = new Map();
    this.seeded = false;
  }

  apply(friends, now = Date.now()) {
    const playing = new Set();
    const ended = [];
    const end = (id, { gone, seen, ...session }) => ended.push({ id, ...session, until: seen });
    for (const friend of friends) {
      if (!friend.inGame) continue;
      playing.add(friend.id);
      let session = this.byId.get(friend.id);
      if (session?.gameId !== String(friend.gameId)) {
        if (session) end(friend.id, session);
        session = { gameId: String(friend.gameId), game: friend.game, since: now, started: this.seeded };
        this.byId.set(friend.id, session);
      }
      session.seen = now;
      session.gone = null;
      friend.since = session.since;
      friend.started = session.started;
    }
    for (const [id, session] of this.byId) {
      if (playing.has(id)) continue;
      session.gone ??= now;
      if (now - session.gone < SESSION_GRACE_MS) continue;
      end(id, session);
      this.byId.delete(id);
    }
    this.seeded = true;
    return ended;
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MILESTONE_HOURS = [100, 250, 500, 1000, 2500, 5000, 10000];

const roundCount = (n) => {
  if (!(n >= 1000)) return n;
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / step) * step;
};
const RETRY_MS = 15 * 60 * 1000;
const DENIED = [400, 401, 403, 404];

const sharedOwnedGames = (steam, withInfo) => {
  const pending = new Map();
  const view = Object.create(steam);
  view.ownedGames = (steamId) => {
    if (!pending.has(steamId)) pending.set(steamId, steam.ownedGames(steamId, { withInfo }));
    return pending.get(steamId);
  };
  return view;
};

function gameInfoSource(config) {
  const scored = Boolean(config.gameScore?.enabled);
  const minReviews = config.gameScore?.minReviews || 50;

  return {
    label: "game info",
    file: ".game-info-cache.json",
    enabled: scored || Boolean(config.showGameCapsule),
    ttlMs: (config.gameScore?.refreshDays || 7) * DAY_MS,
    concurrency: 5,
    deniedOn: [],
    key: (f) => (isValidGameId(f.gameId) ? String(f.gameId) : null),
    apply: (f, entry) => {
      if (scored && entry.reviewCount >= minReviews) f.gameScore = entry.score;
      if (config.showGameCapsule) f.art = entry.art;
    },
    async fetch(steam, f) {
      const [{ art, score, reviewCount } = {}] = await steam.storeItems([f.gameId], config.wishlist.country);
      return { art, score, reviewCount };
    }
  };
}

function playtimeSource(config) {
  const empty = { totalPlaytime: 0, private: true, games: {} };
  const byTotal = config.sortFriends === "totalPlaytime";
  const milestones = Boolean(config.moments?.enabled && config.moments.milestones);

  return {
    label: "playtimes",
    file: ".playtime-cache.json",
    appInfo: milestones,
    enabled: byTotal || Boolean(config.showGamePlaytime) || milestones,
    ttlMs: DAY_MS,
    concurrency: 3,
    denied: empty,
    key: (f) => (byTotal || f.inGame ? f.id : null),
    fresh: milestones ? (entry, cache, f) => (f.inGame ? Date.now() - entry.cachedAt < HOUR_MS : !cache.isStale(entry)) : null,
    apply: (f, entry) => {
      if (byTotal) f.totalPlaytime = entry.totalPlaytime || 0;
      if (config.showGamePlaytime && f.inGame && f.gameId) f.gamePlaytime = entry.games?.[String(f.gameId)] ?? (entry.private ? undefined : 0);
    },
    moments: milestones ? (prev, next, f) => Object.entries(next.names || {}).flatMap(([id, game]) => {
      const [before, after] = [prev.games?.[id], next.games[id]];
      const hours = MILESTONE_HOURS.filter(h => before < h * 60 && after >= h * 60).pop();
      return hours ? [{ type: "milestone", id: f.id, name: f.name, game, hours }] : [];
    }) : null,
    async fetch(steam, f) {
      const games = ((await steam.ownedGames(f.id))?.games || []).filter(g => g.appid);
      if (games.length === 0) return empty;
      return {
        totalPlaytime: games.reduce((sum, g) => sum + (g.playtime_forever || 0), 0),
        private: false,
        games: Object.fromEntries(games.filter(g => g.playtime_forever > 0).map(g => [g.appid, g.playtime_forever])),
        ...(milestones && { names: Object.fromEntries(games.filter(g => g.playtime_2weeks > 0 && g.name).map(g => [g.appid, g.name])) })
      };
    }
  };
}

function achievementsSource(config) {
  const shown = Boolean(config.achievementProgress?.enabled && config.showGameCapsule);
  const named = Boolean(config.moments?.enabled && config.moments.achievements);

  return {
    label: "achievements",
    file: ".achievement-cache.json",
    enabled: shown || named,
    ttlMs: (config.achievementProgress?.refreshMinutes || 10) * 60 * 1000,
    concurrency: 3,
    denied: { pct: null },
    key: (f) => (f.inGame && isValidGameId(f.gameId) ? `${f.id}:${f.gameId}` : null),
    fresh: (entry, cache) => (entry.pct === null ? Date.now() - entry.cachedAt < DAY_MS : !cache.isStale(entry)),
    apply: (f, entry) => {
      if (shown && entry.pct !== null) f.achievementPct = entry.pct;
    },
    moments: named ? (prev, next, f) => {
      if (prev.done === undefined || !(next.done > prev.done)) return [];
      const title = next.recent?.find(a => a.t > (prev.last || 0))?.n || null;
      return [{ type: "achievement", id: f.id, name: f.name, game: f.game, count: next.done - prev.done, title, complete: next.pct === 100 }];
    } : null,
    async fetch(steam, f) {
      const list = await steam.achievements(f.id, f.gameId, { names: named });
      if (!list?.length) return { pct: null };
      const unlocked = list.filter(a => a.achieved === 1);
      const entry = { pct: Math.floor((unlocked.length / list.length) * 100), done: unlocked.length };
      if (!named) return entry;
      const recent = unlocked.sort((a, b) => (b.unlocktime || 0) - (a.unlocktime || 0)).slice(0, 3);
      return { ...entry, last: recent[0]?.unlocktime || 0, recent: recent.map(a => ({ t: a.unlocktime || 0, n: a.name || a.apiname })) };
    }
  };
}

function topGamesSource(config) {
  return {
    label: "top games",
    file: ".top-games-cache.json",
    appInfo: true,
    enabled: Boolean(config.topGames?.enabled && config.showGameCapsule),
    ttlMs: 12 * HOUR_MS,
    concurrency: 3,
    denied: { games: [] },
    key: (f) => (f.inGame ? f.id : null),
    apply: (f, entry) => {
      f.topGames = entry.games || [];
    },
    async fetch(steam, f) {
      const games = ((await steam.ownedGames(f.id))?.games || [])
        .filter(g => g.playtime_forever > 0)
        .sort((a, b) => b.playtime_forever - a.playtime_forever)
        .slice(0, 4);
      const items = await steam.storeItems(games.map(g => g.appid), config.wishlist.country).catch(() => []);
      const art = new Map(items.map(i => [i.gameId, i.art]));
      return { games: games.map(g => ({ gameId: String(g.appid), name: g.name || "", art: art.get(String(g.appid)) })) };
    }
  };
}

function playersSource(config) {
  return {
    label: "player counts",
    file: null,
    enabled: Boolean(config.showPlayerCount),
    ttlMs: 10 * 60 * 1000,
    concurrency: 5,
    denied: {},
    key: (f) => (f.inGame && isValidGameId(f.gameId) ? String(f.gameId) : null),
    apply: (f, entry) => {
      if (entry.count !== undefined) f.gamePlayers = entry.count;
    },
    fetch: async (steam, f) => ({ count: roundCount(await steam.currentPlayers(f.gameId)) })
  };
}

function levelSource(config) {
  return {
    label: "steam levels",
    file: ".steam-level-cache.json",
    enabled: Boolean(config.showSteamLevel),
    ttlMs: DAY_MS,
    concurrency: 3,
    denied: {},
    key: (f) => f.id,
    apply: (f, entry) => {
      if (entry.level !== undefined) f.level = entry.level;
    },
    fetch: async (steam, f) => ({ level: await steam.steamLevel(f.id) })
  };
}

const SOURCES = [gameInfoSource, playtimeSource, achievementsSource, topGamesSource, playersSource, levelSource];

class Enrichment {
  constructor({ dir, notify }) {
    this.dir = dir;
    this.notify = notify;
    this.active = [];
  }

  async start(config) {
    await this.stop();
    for (const source of SOURCES.map(build => build(config)).filter(s => s.enabled)) {
      const cache = new PersistentCache({
        file: source.file && path.join(this.dir, source.file),
        ttlMs: source.ttlMs,
        label: source.label,
        onError: this.notify
      });
      await cache.load();
      this.active.push({ source, cache, retryAt: new Map(), pausedUntil: 0 });
    }
  }

  async stop() {
    for (const { cache } of this.active) await cache.save();
    this.active = [];
  }

  apply(friends) {
    const now = Date.now();
    const pending = [];
    for (const slot of this.active) {
      const { source, cache, retryAt } = slot;
      const jobs = new Map();
      for (const friend of friends) {
        const key = source.key(friend);
        if (!key) continue;

        const entry = cache.get(key);
        if (entry) {
          source.apply(friend, entry);
          if (source.fresh ? source.fresh(entry, cache, friend) : !cache.isStale(entry)) continue;
        }
        if (now >= Math.max(slot.pausedUntil, retryAt.get(key) || 0) && !jobs.has(key)) jobs.set(key, friend);
      }
      if (jobs.size) pending.push({ slot, jobs });
    }
    return pending;
  }

  refresh(pending, steam) {
    const shared = sharedOwnedGames(steam, this.active.some(a => a.source.appInfo));
    return pending.map(job => this.fetchJobs(job, shared));
  }

  async fetchJobs({ slot, jobs }, steam) {
    const { source, cache } = slot;
    const moments = [];
    let changed = false;
    for (const batch of chunk([...jobs], source.concurrency)) {
      if (Date.now() < slot.pausedUntil) break;
      await Promise.all(batch.map(async ([key, friend]) => {
        const entry = await this.fetchEntry(slot, key, friend, steam);
        if (!entry) return;
        const prev = source.moments && cache.entries.get(key);
        if (prev) moments.push(...source.moments(prev, entry, friend));
        cache.set(key, entry);
        changed = true;
      }));
    }
    await cache.maybePersist();
    return { changed, moments };
  }

  async fetchEntry(slot, key, friend, steam) {
    const { source, retryAt } = slot;
    try {
      const entry = await source.fetch(steam, friend);
      retryAt.delete(key);
      return entry;
    } catch (error) {
      const status = error.response?.status;
      if ((source.deniedOn || DENIED).includes(status)) return source.denied;
      console.warn(`[MMM-SteamFriends] ${source.label} ${key}:`, error.message);
      retryAt.set(key, Date.now() + RETRY_MS);
      if (status === 429) slot.pausedUntil = Date.now() + RETRY_MS;
      return null;
    }
  }
}

const UNRANKED = 1e9;

async function wishlistDeals(steam, { steamId, wishlist: { country, max } }) {
  const wanted = await steam.wishlist(steamId);
  if (!wanted.length) console.warn("[MMM-SteamFriends] Steam returned no wishlist: it is empty, or your game details are not public");
  const rank = new Map(wanted.map(w => [String(w.appid), w.priority || UNRANKED]));
  const deals = (await steam.storeItems([...rank.keys()], country))
    .filter(i => i.pct && i.price)
    .sort((a, b) => rank.get(a.gameId) - rank.get(b.gameId) || b.pct - a.pct);
  return { total: deals.length, deals: deals.slice(0, max).map(({ gameId, name, art, pct, price, until }) => ({ gameId, name, art, pct, price, until })) };
}

const FRIENDS_PER_REQUEST = 100;
const DEALS_INTERVAL_MS = 6 * HOUR_MS;

class FriendFeed {
  constructor({ dir, notify }) {
    this.notify = notify;
    this.enrichment = new Enrichment({ dir, notify });
    this.sessions = new Sessions();
    this.config = null;
    this.timer = null;
    this.suspended = false;
    this.inFlight = false;
    this.refreshing = false;
    this.anniversaryDay = null;
  }

  async start(config, steam) {
    this.cancel();
    Object.assign(this, {
      config,
      steam,
      allowlist: config.friendAllowlist?.length ? new Set(config.friendAllowlist) : null,
      moments: config.moments?.enabled ? config.moments : null,
      friends: [],
      lastPayload: null,
      lastActivity: null,
      lastChangeTime: Date.now(),
      lastOk: 0,
      errorCount: 0,
      problem: null,
      status: null,
      deals: null,
      dealsAt: 0
    });
    await this.enrichment.start(config);
    await this.poll();
    this.schedule();
  }

  async stop() {
    this.cancel();
    this.config = null;
    await this.enrichment.stop();
  }

  suspend() {
    this.suspended = true;
    if (this.cancel()) console.log("[MMM-SteamFriends] Polling suspended");
  }

  async resume() {
    this.suspended = false;
    if (this.timer || !this.config) return;
    if (Date.now() - this.lastOk >= this.config.updateInterval) await this.poll();
    this.schedule();
  }

  replay() {
    if (this.lastPayload) this.notify("FRIENDS_UPDATE", this.friends);
    if (this.status) this.notify("POLL_STATUS", this.status);
    if (this.deals) this.notify("DEALS", this.deals);
    return this.resume();
  }

  cancel() {
    if (!this.timer) return false;
    clearTimeout(this.timer);
    this.timer = null;
    return true;
  }

  schedule() {
    if (this.suspended || !this.config) return;
    const interval = nextInterval({
      base: this.config.updateInterval,
      errorCount: this.errorCount,
      sinceChange: Date.now() - this.lastChangeTime
    });
    this.cancel();
    this.status = { lastOk: this.lastOk, nextIn: interval, ok: this.errorCount === 0, problem: this.problem };
    this.notify("POLL_STATUS", this.status);
    this.timer = setTimeout(async () => {
      await this.poll();
      this.schedule();
    }, interval);
  }

  async poll() {
    if (this.inFlight) return;
    this.inFlight = true;
    this.checkDeals();
    const { config, steam, allowlist } = this;
    try {
      const all = await steam.friendList(config.steamId);
      const list = allowlist ? all.filter(f => allowlist.has(f.steamid)) : all;
      const batches = await Promise.all(chunk(list.map(f => f.steamid), FRIENDS_PER_REQUEST).map(ids => steam.players(ids)));
      if (this.config !== config) return;
      const friends = batches.flat().map(p => toFriend(p, config));
      if (list.length && !friends.length) throw new Error("Steam sent no players");
      Object.assign(this, { errorCount: 0, problem: null, lastOk: Date.now() });

      const ended = this.sessions.apply(friends);
      const pending = this.enrichment.apply(friends);
      this.publish(friends);
      if (this.moments) this.emit(this.pollMoments(friends, ended, list));
      if (pending.length && !this.refreshing) this.refresh(pending);
    } catch (error) {
      this.errorCount++;
      this.problem = error.response?.status ?? (error.code ? "network" : "reply");
      console.error(`[MMM-SteamFriends] Fetch error (${this.errorCount} in a row):`, error.message);
    } finally {
      this.inFlight = false;
    }
  }

  async checkDeals() {
    const { config, steam } = this;
    if (!config.wishlist.enabled || Date.now() < this.dealsAt) return;
    this.dealsAt = Date.now() + RETRY_MS;
    try {
      const deals = await wishlistDeals(steam, config);
      if (this.config !== config) return;
      this.dealsAt = Date.now() + DEALS_INTERVAL_MS;
      this.deals = deals;
      this.notify("DEALS", deals);
    } catch (error) {
      console.warn("[MMM-SteamFriends] Wishlist:", error.message);
    }
  }

  publish(friends) {
    this.friends = friends;
    friends.sort(compareFriends(this.config.sortFriends));
    const payload = JSON.stringify(friends);
    if (payload === this.lastPayload) return;
    this.lastPayload = payload;
    const activity = friends.map(f => `${f.id}:${f.status}:${f.gameId}`).sort().join();
    if (activity !== this.lastActivity) this.lastChangeTime = Date.now();
    this.lastActivity = activity;
    this.notify("FRIENDS_UPDATE", friends);
  }

  pollMoments(friends, ended, list) {
    const byId = new Map(friends.map(f => [f.id, f]));
    const out = [];
    if (this.moments.sessions) {
      const min = (this.moments.minSession || 10) * 60000;
      for (const s of ended) {
        const friend = byId.get(s.id);
        if (friend && s.until - s.since >= min) {
          out.push({ type: "session", id: s.id, name: friend.name, game: s.game, minutes: Math.round((s.until - s.since) / 60000), partial: !s.started });
        }
      }
    }
    const today = new Date();
    const day = today.toDateString();
    if (this.moments.anniversaries && this.anniversaryDay !== day) {
      this.anniversaryDay = day;
      for (const { steamid, friend_since } of list) {
        const since = friend_since && new Date(friend_since * 1000);
        const years = since && today.getFullYear() - since.getFullYear();
        if (years > 0 && byId.has(steamid) && since.getMonth() === today.getMonth() && since.getDate() === today.getDate()) {
          out.push({ type: "anniversary", id: steamid, name: byId.get(steamid).name, years });
        }
      }
    }
    return out;
  }

  emit(moments) {
    if (moments.length) this.notify("MOMENTS", moments);
  }

  async refresh(pending) {
    const { config } = this;
    this.refreshing = true;
    try {
      await Promise.all(this.enrichment.refresh(pending, this.steam).map(async job => {
        const { changed, moments } = await job;
        if (this.config !== config) return;
        if (changed) {
          this.enrichment.apply(this.friends);
          this.publish(this.friends);
        }
        this.emit(moments);
      }));
    } catch (error) {
      console.error("[MMM-SteamFriends] Enrichment error:", error.message);
    } finally {
      this.refreshing = false;
    }
  }
}

module.exports = { SteamClient, FriendFeed, Enrichment, PersistentCache, Sessions, toFriend, compareFriends, detectPlatform, nextInterval, isValidGameId, chunk };
