import type { SyncStore } from "@codex-feishu/core/store";

import { createHookIpcServer, type HookIpcServer } from "./ipc/server.js";
import { DesktopOutboundOrchestrator, type DesktopOutboundOrchestratorOptions } from "./orchestrator.js";

export interface StartBridgeOptions extends DesktopOutboundOrchestratorOptions {
  installationNonce: string;
  runDirectory: string;
  onClose?(): Promise<void> | void;
}

export interface RunningBridge {
  orchestrator: DesktopOutboundOrchestrator;
  close(): Promise<void>;
}

/** Starts the authenticated hook endpoint and shuts down its timer/socket in a defined order. */
export async function startBridge(options: StartBridgeOptions): Promise<RunningBridge> {
  const orchestrator = new DesktopOutboundOrchestrator(options);
  const ipc = await createHookIpcServer({
    runDirectory: options.runDirectory,
    installationNonce: options.installationNonce,
    syncStore: options.store as SyncStore,
    onHook: (event) => orchestrator.onHook(event),
  });
  orchestrator.start();

  let closing: Promise<void> | undefined;
  return {
    orchestrator,
    close() {
      closing ??= (async () => {
        orchestrator.close();
        await closeIpc(ipc);
        await options.onClose?.();
      })();
      return closing;
    },
  };
}

async function closeIpc(ipc: HookIpcServer): Promise<void> {
  await ipc.close();
}
