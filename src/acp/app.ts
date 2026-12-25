import * as acp from "@agentclientprotocol/sdk/unstable";
import { Readable, Writable } from "node:stream";
import type { HarnessConfig } from "../config.js";
import { APP_NAME } from "../version.js";
import { debugLog, isRecord } from "./helpers.js";
import { createAcpAppContext } from "./appContext.js";
import { registerSessionHandlers } from "./sessionHandlers.js";
import { registerPromptHandlers } from "./promptHandlers.js";
import { registerLifecycleHandlers } from "./lifecycleHandlers.js";

export function createAcpApp(
  config: HarnessConfig,
  options?: { forceFullAccess?: boolean },
): { app: acp.AgentApp; close: () => void } {
  const ctx = createAcpAppContext(config, options);
  let app = acp.agent({ name: APP_NAME });
  app = registerSessionHandlers(app, ctx);
  app = registerPromptHandlers(app, ctx);
  app = registerLifecycleHandlers(app, ctx);
  return { app, close: ctx.close };
}

/** Preserve draft session capabilities until the SDK schema includes them. */
export function preserveDraftCapabilities(stream: ReturnType<typeof acp.ndJsonStream>): ReturnType<typeof acp.ndJsonStream> {
  type Message = ReturnType<typeof acp.ndJsonStream>["readable"] extends ReadableStream<infer T> ? T : never;
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(new TransformStream<Message, Message>({
      transform(message, controller) {
        const raw: unknown = message;
        if (isRecord(raw) && raw.method === "initialize" && isRecord(raw.params) &&
            isRecord(raw.params.clientCapabilities) && isRecord(raw.params.clientCapabilities.session)) {
          const session = raw.params.clientCapabilities.session;
          const hasTokenUsage = isRecord(session.tokenUsage);
          const hasRewind = isRecord(session.rewind);
          if (hasTokenUsage || hasRewind) {
            const metadata = isRecord(session._meta) ? session._meta : {};
            controller.enqueue({
              ...raw,
              params: {
                ...raw.params,
                clientCapabilities: {
                  ...raw.params.clientCapabilities,
                  session: {
                    ...session,
                    _meta: {
                      ...metadata,
                      ...(hasTokenUsage ? { "pocket-harness:tokenUsage": true } : {}),
                      ...(hasRewind ? { "pocket-harness:rewind": true } : {}),
                    },
                  },
                },
              },
            } as Message);
            return;
          }
        }
        controller.enqueue(message);
      },
    })),
  };
}

export async function runAcpServer(
  config: HarnessConfig,
  options?: { forceFullAccess?: boolean },
): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = preserveDraftCapabilities(acp.ndJsonStream(input, output));
  const { app, close } = createAcpApp(config, options);
  const onSignal = () => {
    close();
    process.exit(0);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("exit", close);
  const connection = app.connect(stream);
  debugLog(config, `ACP server ready (model=${config.model || "unset"})`);
  debugLog(config, `Performance: ACP server ready process_uptime_ms=${Math.round(process.uptime() * 1000)}`);
  try {
    await connection.closed;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    close();
  }
}

