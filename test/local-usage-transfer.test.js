const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createLocalUsageTransfer } = require("../src/lib/local-usage-transfer");

function row(total, extra = {}) {
  return { source: "codex", model: "gpt-5.5", hour_start: "2026-10-18T10:00:00.000Z",
    input_tokens: total - 10, output_tokens: 10, total_tokens: total, billable_total_tokens: total,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0,
    conversation_count: 1, ...extra };
}
async function machine(t, id, rows, name = id) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-transfer-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const queuePath = path.join(home, "queue.jsonl");
  const write = (values) => fs.writeFile(queuePath, values.map(JSON.stringify).join("\n") + "\n");
  await write(rows);
  const service = createLocalUsageTransfer({ queuePath, normalizeRow: (r) => r,
    identity: () => ({ id, name, platform: "win32" }) });
  return { service, queuePath, write, home };
}
const total = (rows) => rows.reduce((n, r) => n + r.total_tokens, 0);
async function apply(service, snapshot) {
  const preview = await service.preview(snapshot);
  return service.importSnapshot(snapshot, preview.token);
}

test("last cumulative row wins per machine; imports are idempotent, replaceable and separately selectable", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(50), row(100)], "Laptop");
  const b = await machine(t, "machine-bbbb", [row(200)], "Laptop");
  const original = await fs.readFile(b.queuePath);
  const first = await a.service.exportSnapshot();
  assert.equal(total(first.rows), 100);
  const preview = await b.service.preview(first);
  assert.equal(preview.before, 200);
  assert.equal(preview.after, 300);
  assert.equal(total(await b.service.view([row(200)])), 200);
  await apply(b.service, first);
  await apply(b.service, first);
  assert.equal(total(await b.service.view([row(200)])), 300);
  const devices = await b.service.devices([row(200)], () => true);
  assert.equal(new Set(devices.devices.map((device) => device.device_name)).size, 2);
  assert.equal(total(await b.service.view([row(200)], "local:machine-aaaa")), 100);
  assert.equal(total(await b.service.view([row(200)], "local:machine-bbbb")), 200);
  assert.equal(total(await b.service.view([row(250)])), 350);
  await a.write([row(90)]);
  const corrected = await a.service.exportSnapshot();
  await apply(b.service, corrected);
  assert.equal(total(await b.service.view([row(200)])), 290);
  await apply(b.service, first);
  assert.equal(total(await b.service.view([row(200)])), 290);
  await a.write([]);
  await apply(b.service, await a.service.exportSnapshot());
  assert.equal(total(await b.service.view([row(200)])), 200);
  assert.deepEqual(await fs.readFile(b.queuePath), original);
});

test("exports contain only own device usage; round trips and account sources never accumulate", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100), row(800, { source: "cursor" })]);
  const b = await machine(t, "machine-bbbb", [row(200)]);
  await apply(b.service, await a.service.exportSnapshot());
  const snapshot = await b.service.exportSnapshot();
  assert.equal(total(snapshot.rows), 200);
  await apply(a.service, snapshot);
  assert.equal(total(await a.service.view([row(100), row(800, { source: "cursor" })])), 1100);
  assert.equal(total(await a.service.view([row(100), row(800, { source: "cursor" })], "local:machine-aaaa")), 100);
  await assert.rejects(apply(a.service, await a.service.exportSnapshot()), { code: "self_import" });
});

test("previews follow the dashboard's aggregate billable fallback without rewriting raw usage", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(200, { billable_total_tokens: 180 })]);
  const b = await machine(t, "machine-bbbb", [row(200, { billable_total_tokens: 60 })]);
  const snapshot = await a.service.exportSnapshot();
  const preview = await b.service.preview(snapshot);
  assert.equal(preview.before, 60);
  assert.equal(preview.after, 240);
  await b.service.importSnapshot(snapshot, preview.token);
  const devices = await b.service.devices([row(200, { billable_total_tokens: 60 })], () => true);
  assert.deepEqual(devices.devices.map((device) => [device.total_tokens, device.billable_total_tokens]), [[200, 60], [200, 180]]);
  assert.equal(total(await b.service.view([row(200, { billable_total_tokens: 60 })])), 400);
  await a.write([row(200, { billable_total_tokens: 0 })]);
  const zero = await a.service.exportSnapshot();
  assert.equal((await b.service.preview(zero)).after, 60);
  const c = await machine(t, "machine-cccc", [row(100, { billable_total_tokens: 0 })]);
  assert.equal((await c.service.preview(zero)).after, 300);
});

test("invalid, conflicting and stale previews cannot change the committed ledger", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", [row(200)]);
  const snapshot = await a.service.exportSnapshot();
  const preview = await b.service.preview(snapshot);
  await b.write([row(210)]);
  await assert.rejects(b.service.importSnapshot(snapshot, preview.token), { code: "preview_changed" });
  await apply(b.service, snapshot);
  const changed = structuredClone(snapshot);
  changed.rows[0].total_tokens = 900;
  await assert.rejects(b.service.preview(changed), { code: "snapshot_conflict" });
  for (const invalid of [NaN, -1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const bad = structuredClone(snapshot);
    bad.rows[0].input_tokens = invalid;
    await assert.rejects(b.service.preview(bad), { code: "invalid_snapshot" });
  }
  await assert.rejects(b.service.view([row(210)], "local:unknown"), { code: "unknown_device" });
  assert.equal(total(await b.service.view([row(210)])), 310);
});

test("removing an import preserves own data; re-opening the service retains imports", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", [row(200)]);
  await apply(b.service, await a.service.exportSnapshot());
  const reopened = createLocalUsageTransfer({ queuePath: b.queuePath, normalizeRow: (r) => r,
    identity: () => ({ id: "machine-bbbb", name: "B", platform: "win32" }) });
  assert.equal(total(await reopened.view([row(200)])), 300);
  await reopened.remove("machine-aaaa");
  assert.equal(total(await reopened.view([row(200)])), 200);
});

test("preview rejects snapshots that only exceed MAX_BYTES after cleanRow normalization", async (t) => {
  const { MAX_BYTES } = require("../src/lib/local-usage-transfer");
  const b = await machine(t, "machine-bbbb", [row(200)]);
  const beforeView = total(await b.service.view([row(200)]));
  const makeRow = (i) => ({
    source: "codex",
    model: "m",
    hour_start: new Date(Date.UTC(2026, 0, 1) + i * 1_800_000).toISOString(),
    input_tokens: 1,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 1,
    conversation_count: 1,
  });
  const base = {
    schema: "tokentracker.local-usage.v1",
    scope: "device-history",
    machine: { id: "machine-aaaa", name: "A", platform: "darwin" },
    sequence: 1,
    exported_at: "2026-10-18T12:00:00.000Z",
  };
  const growthPerRow = Buffer.byteLength(JSON.stringify({ billable_total_tokens: 1 })) - 2; // rough ,"billable_total_tokens":1
  // Build just under the raw limit, then confirm normalization would exceed it.
  let lo = 1;
  let hi = 80_000;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    const raw = Buffer.byteLength(JSON.stringify({
      ...base,
      rows: Array.from({ length: mid }, (_, i) => makeRow(i)),
    }));
    if (raw <= MAX_BYTES) lo = mid;
    else hi = mid;
  }
  const rows = Array.from({ length: lo }, (_, i) => makeRow(i));
  const snapshot = { ...base, rows };
  const raw = Buffer.byteLength(JSON.stringify(snapshot));
  assert.ok(raw <= MAX_BYTES);
  assert.ok(raw + lo * 20 > MAX_BYTES, "fixture must rely on post-clean growth to exceed the limit");
  await assert.rejects(b.service.preview(snapshot), { code: "invalid_snapshot" });
  assert.equal(total(await b.service.view([row(200)])), beforeView);
});

test("ledger reads enforce the byte limit even if an earlier size observation is stale", async (t) => {
  const machineB = await machine(t, "machine-bbbb", [row(200)]);
  const ledgerPath = path.join(machineB.home, "local-usage.json");
  await fs.writeFile(ledgerPath, JSON.stringify({ version: 1, revision: 0, sequence: 0, imports: {} }));
  const padding = " ".repeat(1024 * 1024);
  for (let i = 0; i < 64; i++) await fs.appendFile(ledgerPath, padding);
  const stat = fs.stat;
  // Model metadata obtained before a concurrent grow. The read itself must
  // still be bounded, even though the padded file remains valid JSON.
  t.mock.method(fs, "stat", async (file, ...args) => {
    const value = await stat(file, ...args);
    if (file === ledgerPath) value.size = 1;
    return value;
  });
  await assert.rejects(machineB.service.view([row(200)]), { code: "invalid_state", status: 503 });
});

test("exports strip private fields and refuse malformed or previously synthesized queues", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100, { prompt: "private", cwd: "private", secret: "private" })]);
  assert.equal(JSON.stringify(await a.service.exportSnapshot()).includes("private"), false);
  await a.write([row(100, { _ttsync: true })]);
  await assert.rejects(a.service.exportSnapshot(), { code: "legacy_imports" });
  await fs.writeFile(a.queuePath, "invalid json\n");
  await assert.rejects(a.service.exportSnapshot(), { code: "invalid_queue" });
});

test("a failed atomic write leaves the previously committed source snapshot visible", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", [row(200)]);
  await apply(b.service, await a.service.exportSnapshot());
  await a.write([row(150)]);
  const updated = await a.service.exportSnapshot();
  const preview = await b.service.preview(updated);
  const rename = fs.rename;
  const failure = t.mock.method(fs, "rename", async (from, to) => {
    if (to === path.join(b.home, "local-usage.json")) throw Object.assign(new Error("synthetic write failure"), { code: "EIO" });
    return rename(from, to);
  });
  await assert.rejects(b.service.importSnapshot(updated, preview.token), { code: "EIO" });
  failure.mock.restore();
  assert.equal(total(await b.service.view([row(200)])), 300);
  await apply(b.service, updated);
  assert.equal(total(await b.service.view([row(200)])), 350);
});

test("concurrent imports never lose another source; source versions are independent", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", [row(200)]);
  const c = await machine(t, "machine-cccc", [row(300)]);
  const snapshots = await Promise.all([a.service.exportSnapshot(), b.service.exportSnapshot()]);
  const results = await Promise.allSettled(snapshots.map((s) => apply(c.service, s)));
  for (let i = 0; i < results.length; i++) {
    if (results[i].status === "rejected") await apply(c.service, snapshots[i]);
  }
  assert.equal(total(await c.service.view([row(300)])), 600);
});

test("real local API previews and commits imports, filters existing usage endpoints and rejects foreign writes", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", [row(200)]);
  const github = mockGithub();
  // Keep runtime config, identity seed and all incidental reads in the fixture.
  t.mock.method(os, "homedir", () => b.home);
  await fs.writeFile(path.join(b.home, "config.json"), JSON.stringify({ machineId: "machine-bbbb" }));
  const { createLocalApiHandler } = require("../src/lib/local-api");
  const handler = createLocalApiHandler({ queuePath: b.queuePath, trackerDataDir: b.home, githubUsageOptions: github.options });
  const server = require("node:http").createServer(async (req, res) => {
    try {
      if (!await handler(req, res, new URL(req.url, "http://127.0.0.1"))) { res.writeHead(404); res.end(); }
    } catch (e) { res.writeHead(500); res.end(e.message); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { token } = await (await fetch(origin + "/api/local-auth")).json();
  const snapshot = await a.service.exportSnapshot();
  const headers = { "Content-Type": "application/json", "x-tokentracker-local-auth": token };
  const post = (body, extra = {}) => fetch(origin + "/api/local-usage", { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  assert.equal((await post({ action: "preview", snapshot }, { origin: "https://foreign.example" })).status, 401);
  assert.equal((await fetch(origin + "/api/local-usage")).status, 401);
  const previewResponse = await post({ action: "preview", snapshot });
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.after, 300);
  assert.equal((await post({ action: "import", snapshot, token: preview.token })).status, 200);
  const range = "?from=2026-10-18&to=2026-10-18";
  const summary = (device = "") => fetch(origin + "/functions/tokentracker-usage-summary" + range + (device ? `&device_id=${device}` : "")).then((r) => r.json());
  assert.equal((await summary()).totals.total_tokens, 300);
  assert.equal((await summary("cloud-device-id")).totals.total_tokens, 300,
    "ordinary device IDs retain the existing local fallback instead of selecting an offline source");
  assert.equal((await summary("local:machine-aaaa")).totals.total_tokens, 100);
  assert.equal((await summary("local:machine-bbbb")).totals.total_tokens, 200);
  const devices = await (await fetch(origin + "/api/local-usage" + range, { headers })).json();
  assert.deepEqual(devices.devices.map((d) => d.total_tokens), [200, 100]);
  const daily = await (await fetch(origin + "/functions/tokentracker-usage-daily" + range + "&device_id=local:machine-aaaa")).json();
  assert.equal(daily.data[0].total_tokens, 100);
  for (const endpoint of ["hourly", "monthly", "model-breakdown", "heatmap"]) {
    const response = await fetch(origin + `/functions/tokentracker-usage-${endpoint}` + range + "&day=2026-10-18&device_id=local:machine-aaaa");
    assert.equal(response.status, 200, endpoint);
    const data = await response.json();
    const rows = endpoint === "heatmap" ? data.weeks.flat() : endpoint === "model-breakdown" ? data.sources.map((source) => source.totals) : data.data;
    assert.equal(total(rows), 100, endpoint);
  }
  assert.equal((await fetch(origin + "/functions/tokentracker-usage-summary" + range + "&device_id=local:unknown")).status, 404);
  const context = (device = "") => fetch(origin + "/functions/tokentracker-usage-category-breakdown" + range + "&source=codex" + (device ? `&device_id=${device}` : "")).then((r) => r.json());
  assert.equal((await context("local:machine-aaaa")).reason, "local_history_only");
  assert.equal((await context()).reason, "local_history_only");
  assert.equal((await context("local:machine-bbbb")).totals.total_tokens, 200);
  assert.equal((await post({ action: "github_bind", repo: github.repo }, { "sec-fetch-site": "cross-site" })).status, 401);
  assert.equal(github.calls.length, 0);
  const bound = await post({ action: "github_bind", repo: github.repo });
  assert.equal(bound.status, 200);
  assert.deepEqual(await bound.json(), { repo: github.repo, ...defaultAuto });
  const sync = await post({ action: "github_sync" });
  assert.equal(sync.status, 200);
  assert.deepEqual(await sync.json(), { received: 0, uploaded: true, last_synced_at: firstSync });
  const uploaded = JSON.parse(github.snapshots.get("machine-bbbb.json").contents);
  assert.equal(total(uploaded.rows), 200);
  const settings = await (await fetch(origin + "/api/local-usage?github=1", { headers })).json();
  assert.deepEqual(settings.github, { repo: github.repo, ...defaultAuto, last_synced_at: firstSync });
  const prefs = { action: "github_auto", repo: github.repo, enabled: false, interval_value: 2, interval_unit: "hours" };
  assert.equal((await post({ ...prefs, interval_value: "2" })).status, 400);
  const preferenceWrite = await post(prefs);
  assert.equal(preferenceWrite.status, 200);
  const status = await (await fetch(origin + "/api/local-usage?github=status", { headers })).json();
  assert.deepEqual(status, { repo: github.repo, auto_enabled: false, auto_interval_value: 2,
    auto_interval_unit: "hours", last_synced_at: firstSync });
  assert.deepEqual(await (await post({ action: "github_disconnect" })).json(), { repo: "" });
  assert.equal((await summary()).totals.total_tokens, 300);
});

test("export/import preserves ultrafast and ultrafast_long_context subsets (issue 886)", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(200, {
    ultrafast_input_tokens: 150,
    ultrafast_output_tokens: 50,
    ultrafast_cached_input_tokens: 0,
    ultrafast_cache_creation_input_tokens: 0,
    ultrafast_reasoning_output_tokens: 0,
    ultrafast_long_context_input_tokens: 40,
    ultrafast_long_context_output_tokens: 10,
    ultrafast_long_context_cached_input_tokens: 0,
    ultrafast_long_context_cache_creation_input_tokens: 0,
    ultrafast_long_context_reasoning_output_tokens: 0,
  })]);
  const b = await machine(t, "machine-bbbb", [row(10)]);
  const snapshot = await a.service.exportSnapshot();
  assert.equal(snapshot.rows[0].ultrafast_input_tokens, 150);
  assert.equal(snapshot.rows[0].ultrafast_output_tokens, 50);
  assert.equal(snapshot.rows[0].ultrafast_long_context_input_tokens, 40);
  assert.equal(snapshot.rows[0].ultrafast_long_context_output_tokens, 10);
  await apply(b.service, snapshot);
  const viewed = await b.service.view([row(10)], "local:machine-aaaa");
  assert.equal(viewed[0].ultrafast_input_tokens, 150);
  assert.equal(viewed[0].ultrafast_long_context_input_tokens, 40);
});

test("local transfer preserves Claude backend provenance and rejects unsanitized origins", async (t) => {
  const tokens = { input_tokens: 90, output_tokens: 10, total_tokens: 100,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  const usage = row(100, { source: "claude", model: "claude-sonnet-4-6",
    backend_usage: [{ backend: "custom", backend_origin: "https://gateway.example", ...tokens }] });
  const a = await machine(t, "machine-aaaa", [usage]);
  const b = await machine(t, "machine-bbbb", []);
  const snapshot = await a.service.exportSnapshot();
  await apply(b.service, snapshot);
  const imported = (await b.service.view([], "local:machine-aaaa"))[0];
  assert.deepEqual(imported.backend_usage, usage.backend_usage);
  const { computeRowCost, getModelPricingInfo } = require("../src/lib/pricing");
  assert.equal(computeRowCost(imported), 0);
  assert.equal(getModelPricingInfo(imported.model, imported).status, "unpriced");
  snapshot.rows[0].backend_usage[0].backend_origin += "/secret";
  await assert.rejects(b.service.preview(snapshot), { code: "invalid_snapshot" });
});

// Split profiles (scan-roots "splitScanRoots") file usage under "claude@<profile>".
// Those rows are in queue.jsonl, so export must not choke on them, and a round
// trip must keep the source name.
test("export and import accept split-profile sources and keep their names", async (t) => {
  const work = row(300, { source: "claude@work", model: "claude-sonnet-4-6" });
  const personal = row(50, { source: "claude@my.profile_2", model: "claude-sonnet-4-6" });
  const native = row(100, { source: "claude", model: "claude-sonnet-4-6" });
  const a = await machine(t, "machine-aaaa", [native, work, personal]);
  const b = await machine(t, "machine-bbbb", []);
  const snapshot = await a.service.exportSnapshot();
  assert.deepEqual(snapshot.rows.map((r) => r.source).sort(), ["claude", "claude@my.profile_2", "claude@work"]);
  assert.equal(total(snapshot.rows), 450);
  await apply(b.service, snapshot);
  const imported = await b.service.view([], "local:machine-aaaa");
  assert.deepEqual(imported.map((r) => r.source).sort(), ["claude", "claude@my.profile_2", "claude@work"]);
  assert.equal(total(imported), 450);
});

test("a profile source keeps Claude backend provenance, like plain claude", async (t) => {
  const tokens = { input_tokens: 90, output_tokens: 10, total_tokens: 100,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  const usage = row(100, { source: "claude@work", model: "claude-sonnet-4-6",
    backend_usage: [{ backend: "custom", backend_origin: "https://gateway.example", ...tokens }] });
  const a = await machine(t, "machine-aaaa", [usage]);
  const b = await machine(t, "machine-bbbb", []);
  await apply(b.service, await a.service.exportSnapshot());
  assert.deepEqual((await b.service.view([], "local:machine-aaaa"))[0].backend_usage, usage.backend_usage);
});

test("a provider other than claude cannot carry backend provenance through a profile source", async (t) => {
  const tokens = { input_tokens: 90, output_tokens: 10, total_tokens: 100,
    cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 };
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", []);
  const snapshot = await a.service.exportSnapshot();
  snapshot.rows[0].source = "codex@work";
  snapshot.rows[0].backend_usage = [{ backend: "custom", backend_origin: "https://gateway.example", ...tokens }];
  await assert.rejects(b.service.preview(snapshot), { code: "invalid_snapshot" });
});

test("malformed profile sources are still rejected", async (t) => {
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const b = await machine(t, "machine-bbbb", []);
  for (const source of ["claude@", "@work", "claude@a@b", "claude@Work", "claude@a/b", "claude@a b", "claude@" + "x".repeat(81)]) {
    const snapshot = await a.service.exportSnapshot();
    snapshot.rows[0].source = source;
    await assert.rejects(b.service.preview(snapshot), { code: "invalid_snapshot" }, source);
  }
});

test("v2 local snapshots preserve zero and mixed cost evidence; v1 stays supported", async (t) => {
  const { eventCostCoverage, mergeCostCoverage } = require("../src/lib/cost-provenance");
  const { computeRowCost } = require("../src/lib/pricing");
  const reported = { input_tokens: 1_000_000, cost_coverage: eventCostCoverage({}, 1, "grok_ticks") };
  const missing = { input_tokens: 1_000_000 };
  missing.cost_coverage = eventCostCoverage(missing, null, null);
  const mixed = { input_tokens: 0 };
  mergeCostCoverage(mixed, reported); mixed.input_tokens += reported.input_tokens;
  mergeCostCoverage(mixed, missing); mixed.input_tokens += missing.input_tokens;
  const entries = [row(2_000_000, { ...mixed, source: "grok", model: "grok-4.7", output_tokens: 0, total_cost_usd: 1 }),
    row(1_000_000, { source: "grok", model: "grok-4.7", hour_start: "2026-10-18T11:00:00.000Z", cost_coverage: eventCostCoverage({}, 0, "grok_ticks") })];
  const a = await machine(t, "machine-covered-a", entries.map((entry) => ({ ...entry, prompt: "PRIVATE" })));
  const b = await machine(t, "machine-covered-b", []);
  const snapshot = await a.service.exportSnapshot();
  assert.equal(snapshot.schema, "tokentracker.local-usage.v2");
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE|prompt/);
  await apply(b.service, snapshot);
  const restored = await b.service.view([]);
  assert.deepEqual(restored.map(computeRowCost), entries.map(computeRowCost));
  assert.deepEqual(restored.map(computeRowCost), [3, 0]);
  const malicious = structuredClone(snapshot);
  malicious.rows[0].cost_coverage.prompt = "PRIVATE";
  await assert.rejects(b.service.preview(malicious), { code: "invalid_snapshot" });
  const legacy = await machine(t, "machine-legacy-v1", [row(100)]);
  const oldSnapshot = await legacy.service.exportSnapshot();
  assert.equal(oldSnapshot.schema, "tokentracker.local-usage.v1");
  await apply(b.service, oldSnapshot);
});

const defaultAuto = { auto_enabled: true, auto_interval_value: 1, auto_interval_unit: "days" };
const firstSync = "2026-12-18T08:05:09.000Z";

function mockGithub(repo = "tester/private-usage", id = 42) {
  const { createHash, randomUUID } = require("node:crypto");
  const { createGithubUsageSync } = require("../src/lib/github-usage-sync");
  const token = randomUUID();
  const root = "1".repeat(40);
  const folder = "2".repeat(40);
  const blobs = new Map();
  const snapshots = new Map();
  const remote = { id, full_name: repo, default_branch: "main", private: true, visibility: "private", fork: false };
  const api = { remote, snapshots, calls: [], writes: 0, fail: "", publishable: true, time: firstSync };
  const credential = () => token;
  async function fetchImpl(url, options) {
    assert.equal(options.headers.Authorization === `Bearer ${token}`, true);
    assert.equal(options.redirect, "error");
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://api.github.com");
    const base = `/repos/${repo}`;
    assert.ok(pathname.startsWith(base));
    const endpoint = pathname.slice(base.length);
    api.calls.push(endpoint);
    await api.beforeRequest?.(endpoint);
    if (!endpoint) return Response.json({ ...remote });
    if (endpoint === "/branches/main") return Response.json({ commit: { commit: { tree: { sha: root } } } });
    if (endpoint === `/git/trees/${root}`) return Response.json({ truncated: false,
      tree: snapshots.size ? [{ path: "tokentracker-usage", type: "tree", sha: folder }] : [] });
    if (endpoint === `/git/trees/${folder}`) return Response.json({ truncated: false,
      tree: [...snapshots].map(([name, { sha, contents }]) =>
        ({ path: name, type: "blob", mode: "100644", sha, size: contents.length })) });
    if (endpoint.startsWith("/git/blobs/")) {
      const contents = blobs.get(endpoint.split("/").pop());
      if (!api.publishable) Object.assign(remote, { private: false, visibility: "public" });
      return Response.json({ encoding: "base64", content: contents.toString("base64"), size: contents.length });
    }
    assert.match(endpoint, /^\/contents\/tokentracker-usage\/[A-Za-z0-9_-]+\.json$/);
    assert.equal(options.method, "PUT");
    api.writes++;
    if (api.fail === "before") throw new Error("connection dropped before write");
    const body = JSON.parse(options.body);
    assert.equal(body.branch, "main");
    const name = endpoint.split("/").pop();
    if (body.sha !== snapshots.get(name)?.sha) return Response.json({}, { status: 409 });
    const contents = Buffer.from(body.content, "base64");
    const sha = createHash("sha1").update(`blob ${contents.length}\0`).update(contents).digest("hex");
    blobs.set(sha, contents);
    snapshots.set(name, { sha, contents });
    if (api.fail === "after") throw new Error("connection dropped after write");
    return Response.json({}, { status: 201 });
  }
  const options = { getToken: credential, fetchImpl, now: () => Date.parse(api.time) };
  return Object.assign(api, {
    repo,
    options,
    service: (device, overrides) => createGithubUsageSync({ queuePath: device.queuePath, localUsage: device.service, ...options, ...overrides }),
  });
}

test("GitHub sync binds only verified private repositories and rechecks before uploading", async (t) => {
  const mock = mockGithub();
  const a = mock.service(await machine(t, "machine-aaaa", [row(100)]));
  await assert.rejects(a.bind("https://github.com/ShenZiLi/TokenTracker"), { code: "github_private_required" });
  await assert.rejects(a.bind("https://example.com/tester/private-usage"), { code: "github_invalid_repo" });
  assert.equal(mock.calls.length, 0);
  for (const repo of [{ private: false, visibility: "public" }, { private: true, visibility: "internal" },
    { private: true, visibility: "private", fork: true }]) {
    Object.assign(mock.remote, repo);
    await assert.rejects(a.bind(mock.repo), { code: "github_private_required" });
    assert.deepEqual(await a.status(), { repo: "" });
  }
  Object.assign(mock.remote, { private: true, visibility: "private", fork: false });
  await a.bind(`https://github.com/${mock.repo}.git`);
  const b = mock.service(await machine(t, "machine-bbbb", [row(200)]));
  await b.bind(mock.repo);
  await b.sync();
  mock.publishable = false;
  await assert.rejects(a.sync(), { code: "github_private_required" });
  await assert.rejects(a.sync(), { code: "github_private_required" });
  assert.equal(mock.writes, 1);
});

test("GitHub sync round trips device-only snapshots without duplicate imports or commits", async (t) => {
  const mock = mockGithub();
  const rowsA = [row(100), row(800, { source: "cursor" })];
  const rowsB = [row(200)];
  const a = await machine(t, "machine-aaaa", rowsA);
  const b = await machine(t, "machine-bbbb", rowsB);
  const clientA = mock.service(a);
  const clientB = mock.service(b);
  await clientA.bind(mock.repo);
  await clientB.bind(mock.repo);
  assert.deepEqual(await clientA.sync(), { received: 0, uploaded: true, last_synced_at: firstSync });
  assert.deepEqual(await clientB.sync(), { received: 1, uploaded: true, last_synced_at: firstSync });
  assert.deepEqual(await clientA.sync(), { received: 1, uploaded: false, last_synced_at: firstSync });
  assert.deepEqual(await clientA.sync(), { received: 0, uploaded: false, last_synced_at: firstSync });
  assert.deepEqual(await clientB.sync(), { received: 0, uploaded: false, last_synced_at: firstSync });
  for (const [name, { contents }] of mock.snapshots) {
    const snapshot = JSON.parse(contents);
    assert.equal(snapshot.machine.id + ".json", name);
    assert.deepEqual(snapshot.rows.map((item) => item.total_tokens), [name === "machine-aaaa.json" ? 100 : 200]);
  }
  assert.equal(total(await a.service.view(rowsA)), 1100);
  assert.equal(total(await b.service.view(rowsB)), 300);
  assert.equal(mock.writes, 2);
  await a.write([row(150)]);
  assert.deepEqual(await clientA.sync(), { received: 0, uploaded: true, last_synced_at: firstSync });
  assert.deepEqual(await clientB.sync(), { received: 1, uploaded: false, last_synced_at: firstSync });
  assert.equal(total(await b.service.view(rowsB)), 350);
  await clientA.disconnect();
  await clientA.bind(mock.repo);
  assert.equal((await clientA.sync()).uploaded, false);
});

test("GitHub sync refuses a divergent copy of the same device identity", async (t) => {
  const mock = mockGithub();
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const copy = await machine(t, "machine-aaaa", [row(150)]);
  const client = mock.service(a);
  await client.bind(mock.repo);
  await client.sync();
  const second = mock.service(copy);
  await second.bind(mock.repo);
  await assert.rejects(second.sync(), { code: "snapshot_conflict" });
  for (const name of ["local-usage.json", "github-usage-42.json"]) {
    await fs.copyFile(path.join(a.home, name), path.join(copy.home, name));
  }
  await a.write([row(120)]);
  await client.sync();
  await assert.rejects(second.sync(), { code: "snapshot_conflict" });
  assert.equal(mock.writes, 2);
});

test("GitHub sync can retry after a failed or unconfirmed write across a restart", async (t) => {
  const mock = mockGithub();
  const a = await machine(t, "machine-aaaa", [row(100)]);
  const client = mock.service(a);
  await client.bind(mock.repo);
  mock.fail = "before";
  await assert.rejects(client.sync(), { code: "github_request_failed" });
  assert.equal(mock.snapshots.size, 0);
  mock.fail = "after";
  await assert.rejects(mock.service(a).sync(), { code: "github_request_failed" });
  assert.equal(mock.snapshots.size, 1);
  mock.fail = "";
  await a.write([row(150)]);
  assert.deepEqual(await mock.service(a).sync(), { received: 0, uploaded: true, last_synced_at: firstSync });
  assert.equal(JSON.parse(mock.snapshots.get("machine-aaaa.json").contents).rows[0].total_tokens, 150);
  assert.deepEqual(await client.sync(), { received: 0, uploaded: false, last_synced_at: firstSync });
  assert.equal(mock.writes, 3);
});

test("GitHub last sync is recorded only on success and scoped to the current binding", async (t) => {
  const mock = mockGithub();
  const another = mockGithub("tester/other-private-usage", 43);
  const device = await machine(t, "machine-time-a", [row(100)]);
  const client = mock.service(device);
  // Bindings written by older releases contain only repository metadata.
  await fs.writeFile(path.join(device.home, "github-usage-sync.json"), JSON.stringify({ repo: mock.repo, id: 42, branch: "main" }));
  assert.deepEqual(await client.status(), { repo: mock.repo, ...defaultAuto });
  assert.equal((await client.sync()).last_synced_at, firstSync);
  assert.deepEqual(await mock.service(device).status(), { repo: mock.repo, ...defaultAuto, last_synced_at: firstSync });
  const laterSync = "2026-12-18T08:10:05.000Z";
  mock.time = laterSync;
  assert.deepEqual(await client.sync(), { received: 0, uploaded: false, last_synced_at: laterSync });
  mock.time = "2026-12-18T08:20:05.000Z";
  await device.write([row(110)]);
  mock.fail = "after";
  await assert.rejects(client.sync(), { code: "github_request_failed" });
  assert.deepEqual(await mock.service(device).status(), { repo: mock.repo, ...defaultAuto, last_synced_at: laterSync });
  assert.deepEqual(await client.bind(mock.repo), { repo: mock.repo, ...defaultAuto, last_synced_at: laterSync });
  assert.deepEqual(await another.service(device).bind(another.repo), { repo: another.repo, ...defaultAuto });
  assert.deepEqual(await another.service(device).status(), { repo: another.repo, ...defaultAuto });
});

const minute = 60_000;
const day = 24 * 60 * minute;
function githubClock() {
  let time = Date.parse(firstSync);
  const timers = new Map();
  return {
    now: () => time,
    setTimeoutFn(callback, delay) {
      const timer = {};
      timers.set(timer, { callback, due: time + delay });
      return timer;
    },
    clearTimeoutFn(timer) { timers.delete(timer); },
    next() { return [...timers.values()].map(({ due }) => due - time); },
    advance(ms) { time += ms; },
    async fire(ms) {
      time += ms;
      for (const [timer, { due, callback }] of [...timers]) {
        if (due <= time && timers.delete(timer)) await callback();
      }
    },
  };
}
const autoPrefs = (repo, interval_value, interval_unit, enabled = true) => ({ repo, interval_value, interval_unit, enabled });

test("GitHub auto-sync defaults to daily, restores the same deadline, and retries after a full period", async (t) => {
  const mock = mockGithub();
  const clock = githubClock();
  const device = await machine(t, "machine-auto-a", [row(100)]);
  const client = mock.service(device, clock);
  await fs.writeFile(path.join(device.home, "github-usage-sync.json"), JSON.stringify({ repo: mock.repo, id: 42, branch: "main" }));
  assert.deepEqual(await client.status(), { repo: mock.repo, ...defaultAuto });
  await client.start();
  assert.deepEqual(clock.next(), [day]);
  assert.equal(mock.calls.length, 0);
  clock.advance(2 * minute);
  client.stop();
  assert.deepEqual(clock.next(), []);
  const restarted = mock.service(device, clock);
  await restarted.start();
  assert.deepEqual(clock.next(), [day - 2 * minute]);
  await clock.fire(day - 2 * minute - 1);
  assert.equal(mock.calls.length, 0);
  mock.fail = "before";
  await clock.fire(1);
  assert.equal(mock.writes, 1);
  assert.equal((await restarted.status()).last_synced_at, undefined);
  assert.deepEqual(clock.next(), [day]);
  mock.fail = "";
  await clock.fire(day);
  assert.equal(mock.writes, 2);
  assert.equal((await restarted.status()).last_synced_at, new Date(clock.now()).toISOString());
  restarted.stop();
  clock.advance(day + 5 * minute);
  const overdue = mock.service(device, clock);
  const before = mock.calls.length;
  await overdue.start();
  assert.equal(mock.calls.length, before);
  assert.deepEqual(clock.next(), [day - 5 * minute]);
  overdue.stop();
});

test("GitHub auto-sync validates all units, skips busy runs and resets preferences on new bindings", async (t) => {
  const mock = mockGithub();
  const other = mockGithub("tester/other-private-usage", 43);
  const clock = githubClock();
  const device = await machine(t, "machine-auto-b", [row(100)]);
  const client = mock.service(device, clock);
  await client.start();
  await client.bind(mock.repo);
  assert.deepEqual(clock.next(), [day]);
  for (const [value, unit] of [[0, "minutes"], [1.5, "hours"], ["1", "days"], [1, "seconds"], [366, "days"], [Number.MAX_SAFE_INTEGER, "days"]]) {
    await assert.rejects(client.configureAuto(autoPrefs(mock.repo, value, unit)), { code: "github_invalid_schedule" });
  }
  await assert.rejects(client.configureAuto(autoPrefs(other.repo, 1, "minutes")), { code: "github_repo_changed" });
  await client.configureAuto(autoPrefs(mock.repo, 2, "hours"));
  assert.deepEqual(clock.next(), [120 * minute]);
  await client.configureAuto(autoPrefs(mock.repo, 365, "days"));
  assert.deepEqual(clock.next(), [2_147_483_647]);
  await clock.fire(2_147_483_647);
  assert.equal(mock.writes, 0);
  assert.deepEqual(clock.next(), [2_147_483_647]);
  await client.configureAuto(autoPrefs(mock.repo, 1, "minutes"));

  let release;
  let entered;
  const held = new Promise((resolve) => { release = resolve; });
  const requestStarted = new Promise((resolve) => { entered = resolve; });
  mock.beforeRequest = (endpoint) => {
    if (endpoint === "/branches/main") { entered(); return held; }
  };
  const auto = clock.fire(minute);
  await requestStarted;
  await assert.rejects(client.sync(), { code: "transfer_busy" });
  const disabling = client.configureAuto(autoPrefs(mock.repo, 1, "minutes", false));
  release();
  await auto;
  assert.equal((await disabling).auto_enabled, false);
  assert.equal(mock.writes, 1);
  assert.deepEqual(clock.next(), []);
  await clock.fire(2 * day);
  assert.equal(mock.writes, 1);
  client.stop();
  const restarted = mock.service(device, clock);
  await restarted.start();
  assert.equal((await restarted.status()).auto_enabled, false);
  assert.deepEqual(clock.next(), []);
  await restarted.configureAuto(autoPrefs(mock.repo, 1, "minutes"));
  let releaseManual;
  let manualStarted;
  const holdManual = new Promise((resolve) => { releaseManual = resolve; });
  const manualEntered = new Promise((resolve) => { manualStarted = resolve; });
  mock.beforeRequest = (endpoint) => {
    if (endpoint === "/branches/main") { manualStarted(); return holdManual; }
  };
  const manual = restarted.sync();
  await manualEntered;
  const calls = mock.calls.length;
  await clock.fire(minute);
  assert.equal(mock.calls.length, calls);
  assert.deepEqual(clock.next(), [minute]);
  releaseManual();
  assert.equal((await manual).uploaded, false);
  restarted.stop();

  const switched = other.service(device, clock);
  await switched.start();
  assert.deepEqual(await switched.bind(other.repo), { repo: other.repo, ...defaultAuto });
  assert.deepEqual(clock.next(), [day]);
  assert.equal(other.writes, 0);
  await switched.disconnect();
  assert.deepEqual(clock.next(), []);
});
