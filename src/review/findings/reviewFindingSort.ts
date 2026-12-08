import { REVIEW_SEVERITY_RANK } from "../../settings/index.ts";
import type { ReviewFinding } from "../reviewSchema.ts";

function compareExactText(a: string, b: string) {
  return a.localeCompare(b, "en") || (a < b ? -1 : a > b ? 1 : 0);
}

export function compareReviewFindingsBySeverityFileLine(a: ReviewFinding, b: ReviewFinding) {
  return (
    REVIEW_SEVERITY_RANK[a.severity] - REVIEW_SEVERITY_RANK[b.severity] ||
    compareExactText(a.file, b.file) ||
    a.startLine - b.startLine ||
    a.endLine - b.endLine ||
    compareExactText(a.title, b.title)
  );
}
