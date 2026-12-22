import client from "prom-client";

// Enable default metrics (memory, event loop, CPU, garbage collection)
client.collectDefaultMetrics({ prefix: "amrutam_" });

export const httpRequestDurationHistogram = new client.Histogram({
  name: "amrutam_http_request_duration_seconds",
  help: "Duration of HTTP requests in seconds",
  labelNames: ["method", "route", "status_code"],
  buckets: [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5],
});

export const consultationBookingsCounter = new client.Counter({
  name: "amrutam_consultation_bookings_total",
  help: "Total number of consultation bookings created",
  labelNames: ["status"],
});

export const prescriptionsIssuedCounter = new client.Counter({
  name: "amrutam_prescriptions_issued_total",
  help: "Total number of prescriptions issued",
});

export const paymentTransactionsCounter = new client.Counter({
  name: "amrutam_payment_transactions_total",
  help: "Total payment transactions processed",
  labelNames: ["status", "provider"],
});

export const chatConnectionsGauge = new client.Gauge({
  name: "amrutam_chat_connections",
  help: "Open consultation chat sockets on this instance",
});

export const chatMessagesCounter = new client.Counter({
  name: "amrutam_chat_messages_total",
  help: "Total number of consultation chat messages stored",
});

export const prometheusRegistry = client.register;

/** The `route` label for a request whose URL matched no route (QA-48). */
export const UNMATCHED_ROUTE = "UNMATCHED";

/**
 * The route *pattern* (`/api/v1/doctors/:id`), never the raw URL: a raw URL
 * would mint a new label value (a new time series) for every distinct id,
 * typo or scanner probe, and exhaust the metrics store.
 */
export function routeLabel(request: {
  routeOptions?: { url?: string };
}): string {
  return request.routeOptions?.url || UNMATCHED_ROUTE;
}

export type MetricsAccess = "token" | "open" | "disabled";

/**
 * Who may scrape /metrics: anyone with METRICS_TOKEN when it is set; with no
 * token, anyone outside production and no one in production.
 */
export function metricsAccess(e: {
  METRICS_TOKEN?: string;
  NODE_ENV: string;
}): MetricsAccess {
  if (e.METRICS_TOKEN) return "token";
  return e.NODE_ENV === "production" ? "disabled" : "open";
}
