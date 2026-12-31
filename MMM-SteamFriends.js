Module.register("MMM-SteamFriends", {
  start() {
    this.userConfig = this.config;
    this.config = SteamFriends.resolveSettings(this.userConfig).config;
    this.friends = [];
    this.pendingTimeouts = [];
    this.rows = new SteamFriends.FriendRows({
      config: this.config,
      iconUrl: (file) => this.file(`icons/${file}`),
      later: (fn, delay) => this.trackTimeout(fn, delay)
    });
    this.header = new SteamFriends.Header({ config: this.config });
    this.setup = null;
    this.configError = null;
    this.updateAvailable = false;
    this.scheduleGlintCycle();
    this.scheduleClock();
    this.sendSocketNotification("INIT", this.userConfig);
  },

  getScripts() {
    return [this.file("settings.js"), this.file("client.js")];
  },

  getStyles() {
    return ["steam.css", "flags/flags.css"];
  },

  socketNotificationReceived(notification, payload) {
    switch (notification) {
      case "FRIENDS_UPDATE": {
        const previousIds = new Set(this.friends.map(f => f.id));
        this.friends = payload;
        this.updateFriendsList(previousIds);
        break;
      }
      case "MOMENTS":
        this.header.addMoments(payload);
        break;
      case "DEALS":
        this.header.setDeals(payload);
        break;
      case "POLL_STATUS":
        this.header.setStatus(payload);
        break;
      case "CACHE_ERROR":
        console.warn(`[MMM-SteamFriends] Cache persistence failing: ${payload.filename}`);
        break;
      case "CONFIG_ERROR":
        console.error(`[MMM-SteamFriends] Configuration error: ${payload}`);
        this.configError = payload;
        this.updateDom();
        break;
      case "SETUP_URL":
        this.setup = payload;
        this.updateDom();
        break;
      case "SETUP_COMPLETE":
        this.setup = null;
        this.updateDom();
        break;
      case "UPDATE_AVAILABLE":
        if (this.updateAvailable) break;
        this.updateAvailable = true;
        this.updateDom();
        break;
    }
  },

  halt() {
    this.pendingTimeouts.forEach(id => clearTimeout(id));
    this.pendingTimeouts = [];
    this.rows.suspend();
    this.header.icon?.classList.remove("glinting");
    this.header.stop();
  },

  suspend() {
    this.halt();
    this.sendSocketNotification("SUSPEND");
  },

  resume() {
    this.halt();
    this.scheduleGlintCycle();
    this.scheduleClock();
    this.header.start();
    this.rows.resume();
    this.sendSocketNotification("RESUME");
  },

  trackTimeout(fn, delay) {
    const id = setTimeout(() => {
      this.pendingTimeouts = this.pendingTimeouts.filter(t => t !== id);
      fn();
    }, delay);
    this.pendingTimeouts.push(id);
  },

  scheduleClock() {
    this.trackTimeout(() => {
      this.rows.refreshTimes();
      this.scheduleClock();
    }, 30000);
  },

  updateFriendsList(previousIds) {
    const { tbody } = this.rows;
    if (!tbody?.isConnected) return this.updateDom();
    this.header.update(this.friends);
    this.rows.reconcile(tbody, this.friends, previousIds);
  },

  applyTheme(root) {
    const { accent, panelOpacity, stateColors, density, motion, scale, animations, topGames, magicBorder } = this.config;
    root.classList.add(`density-${density}`, `motion-${motion}`);
    root.style.zoom = scale;
    Object.entries({
      "--accent": SteamFriends.ACCENTS[accent] || (/^#[0-9a-f]{3,8}$/i.test(accent) ? accent : SteamFriends.ACCENTS.cyan),
      "--op": panelOpacity,
      "--slide-in-duration": `${animations.slideInDuration}ms`,
      "--slide-out-duration": `${animations.slideOutDuration}ms`,
      "--fade-in-duration": `${animations.fadeInDuration}ms`,
      "--fade-out-duration": `${animations.fadeOutDuration}ms`,
      "--carousel-transition-speed": `${topGames.transitionSpeed}ms`,
      "--magic-duration": `${magicBorder.duration}s`,
      "--magic-intensity": magicBorder.intensity,
      "--magic-blur": `${magicBorder.blurPeak}px`,
      "--magic-scale-peak": magicBorder.scalePeak,
      ...Object.fromEntries(Object.entries(stateColors).map(([state, color]) => [`--c-${state}`, color]))
    }).forEach(([name, value]) => root.style.setProperty(name, value));
  },

  getSetupDom() {
    const { el } = SteamFriends;
    const { url, qr } = this.setup;
    const steps = [
      qr ? "1. Scan the QR code or open the URL on your phone" : "1. Open the URL on the mirror itself (phone access: see README)",
      "2. Enter your Steam API key and SteamID",
      "3. The mirror updates automatically"
    ];
    return el("div", { className: "steam-setup" }, [
      el("div", { className: "setup-title", textContent: "Steam Friends Setup" }),
      ...(qr ? [el("img", { className: "setup-qr-image", src: qr, alt: "Setup QR code" })] : []),
      el("div", { className: "setup-url", textContent: url }),
      el("div", { className: "setup-instructions" }, steps.map(textContent => el("div", { textContent })))
    ]);
  },

  getDom() {
    const { el } = SteamFriends;
    const root = el("div", { className: "steam-root" });
    this.applyTheme(root);
    if (this.setup) {
      root.append(this.getSetupDom());
      return root;
    }

    root.append(this.header.build({ updateAvailable: this.updateAvailable }));
    if (this.configError) {
      root.append(el("div", { className: "steam-error", textContent: `Check config.js: ${this.configError}` }));
      return root;
    }

    const tbody = el("tbody");
    const table = el("table", { className: `steam-table ${this.config.magicBorder.enabled ? "magic-border" : ""}` }, [tbody]);
    table.style.borderRadius = this.config.borderRadius;
    this.rows.mount(tbody, this.friends);
    root.append(table);
    return root;
  },

  scheduleGlintCycle() {
    const minutes = new Set();
    while (minutes.size < 3) minutes.add(Math.floor(Math.random() * 60));
    minutes.forEach(m => this.trackTimeout(() => this.triggerIconGlint(), m * 60000));
    this.trackTimeout(() => this.scheduleGlintCycle(), 3600000);
  },

  triggerIconGlint() {
    const { icon } = this.header;
    icon?.classList.add("glinting");
    this.trackTimeout(() => icon?.classList.remove("glinting"), 700);
  }
});
