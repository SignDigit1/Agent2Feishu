import { probeCompatibility } from "../packages/codex/src/compatibility.js";
import type { Thread } from "../packages/codex/src/generated/v2/Thread.js";

async function main(): Promise<void> {
  if (!process.argv.slice(2).includes("--read-only")) {
    console.error("Refusing to probe without --read-only");
    process.exitCode = 2;
    return;
  }

  let inspected: Thread | null = null;
  const report = await probeCompatibility({
    onDesktopThreadRead(thread) {
      inspected = thread;
    },
  });

  const desktopThread = inspected as Thread | null;
  console.log(
    JSON.stringify(
      {
        ...report,
        probe: {
          readOnly: true,
          desktopThread:
            desktopThread === null
              ? null
              : {
                  source: desktopThread.source,
                  nameRead: desktopThread.name === null || typeof desktopThread.name === "string",
                  cwdRead: typeof desktopThread.cwd === "string" && desktopThread.cwd.length > 0,
                },
        },
      },
      null,
      2,
    ),
  );

  if (report.mode !== "full") {
    process.exitCode = 2;
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
