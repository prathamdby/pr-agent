import { track } from "@vercel/analytics";
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals/attribution";

const RELEASE = import.meta.env.VITE_SITE_RELEASE ?? "dev";
const reported = new Set<string>();

function routeTemplate() {
  const path = window.location.pathname;
  if (path === "/" || path === "") {
    return "/";
  }
  return "/404";
}

type ReportableMetric = {
  readonly name: string;
  readonly value: number;
  readonly rating: string;
  readonly id: string;
  readonly attribution: object;
};

function attributionFields(metric: ReportableMetric) {
  const fields: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(metric.attribution)) {
    if (typeof value === "number") {
      fields[key] = Math.round(value * 1000) / 1000;
    } else if (typeof value === "string" || typeof value === "boolean" || value === null) {
      fields[key] = typeof value === "string" ? value.slice(0, 255) : value;
    }
  }
  return fields;
}

export function sampleWebVitals() {
  const report = (metric: ReportableMetric) => {
    const key = `${metric.name}:${metric.id}`;
    if (reported.has(key)) {
      return;
    }
    reported.add(key);
    track("web-vitals", {
      metric: metric.name,
      value: Math.round(metric.value * 1000) / 1000,
      rating: metric.rating,
      route: routeTemplate(),
      release: RELEASE,
      ...attributionFields(metric),
    });
  };
  onCLS(report);
  onLCP(report);
  onINP(report);
  onFCP(report);
  onTTFB(report);
}
