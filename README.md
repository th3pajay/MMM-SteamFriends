# MMM-SteamFriends

MagicMirror module to display Steam friends list with online and in-game status.

![MagicMirror](https://img.shields.io/badge/MagicMirror-v2.33.0-blue)
![Steam](https://img.shields.io/badge/Steam-Friends-green)
![Module](https://img.shields.io/badge/Module-Display-orange)
![Version](https://img.shields.io/badge/Version-1.5.06-green)
![License](https://img.shields.io/badge/License-MIT-lightgrey)

<p align="center">
<img src="Media/MMM-SteamFriends.png?raw=true" alt="In-use" width="256"/>
</p>

## Installation

```bash
cd ~/MagicMirror/modules
git clone https://github.com/th3pajay/MMM-SteamFriends.git
cd MMM-SteamFriends
npm install
```

Add to `config/config.js`:

```json
{
  module: "MMM-SteamFriends",
  position: "top_center",
  config: {
    account: {
      steamId: "76561198XXXXXXXXX",
      steamApiKey: ""                // Leave both empty to open the setup page at /MMM-SteamFriends/setup
    },

    friends: {
      interval: 60000,               // Poll interval in ms (min 10000): halved after a status or game change, 5x when quiet
      max: 12,                       // Max friend rows (1 - 250); the "+N more" row comes on top
      sort: "alphabetic",            // "alphabetic", "recentActivity", "totalPlaytime" (public profiles)
      allowlist: [],                 // Only show these Steam IDs (empty = show all)
      offline: "collapse",           // "collapse" (dimmed + summary row), "dim", "show", "hide"
      recentOffline: 3,              // Offline friends kept visible while collapsed
      level: false                   // Steam level chip next to the name (1 call per friend per day)
    },

    look: {
      density: "normal",            // "compact", "normal", "roomy"
      accent: "cyan",               // "cyan", "green", "violet", "amber" or any hex color
      scale: 0.7,
      opacity: 0.92,                // Panel opacity, 0.3 - 1
      radius: "16px",
      avatar: "medium",             // "small" (32x32), "medium" (64x64), "full" (184x184)
      colors: {                     // Color per friend state
        ingame: "#00e676",
        online: "#38bdf8",
        away: "#ffb300",
        busy: "#ff6b35",
        offline: "#667085"
      },
      motion: "calm",               // "calm", "full" (adds slow breathing dots), "off"
      glow: false                   // Animated glow around the panel
    },

    header: {
      ticker: true,                 // Rotating "what is being played" line
      live: true,                   // Live / stale / error indicator
      moments: {                    // Short events shown in the ticker line (set to true for all defaults)
        enabled: false,
        sessions: true,             // "zed played Hades II for 3h 12m"
        achievements: true,         // "amy unlocked "Lord of Cinder" in Elden Ring" (public profile)
        milestones: true,           // "kai passed 1,000h in Dota 2" (public profile)
        anniversaries: true,        // "Friends with mo for 8 years today"
        minSession: 10              // Minutes a session must last to get a recap
      },
      wishlist: {                   // Bar above the friend list with your wishlist games on sale (your game details must be public)
        enabled: false,
        country: "US",              // Two-letter store country, sets prices and currency
        max: 5                      // Deals to rotate through, highest on your wishlist first
      }
    },

    games: {
      capsule: "off",               // "off", "small" (231x87), "large" (header.jpg): game art for in-game friends
      achievements: "off",          // "off", "bar", "split" (needs capsule, public profile)
      playtime: false,              // Hours played in the current game (public profile)
      timer: true,                  // "Playing · 1h 20m", counted from when the mirror first saw the game
      players: false,               // Live player count of the game (1 call per game per 10 min)
      joinable: false,              // JOIN chip when the friend is in a joinable lobby

      score: {                      // Steam review score badge (extra API calls)
        enabled: false,
        minReviews: 50,
        colors: { high: "#57cbde", mid: "#a3a3a3", low: "#e57373" },
        thresholds: { high: 80, mid: 50 }
      },

      topGames: {                   // Carousel of the friend's most played games (needs capsule, public profile)
        enabled: false,
        cycle: 30000,               // ms the current game stays shown between flips
        rotate: 4000                // ms each top-game slide is shown
      }
    }
  }
}
```

Every option is optional; the example above lists all of them with their defaults. A minimal config only needs the account:

```json
config: { account: { steamId: "76561198XXXXXXXXX", steamApiKey: "" } }
```

Configs written for earlier versions (flat keys such as `maxFriends`, `showGameCapsule`, `animations`, `magicBorder`) keep working unchanged.

Use one instance of the module per mirror. Restart MagicMirror after changing its config.

### Setup page

With both account fields empty, the mirror shows a setup page address. MagicMirror only listens on `localhost` by default, so the page then opens only on the mirror itself. To use your phone, allow your network in `config/config.js` and restart:

```js
address: "0.0.0.0",
ipWhitelist: ["127.0.0.1", "::ffff:127.0.0.1", "::1", "192.168.1.0/24"],
```

The saved account is kept in `.credentials.json` in the module folder and overrides `config.js`; delete the file to start over. The key can also come from the `STEAM_API_KEY` environment variable, together with `account.steamId`.

### Keeping the API key private

A key typed into `config.js` can be read by every browser that is allowed to open the mirror, because MagicMirror shares that file with them. Keep it out of `config.js` in one of these ways:

- use the setup page
- set the `STEAM_API_KEY` environment variable and leave `steamApiKey` empty
- on MagicMirror 2.35 or later, set the `SECRET_STEAM_API_KEY` environment variable and use `steamApiKey: "${SECRET_STEAM_API_KEY}"`; versions 2.35 to 2.37 also need `hideConfigSecrets: true,` in `config.js`, on its own line and with exactly that spacing

## Changelog
- **1.5.06** Wishlist sale bar (`header.wishlist`); review scores and pictures of newer games load again after Steam changed both; a missing picture no longer stops the top games carousel; VR players get an icon; polling no longer stops after a page change; the module no longer sends the API key to browsers, and the saved key cannot be downloaded (see "Keeping the API key private"); country flags, status dots and panel spacing fixed; config and Steam errors shown on the mirror; failed Steam requests retried after 15 min instead of cached; false session recaps fixed; default `max` is now 12; styles no longer affect other modules
- **1.5.05** Moments in the ticker (session recaps, achievement unlocks, playtime milestones, friendship anniversaries); live player count badge, Steam level chip and JOIN chip; settings, poll cycle and carousel restructured into deeper modules; fewer Steam API calls; fix for a crash when a refresh finished after re-init
- **1.5.03** Header with labelled counters, proportion bar, now-playing ticker and live/stale/error dot; grouped, shorter config (old keys still work); session timer and NEW tag for in-game friends; achievement progress bar; offline friends dimmed with last seen and collapsed to a summary row; rows glide to new positions; calm event-driven motion; CSS-variable theming (accent, state colors, density, panel opacity); in-game friends' sessions, playtime and achievements refresh correctly; fewer Steam API calls
- **1.4.95** Better polling, no flickering friend list, long game titles scroll not overshoot module
- **1.4.92** Clickable friend, played game information cells
- **1.4.91** Polling, network drop, no country code UI fixes 
- **1.4.88** Added top3 games flipping on gamecapsule, only for currently playing friends
- **1.4.84** Achievement progress capsule split (color/grey proportional), trophy icon at 100%, 3D capsule depth, badge readability improvements, update notification arrow
- **1.4.76** Flattened project structure
- **1.4.75** Component positioning, glinting Steam icon
- **1.4.5**  Core/frontend/CSS refactor, async credentials, PersistentCache
- **1.4.3**  Fallback polling, batch resilience
- **1.4.2**  Platform icons, badge corner placement
- **1.4.0**  Playtime badge