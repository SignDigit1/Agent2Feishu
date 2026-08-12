import { homedir } from "node:os";
import path from "node:path";

export interface BridgeRuntimePaths {
  applicationSupportDirectory: string;
  databasePath: string;
  runDirectory: string;
}

/** Returns per-user macOS bridge locations without embedding a user name. */
export function bridgeRuntimePaths(home = homedir(), platform = process.platform): BridgeRuntimePaths {
  const applicationSupportDirectory =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Codex Feishu Sync")
      : path.join(home, ".local", "share", "codex-feishu-sync");
  return {
    applicationSupportDirectory,
    databasePath: path.join(applicationSupportDirectory, "sync.sqlite"),
    runDirectory: path.join(applicationSupportDirectory, "run"),
  };
}
