"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { openLock, writeFileAtomic } = require("./fs");
const { resolveGithubToken } = require("./github-star");
const { validateSnapshot, validId, MAX_BYTES, MAX_DEVICES } = require("./local-usage-transfer");

const FOLDER = "tokentracker-usage";
const RESERVED = new Set(["shenzili/tokentracker", "xiufengsun/tokentracker"]);
const REPO = /^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i;
const SHA = /^[a-f\d]{40}$/;
const MAX_RESPONSE = Math.ceil(MAX_BYTES * 1.4) + 4096;
const AUTO_UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const MAX_PERIOD = 365 * AUTO_UNITS.days;
const MAX_TIMER_DELAY = 2_147_483_647;

function periodMs(value, unit) {
  if (!Number.isSafeInteger(value) || value < 1 || typeof unit !== "string" || !Object.hasOwn(AUTO_UNITS, unit)) return 0;
  return value <= Math.floor(MAX_PERIOD / AUTO_UNITS[unit]) ? value * AUTO_UNITS[unit] : 0;
}

function autoSettings(config) {
  const value = config.auto_interval_value ?? config.auto_interval_minutes ?? 1;
  const unit = config.auto_interval_unit ?? (config.auto_interval_minutes === undefined ? "days" : "minutes");
  const valid = periodMs(value, unit);
  return {
    auto_enabled: config.auto_enabled === undefined || config.auto_enabled === true,
    auto_interval_value: valid ? value : 1,
    auto_interval_unit: valid ? unit : "days",
  };
}

function fail(code, status = 400) { throw Object.assign(new Error(code), { code, status }); }

function blobSha(contents) {
  return crypto.createHash("sha1").update(`blob ${contents.length}\0`).update(contents).digest("hex");
}

function parseSnapshot(contents) {
  let value;
  try { value = JSON.parse(contents.toString("utf8")); }
  catch { fail("invalid_snapshot"); }
  return validateSnapshot(value);
}

function createGithubUsageSync({ queuePath, localUsage, getToken = resolveGithubToken, fetchImpl = fetch, now = Date.now,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout }) {
  const directory = path.dirname(queuePath);
  const configPath = path.join(directory, "github-usage-sync.json");
  let running = false;
  let timer = null;
  let scheduleVersion = 0;
  let activeSync;
  async function read(file) {
    try { return JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      fail("invalid_state", 503);
    }
  }
  const save = (file, value) => writeFileAtomic(file, JSON.stringify(value), { mode: 0o600 });
  async function binding() {
    const value = await read(configPath);
    if (value && (typeof value.repo !== "string" || !REPO.test(value.repo) || !Number.isSafeInteger(value.id) || value.id < 1 ||
        typeof value.branch !== "string" || !value.branch)) fail("invalid_state", 503);
    return value;
  }
  function bindingStatus(config) {
    if (!config) return { repo: "" };
    const time = config.last_synced_at;
    return { repo: config.repo, ...autoSettings(config),
      ...(typeof time === "string" && Number.isFinite(Date.parse(time)) ? { last_synced_at: time } : {}) };
  }

  function configuredPeriod(config) {
    const { auto_enabled, auto_interval_value, auto_interval_unit } = autoSettings(config);
    return auto_enabled ? periodMs(auto_interval_value, auto_interval_unit) : 0;
  }

  function nextDue(config) {
    const due = config.next_auto_sync_at;
    return Number.isSafeInteger(due) && due > 0 ? due : null;
  }

  function schedule(config, minimumDelay = 0) {
    const version = ++scheduleVersion;
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
    const due = config && nextDue(config);
    if (!running || !due || !configuredPeriod(config)) return;
    timer = setTimeoutFn(async () => {
      if (version !== scheduleVersion) return;
      if (now() < due) { schedule(config); return; }
      let failed = false;
      try { await sync(config); }
      catch { failed = true; }
      const current = await binding().catch(() => null);
      if (version === scheduleVersion) {
        schedule(current, failed && current && nextDue(current) <= now() ? configuredPeriod(current) : 0);
      }
    }, Math.min(MAX_TIMER_DELAY, Math.max(minimumDelay, due - now())));
    timer?.unref?.();
  }

  async function restoreSchedule() {
    const version = scheduleVersion;
    try {
      let config = await binding();
      if (config && configuredPeriod(config) && !(nextDue(config) > now())) {
        config = await locked(async () => {
          const current = await binding();
          if (!current || !running) return current;
          const period = configuredPeriod(current);
          const due = nextDue(current);
          const time = now();
          if (!period || due > time) return current;
          // Skip missed slots on startup while keeping the existing cadence.
          current.next_auto_sync_at = time + (due ? period - ((time - due) % period) : period);
          await save(configPath, current);
          return current;
        });
      }
      if (version === scheduleVersion) schedule(config);
    } catch (error) {
      if (version === scheduleVersion && running && error.code === "transfer_busy") {
        timer = setTimeoutFn(restoreSchedule, AUTO_UNITS.minutes);
        timer?.unref?.();
      }
    }
  }

  async function locked(action) {
    await fs.mkdir(directory, { recursive: true });
    const lock = await openLock(path.join(directory, "github-usage-sync.lock"), { quietIfLocked: true });
    if (!lock) fail("transfer_busy", 409);
    try { return await action(); }
    finally { await lock.release(); }
  }

  async function updateBinding(action) {
    await activeSync?.catch(() => {});
    return locked(action);
  }

  async function github(repo) {
    if (!REPO.test(repo) || [".", ".."].includes(repo.split("/")[1])) fail("github_invalid_repo");
    if (RESERVED.has(repo.toLowerCase())) fail("github_private_required");
    const token = await getToken();
    if (!token) fail("github_auth_required");
    return async (endpoint = "", body) => {
      let response;
      try {
        response = await fetchImpl(`https://api.github.com/repos/${repo}${endpoint}`, {
          method: body ? "PUT" : "GET",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(20_000),
          headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "TokenTracker",
            ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      } catch { fail("github_request_failed", 502); }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ([401, 403, 404].includes(response.status)) fail("github_access_denied", 422);
        if (body && [409, 422].includes(response.status)) fail("github_write_rejected", 409);
        fail("github_request_failed", 502);
      }
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > MAX_RESPONSE) throw new Error();
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      } catch { fail("github_request_failed", 502); }
    };
  }

  async function privateRepo(request, repo, expected) {
    const remote = await request();
    if (remote.private !== true || remote.visibility !== "private" || remote.fork !== false) fail("github_private_required");
    if (!Number.isSafeInteger(remote.id) || remote.id < 1 || typeof remote.full_name !== "string" ||
        remote.full_name.toLowerCase() !== repo.toLowerCase() || !remote.default_branch ||
        typeof remote.default_branch !== "string" ||
        (expected && (remote.id !== expected.id || remote.default_branch !== expected.branch))) fail("github_repo_changed", 409);
    return { repo: remote.full_name, id: remote.id, branch: remote.default_branch };
  }

  async function tree(request, sha) {
    if (!SHA.test(sha)) fail("github_invalid_history");
    const result = await request(`/git/trees/${sha}`);
    if (!Array.isArray(result.tree) || result.truncated !== false) fail("github_invalid_history");
    return result.tree;
  }

  async function files(request, branch) {
    const head = await request(`/branches/${encodeURIComponent(branch)}`);
    const root = await tree(request, head.commit?.commit?.tree?.sha);
    const folder = root.find((entry) => entry.path === FOLDER);
    if (!folder) return [];
    if (folder.type !== "tree") fail("github_invalid_history");
    const entries = await tree(request, folder.sha);
    if (entries.length > MAX_DEVICES + 1) fail("too_many_devices");
    return entries.map(({ path: filename, type, mode, sha, size }) => {
      const id = typeof filename === "string" && filename.endsWith(".json") && filename.slice(0, -5);
      if (!validId(id) || type !== "blob" || mode !== "100644" || !SHA.test(sha) ||
          !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES) fail("github_invalid_history");
      return { id, sha, size };
    });
  }

  async function download(request, entry) {
    const blob = await request(`/git/blobs/${entry.sha}`);
    if (blob.encoding !== "base64" || blob.size !== entry.size || typeof blob.content !== "string") fail("github_invalid_history");
    const contents = Buffer.from(blob.content, "base64");
    if (contents.length !== entry.size || blobSha(contents) !== entry.sha) fail("github_invalid_history");
    const snapshot = parseSnapshot(contents);
    if (snapshot.machine.id !== entry.id) fail("github_invalid_history");
    return snapshot;
  }

  return {
    async start() {
      if (running) return;
      running = true;
      await restoreSchedule();
    },
    stop() {
      running = false;
      schedule(null);
    },
    async status() {
      return bindingStatus(await binding());
    },
    bind(input) {
      return updateBinding(async () => {
        const repo = typeof input === "string" ? input.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, "") : "";
        const request = await github(repo);
        const config = await privateRepo(request, repo);
        const current = await binding();
        if (current?.id === config.id && current.branch !== config.branch) fail("github_repo_changed", 409);
        if (current?.id === config.id) Object.assign(config, current, { repo: config.repo });
        const period = configuredPeriod(config);
        if (period && !nextDue(config)) config.next_auto_sync_at = now() + period;
        await save(configPath, config);
        schedule(config);
        return bindingStatus(config);
      });
    },
    disconnect() {
      return updateBinding(async () => {
        await fs.rm(configPath, { force: true });
        schedule(null);
        return { repo: "" };
      });
    },
    async configureAuto({ repo, enabled, interval_value, interval_unit }) {
      const period = periodMs(interval_value, interval_unit);
      if (typeof enabled !== "boolean" || !period) fail("github_invalid_schedule");
      return updateBinding(async () => {
        const config = await binding();
        if (!config || config.repo !== repo) fail("github_repo_changed", 409);
        const status = bindingStatus(config);
        if (status.auto_enabled === enabled && status.auto_interval_value === interval_value &&
            status.auto_interval_unit === interval_unit) return status;
        const updated = { ...config, auto_enabled: enabled, auto_interval_value: interval_value,
          auto_interval_unit: interval_unit, next_auto_sync_at: enabled ? now() + period : undefined };
        await save(configPath, updated);
        schedule(updated);
        return bindingStatus(updated);
      });
    },
    sync: () => sync(),
  };

  async function sync(automatic) {
    if (activeSync) fail("transfer_busy", 409);
    activeSync = locked(async () => {
      const config = await binding();
      if (automatic) {
        if (!running || config?.id !== automatic.id || config.branch !== automatic.branch ||
            !configuredPeriod(config) || nextDue(config) !== nextDue(automatic) || now() < nextDue(config)) return;
        // Reserve the next slot before making requests, including on a crash or failed sync.
        config.next_auto_sync_at = now() + configuredPeriod(config);
        await save(configPath, config);
      }
      if (!config) fail("github_invalid_repo");
      const request = await github(config.repo);
      await privateRepo(request, config.repo, config);
      const entries = await files(request, config.branch);
      const id = localUsage.machineId();
      const own = entries.find((entry) => entry.id === id);
      if (!own && entries.length > MAX_DEVICES) fail("too_many_devices");

      const receiptPath = path.join(directory, `github-usage-${config.id}.json`);
      const receipt = await read(receiptPath) || { branch: config.branch, published: null };
      if (receipt.branch !== config.branch) fail("github_repo_changed", 409);
      if (receipt.published !== null && !SHA.test(receipt.published)) fail("invalid_state", 503);
      const pending = receipt.pending ? validateSnapshot(receipt.pending) : null;
      if (pending && pending.machine.id !== id) fail("snapshot_conflict", 409);
      const pendingSha = pending && blobSha(Buffer.from(JSON.stringify(pending)));
      let published = own?.sha ?? null;
      if (published !== receipt.published && published !== pendingSha) fail("snapshot_conflict", 409);
      if (!own && receipt.published !== null) fail("snapshot_conflict", 409);
      const previous = own ? await download(request, own) : null;

      let received = 0;
      for (const entry of entries) {
        if (entry.id === id) continue;
        const snapshot = await download(request, entry);
        const preview = await localUsage.preview(snapshot);
        if (["added", "updated"].includes(preview.action)) {
          await localUsage.importSnapshot(snapshot, preview.token);
          received++;
        }
      }

      async function publish(snapshot) {
        const contents = Buffer.from(JSON.stringify(snapshot));
        const sha = blobSha(contents);
        // Persist the exact upload before sending it so an ambiguous PUT can be retried.
        await save(receiptPath, { branch: config.branch, published, pending: snapshot });
        await privateRepo(request, config.repo, config);
        if (automatic && !running) fail("transfer_busy", 409);
        await request(`/contents/${FOLDER}/${id}.json`, {
          message: "Update TokenTracker device history", branch: config.branch,
          content: contents.toString("base64"), ...(published ? { sha: published } : {}),
        });
        published = sha;
        await save(receiptPath, { branch: config.branch, published });
      }

      const baseline = pending || previous;
      const snapshot = await localUsage.exportSnapshot({ previous: baseline });
      if (pending) {
        if (published !== pendingSha) await publish(pending);
        else await save(receiptPath, { branch: config.branch, published });
      }
      const uploaded = snapshot !== baseline;
      if (uploaded) await publish(snapshot);
      const last_synced_at = new Date(now()).toISOString();
      await save(configPath, { ...config, last_synced_at });
      return { received, uploaded: uploaded || Boolean(pending), last_synced_at };
    });
    try { return await activeSync; }
    finally { activeSync = null; }
  }
}

module.exports = { createGithubUsageSync };
