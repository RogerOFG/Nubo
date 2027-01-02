// The two writes the whole Nubo window goes through, telling a refusal apart
// from a success, with its reason: Bridge.saveSettings only says whether it worked, FlowBridge.setPrefs only logs one,
// and the window must show what is really saved.

import { invoke } from "@tauri-apps/api/core";
import { IS_TAURI } from "../core/bridge";
import type { FlowPrefs } from "../core/flow";
import type { Settings } from "../core/state";

/** Outside Nubo (the page open in a browser) there is nothing to write to. */
async function write(cmd: string, args: Record<string, unknown>): Promise<void> {
  if (IS_TAURI) await invoke<void>(cmd, args);
}

export const writeSettings = (settings: Settings) => write("save_settings", { settings });
export const writeFlowPrefs = (prefs: FlowPrefs) => write("flow_set_prefs", { prefs });
