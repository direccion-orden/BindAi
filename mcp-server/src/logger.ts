export type LogSeverity = "INFO" | "WARNING" | "ERROR";

export function logEvent(
  severity: LogSeverity,
  event: string,
  payload: Record<string, unknown> = {}
): void {
  const entry = {
    severity,
    event,
    service: "eodc-intelligence-mcp",
    timestamp: new Date().toISOString(),
    ...payload,
  };
  const line = JSON.stringify(entry);
  if (severity === "ERROR") {
    console.error(line);
  } else {
    console.log(line);
  }
}
