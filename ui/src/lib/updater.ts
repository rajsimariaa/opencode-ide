/**
 * Over-the-air updates via `tauri-plugin-updater`.
 *
 * Every GitHub Release carries a signed `latest.json` (built by the release
 * workflow from the per-platform `.sig` files); `check()` compares it with
 * the running version. `installUpdate()` downloads the signed payload, runs
 * the installer, and relaunches the app.
 */

import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export interface AvailableUpdate {
  version: string;
  notes: string;
  date: string | null;
}

/** The update waiting to be installed (set by checkForUpdates). */
let pending: Update | null = null;

/**
 * Probe the releases feed. Returns null when up to date, offline, or in a
 * dev build — never throws, so callers can fire-and-forget.
 */
export async function checkForUpdates(): Promise<AvailableUpdate | null> {
  try {
    const update = await check();
    if (!update) return null;
    pending = update;
    return {
      version: update.version,
      notes: update.body ?? "",
      date: update.date ?? null,
    };
  } catch {
    return null;
  }
}

/** Download the signed payload, install it, and relaunch. Throws on failure. */
export async function installUpdate(): Promise<void> {
  if (!pending) throw new Error("no update pending");
  await pending.downloadAndInstall();
  await relaunch();
}
