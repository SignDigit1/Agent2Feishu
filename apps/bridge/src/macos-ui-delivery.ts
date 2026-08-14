import { spawn } from "node:child_process";

export type UiDeliveryResult = "sent" | "retryable" | "ambiguous";
export interface UiDeliveryRequest { threadId: string; text: string }
interface InvocationResult { exitCode: number | null; stdout: string }
type Invoke = (input: { executable: string; arguments: string[]; stdin: string }) => Promise<InvocationResult>;

export function uiDeliveryInvocation(executable: string, request: UiDeliveryRequest): { executable: string; arguments: string[]; stdin: string } {
  return { executable, arguments: [], stdin: JSON.stringify(request) };
}

export class MacOsUiDelivery {
  readonly #executablePath: string;
  readonly #invoke: Invoke;

  constructor(options: { executablePath: string; invoke?: Invoke }) {
    this.#executablePath = options.executablePath;
    this.#invoke = options.invoke ?? invokeProcess;
  }

  async send(request: UiDeliveryRequest): Promise<UiDeliveryResult> {
    try {
      const result = await this.#invoke(uiDeliveryInvocation(this.#executablePath, request));
      if (result.exitCode !== 0 || result.stdout.length > 4_096) return "retryable";
      const parsed = JSON.parse(result.stdout) as unknown;
      if (typeof parsed !== "object" || parsed === null || !("status" in parsed)) return "retryable";
      const status = (parsed as { status?: unknown }).status;
      return status === "sent" || status === "retryable" || status === "ambiguous" ? status : "retryable";
    } catch {
      return "retryable";
    }
  }
}

function invokeProcess(input: { executable: string; arguments: string[]; stdin: string }): Promise<InvocationResult> {
  return new Promise((resolve) => {
    const child = spawn(input.executable, input.arguments, { stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    let settled = false;
    const finish = (value: InvocationResult): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish({ exitCode: null, stdout: "" }); }, 6_000);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { if (stdout.length <= 4_096) stdout += chunk; });
    child.once("error", () => finish({ exitCode: null, stdout: "" }));
    child.once("close", (code) => finish({ exitCode: code, stdout }));
    child.stdin.end(input.stdin);
  });
}
