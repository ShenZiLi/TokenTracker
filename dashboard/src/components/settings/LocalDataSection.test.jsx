import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalDataSection } from "./LocalDataSection";
import { localUsageAction, readGithubUsageStatus, readLocalUsageDevices } from "../../lib/local-usage-transfer";
import { saveLocalUsageExport } from "../../lib/native-bridge";
import { copy } from "../../lib/copy";

vi.mock("../../lib/local-usage-transfer", () => ({ localUsageAction: vi.fn(), readGithubUsageStatus: vi.fn(), readLocalUsageDevices: vi.fn(),
  LOCAL_USAGE_CHANGED_EVENT: "local-usage-changed", LOCAL_USAGE_MAX_BYTES: 5 * 1024 * 1024 }));
vi.mock("../../lib/native-bridge", () => ({ saveLocalUsageExport: vi.fn() }));
const snapshot = { machine: { id: "machine-aaaa", name: "Laptop" }, sequence: 1 };
function selectFile(contents = JSON.stringify(snapshot)) {
  const file = new File([contents], "usage.json", { type: "application/json" });
  file.text = async () => contents;
  fireEvent.change(screen.getByLabelText(copy("settings.local_data.choose")), { target: { files: [file] } });
}
describe("local usage transfers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readLocalUsageDevices.mockResolvedValue({ devices: [] });
    localUsageAction.mockImplementation(async (action) => action === "preview"
      ? { machine: snapshot.machine, before: 200, after: 300, token: "preview-1", action: "added", exported_at: "2026-10-18T10:00:00.000Z" }
      : action === "export" ? { snapshot } : { ok: true });
  });
  it("previews without importing, cancels without writes, and commits only after confirmation", async () => {
    render(<LocalDataSection />);
    await waitFor(() => expect(readLocalUsageDevices).toHaveBeenCalled());
    selectFile();
    await screen.findByText("Laptop");
    expect(localUsageAction).toHaveBeenCalledTimes(1);
    expect(localUsageAction).toHaveBeenCalledWith("preview", { snapshot });
    fireEvent.click(screen.getByRole("button", { name: copy("settings.local_data.cancel") }));
    expect(localUsageAction).toHaveBeenCalledTimes(1);
    selectFile();
    fireEvent.click(await screen.findByRole("button", { name: copy("settings.local_data.confirm") }));
    await waitFor(() => expect(localUsageAction).toHaveBeenCalledWith("import", { snapshot, token: "preview-1" }));
    expect(await screen.findByRole("status")).toHaveTextContent(copy("settings.local_data.imported"));
  });
  it("rejects invalid JSON without sending it to the backend", async () => {
    render(<LocalDataSection />);
    selectFile("invalid");
    expect(await screen.findByRole("alert")).toHaveTextContent(copy("settings.local_data.error.invalid_snapshot"));
    expect(localUsageAction).not.toHaveBeenCalled();
  });
  it("requires a second action before removing an imported source", async () => {
    readLocalUsageDevices.mockResolvedValue({ devices: [{ id: "local:machine-aaaa", machine_id: "machine-aaaa",
      device_name: "Laptop", imported_at: "2026-10-18T10:00:00.000Z", exported_at: "2026-10-18T10:00:00.000Z" }] });
    render(<LocalDataSection />);
    fireEvent.click(await screen.findByRole("button", { name: copy("settings.local_data.remove") }));
    expect(localUsageAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: copy("settings.local_data.confirm_remove") }));
    await waitFor(() => expect(localUsageAction).toHaveBeenCalledWith("remove", { machine_id: "machine-aaaa" }));
  });

  it("shows a quiet unavailable notice when the local list cannot load", async () => {
    readLocalUsageDevices.mockRejectedValue(new Error("offline"));
    render(<LocalDataSection />);
    expect(await screen.findByText(copy("settings.local_data.unavailable"))).toBeInTheDocument();
    expect(screen.queryByText(copy("settings.local_data.empty"))).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("keeps import success when the follow-up device refresh fails", async () => {
    readLocalUsageDevices
      .mockResolvedValueOnce({ devices: [] })
      .mockRejectedValueOnce(new Error("offline"));
    render(<LocalDataSection />);
    await waitFor(() => expect(readLocalUsageDevices).toHaveBeenCalled());
    selectFile();
    fireEvent.click(await screen.findByRole("button", { name: copy("settings.local_data.confirm") }));
    expect(await screen.findByRole("status")).toHaveTextContent(copy("settings.local_data.imported"));
    expect(await screen.findByText(copy("settings.local_data.unavailable"))).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("does not claim a native export was saved when the host reports failure", async () => {
    saveLocalUsageExport.mockRejectedValue(new Error("save_failed"));
    render(<LocalDataSection />);
    fireEvent.click(screen.getByRole("button", { name: copy("settings.local_data.export") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(copy("settings.local_data.error.transfer_failed"));
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("binds a private repository and syncs only when requested", async () => {
    const repo = "tester/private-usage";
    const last_synced_at = new Date(2026, 0, 8, 3, 5, 9).toISOString();
    readLocalUsageDevices
      .mockResolvedValueOnce({ devices: [], github: { repo: "" } })
      .mockResolvedValue({ devices: [], github: { repo, last_synced_at } });
    localUsageAction.mockResolvedValueOnce({ repo }).mockResolvedValueOnce({ received: 0, uploaded: false, last_synced_at });
    render(<LocalDataSection />);
    const input = await screen.findByLabelText(copy("settings.local_data.github_repo"));
    fireEvent.change(input, { target: { value: repo } });
    fireEvent.click(screen.getByRole("button", { name: copy("settings.local_data.github_bind") }));
    const sync = await screen.findByRole("button", { name: copy("settings.local_data.github_sync") });
    expect(screen.getByText(copy("settings.local_data.github_last_sync", {
      time: copy("settings.local_data.github_never_synced"),
    }))).toBeInTheDocument();
    expect(localUsageAction).toHaveBeenCalledTimes(1);
    expect(localUsageAction).toHaveBeenCalledWith("github_bind", { repo });
    fireEvent.click(sync);
    expect(await screen.findByRole("status")).toHaveTextContent(copy("settings.local_data.github_synced", { count: 0 }));
    expect(localUsageAction).toHaveBeenCalledWith("github_sync");
    const lastSyncLabel = copy("settings.local_data.github_last_sync", { time: "2026-01-08 03:05:09" });
    expect(screen.getByText(lastSyncLabel)).toBeInTheDocument();
    localUsageAction.mockRejectedValueOnce(Object.assign(new Error(), { code: "github_request_failed" }));
    fireEvent.click(sync);
    expect(await screen.findByRole("alert")).toHaveTextContent(copy("settings.local_data.error.github_request_failed"));
    expect(screen.getByText(lastSyncLabel)).toBeInTheDocument();
  });
  it("shows the daily default and saves a custom value and unit without starting a sync", async () => {
    const repo = "tester/private-usage";
    const github = { repo, auto_enabled: true, auto_interval_value: 1, auto_interval_unit: "days" };
    readLocalUsageDevices.mockResolvedValue({ devices: [], github });
    localUsageAction
      .mockResolvedValueOnce({ ...github, auto_interval_value: 2, auto_interval_unit: "hours" })
      .mockResolvedValueOnce({ ...github, auto_enabled: false, auto_interval_value: 2, auto_interval_unit: "hours" });
    render(<LocalDataSection />);
    const toggle = await screen.findByRole("switch", { name: copy("settings.local_data.github_auto") });
    const interval = screen.getByRole("spinbutton", { name: copy("settings.local_data.github_interval") });
    const unit = screen.getByRole("combobox", { name: copy("settings.local_data.github_unit") });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(interval).toHaveValue(1);
    expect(unit).toHaveValue("days");
    expect([...unit.options].map((option) => option.value)).toEqual(["minutes", "hours", "days"]);
    fireEvent.change(interval, { target: { value: "2" } });
    fireEvent.change(unit, { target: { value: "hours" } });
    fireEvent.click(screen.getByRole("button", { name: copy("settings.local_data.github_save_interval") }));
    expect(localUsageAction).toHaveBeenCalledWith("github_auto", { repo, enabled: true, interval_value: 2, interval_unit: "hours" });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(localUsageAction).toHaveBeenLastCalledWith("github_auto", { repo, enabled: false, interval_value: 2, interval_unit: "hours" });
    expect(localUsageAction.mock.calls.map(([action]) => action)).toEqual(["github_auto", "github_auto"]);
  });

  it("refreshes the last successful sync and device list while viewing automatic sync", async () => {
    vi.useFakeTimers();
    try {
      const github = { repo: "tester/private-usage", auto_enabled: true, auto_interval_value: 1, auto_interval_unit: "days" };
      const latest = { ...github, last_synced_at: new Date(2026, 0, 8, 3, 5, 9).toISOString() };
      readLocalUsageDevices.mockResolvedValueOnce({ devices: [], github }).mockResolvedValue({ devices: [], github: latest });
      readGithubUsageStatus.mockResolvedValue(latest);
      await act(async () => { render(<LocalDataSection />); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(readGithubUsageStatus).toHaveBeenCalledTimes(1);
      expect(localUsageAction).not.toHaveBeenCalled();
      expect(screen.getByText(copy("settings.local_data.github_last_sync", { time: "2026-01-08 03:05:09" }))).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
