const NodeHelper = require("node_helper");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const https = require("https");
const { networkInterfaces } = require("os");
const LOCAL_VERSION = require("./package.json").version;
const { SteamClient, FriendFeed } = require("./backend");
const { resolveSettings } = require("./settings");

const REQUEST_TIMEOUT = 10000;
const SETUP_PATH = "/MMM-SteamFriends/setup";
const MAX_BODY_LENGTH = 2000;

module.exports = NodeHelper.create({
  start() {
    this.config = null;
    this.setup = null;
    this.queue = Promise.resolve();
    this.credentialsFile = path.join(this.path, ".credentials.json");
    this.feed = new FriendFeed({
      dir: this.path,
      notify: (event, data) => this.sendSocketNotification(event, data)
    });
    this.api = axios.create({
      timeout: REQUEST_TIMEOUT,
      headers: { "Accept-Encoding": "gzip", "User-Agent": "MMM-SteamFriends/1.0" },
      httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 10 })
    });
    this.registerSetupRoutes();
  },

  stop() {
    return this.feed.stop();
  },

  enqueue(task) {
    this.queue = this.queue.then(task).catch(error => console.error("[MMM-SteamFriends]", error.message));
    return this.queue;
  },

  async socketNotificationReceived(notification, payload) {
    switch (notification) {
      case "INIT":
        this.feed.suspended = false;
        return this.enqueue(() => this.connect(payload));
      case "SUSPEND":
        return this.feed.suspend();
      case "RESUME":
        return this.feed.resume();
    }
  },

  async connect(clientConfig) {
    this.checkForUpdate();
    if (this.feed.config) return this.feed.replay();

    const entry = global.config?.modules?.find(m => m.module === this.name && !m.disabled);
    const { config, errors } = resolveSettings((entry ? entry.config : clientConfig) ?? {}, await this.loadCredentials());
    if (errors.length) return this.sendSocketNotification("CONFIG_ERROR", errors.join(" "));
    this.config = config;

    if (config.setup && (!config.steamApiKey || !config.steamId)) {
      this.setup = await this.setupInfo();
      return this.sendSocketNotification("SETUP_URL", this.setup);
    }

    const key = config.steamApiKey || process.env.STEAM_API_KEY;
    if (!key) return this.sendSocketNotification("CONFIG_ERROR", "Steam API key not configured. Set account.steamApiKey or STEAM_API_KEY.");
    await this.feed.start(config, new SteamClient(this.api, key));
  },

  async setupInfo() {
    const { address, port = 8080, useHttps } = global.config ?? {};
    const local = /^(localhost$|127\.|::1$)/.test(address || "localhost");
    const host = local ? "localhost" : /^(0\.0\.0\.0|::)$/.test(address) ? this.lanAddress() : address;
    const url = `${useHttps ? "https" : "http"}://${host}:${process.env.MM_PORT || port}${SETUP_PATH}`;
    return { url, qr: local ? null : await this.generateQRCode(url) };
  },

  lanAddress() {
    const nets = networkInterfaces();
    const isLan = (n) => n.family === "IPv4" && !n.internal;
    const preferred = ["eth0", "wlan0", "en0", "en1", "Ethernet", "Wi-Fi"].map(name => nets[name]?.find(isLan)).find(Boolean);
    return (preferred ?? Object.values(nets).flat().find(isLan))?.address ?? "localhost";
  },

  async generateQRCode(url) {
    try {
      return await require("qrcode").toDataURL(url, { width: 200, margin: 1, color: { dark: "#000000", light: "#FFFFFF" } });
    } catch (error) {
      console.error("[MMM-SteamFriends] QR generation failed:", error.message);
      return null;
    }
  },

  async loadCredentials() {
    const legacyFile = path.join(this.path, "credentials.json");
    await fs.promises.rename(legacyFile, this.credentialsFile).then(() => fs.promises.chmod(this.credentialsFile, 0o600)).catch(() => {});
    try {
      return JSON.parse(await fs.promises.readFile(this.credentialsFile, "utf8")) ?? {};
    } catch (error) {
      if (error.code !== "ENOENT") console.error("[MMM-SteamFriends] Failed to read .credentials.json:", error.message);
      return {};
    }
  },

  registerSetupRoutes() {
    this.expressApp.get(SETUP_PATH, (req, res) => {
      if (!this.setup) return res.status(404).send("Setup is not active.");
      res.sendFile(path.join(this.path, "setup.html"));
    });

    this.expressApp.post(SETUP_PATH, async (req, res) => {
      if (!this.setup) return res.status(404).send("Setup is not active.");
      const error = await this.applySetup(req).catch(e => e.message);
      res.json({ ok: !error, error });
    });
  },

  async readJson(req) {
    let raw = "";
    for await (const part of req) {
      raw += part;
      if (raw.length > MAX_BODY_LENGTH) throw new Error("Request is too large.");
    }
    try {
      return JSON.parse(raw) ?? {};
    } catch {
      throw new Error("Could not parse request body.");
    }
  },

  async applySetup(req) {
    const body = await this.readJson(req);
    const steamId = String(body.steamId ?? "").trim();
    const steamApiKey = String(body.steamApiKey ?? "").trim();
    if (!/^\d{17}$/.test(steamId)) throw new Error("SteamID must be a 17-digit number.");
    if (!/^[0-9a-f]{32}$/i.test(steamApiKey)) throw new Error("API key must be 32 characters, 0-9 and A-F.");

    const steam = new SteamClient(this.api, steamApiKey);
    const players = await steam.players([steamId]).catch(e => {
      throw new Error([401, 403].includes(e.response?.status) ? "API key rejected by Steam. Double-check it." : `Steam API error: ${e.message}`);
    });
    if (!players.length) throw new Error("Steam did not return a profile. Check your SteamID.");

    await fs.promises.writeFile(this.credentialsFile, JSON.stringify({ steamId, steamApiKey }), { mode: 0o600 });
    this.setup = null;
    Object.assign(this.config, { steamId, steamApiKey });
    this.sendSocketNotification("SETUP_COMPLETE");
    this.enqueue(() => this.feed.start(this.config, steam));
  },

  async checkForUpdate() {
    try {
      const { data } = await this.api.get("https://raw.githubusercontent.com/th3pajay/MMM-SteamFriends/main/package.json", { timeout: 5000 });
      if (data?.version?.localeCompare(LOCAL_VERSION, undefined, { numeric: true }) > 0) this.sendSocketNotification("UPDATE_AVAILABLE");
    } catch {}
  }
});
