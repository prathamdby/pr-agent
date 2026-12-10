const CODE_FENCE_RE = /```/g;

export function escapeCodeFence(text: string): string {
  return text.replace(CODE_FENCE_RE, "\\`\\`\\`");
}

export function escapeTableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function escapeTableHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text: string): string {
  return escapeTableHtml(text).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function escapeTableCellContent(text: string): string {
  return escapeTableHtml(escapeTableCell(text));
}

export function escapeTablePlainCell(text: string): string {
  return escapeTableHtml(text.replace(/\r?\n/g, " "));
}

export function escapeAlertBody(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => `> ${line.replace(/^>/, "\\>")}`)
    .join("\n");
}

export function renderGitHubAlert(alertType: string, body: string): string {
  return `> [!${alertType}]\n${escapeAlertBody(body)}`;
}

export function renderTableStrong(text: string): string {
  return `<strong>${escapeTableHtml(text)}</strong>`;
}

export function renderTableLink(title: string, href: string): string {
  return `<strong><a href="${escapeHtmlAttr(href)}">${escapeTableHtml(title)}</a></strong>`;
}

export function renderInlineCodeLink(label: string, href: string): string {
  return `<a href="${escapeHtmlAttr(href)}">${renderTableCode(label)}</a>`;
}

export function renderTableEm(text: string): string {
  return `<em>${escapeTableHtml(text)}</em>`;
}

export function renderTableCode(text: string): string {
  return `<code>${escapeTableHtml(text)}</code>`;
}

export function renderTableLocationMeta(marker: string, file: string, lineRange: string): string {
  return `<em>${escapeTableHtml(marker)} · ${renderTableCode(file)} · ${escapeTableHtml(lineRange)}</em>`;
}

export function renderKeyValueTable(rows: ReadonlyArray<readonly [string, string]>): string {
  const body = rows
    .map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`)
    .join("\n");
  return `<table>\n<tbody>\n${body}\n</tbody>\n</table>`;
}
