import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import { copy } from "../../lib/copy";
import { Button } from "../../ui/components/Button.jsx";
import { SectionCard, SettingsRow, ToggleSwitch } from "./Controls.jsx";
import { localUsageAction, readGithubUsageStatus, readLocalUsageDevices, LOCAL_USAGE_CHANGED_EVENT, LOCAL_USAGE_MAX_BYTES } from "../../lib/local-usage-transfer";
import { saveLocalUsageExport } from "../../lib/native-bridge";
import { formatDateLocal } from "../../lib/date-range";

const ERROR_CODES = new Set(["invalid_snapshot", "self_import", "snapshot_conflict", "preview_changed",
  "transfer_busy", "legacy_imports", "invalid_queue", "invalid_state", "identity_unavailable", "too_many_devices", "unknown_device",
  "github_invalid_repo", "github_private_required", "github_auth_required", "github_access_denied", "github_repo_changed",
  "github_invalid_history", "github_write_rejected", "github_request_failed", "github_invalid_schedule"]);

function formatSyncTime(value) {
  if (!value) return "";
  const date = new Date(value);
  const day = formatDateLocal(date);
  if (!day) return "";
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0"));
  return `${day} ${time.join(":")}`;
}

function LocalDataNotice({ children, tone = "neutral", role }) {
  const isError = tone === "error";
  return (
    <div
      className="flex items-start gap-3 rounded-lg border border-oai-gray-200 bg-oai-gray-50 p-4 text-sm leading-6 text-oai-gray-600 dark:border-oai-gray-800 dark:bg-oai-gray-900 dark:text-oai-gray-300"
      role={role || (isError ? "alert" : "status")}
    >
      {isError ? <AlertCircle size={18} className="mt-0.5 shrink-0" aria-hidden /> : null}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function LocalDataSection({ active = true }) {
  const fileInput = useRef(null);
  const [devices, setDevices] = useState([]);
  const [github, setGithub] = useState(null);
  const [repository, setRepository] = useState("");
  const [intervalValue, setIntervalValue] = useState("1");
  const [intervalUnit, setIntervalUnit] = useState("days");
  const savedValue = github?.auto_interval_value ?? 1;
  const savedUnit = github?.auto_interval_unit ?? "days";
  const [pending, setPending] = useState(null);
  const [removing, setRemoving] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [unavailable, setUnavailable] = useState("");
  const load = useCallback(async () => {
    const data = await readLocalUsageDevices({ includeGithub: true });
    setDevices(data.devices || []);
    setGithub(data.github || null);
    setUnavailable("");
  }, []);
  const refreshDevices = useCallback(async () => {
    try {
      await load();
    } catch {
      setDevices([]);
      setUnavailable(copy("settings.local_data.unavailable"));
    }
  }, [load]);
  useEffect(() => {
    if (!active) return;
    refreshDevices();
  }, [active, refreshDevices]);
  useEffect(() => {
    setIntervalValue(String(savedValue));
    setIntervalUnit(savedUnit);
  }, [github?.repo, savedValue, savedUnit]);
  useEffect(() => {
    if (!active || busy || !github?.auto_enabled) return;
    let disposed = false;
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const latest = await readGithubUsageStatus();
        if (disposed) return;
        if (latest.last_synced_at !== github.last_synced_at) {
          const data = await readLocalUsageDevices({ includeGithub: true });
          if (disposed) return;
          setGithub(data.github);
          setDevices(data.devices || []);
          setUnavailable("");
          window.dispatchEvent(new Event(LOCAL_USAGE_CHANGED_EVENT));
        } else if (latest.repo !== github.repo || latest.auto_enabled !== github.auto_enabled ||
            latest.auto_interval_value !== savedValue || latest.auto_interval_unit !== savedUnit) setGithub(latest);
      } catch { /* Leave the last known status visible while offline. */ }
      finally { checking = false; }
    }, 30_000);
    return () => { disposed = true; clearInterval(timer); };
  }, [active, busy, github, savedValue, savedUnit]);

  async function run(action) {
    setBusy(true);
    setError("");
    setStatus("");
    try { await action(); }
    catch (e) {
      setPending(null);
      setError(copy(`settings.local_data.error.${ERROR_CODES.has(e?.code) ? e.code : "transfer_failed"}`));
    } finally { setBusy(false); }
  }
  async function changed() {
    window.dispatchEvent(new Event(LOCAL_USAGE_CHANGED_EVENT));
    await refreshDevices();
  }
  async function syncGithub() {
    await run(async () => {
      try {
        const result = await localUsageAction("github_sync");
        setGithub((current) => current && { ...current, last_synced_at: result.last_synced_at });
        setStatus(copy("settings.local_data.github_synced", { count: result.received }));
      } finally {
        await changed();
      }
    });
  }
  function configureAuto(enabled, value, unit) {
    return run(async () => setGithub(await localUsageAction("github_auto", {
      repo: github.repo, enabled, interval_value: value, interval_unit: unit,
    })));
  }
  async function exportUsage() {
    await run(async () => {
      const { snapshot } = await localUsageAction("export");
      const filename = `tokentracker-local-${snapshot.machine.id.slice(0, 12)}-${snapshot.sequence}.json`;
      const content = JSON.stringify(snapshot);
      const saved = await saveLocalUsageExport({ filename, content, format: "json" });
      if (saved) setStatus(copy("settings.local_data.saved", { filename: saved.filename }));
      else {
        const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setStatus(copy("settings.local_data.download_started"));
      }
    });
  }
  async function selectFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setPending(null);
    await run(async () => {
      if (file.size > LOCAL_USAGE_MAX_BYTES) throw Object.assign(new Error(), { code: "invalid_snapshot" });
      let snapshot;
      try { snapshot = JSON.parse(await file.text()); }
      catch { throw Object.assign(new Error(), { code: "invalid_snapshot" }); }
      const preview = await localUsageAction("preview", { snapshot });
      setPending({ snapshot, preview });
    });
  }
  const imports = devices.filter((device) => { return Boolean(device.imported_at); });
  return (
    <div className="space-y-4">
      <SectionCard title={copy("settings.local_data.title")} subtitle={copy("settings.local_data.scope")}>
        <SettingsRow label={copy("settings.local_data.export")}
          control={<Button variant="secondary" size="sm" disabled={busy} onClick={exportUsage}>{copy("settings.local_data.export")}</Button>} />
        <SettingsRow label={copy("settings.local_data.import")}
          control={<Button variant="secondary" size="sm" disabled={busy} onClick={() => fileInput.current?.click()}>{copy("settings.local_data.choose")}</Button>} />
        <input ref={fileInput} type="file" accept=".json,application/json" className="hidden" aria-label={copy("settings.local_data.choose")} onChange={selectFile} />
      </SectionCard>
      {github && (
        <SectionCard title={copy("settings.local_data.github_title")} subtitle={copy("settings.local_data.github_scope")}>
          {github.repo || github.code ? (
            <SettingsRow label={github.repo || copy("settings.local_data.error.invalid_state")}
              hint={github.repo && copy("settings.local_data.github_last_sync", {
                time: formatSyncTime(github.last_synced_at) || copy("settings.local_data.github_never_synced"),
              })}
              control={<div className="flex flex-wrap gap-2">
                {github.repo && <Button size="sm" disabled={busy} onClick={syncGithub}>
                  {copy("settings.local_data.github_sync")}
                </Button>}
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => run(async () => {
                  setGithub(await localUsageAction("github_disconnect"));
                  setRepository("");
                })}>{copy("settings.local_data.github_disconnect")}</Button>
              </div>} />
          ) : (
            <form className="flex flex-wrap items-end gap-2 py-3" onSubmit={(event) => {
              event.preventDefault();
              run(async () => setGithub(await localUsageAction("github_bind", { repo: repository })));
            }}>
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
                {copy("settings.local_data.github_repo")}
                <input value={repository} onChange={(event) => setRepository(event.target.value)}
                  disabled={busy} maxLength={220} autoComplete="off" spellCheck={false}
                  className="min-w-0 rounded-md border border-oai-gray-200 bg-transparent px-3 py-2 dark:border-oai-gray-700" />
              </label>
              <Button variant="secondary" size="sm" type="submit" disabled={busy || !repository.trim()}>
                {copy("settings.local_data.github_bind")}
              </Button>
            </form>
          )}
          {github.repo && (
            <>
              <SettingsRow label={copy("settings.local_data.github_auto")}
                hint={copy("settings.local_data.github_auto_hint")}
                control={<ToggleSwitch checked={github.auto_enabled === true} disabled={busy}
                  ariaLabel={copy("settings.local_data.github_auto")}
                  onChange={() => configureAuto(!github.auto_enabled, savedValue, savedUnit)} />} />
              <SettingsRow label={copy("settings.local_data.github_interval")}
                control={<form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
                  event.preventDefault();
                  configureAuto(github.auto_enabled === true, Number(intervalValue), intervalUnit);
                }}>
                  <input type="number" min="1" step="1" value={intervalValue} disabled={busy}
                    aria-label={copy("settings.local_data.github_interval")}
                    onChange={(event) => setIntervalValue(event.target.value)}
                    className="w-24 rounded-md border border-oai-gray-200 bg-transparent px-2 py-2 dark:border-oai-gray-700" />
                  <select aria-label={copy("settings.local_data.github_unit")} value={intervalUnit} disabled={busy}
                    onChange={(event) => setIntervalUnit(event.target.value)}
                    className="rounded-md border border-oai-gray-200 bg-transparent px-2 py-2 dark:border-oai-gray-700">
                    <option value="minutes">{copy("settings.local_data.github_minutes")}</option>
                    <option value="hours">{copy("settings.local_data.github_hours")}</option>
                    <option value="days">{copy("settings.local_data.github_days")}</option>
                  </select>
                  <Button variant="secondary" size="sm" type="submit" disabled={busy || !/^\d+$/.test(intervalValue) ||
                    Number(intervalValue) < 1 || (Number(intervalValue) === savedValue && intervalUnit === savedUnit)}>
                    {copy("settings.local_data.github_save_interval")}
                  </Button>
                </form>} />
            </>
          )}
        </SectionCard>
      )}
      {pending && (
        <SectionCard title={copy("settings.local_data.preview")}>
          <div className="space-y-3 py-3 text-sm">
            <p>{pending.preview.machine.name}</p>
            <p className="text-oai-gray-500">{copy("settings.local_data.snapshot_time", { time: new Date(pending.preview.exported_at).toLocaleString() })}</p>
            <p>{copy("settings.local_data.change", { before: pending.preview.before.toLocaleString(), after: pending.preview.after.toLocaleString() })}</p>
            {["unchanged", "outdated"].includes(pending.preview.action) && <p>{copy(`settings.local_data.${pending.preview.action}`)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy || ["unchanged", "outdated"].includes(pending.preview.action)} onClick={() => run(async () => {
                await localUsageAction("import", { snapshot: pending.snapshot, token: pending.preview.token });
                setPending(null);
                setStatus(copy("settings.local_data.imported"));
                await changed();
              })}>{copy("settings.local_data.confirm")}</Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => setPending(null)}>{copy("settings.local_data.cancel")}</Button>
            </div>
          </div>
        </SectionCard>
      )}
      <SectionCard title={copy("settings.local_data.sources")}>
        {unavailable && (
          <p className="py-3 text-sm text-oai-gray-500">{unavailable}</p>
        )}
        {!unavailable && imports.length === 0 && (
          <p className="py-3 text-sm text-oai-gray-500">{copy("settings.local_data.empty")}</p>
        )}
        {!unavailable && imports.map((device) => <SettingsRow key={device.id} label={device.device_name}
          hint={copy("settings.local_data.snapshot_time", { time: new Date(device.exported_at).toLocaleString() })}
          control={removing === device.machine_id ? <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => run(async () => {
              await localUsageAction("remove", { machine_id: device.machine_id });
              setRemoving("");
              setStatus(copy("settings.local_data.removed"));
              await changed();
            })}>{copy("settings.local_data.confirm_remove")}</Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setRemoving("")}>{copy("settings.local_data.cancel")}</Button>
          </div> : <Button variant="secondary" size="sm" disabled={busy} onClick={() => setRemoving(device.machine_id)}>{copy("settings.local_data.remove")}</Button>} />)}
      </SectionCard>
      {error && <LocalDataNotice tone="error">{error}</LocalDataNotice>}
      {status && <LocalDataNotice>{status}</LocalDataNotice>}
    </div>
  );
}
