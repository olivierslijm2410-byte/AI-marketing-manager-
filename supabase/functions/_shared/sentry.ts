import * as Sentry from "npm:@sentry/deno@10";

const dsn = Deno.env.get("SENTRY_DSN");
const configuredRate = Number(Deno.env.get("SENTRY_TRACES_SAMPLE_RATE") ?? "0.1");

export function reportHandledError(error: unknown, functionName: string) {
  if (!dsn) return;
  const scrub = (value: string) => value
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/https?:\/\/[^\s)]+/gi, "[url]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]");
  const message = scrub(error instanceof Error ? error.message : String(error)).slice(0, 500);
  const safeError = new Error(message);
  safeError.name = error instanceof Error ? error.name : "Error";
  if (error instanceof Error && error.stack) {
    safeError.stack = safeError.name + ": " + message + "\n" + scrub(error.stack.split("\n").slice(1).join("\n"));
  }
  Sentry.getCurrentScope().setTag("handled_error_reported", "true");
  Sentry.captureException(safeError, { tags: { function: functionName } });
}
if (dsn) {
  Sentry.init({
    dsn,
    environment: Deno.env.get("SENTRY_ENVIRONMENT") ?? "production",
    release: Deno.env.get("SENTRY_RELEASE") || "edge-7e455d909055",
    defaultIntegrations: false,
    tracesSampleRate: Number.isFinite(configuredRate) && configuredRate >= 0 && configuredRate <= 1 ? configuredRate : 0.1,
    sendDefaultPii: false,
    beforeSend(event) {
      delete event.request;
      delete event.user;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.contexts;
      return event;
    },
  });
}

export function serveWithSentry(
  functionName: string,
  handler: (request: Request, info: Deno.ServeHandlerInfo) => Response | Promise<Response>,
) {
  return Deno.serve(async (request, info) => {
    if (!dsn) return await handler(request, info);
    return await Sentry.withScope(async (scope) => {
      scope.setTag("function", functionName);
      try {
        const response = await Sentry.startSpan({ name: functionName, op: "http.server" }, () => handler(request, info));
        // These two functions already report handled failures explicitly.
        if (response.status >= 500 && scope.getScopeData().tags.handled_error_reported !== "true" && !["sync-post-insights", "publish-post"].includes(functionName)) {
          Sentry.captureMessage("Edge function returned a server error", {
            level: "error",
            tags: { http_status: String(response.status) },
          });
        }
        return response;
      } catch (error) {
        Sentry.captureException(error);
        throw error;
      } finally {
        await Sentry.flush(2000);
      }
    });
  });
}
