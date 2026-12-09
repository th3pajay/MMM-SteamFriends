const fs = require("fs");
const path = require("path");

const isValidGameId = (id) => !!id && /^\d{1,10}$/.test(String(id));

const chunk = (items, size) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const MAX_ENTRIES = 1000;
const PERSIST_INTERVAL_MS = 5 * 60 * 1000;
const MAX_FAILURES = 3;

class PersistentCache {
  constructor({ file, ttlMs, label, onError = null }) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.label = label;
    this.onError = onError;
    this.entries = new Map();
    this.dirty = false;
    this.lastPersist = Date.now();
    this.failures = 0;
  }

  async load() {
    try {
      if (!this.file || !fs.existsSync(this.file)) return;
      const parsed = JSON.parse(await fs.promises.readFile(this.file, "utf8"));
      for (const [key, value] of Object.entries(parsed)) this.entries.set(key, value);
      console.log(`[MMM-SteamFriends] Loaded ${this.entries.size} cached ${this.label}`);
    } catch (error) {
      console.warn(`[MMM-SteamFriends] Could not load ${this.label} cache, starting fresh:`, error.message);
      this.entries = new Map();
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

  clear() {
    this.entries.clear();
  }

  async maybePersist() {
    if (this.dirty && Date.now() - this.lastPersist >= PERSIST_INTERVAL_MS) await this.save();
  }

  async save() {
    if (!this.dirty || !this.file) return;
    const tempFile = this.file + ".tmp";
    try {
      await fs.promises.writeFile(tempFile, JSON.stringify(Object.fromEntries(this.entries)), "utf8");
      await fs.promises.rename(tempFile, this.file);
      this.dirty = false;
      this.lastPersist = Date.now();
      this.failures = 0;
    } catch (error) {
      console.error(`[MMM-SteamFriends] Could not save ${this.label} cache:`, error.message);
      this.failures++;
      if (this.failures >= MAX_FAILURES && this.onError) {
        this.onError("CACHE_ERROR", { filename: this.file, error: error.message, failures: this.failures });
      }
      await fs.promises.unlink(tempFile).catch(() => {});
    }
  }
}

const API = "https://api.steampowered.com";
const STORE = "https://store.steampowered.com";
const DETAIL_TIMEOUT = 8000;

class SteamClient {
  constructor(http, key) {
    this.http = http;
    this.key = key;
  }

  async friendList(steamId) {
    const res = await this.http.get(`${API}/ISteamUser/GetFriendList/v0001/`, {
      params: { key: this.key, steamid: steamId, relationship: "friend" }
    });
    const friends = res.data?.friendslist?.friends;
    return Array.isArray(friends) ? friends : null;
  }

  async players(steamIds) {
    const res = await this.http.get(`${API}/ISteamUser/GetPlayerSummaries/v0002/`, {
      params: { key: this.key, steamids: steamIds.join(",") }
    });
    const players = res.data?.response?.players;
    return Array.isArray(players) ? players : [];
  }

  async ownedGames(steamId, { withInfo = false } = {}) {
    const res = await this.http.get(`${API}/IPlayerService/GetOwnedGames/v0001/`, {
      params: {
        key: this.key,
        steamid: steamId,
        include_played_free_games: 1,
        ...(withInfo && { include_appinfo: 1 }),
        format: "json"
      },
      timeout: DETAIL_TIMEOUT
    });
    return res.data?.response;
  }

  async achievements(steamId, gameId, { names = false } = {}) {
    const res = await this.http.get(`${API}/ISteamUserStats/GetPlayerAchievements/v1/`, {
      params: { key: this.key, steamid: steamId, appid: gameId, ...(names && { l: "english" }) },
      timeout: DETAIL_TIMEOUT
    });
    return res.data?.playerstats?.achievements;
  }

  async steamLevel(steamId) {
    const res = await this.http.get(`${API}/IPlayerService/GetSteamLevel/v1/`, {
      params: { key: this.key, steamid: steamId },
      timeout: DETAIL_TIMEOUT
    });
    return res.data?.response?.player_level;
  }

  async currentPlayers(gameId) {
    const res = await this.http.get(`${API}/ISteamUserStats/GetNumberOfCurrentPlayers/v1/`, {
      params: { appid: gameId },
      timeout: DETAIL_TIMEOUT
    });
    return (res.data?.response ?? res.data)?.player_count;
  }

  async reviews(gameId) {
    const res = await this.http.get(`${STORE}/appreviews/${gameId}`, {
      params: { json: 1, language: "all", purchase_type: "all", num_per_page: 0 },
      timeout: DETAIL_TIMEOUT
    });
    return res.data;
  }
}

const PLATFORM_FLAGS = {
  WEB: 256,
  MOBILE: 512,
  BIG_PICTURE: 2048,
  CLIENT: 1024,
  STEAM_DECK: 8192
};

const PERSONA_STATES = ["Offline", "Online", "Busy", "Away", "Snooze", "Looking to trade", "Looking to play"];

const STATUS_ORDER = Object.fromEntries(
  ["Online", "Busy", "Away", "Snooze", "Looking to trade", "Looking to play", "Offline"].map((s, i) => [s, i])
);

function detectPlatform(flags, inGame) {
  if (!inGame) return null;
  if (flags & PLATFORM_FLAGS.WEB) return "web";
  if (flags & PLATFORM_FLAGS.MOBILE) return "mobile";
  if (flags & PLATFORM_FLAGS.BIG_PICTURE) return null;
  if (flags & PLATFORM_FLAGS.CLIENT) return (flags & PLATFORM_FLAGS.STEAM_DECK) ? "deck" : "pc";
  return "pc";
}

function toFriend(player, { avatarSize, showJoinable } = {}) {
  const avatar = avatarSize === "small" ? player.avatar
    : avatarSize === "full" ? player.avatarfull
    : player.avatarmedium;
  return {
    id: player.steamid,
    name: player.personaname,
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
    (STATUS_ORDER[a.status] ?? 99) - (STATUS_ORDER[b.status] ?? 99) ||
    tieBreak(a, b);
}

const FALLBACK_INTERVAL = 300000;
const MIN_ACTIVE_INTERVAL = 10000;
const IDLE_AFTER_FACTOR = 5;

function nextInterval({ base, errorCount, sinceChange }) {
  if (errorCount > 0) return Math.min(FALLBACK_INTERVAL, base * 2 ** (errorCount - 1));
  if (sinceChange < base * IDLE_AFTER_FACTOR) return Math.max(MIN_ACTIVE_INTERVAL, Math.floor(base * 0.5));
  return Math.min(FALLBACK_INTERVAL, base * IDLE_AFTER_FACTOR);
}

class Sessions {
  constructor() {
    this.byId = new Map();
    this.seeded = false;
  }

  apply(friends, now = Date.now()) {
    const playing = new Set();
    const ended = [];
    for (const friend of friends) {
      if (!friend.inGame) continue;
      playing.add(friend.id);
      let session = this.byId.get(friend.id);
      if (!session || session.gameId !== String(friend.gameId)) {
        if (session) ended.push({ id: friend.id, ...session, until: now });
        session = { gameId: String(friend.gameId), game: friend.game, since: now, started: this.seeded };
        this.byId.set(friend.id, session);
      }
      friend.since = session.since;
      friend.started = session.started;
    }
    for (const [id, session] of this.byId) {
      if (playing.has(id)) continue;
      ended.push({ id, ...session, until: now });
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
const RATE_LIMIT_BACKOFF_MS = 60000;
const HIGH_CONFIDENCE_REVIEWS = 1000;
const HIGH_CONFIDENCE_TTL_MS = 30 * DAY_MS;

const isAuthError = (error) => [401, 403].includes(error.response?.status);

const quiet = (label, fallback) => (error) => {
  if (!isAuthError(error)) console.warn(`[MMM-SteamFriends] ${label}:`, error.message);
  return fallback;
};

const sharedOwnedGames = (steam, withInfo) => {
  const pending = new Map();
  const view = Object.create(steam);
  view.ownedGames = (steamId) => {
    if (!pending.has(steamId)) pending.set(steamId, steam.ownedGames(steamId, { withInfo }));
    return pending.get(steamId);
  };
  return view;
};

function scoresSource(config) {
  let backoffUntil = 0;
  const minReviews = config.gameScore?.minReviews || 50;

  return {
    label: "game scores",
    file: ".game-scores-cache.json",
    enabled: Boolean(config.gameScore?.enabled),
    ttlMs: (config.gameScore?.refreshDays || 7) * DAY_MS,
    concurrency: 5,
    key: (f) => (isValidGameId(f.gameId) ? String(f.gameId) : null),
    fresh: (entry, cache) =>
      !cache.isStale(entry) ||
      (entry.reviewCount > HIGH_CONFIDENCE_REVIEWS && Date.now() - entry.cachedAt < HIGH_CONFIDENCE_TTL_MS),
    apply: (f, entry) => {
      if (!entry.invalid && entry.score !== undefined) f.gameScore = entry.score;
    },
    async fetch(steam, f) {
      if (Date.now() < backoffUntil) return undefined;
      try {
        const data = await steam.reviews(f.gameId);
        if (!data || typeof data !== "object") return undefined;
        const summary = data.query_summary;
        if (data.success === false || !summary) return { invalid: true };

        const { total_positive, total_negative, total_reviews } = summary;
        const total = total_positive + total_negative;
        if (!total_reviews || total_reviews < minReviews || total === 0) return { unrated: true };

        return {
          score: Math.round((total_positive / total) * 100),
          totalReviews: total_reviews,
          reviewCount: total_reviews,
          lastUpdated: Date.now()
        };
      } catch (error) {
        if (error.response?.status === 429) {
          console.warn("[MMM-SteamFriends] Steam review API rate limited, backing off");
          backoffUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
          return undefined;
        }
        return error.response?.status === 404 ? { invalid: true } : undefined;
      }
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
    enabled: byTotal || Boolean(config.showGamePlaytime) || milestones,
    ttlMs: DAY_MS,
    concurrency: 3,
    key: (f) => (byTotal || f.inGame ? f.id : null),
    fresh: milestones ? (entry, cache, f) => (f.inGame ? Date.now() - entry.cachedAt < HOUR_MS : !cache.isStale(entry)) : null,
    apply: (f, entry) => {
      if (byTotal) f.totalPlaytime = entry.totalPlaytime || 0;
      if (config.showGamePlaytime && f.inGame && f.gameId) f.gamePlaytime = entry.games?.[String(f.gameId)] ?? (entry.private ? undefined : 0);
    },
    moments: milestones ? (prev, next, f) => {
      const id = String(f.gameId);
      const [before, after] = [prev.games?.[id], next.games?.[id]];
      if (!f.inGame || before === undefined || after === undefined) return [];
      const hours = MILESTONE_HOURS.filter(h => before < h * 60 && after >= h * 60).pop();
      return hours ? [{ type: "milestone", id: f.id, name: f.name, game: f.game, hours }] : [];
    } : null,
    async fetch(steam, f) {
      try {
        const games = (await steam.ownedGames(f.id))?.games || [];
        if (games.length === 0) return empty;
        return {
          totalPlaytime: games.reduce((sum, g) => sum + (g.playtime_forever || 0), 0),
          private: false,
          games: Object.fromEntries(games.filter(g => g.playtime_forever > 0).map(g => [g.appid, g.playtime_forever]))
        };
      } catch (error) {
        quiet(`fetchPlaytime error for ${f.id}`)(error);
        return isAuthError(error) ? empty : undefined;
      }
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
    key: (f) => (f.inGame && isValidGameId(f.gameId) ? `${f.id}:${f.gameId}` : null),
    apply: (f, entry) => {
      if (shown && entry.pct !== null) f.achievementPct = entry.pct;
    },
    moments: named ? (prev, next, f) => {
      if (prev.done === undefined || !(next.done > prev.done)) return [];
      const title = next.recent?.find(a => a.t > (prev.last || 0))?.n || null;
      return [{ type: "achievement", id: f.id, name: f.name, game: f.game, count: next.done - prev.done, title, complete: next.pct === 100 }];
    } : null,
    async fetch(steam, f) {
      try {
        const list = await steam.achievements(f.id, f.gameId, { names: named });
        if (!list?.length) return { pct: null };
        const unlocked = list.filter(a => a.achieved === 1);
        const entry = { pct: Math.round((unlocked.length / list.length) * 100), done: unlocked.length };
        if (!named) return entry;
        const recent = unlocked.sort((a, b) => (b.unlocktime || 0) - (a.unlocktime || 0)).slice(0, 3);
        return { ...entry, last: recent[0]?.unlocktime || 0, recent: recent.map(a => ({ t: a.unlocktime || 0, n: a.name || a.apiname })) };
      } catch (error) {
        return quiet(`achievement fetch ${f.id}/${f.gameId}`, { pct: null })(error);
      }
    }
  };
}

function topGamesSource(config) {
  return {
    label: "top games",
    file: ".top-games-cache.json",
    appInfo: true,
    enabled: Boolean(config.topGames?.enabled && config.showGameCapsule),
    ttlMs: 12 * 60 * 60 * 1000,
    concurrency: 3,
    key: (f) => (f.inGame ? f.id : null),
    apply: (f, entry) => {
      f.topGames = entry.games || [];
    },
    async fetch(steam, f) {
      try {
        const games = (await steam.ownedGames(f.id))?.games;
        if (!Array.isArray(games)) return { games: [] };
        return {
          games: games
            .filter(g => (g.playtime_forever || 0) > 0)
            .sort((a, b) => (b.playtime_forever || 0) - (a.playtime_forever || 0))
            .slice(0, 4)
            .map(g => ({ gameId: String(g.appid), name: g.name || "" }))
        };
      } catch (error) {
        return quiet(`fetchTopGames for ${f.id}`, { games: [] })(error);
      }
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
    key: (f) => (f.inGame && isValidGameId(f.gameId) ? String(f.gameId) : null),
    apply: (f, entry) => {
      if (entry.count !== undefined) f.gamePlayers = entry.count;
    },
    async fetch(steam, f) {
      try {
        return { count: roundCount(await steam.currentPlayers(f.gameId)) };
      } catch (error) {
        return quiet(`player count ${f.gameId}`, { count: undefined })(error);
      }
    }
  };
}

function levelSource(config) {
  return {
    label: "steam levels",
    file: ".steam-level-cache.json",
    enabled: Boolean(config.showSteamLevel),
    ttlMs: DAY_MS,
    concurrency: 3,
    key: (f) => f.id,
    apply: (f, entry) => {
      if (entry.level !== undefined) f.level = entry.level;
    },
    async fetch(steam, f) {
      try {
        return { level: await steam.steamLevel(f.id) };
      } catch (error) {
        return quiet(`steam level ${f.id}`, isAuthError(error) ? { level: undefined } : undefined)(error);
      }
    }
  };
}

const SOURCES = [scoresSource, playtimeSource, achievementsSource, topGamesSource, playersSource, levelSource];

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
      this.active.push({ source, cache });
    }
  }

  async stop() {
    for (const { cache } of this.active) {
      await cache.save().catch(() => {});
      cache.clear();
    }
    this.active = [];
  }

  apply(friends) {
    const pending = [];
    for (const { source, cache } of this.active) {
      const jobs = new Map();
      for (const friend of friends) {
        const key = source.key(friend);
        if (!key) continue;

        const entry = cache.get(key);
        if (entry) {
          source.apply(friend, entry);
          if (source.fresh ? source.fresh(entry, cache, friend) : !cache.isStale(entry)) continue;
        }
        if (!jobs.has(key)) jobs.set(key, friend);
      }
      if (jobs.size) pending.push({ source, cache, jobs });
    }
    return pending;
  }

  async refresh(pending, steam) {
    const shared = sharedOwnedGames(steam, this.active.some(a => a.source.appInfo));
    const moments = [];
    const counts = await Promise.all(pending.map(job => this.fetchJobs(job, shared, moments)));
    return { changed: counts.some(Boolean), moments };
  }

  async fetchJobs({ source, cache, jobs }, steam, moments) {
    let updated = 0;
    for (const batch of chunk([...jobs], source.concurrency)) {
      const results = await Promise.allSettled(
        batch.map(async ([key, friend]) => ({ key, friend, entry: await source.fetch(steam, friend) }))
      );
      for (const result of results) {
        if (result.status !== "fulfilled" || result.value.entry === undefined) continue;
        const { key, friend, entry } = result.value;
        const prev = source.moments && cache.entries.get(key);
        if (prev) moments.push(...source.moments(prev, entry, friend));
        cache.set(key, entry);
        updated++;
      }
    }
    await cache.maybePersist();
    return updated;
  }
}

const FRIENDS_PER_REQUEST = 100;
const MAX_CONSECUTIVE_ERRORS = 5;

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
  }

  async start(config, steam) {
    this.cancel();
    Object.assign(this, {
      config,
      steam,
      allowlist: config.friendAllowlist?.length ? new Set(config.friendAllowlist) : null,
      moments: config.moments?.enabled ? config.moments : null,
      anniversaryDay: null,
      friends: [],
      lastPayload: null,
      lastChangeTime: Date.now(),
      lastOk: 0,
      errorCount: 0,
      suspended: false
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
    await this.poll();
    this.schedule();
    console.log("[MMM-SteamFriends] Polling resumed");
  }

  cancel() {
    if (!this.timer) return false;
    clearTimeout(this.timer);
    this.timer = null;
    return true;
  }

  schedule() {
    const interval = nextInterval({
      base: this.config.updateInterval || 60000,
      errorCount: this.errorCount,
      sinceChange: Date.now() - this.lastChangeTime
    });
    this.cancel();
    this.notify("POLL_STATUS", { lastOk: this.lastOk, nextIn: interval, ok: this.errorCount === 0 });
    this.timer = setTimeout(async () => {
      await this.poll();
      if (!this.suspended && this.config) this.schedule();
    }, interval);
  }

  async poll() {
    if (this.inFlight) return console.log("[MMM-SteamFriends] Fetch already in progress, skipping");
    this.inFlight = true;
    try {
      const all = await this.steam.friendList(this.config.steamId);
      const list = this.allowlist ? all?.filter(f => this.allowlist.has(f.steamid)) : all;
      const ids = list?.map(f => f.steamid);
      if (!ids?.length) {
        if (ids) console.log("[MMM-SteamFriends] No friends found");
        this.markOk();
        return this.publish([]);
      }

      const results = await Promise.allSettled(chunk(ids, FRIENDS_PER_REQUEST).map(batch => this.steam.players(batch)));
      const failed = results.filter(r => r.status === "rejected").length;
      if (failed) throw new Error(`${failed}/${results.length} player requests failed`);
      this.markOk();

      const friends = results.flatMap(r => r.value.map(p => toFriend(p, this.config)));
      const ended = this.sessions.apply(friends);
      const pending = this.enrichment.apply(friends);
      this.publish(friends);
      if (this.moments) this.emit(this.pollMoments(friends, ended, list));
      if (pending.length && !this.refreshing) this.refresh(pending);
    } catch (error) {
      this.errorCount++;
      console.error(`[MMM-SteamFriends] Fetch error (${this.errorCount}/${MAX_CONSECUTIVE_ERRORS}):`, error.message);
      this.notify("ERROR", { context: "fetchFriends", message: error.message, timestamp: Date.now() });
    } finally {
      this.inFlight = false;
    }
  }

  markOk() {
    this.errorCount = 0;
    this.lastOk = Date.now();
  }

  publish(friends) {
    this.friends = friends;
    friends.sort(compareFriends(this.config.sortFriends));
    const payload = JSON.stringify(friends);
    if (payload === this.lastPayload) return;
    this.lastChangeTime = Date.now();
    this.lastPayload = payload;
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
    this.refreshing = true;
    try {
      const { changed, moments } = await this.enrichment.refresh(pending, this.steam);
      if (!this.config) return;
      if (changed) {
        this.enrichment.apply(this.friends);
        this.publish(this.friends);
      }
      this.emit(moments);
    } catch (error) {
      console.error("[MMM-SteamFriends] Enrichment error:", error.message);
    } finally {
      this.refreshing = false;
    }
  }
}

module.exports = { SteamClient, FriendFeed, Enrichment, PersistentCache, Sessions, toFriend, compareFriends, detectPlatform, nextInterval, isValidGameId, chunk };
