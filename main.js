"use strict";

const { Plugin, PluginSettingTab, Setting, Notice, requestUrl, Platform } = require("obsidian");

const DEFAULT_SETTINGS = {
  appKey: "",
  appSecret: "",
  refreshToken: "",
  accessToken: "",
  excludeObsidian: true,
  excludedFiles: [
    ".obsidian/plugins/image-deck/data.json",
    ".obsidian/plugins/plain-text-editor/data.json"
  ],
  mode: "bidirectional",
  lastSyncAt: "",
  syncState: null,
  oauthVerifier: "",
  oauthState: "",
  remoteRoot: "",
  concurrency: Platform.isMobile ? 4 : 6
};

const API = "https://api.dropboxapi.com/2";
const CONTENT = "https://content.dropboxapi.com/2";
const OWN_DATA = ".obsidian/plugins/dropbox-mirror-sync/data.json";
const API_REQUEST_TIMEOUT_MS = 45_000;
const CONTENT_REQUEST_TIMEOUT_MS = 120_000;
const MAX_RETRY_DELAY_MS = 30_000;
const OAUTH_CALLBACK = "obsidian://dropbox-mirror-sync-auth";

function norm(path) {
  return String(path || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
}

function key(path) { return norm(path).toLocaleLowerCase("en-US"); }
function localPathFromDropbox(path, dropboxRoot) {
  const normalized = norm(path);
  const root = norm(dropboxRoot);
  return normalized.toLocaleLowerCase("en-US").startsWith(`${root.toLocaleLowerCase("en-US")}/`)
    ? normalized.slice(root.length + 1)
    : "";
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function retryDelayMs(res, attempt) {
  const bodySeconds = Number(res?.json?.error?.retry_after ?? res?.json?.retry_after);
  const headerSeconds = Number(res?.headers?.["retry-after"] ?? res?.headers?.["Retry-After"]);
  const requestedMs = Number.isFinite(bodySeconds) && bodySeconds >= 0
    ? bodySeconds * 1000
    : Number.isFinite(headerSeconds) && headerSeconds >= 0 ? headerSeconds * 1000 : 0;
  const backoffMs = 500 * (2 ** attempt);
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(requestedMs, backoffMs) + Math.floor(Math.random() * 250));
}

class DropboxRequestTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`${label} timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    this.name = "DropboxRequestTimeoutError";
  }
}

async function requestWithTimeout(options, label, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new DropboxRequestTimeoutError(label, timeoutMs)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([requestUrl(options), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function requestWithRetry(options, label, timeoutMs, attempts) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await requestWithTimeout(options, label, timeoutMs);
      if (res.status !== 429 && res.status < 500) return res;
      lastError = new Error(`${label} failed (${res.status}): ${res.text}`);
      if (attempt + 1 < attempts) await sleep(retryDelayMs(res, attempt));
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= attempts) throw error;
      await sleep(retryDelayMs(null, attempt));
    }
  }
  throw lastError || new Error(`${label} failed after retries.`);
}

async function forEachConcurrent(items, concurrency, worker, onComplete) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index], index);
      onComplete?.(items[index], index);
    }
  });
  const results = await Promise.allSettled(workers);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}
function secondPrecision(ms) { return Math.floor(Number(ms || 0) / 1000) * 1000; }
async function sha256(data) {
  return crypto.subtle.digest("SHA-256", data);
}

function randomUrlSafe(length = 64) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, b => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"[b % 66]).join("");
}

function base64Url(buffer) {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function dropboxApiArg(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

class DropboxMirrorSync extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.setExcludedFiles(this.settings.excludedFiles);
    const remoteRoot = this.dropboxRoot();
    if (this.settings.remoteRoot !== remoteRoot) {
      this.settings.remoteRoot = remoteRoot;
      this.settings.syncState = null;
      this.settings.lastSyncAt = "";
      await this.saveSettings();
    }
    this.syncing = false;
    this.downloadedLogicalTimes = new Map();
    this.syncNotice = null;
    this.syncProgress = null;
    this.syncLog = null;
    this.statusBarItem = this.addStatusBarItem();
    this.registerObsidianProtocolHandler("dropbox-mirror-sync-auth", params => this.finishOAuth(params));
    this.addRibbonIcon("refresh-cw", "Dropbox sync", () => this.sync(this.settings.mode));
    this.addCommand({ id: "sync", name: "Sync using selected mode", callback: () => this.sync(this.settings.mode) });
    this.addCommand({ id: "push", name: "Push local vault to Dropbox", callback: () => this.sync("push") });
    this.addCommand({ id: "pull", name: "Pull Dropbox to local vault", callback: () => this.sync("pull") });
    this.addCommand({ id: "bidirectional", name: "Run two-way sync", callback: () => this.sync("bidirectional") });
    this.settingTab = new DropboxMirrorSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
  }

  async saveSettings() { await this.saveData(this.settings); }

  showSyncStatus(action, path = "", current = 0, total = 0, log = this.syncLog) {
    if (this.syncProgress) {
      current = this.syncProgress.completed;
      total = this.syncProgress.total;
    }
    const progress = total ? ` ${current}/${total}` : "";
    const transfers = log
      ? `\n↑${log.uploaded} ↓${log.downloaded} cloud−${log.remoteDeleted} local−${log.localDeleted}`
      : "";
    const file = path ? `\n${path}` : "";
    const message = `Dropbox: ${action}${progress}${transfers}${file}`;
    this.statusBarItem.setText(`Dropbox: ${action}${progress}`);
    this.statusBarItem.setAttr("title", message);
    this.syncNotice?.setMessage(message);
  }

  beginProgress(total, log) {
    this.syncProgress = { completed: 0, total };
    this.syncLog = log;
  }

  completeProgressItem() {
    if (!this.syncProgress) return;
    this.syncProgress.completed++;
    this.showSyncStatus("同期中");
  }

  clearSyncStatus() {
    this.statusBarItem.setText("");
    this.statusBarItem.setAttr("title", "");
    this.syncProgress = null;
    this.syncLog = null;
  }

  dropboxRoot() { return `/${norm(this.app.vault.getName())}`; }

  dbxPath(path) { return `${this.dropboxRoot()}/${norm(path)}`; }

  async createOAuthUrl() {
    if (!this.settings.appKey) throw new Error("Dropbox app keyを先に入力してください。");
    const verifier = randomUrlSafe(64);
    const challenge = base64Url(await sha256(new TextEncoder().encode(verifier)));
    const state = randomUrlSafe(32);
    this.settings.oauthVerifier = verifier;
    this.settings.oauthState = state;
    await this.saveSettings();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: this.settings.appKey,
      redirect_uri: OAUTH_CALLBACK,
      token_access_type: "offline",
      code_challenge_method: "S256",
      code_challenge: challenge,
      state
    });
    return `https://www.dropbox.com/oauth2/authorize?${query}`;
  }

  async finishOAuth(params) {
    try {
      if (params.error) throw new Error(params.error_description || params.error);
      if (!params.code) throw new Error("Dropboxから認証コードが返されませんでした。");
      if (!this.settings.oauthVerifier || params.state !== this.settings.oauthState) throw new Error("認証状態が一致しません。認証URLを作り直してください。");
      const body = new URLSearchParams({
        code: params.code,
        grant_type: "authorization_code",
        code_verifier: this.settings.oauthVerifier,
        client_id: this.settings.appKey,
        redirect_uri: OAUTH_CALLBACK
      }).toString();
      const res = await requestWithRetry({
        url: "https://api.dropboxapi.com/oauth2/token", method: "POST",
        contentType: "application/x-www-form-urlencoded", body, throw: false
      }, "Dropbox OAuth", API_REQUEST_TIMEOUT_MS, 2);
      if (res.status < 200 || res.status >= 300 || !res.json?.access_token) throw new Error(`Token exchange failed (${res.status}): ${res.text}`);
      this.settings.accessToken = res.json.access_token;
      this.settings.refreshToken = res.json.refresh_token || this.settings.refreshToken;
      this.settings.oauthVerifier = "";
      this.settings.oauthState = "";
      await this.saveSettings();
      this.settingTab?.display();
    } catch (error) {
      console.error("Dropbox OAuth", error);
      new Notice(`Dropbox認証に失敗しました: ${error.message || error}`, 12000);
    }
  }

  setExcludedFiles(paths) {
    const files = Array.isArray(paths) ? paths : DEFAULT_SETTINGS.excludedFiles;
    this.settings.excludedFiles = files.map(path => norm(path.trim())).filter(Boolean);
    this.excludedFileKeys = new Set(this.settings.excludedFiles.map(key));
    const state = this.settings.syncState;
    if (state) {
      for (const entries of [state.local, state.remote, state.localPhysical]) {
        if (!entries) continue;
        for (const path of this.excludedFileKeys) delete entries[path];
      }
    }
  }

  included(path) {
    const p = norm(path);
    const fileKey = key(p);
    if (!p || fileKey === key(OWN_DATA) || this.excludedFileKeys.has(fileKey)) return false;
    if (this.settings.excludeObsidian && (p === ".obsidian" || p.startsWith(".obsidian/"))) return false;
    return true;
  }

  async getAccessToken() {
    if (this.settings.refreshToken && this.settings.appKey) {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: this.settings.refreshToken,
        client_id: this.settings.appKey,
        ...(this.settings.appSecret ? { client_secret: this.settings.appSecret } : {})
      }).toString();
      const res = await requestWithRetry({
        url: "https://api.dropboxapi.com/oauth2/token",
        method: "POST",
        contentType: "application/x-www-form-urlencoded",
        body,
        throw: false
      }, "Dropbox token refresh", API_REQUEST_TIMEOUT_MS, 3);
      if (res.status >= 200 && res.status < 300 && res.json?.access_token) return res.json.access_token;
      throw new Error(`Dropbox token refresh failed (${res.status}): ${res.text}`);
    }
    if (this.settings.accessToken) return this.settings.accessToken;
    throw new Error("Dropbox access token, or app key and refresh token, is not configured.");
  }

  async rpc(route, body, token) {
    const res = await requestWithRetry({
      url: API + route,
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      contentType: "application/json",
      body: JSON.stringify(body || {}),
      throw: false
    }, `Dropbox ${route}`, API_REQUEST_TIMEOUT_MS, 4);
    if (res.status < 200 || res.status >= 300) throw new Error(`${route} failed (${res.status}): ${res.text}`);
    return res.json;
  }

  async listRemote(token) {
    const dropboxRoot = this.dropboxRoot();
    await this.ensureRemoteRoot(token);
    let page = await this.rpc("/files/list_folder", { path: dropboxRoot, recursive: true, include_deleted: false }, token);
    const result = new Map();
    while (true) {
      for (const entry of page.entries || []) {
        if (entry[".tag"] !== "file") continue;
        const path = localPathFromDropbox(entry.path_display || entry.path_lower, dropboxRoot);
        if (this.included(path)) result.set(key(path), {
          path, rev: entry.rev, size: entry.size,
          modified: secondPrecision(Date.parse(entry.client_modified || entry.server_modified || 0) || 0)
        });
      }
      if (!page.has_more) break;
      page = await this.rpc("/files/list_folder/continue", { cursor: page.cursor }, token);
    }
    return result;
  }

  async ensureRemoteRoot(token) {
    const dropboxRoot = this.dropboxRoot();
    try {
      const metadata = await this.rpc("/files/get_metadata", { path: dropboxRoot }, token);
      if (metadata[".tag"] !== "folder") throw new Error(`${dropboxRoot} exists in Dropbox but is not a folder.`);
    } catch (error) {
      if (!String(error).includes("not_found")) throw error;
      await this.rpc("/files/create_folder_v2", { path: dropboxRoot, autorename: false }, token);
    }
  }

  async listLocal() {
    const adapter = this.app.vault.adapter;
    const result = new Map();
    const walk = async dir => {
      const listed = await adapter.list(dir);
      for (const file of listed.files) {
        const path = norm(file);
        if (!this.included(path)) continue;
        const stat = await adapter.stat(path);
        if (stat?.type === "file") result.set(key(path), {
          path, size: stat.size, modified: secondPrecision(stat.mtime)
        });
      }
      for (const folder of listed.folders) {
        const path = norm(folder);
        if (!this.included(path)) continue;
        await walk(path);
      }
    };
    await walk("");
    return result;
  }

  async ensureLocalParent(path) {
    const adapter = this.app.vault.adapter;
    const parts = norm(path).split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await adapter.exists(current))) {
        try { await adapter.mkdir(current); }
        catch (error) { if (!(await adapter.exists(current))) throw error; }
      }
    }
  }

  async upload(path, token) {
    const data = await this.app.vault.adapter.readBinary(path);
    const stat = await this.app.vault.adapter.stat(path);
    const res = await requestWithRetry({
      url: CONTENT + "/files/upload",
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": dropboxApiArg({
          path: this.dbxPath(path), mode: "overwrite", autorename: false, mute: true,
          client_modified: new Date(secondPrecision(stat.mtime)).toISOString().replace(/\.\d{3}Z$/, "Z")
        })
      },
      contentType: "application/octet-stream",
      body: data,
      throw: false
    }, `Upload ${path}`, CONTENT_REQUEST_TIMEOUT_MS, 3);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Upload ${path} failed (${res.status}): ${res.text}`);
    }
  }

  async download(path, token, modified) {
    const res = await requestWithRetry({
      url: CONTENT + "/files/download",
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Dropbox-API-Arg": dropboxApiArg({ path: this.dbxPath(path) }) },
      throw: false
    }, `Download ${path}`, CONTENT_REQUEST_TIMEOUT_MS, 3);
    if (res.status < 200 || res.status >= 300) throw new Error(`Download ${path} failed (${res.status}): ${res.text}`);
    await this.ensureLocalParent(path);
    await this.app.vault.adapter.writeBinary(path, res.arrayBuffer);
    if (modified) this.downloadedLogicalTimes.set(key(path), secondPrecision(modified));
  }

  async deleteRemote(path, token) {
    try { await this.rpc("/files/delete_v2", { path: this.dbxPath(path) }, token); }
    catch (e) { if (!String(e).includes("not_found")) throw e; }
  }

  async deleteLocal(path) {
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(path)) await adapter.remove(path);
  }

  previousMaps() {
    const state = this.settings.syncState || { local: {}, remote: {} };
    return {
      local: state.local || {}, remote: state.remote || {}, localPhysical: state.localPhysical || {},
      initialized: state.version === 4 && !!state.initialized
    };
  }

  localFingerprint(file, previous, previousPhysical) {
    const physical = `${file.size}:${file.modified}`;
    if (previousPhysical === physical && previous) return previous;
    return physical;
  }

  remoteFingerprint(file) { return `${file.size}:${file.modified}`; }

  async sameFile(local, remote, previousLocal, previousPhysical) {
    const localFp = await this.localFingerprint(local, previousLocal, previousPhysical);
    return localFp === this.remoteFingerprint(remote);
  }

  async runPush(local, remote, token, log) {
    const prev = this.previousMaps();
    const keys = [...new Set([...local.keys(), ...remote.keys()])];
    this.beginProgress(keys.length, log);
    await forEachConcurrent(keys, this.settings.concurrency, async (k, index) => {
      const file = local.get(k), r = remote.get(k);
      const path = file?.path || r?.path || k;
      this.showSyncStatus("Scan", path, index + 1, keys.length);
      if (!file && r) {
        this.showSyncStatus("Delete remote", r.path, index + 1, keys.length);
        await this.deleteRemote(r.path, token); log.remoteDeleted++;
        return;
      }
      if (!r || !(await this.sameFile(file, r, prev.local[k], prev.localPhysical[k]))) {
        this.showSyncStatus("Upload", file.path, index + 1, keys.length);
        await this.upload(file.path, token); log.uploaded++;
      }
    }, () => this.completeProgressItem());
  }

  async runPull(local, remote, token, log) {
    const prev = this.previousMaps();
    const keys = [...new Set([...local.keys(), ...remote.keys()])];
    this.beginProgress(keys.length, log);
    await forEachConcurrent(keys, this.settings.concurrency, async (k, index) => {
      const file = remote.get(k), l = local.get(k);
      const path = file?.path || l?.path || k;
      this.showSyncStatus("Scan", path, index + 1, keys.length);
      if (!file && l) {
        this.showSyncStatus("Delete local", l.path, index + 1, keys.length);
        await this.deleteLocal(l.path); log.localDeleted++;
        return;
      }
      if (!l || !(await this.sameFile(l, file, prev.local[k], prev.localPhysical[k]))) {
        this.showSyncStatus("Download", file.path, index + 1, keys.length);
        await this.download(file.path, token, file.modified); log.downloaded++;
      }
    }, () => this.completeProgressItem());
  }

  async runBidirectional(local, remote, token, log) {
    const prev = this.previousMaps();
    const keys = new Set([...local.keys(), ...remote.keys()]);
    for (const k of [...Object.keys(prev.local), ...Object.keys(prev.remote)]) {
      if (this.included(k)) keys.add(k);
    }
    this.beginProgress(keys.size, log);
    await forEachConcurrent([...keys], this.settings.concurrency, async (k, arrayIndex) => {
      const index = arrayIndex + 1;
      const l = local.get(k), r = remote.get(k);
      const path = l?.path || r?.path || k;
      this.showSyncStatus("Scan", path, index, keys.size);
      if (!prev.initialized) {
        if (l && !r) { this.showSyncStatus("Upload", l.path, index, keys.size); await this.upload(l.path, token); log.uploaded++; }
        else if (!l && r) { this.showSyncStatus("Download", r.path, index, keys.size); await this.download(r.path, token, r.modified); log.downloaded++; }
        else if (l && r) {
          if (!(await this.sameFile(l, r, prev.local[k], prev.localPhysical[k]))) {
            if (l.modified > r.modified) { this.showSyncStatus("Upload", l.path, index, keys.size); await this.upload(l.path, token); log.uploaded++; }
            else { this.showSyncStatus("Download", r.path, index, keys.size); await this.download(r.path, token, r.modified); log.downloaded++; }
          }
        }
        return;
      }
      const hadL = Object.prototype.hasOwnProperty.call(prev.local, k);
      const hadR = Object.prototype.hasOwnProperty.call(prev.remote, k);
      const localFp = l ? await this.localFingerprint(l, prev.local[k], prev.localPhysical[k]) : null;
      const remoteFp = r ? this.remoteFingerprint(r) : null;
      const lChanged = l ? (!hadL || prev.local[k] !== localFp) : hadL;
      const rChanged = r ? (!hadR || prev.remote[k] !== remoteFp) : hadR;
      if (!lChanged && !rChanged) return;
      // If the file existed on both sides at the last successful sync, a missing
      // copy is an explicit deletion. Prefer that deletion even when Dropbox or
      // the local filesystem also changed the surviving copy's metadata. The old
      // conflict fallback restored the surviving copy and resurrected deletions.
      if (hadL && hadR && !l && r) {
        this.showSyncStatus("Delete remote", r.path, index, keys.size);
        await this.deleteRemote(r.path, token); log.remoteDeleted++;
        return;
      }
      if (hadL && hadR && l && !r) {
        this.showSyncStatus("Delete local", l.path, index, keys.size);
        await this.deleteLocal(l.path); log.localDeleted++;
        return;
      }
      if (lChanged && !rChanged) {
        if (l) { this.showSyncStatus("Upload", l.path, index, keys.size); await this.upload(l.path, token); log.uploaded++; }
        else if (r) { this.showSyncStatus("Delete remote", r.path, index, keys.size); await this.deleteRemote(r.path, token); log.remoteDeleted++; }
      } else if (!lChanged && rChanged) {
        if (r) { this.showSyncStatus("Download", r.path, index, keys.size); await this.download(r.path, token, r.modified); log.downloaded++; }
        else if (l) { this.showSyncStatus("Delete local", l.path, index, keys.size); await this.deleteLocal(l.path); log.localDeleted++; }
      } else if (l && r) {
        if (localFp !== remoteFp) {
          if (l.modified > r.modified) { this.showSyncStatus("Upload", l.path, index, keys.size); await this.upload(l.path, token); log.uploaded++; }
          else { this.showSyncStatus("Download", r.path, index, keys.size); await this.download(r.path, token, r.modified); log.downloaded++; }
        }
      } else if (l && !r) {
        this.showSyncStatus("Upload", l.path, index, keys.size); await this.upload(l.path, token); log.uploaded++;
      } else if (!l && r) {
        this.showSyncStatus("Download", r.path, index, keys.size); await this.download(r.path, token, r.modified); log.downloaded++;
      }
    }, () => this.completeProgressItem());
  }

  async saveSnapshot(token) {
    const [local, remote] = await Promise.all([this.listLocal(), this.listRemote(token)]);
    const previous = this.previousMaps();
    const localState = {}, localPhysical = {}, remoteState = {};
    if (this.settings.excludeObsidian) {
      for (const [saved, next] of [
        [previous.local, localState],
        [previous.localPhysical, localPhysical],
        [previous.remote, remoteState]
      ]) {
        for (const [k, value] of Object.entries(saved)) {
          if (k.startsWith(".obsidian/")) next[k] = value;
        }
      }
    }
    for (const [k, f] of local) {
      const downloadedTime = this.downloadedLogicalTimes.get(k);
      localState[k] = downloadedTime === undefined
        ? this.localFingerprint(f, previous.local[k], previous.localPhysical[k])
        : `${f.size}:${downloadedTime}`;
      localPhysical[k] = `${f.size}:${f.modified}`;
    }
    for (const [k, f] of remote) remoteState[k] = this.remoteFingerprint(f);
    this.settings.syncState = { version: 4, initialized: true, local: localState, localPhysical, remote: remoteState };
    this.settings.lastSyncAt = new Date().toISOString();
    await this.saveSettings();
  }

  async testConnection() {
    const token = await this.getAccessToken();
    const result = await this.rpc("/users/get_current_account", {}, token);
    return result.name?.display_name || result.email || "Connected";
  }

  async disconnectDropbox() {
    if (!this.settings.accessToken && !this.settings.refreshToken) throw new Error("Dropboxは認証されていません。");
    const token = await this.getAccessToken();
    await this.rpc("/auth/token/revoke", {}, token);
    this.settings.accessToken = "";
    this.settings.refreshToken = "";
    this.settings.oauthVerifier = "";
    this.settings.oauthState = "";
    this.settings.syncState = null;
    this.settings.lastSyncAt = "";
    await this.saveSettings();
  }

  async sync(mode) {
    if (this.syncing) return new Notice("Dropbox sync is already running.");
    this.syncing = true;
    this.downloadedLogicalTimes.clear();
    this.syncNotice = new Notice("Dropbox: 同期を開始しています…", 0);
    this.showSyncStatus("ローカルとDropboxを確認中");
    const log = { uploaded: 0, downloaded: 0, remoteDeleted: 0, localDeleted: 0 };
    try {
      const token = await this.getAccessToken();
      const [local, remote] = await Promise.all([this.listLocal(), this.listRemote(token)]);
      if (mode === "push") await this.runPush(local, remote, token, log);
      else if (mode === "pull") await this.runPull(local, remote, token, log);
      else await this.runBidirectional(local, remote, token, log);
      this.syncProgress = null;
      this.showSyncStatus("同期履歴を保存中", "", 0, 0, log);
      await this.saveSnapshot(token);
      this.syncNotice.hide();
      this.syncNotice = null;
      new Notice(`Dropbox sync complete: ↑${log.uploaded} ↓${log.downloaded} cloud−${log.remoteDeleted} local−${log.localDeleted}`, 8000);
    } catch (error) {
      console.error("Dropbox Mirror Sync", error);
      this.syncNotice?.hide();
      this.syncNotice = null;
      new Notice(`Dropbox sync failed: ${error.message || error}`, 12000);
    } finally {
      this.syncing = false;
      this.clearSyncStatus();
    }
  }
}

class DropboxMirrorSyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  getSettingDefinitions() {
    const connection = { type: "group", items: [] };
    const sync = { type: "group", heading: "同期設定", items: [] };
    const history = { type: "group", heading: "同期と履歴", items: [] };
    const row = (name, desc, configure) => ({
      name, desc, render: setting => { configure(setting); }
    });

    connection.items.push(row("Dropbox app key", "Required when using a refresh token.", setting => setting.addText(t => t
      .setPlaceholder("App key").setValue(this.plugin.settings.appKey)
      .onChange(async v => { this.plugin.settings.appKey = v.trim(); await this.plugin.saveSettings(); }))));
    const connected = Boolean(this.plugin.settings.refreshToken || this.plugin.settings.accessToken);
    if (connected) {
      connection.items.push(row("Dropbox認証", "Dropboxとの接続を解除します。", setting => setting.addButton(b => b
        .setWarning().setButtonText("認証を解除").onClick(async () => {
          if (!confirm("Dropboxとの接続を解除しますか？")) return;
          b.setDisabled(true);
          try {
            await this.plugin.disconnectDropbox();
            new Notice("Dropboxの認証を解除しました。", 8000);
            if (typeof this.update === "function") this.update();
            else this.display();
          } catch (e) {
            new Notice(`認証解除に失敗しました: ${e.message || e}`, 12000);
            b.setDisabled(false);
          }
        }))));
    } else {
      connection.items.push(row("Dropbox認証", `Dropbox App ConsoleのRedirect URIに ${OAUTH_CALLBACK} を登録してから実行してください。`, authSetting => authSetting.addButton(b => b
      .setCta().setButtonText("認証URLを表示").onClick(async () => {
        try {
          const url = await this.plugin.createOAuthUrl();
          const old = authSetting.infoEl.querySelector(".dropbox-mirror-sync-auth-url");
          if (old) old.remove();
          const area = authSetting.infoEl.createDiv({ cls: "dropbox-mirror-sync-auth-url" });
          area.createEl("div", { text: "次のURLをクリックしてDropboxで許可してください：" });
          area.createEl("a", { text: url, href: url, cls: "external-link" });
          area.createEl("button", { text: "URLをコピー" }).onclick = async () => {
            await navigator.clipboard.writeText(url); new Notice("認証URLをコピーしました。");
          };
        } catch (e) { new Notice(e.message || String(e), 8000); }
      }))));
    }
    sync.items.push(row("Sync mode", "", setting => setting.addDropdown(d => d
      .addOption("push", "Push (local → Dropbox)")
      .addOption("pull", "Pull (Dropbox → local)")
      .addOption("bidirectional", "Two-way")
      .setValue(this.plugin.settings.mode)
      .onChange(async v => { this.plugin.settings.mode = v; await this.plugin.saveSettings(); }))));
    sync.items.push(row("Exclude .obsidian", "Recommended. Plugin settings, themes, and workspace state will not be synced. Sync history and credentials are always excluded.", setting => setting.addToggle(t => t
      .setValue(this.plugin.settings.excludeObsidian)
      .onChange(async v => {
        if (this.plugin.syncing) {
          t.setValue(this.plugin.settings.excludeObsidian);
          new Notice("同期が完了してから設定を変更してください。");
          return;
        }
        this.plugin.settings.excludeObsidian = v;
        await this.plugin.saveSettings();
      }))));
    sync.items.push(row("除外ファイル", "Vaultからの相対パスを1行に1つ入力してください。すべての同期モードで転送と削除から除外します。設定は端末ごとに保存されます。", setting => setting.addTextArea(text => {
        const current = () => this.plugin.settings.excludedFiles.join("\n");
        text.setValue(current());
        setting.setClass("dropbox-mirror-sync-exclusions");
        text.inputEl.rows = Platform.isMobile ? 3 : 4;
        if (!Platform.isMobile) text.inputEl.cols = 44;
        text.inputEl.addEventListener("change", async () => {
          if (this.plugin.syncing) {
            text.setValue(current());
            new Notice("同期が完了してから設定を変更してください。");
            return;
          }
          this.plugin.setExcludedFiles(text.getValue().split(/\r?\n/));
          text.setValue(current());
          await this.plugin.saveSettings();
        });
      })));
    sync.items.push(row("同時処理数", "携帯版は4を推奨。端末が不安定になる場合は2以下にしてください。", setting => setting.addDropdown(d => {
      for (let n = 1; n <= 8; n++) d.addOption(String(n), String(n));
      return d.setValue(String(this.plugin.settings.concurrency)).onChange(async value => {
        this.plugin.settings.concurrency = Number(value);
        await this.plugin.saveSettings();
      });
    })));
    history.items.push(row("Test connection", "", setting => setting.addButton(b => b.setButtonText("Test").onClick(async () => {
      b.setDisabled(true);
      try { new Notice(`Dropbox connected: ${await this.plugin.testConnection()}`); }
      catch (e) { new Notice(`Connection failed: ${e.message || e}`, 10000); }
      finally { b.setDisabled(false); }
    }))));
    history.items.push(row("Run sync now", "", setting => setting.addButton(b => b.setCta().setButtonText("Sync").onClick(() => this.plugin.sync(this.plugin.settings.mode)))));
    history.items.push(row("Reset sync history", "The next two-way sync becomes a safe first sync and will not propagate deletions.", setting => setting.addButton(b => b
      .setWarning().setButtonText("Reset").onClick(async () => {
        this.plugin.settings.syncState = null; await this.plugin.saveSettings(); new Notice("Sync history reset.");
      }))));
    history.items.push({
      name: "Last sync",
      desc: this.plugin.settings.lastSyncAt
        ? new Date(this.plugin.settings.lastSyncAt).toLocaleString()
        : "Not synced yet."
    });
    return [connection, sync, history];
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    for (const group of this.getSettingDefinitions()) {
      if (group.heading) new Setting(containerEl).setName(group.heading).setHeading();
      for (const item of group.items) {
        const setting = new Setting(containerEl).setName(item.name).setDesc(item.desc);
        item.render?.(setting);
      }
    }
  }
}

module.exports = DropboxMirrorSync;
