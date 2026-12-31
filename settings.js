(() => {
const SETTINGS_DEFAULTS = {
  account: { steamId: "", steamApiKey: "" },
  friends: { interval: 60000, max: 12, sort: "alphabetic", allowlist: [], offline: "collapse", recentOffline: 3, level: false },
  look: {
    density: "normal",
    accent: "cyan",
    scale: 0.7,
    opacity: 0.92,
    radius: "16px",
    avatar: "medium",
    colors: { ingame: "#00e676", online: "#38bdf8", away: "#ffb300", busy: "#ff6b35", offline: "#667085" },
    motion: "calm",
    glow: false
  },
  header: {
    ticker: true,
    live: true,
    moments: { enabled: false, sessions: true, achievements: true, milestones: true, anniversaries: true, minSession: 10 },
    wishlist: { enabled: false, country: "US", max: 5 }
  },
  games: {
    capsule: "off",
    achievements: "off",
    playtime: false,
    timer: true,
    players: false,
    joinable: false,
    score: {
      enabled: false,
      minReviews: 50,
      colors: { high: "#57cbde", mid: "#a3a3a3", low: "#e57373" },
      thresholds: { high: 80, mid: 50 }
    },
    topGames: { enabled: false, cycle: 30000, rotate: 4000 }
  }
};

const LEGACY_KEYS = [
  "setup", "steamId", "steamApiKey", "updateInterval", "friendAllowlist", "borderRadius", "maxFriends", "sortFriends",
  "scale", "avatarSize", "density", "accent", "panelOpacity", "stateColors", "showTicker", "showLiveDot", "showSessionTimer",
  "dimOffline", "collapseOffline", "recentOffline", "showGameCapsule", "gameCapsuleSize", "animations", "magicBorder",
  "showGamePlaytime", "achievementProgress", "gameScore", "topGames"
];

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const toggled = (value, defaults) => (isPlainObject(value) ? { ...value, enabled: Boolean(value.enabled) } : { ...defaults, enabled: value === true });

function deepMerge(base, extra) {
  const out = { ...base };
  Object.keys(extra).forEach(key => {
    if (extra[key] == null) return;
    out[key] = isPlainObject(out[key]) && isPlainObject(extra[key]) ? deepMerge(out[key], extra[key]) : extra[key];
  });
  return out;
}

function settingsErrors(c, accountPending) {
  const t = c.gameScore?.thresholds || {};
  return [
    !accountPending && !(typeof c.steamId === "string" && /^\d{17}$/.test(c.steamId)) && "account.steamId must be a 17-digit Steam ID in quotes.",
    c.steamApiKey && !/^[0-9A-Fa-f]{32}$/.test(c.steamApiKey.trim()) && "account.steamApiKey must be a 32-character hex string.",
    !(c.updateInterval >= 10000) && "friends.interval must be a number >= 10000 (ms) to avoid API abuse.",
    !(c.maxFriends >= 1 && c.maxFriends <= 250) && "friends.max must be between 1 and 250.",
    c.gameScore?.enabled && !(t.high > t.mid) && "games.score.thresholds.high must be greater than games.score.thresholds.mid.",
    c.density && !["compact", "normal", "roomy"].includes(c.density) && `look.density "${c.density}" must be "compact", "normal" or "roomy".`,
    c.panelOpacity !== undefined && !(c.panelOpacity >= 0.3 && c.panelOpacity <= 1) && "look.opacity must be between 0.3 and 1.",
    c.recentOffline !== undefined && !(Number.isInteger(c.recentOffline) && c.recentOffline >= 0) && "friends.recentOffline must be a whole number >= 0.",
    c.avatarSize && !["small", "medium", "full"].includes(c.avatarSize) && `look.avatar "${c.avatarSize}" must be "small", "medium" or "full".`,
    c.moments?.enabled && !(c.moments.minSession >= 1) && "header.moments.minSession must be >= 1 (minutes).",
    !/^[A-Z]{2}$/.test(c.wishlist.country) && 'header.wishlist.country must be a two-letter code such as "US".',
    !(Number.isInteger(c.wishlist.max) && c.wishlist.max >= 1) && "header.wishlist.max must be a whole number >= 1."
  ].filter(Boolean);
}

function resolveSettings(raw = {}, credentials = {}) {
  const { account, friends, look, header, games } = deepMerge(SETTINGS_DEFAULTS, raw);
  const motion = look.motion || "calm";
  const offline = friends.offline || "collapse";
  const capsule = games.capsule || "off";
  const achievements = games.achievements || "off";
  const score = games.score || {};
  const top = isPlainObject(games.topGames) ? games.topGames : { enabled: games.topGames === true };
  const animated = motion !== "off";

  const config = {
    steamId: account.steamId ?? "",
    steamApiKey: account.steamApiKey ?? "",
    updateInterval: friends.interval,
    maxFriends: friends.max,
    sortFriends: friends.sort,
    friendAllowlist: friends.allowlist,
    showSteamLevel: Boolean(friends.level),
    collapseOffline: offline === "collapse",
    dimOffline: offline === "collapse" || offline === "dim",
    hideOffline: offline === "hide",
    recentOffline: friends.recentOffline,
    density: look.density,
    accent: look.accent,
    scale: look.scale,
    panelOpacity: look.opacity,
    borderRadius: look.radius,
    avatarSize: look.avatar,
    stateColors: look.colors,
    motion,
    animations: {
      enabled: animated,
      gamingPulse: animated,
      slideInOnline: animated,
      slideOutOffline: animated,
      slideInDuration: 400,
      slideOutDuration: 400,
      fadeInDuration: 300,
      fadeOutDuration: 300
    },
    magicBorder: { enabled: Boolean(look.glow), duration: 10, intensity: 1, blurPeak: 8, scalePeak: 1.12 },
    showTicker: header.ticker,
    showLiveDot: header.live,
    moments: toggled(header.moments, SETTINGS_DEFAULTS.header.moments),
    wishlist: toggled(header.wishlist, SETTINGS_DEFAULTS.header.wishlist),
    showGameCapsule: capsule !== "off",
    gameCapsuleSize: capsule === "large" ? "large" : "small",
    achievementProgress: { enabled: achievements !== "off", refreshMinutes: 10, style: achievements === "split" ? "split" : "bar" },
    showGamePlaytime: games.playtime,
    showSessionTimer: games.timer,
    showPlayerCount: Boolean(games.players),
    showJoinable: Boolean(games.joinable),
    gameScore: {
      enabled: Boolean(score.enabled),
      refreshDays: 7,
      minReviews: score.minReviews,
      showPercentSign: true,
      colors: score.colors,
      thresholds: score.thresholds
    },
    topGames: {
      enabled: Boolean(top.enabled),
      cycleInterval: top.cycle,
      rotateInterval: top.rotate,
      transitionSpeed: Math.round((top.rotate || 4000) / 10)
    }
  };

  LEGACY_KEYS.forEach(key => {
    if (raw[key] == null) return;
    const value = key === "topGames" && typeof raw[key] === "boolean" ? { enabled: raw[key] } : raw[key];
    config[key] = isPlainObject(config[key]) && isPlainObject(value) ? deepMerge(config[key], value) : value;
  });

  config.setup = raw.setup === true || (!config.steamId && !config.steamApiKey);
  if (credentials.steamId) config.steamId = credentials.steamId;
  if (credentials.steamApiKey) config.steamApiKey = credentials.steamApiKey;
  return { config, errors: settingsErrors(config, config.setup && !(config.steamId && config.steamApiKey)) };
}

globalThis.SteamFriends = Object.assign(globalThis.SteamFriends || {}, { resolveSettings });
if (typeof module !== "undefined") module.exports = { resolveSettings };
})();
