const NodeHelper = require("node_helper");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { networkInterfaces } = require("os");
const LOCAL_VERSION = require("./package.json").version;
const { SteamClient, FriendFeed } = require("./backend");
const { resolveSettings } = require("./settings");

const REQUEST_TIMEOUT = 10000;

module.exports = NodeHelper.create({
  start() {
    this.config = null;
    this.setupActive = false;
    this.setupRouteRegistered = false;
    this.feed = new FriendFeed({
      dir: __dirname,
      notify: (event, data) => this.sendSocketNotification(event, data)
    });
    this.api = axios.create({
      timeout: REQUEST_TIMEOUT,
      headers: { "Accept-Encoding": "gzip", "User-Agent": "MMM-SteamFriends/1.0" },
      httpAgent: new http.Agent({ keepAlive: true, maxSockets: 10 }),
      httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 10 })
    });
  },

  stop() {
    return this.feed.stop();
  },

  async generateQRCode(url) {
    try {
      return await require("qrcode").toDataURL(url, { width: 200, margin: 1, color: { dark: "#000000", light: "#FFFFFF" } });
    } catch (error) {
      console.error("[MMM-SteamFriends] QR generation failed:", error);
      return null;
    }
  },

  async socketNotificationReceived(notification, payload) {
    switch (notification) {
      case "INIT":
        return this.init(payload);
      case "SUSPEND":
        return this.feed.suspend();
      case "RESUME":
        return this.feed.resume();
      case "GENERATE_QR":
        this.sendSocketNotification("QR_GENERATED", {
          id: payload.id,
          dataUrl: await this.generateQRCode(payload.url)
        });
    }
  },

  async init(userConfig) {
    await this.feed.stop();
    const saved = await this.loadCredentials();
    const { config, errors } = resolveSettings(userConfig, saved);
    if (errors.length) return this.sendSocketNotification("CONFIG_ERROR", errors.join(" "));
    this.config = config;

    if (config.setup && (!config.steamApiKey || !config.steamId)) {
      this.setupActive = true;
      if (!this.setupRouteRegistered) {
        this.registerSetupRoutes();
        this.setupRouteRegistered = true;
      }
      return this.sendSocketNotification("SETUP_URL", this.detectSetupUrl());
    }

    if (config.setup && saved.steamApiKey) {
      this.sendSocketNotification("SETUP_COMPLETE", { steamId: config.steamId, steamApiKey: config.steamApiKey });
    }

    const key = config.steamApiKey || process.env.STEAM_API_KEY;
    if (!key) return this.sendSocketNotification("CONFIG_ERROR", "Steam API key not configured. Set account.steamApiKey or STEAM_API_KEY.");
    await this.feed.start(config, new SteamClient(this.api, key));
    this.checkForUpdate();
  },

  detectSetupUrl() {
    const nets = networkInterfaces();
    const isLan = (n) => n.family === "IPv4" && !n.internal;
    const preferred = ["eth0", "wlan0", "en0", "en1", "Ethernet", "Wi-Fi"]
      .map(name => nets[name]?.find(isLan))
      .find(Boolean);
    const addr = preferred ?? Object.values(nets).flat().find(isLan);
    return `http://${addr?.address ?? "localhost"}:8080/MMM-SteamFriends/setup`;
  },

  async loadCredentials() {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(this.path, "credentials.json"), "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") console.error("[MMM-SteamFriends] Failed to read credentials.json:", e.message);
      return {};
    }
  },

  async saveCredentials(steamId, steamApiKey) {
    await fs.promises.writeFile(path.join(this.path, "credentials.json"), JSON.stringify({ steamId, steamApiKey }), "utf8");
  },

  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", chunk => { raw += chunk; });
      req.on("end", () => { try { resolve(JSON.parse(raw)); } catch (e) { reject(e); } });
      req.on("error", reject);
    });
  },

  registerSetupRoutes() {
    this.expressApp.get("/MMM-SteamFriends/setup", (req, res) => {
      if (!this.setupActive) return res.status(404).send("Setup is not active.");
      res.sendFile(path.join(this.path, "setup.html"));
    });

    this.expressApp.post("/MMM-SteamFriends/setup", async (req, res) => {
      if (!this.setupActive) return res.status(404).send("Setup is not active.");

      let body;
      try {
        body = await this.readJsonBody(req);
      } catch (e) {
        return res.json({ ok: false, error: "Could not parse request body." });
      }

      const steamId = body.steamId;
      const steamApiKey = body.steamApiKey?.trim();

      if (!steamId || !/^\d{17}$/.test(steamId)) {
        return res.json({ ok: false, error: "SteamID must be a 17-digit number." });
      }
      if (!steamApiKey || steamApiKey.length < 10) {
        return res.json({ ok: false, error: "API key looks too short." });
      }

      const steam = new SteamClient(this.api, steamApiKey);
      try {
        const players = await steam.players([steamId]);
        if (players.length === 0) {
          return res.json({ ok: false, error: "Steam did not return a profile. Check your SteamID." });
        }
      } catch (e) {
        const error = e.response?.status === 403
          ? "API key rejected by Steam. Double-check it."
          : `Steam API error: ${e.message}`;
        return res.json({ ok: false, error });
      }

      this.setupActive = false;
      await this.saveCredentials(steamId, steamApiKey);
      Object.assign(this.config, { steamId, steamApiKey });
      this.sendSocketNotification("SETUP_COMPLETE", { steamId, steamApiKey });
      res.json({ ok: true });
      await this.feed.start(this.config, steam);
    });
  },

  async checkForUpdate() {
    try {
      const res = await this.api.get(
        "https://raw.githubusercontent.com/th3pajay/MMM-SteamFriends/main/package.json",
        { timeout: 5000 }
      );
      const remote = res.data?.version;
      if (remote && this.isNewerVersion(remote, LOCAL_VERSION)) {
        this.sendSocketNotification("UPDATE_AVAILABLE", remote);
      }
    } catch {}
  },

  isNewerVersion(remote, local) {
    const r = remote.split(".").map(Number);
    const l = local.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      if ((r[i] || 0) !== (l[i] || 0)) return (r[i] || 0) > (l[i] || 0);
    }
    return false;
  }
});
