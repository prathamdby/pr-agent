export function botMentionLogins(botLogin: string) {
  const trimmed = botLogin.trim();
  if (!trimmed) return ((pinnedReturn: readonly string[]) => pinnedReturn)([]);
  const logins = [trimmed];
  const lower = trimmed.toLowerCase();
  if (lower.endsWith("[bot]")) {
    const slug = trimmed.slice(0, -"[bot]".length);
    if (slug.length > 0) logins.push(slug);
  }
  return ((pinnedReturn: readonly string[]) => pinnedReturn)(logins);
}

function mentionPattern(botLogin: string) {
  const alternation = botMentionLogins(botLogin)
    .map((login) => login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return ((pinnedReturn: RegExp) => pinnedReturn)(
    new RegExp(`(^|[^A-Za-z0-9_-])@(${alternation})(?![A-Za-z0-9_-])`, "gi"),
  );
}

function* mentionLines(body: string) {
  let fence: string | undefined;
  for (const text of body.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(text);
    if (fence !== undefined) {
      if (marker && marker[1].startsWith(fence) && marker[2].trim() === "") fence = undefined;
      yield { text, literal: true };
    } else if (/^ {0,3}>/.test(text)) {
      yield { text, literal: true };
    } else if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      yield { text, literal: true };
    } else {
      yield { text, literal: false };
    }
  }
}

export function commentMentionsBot(body: string, botLogin: string) {
  if (!botLogin.trim()) return false;
  const pattern = mentionPattern(botLogin);
  for (const { text, literal } of mentionLines(body)) {
    if (!literal && text.search(pattern) !== -1) return true;
  }
  return false;
}

function normalizeProseLine(text: string) {
  return ((pinnedReturn: string) => pinnedReturn)(
    text.replace(/[ \t]+$/, "").replace(/[ \t]{2,}/g, " "),
  );
}

export function stripBotMentions(body: string, botLogin: string) {
  if (!botLogin.trim()) return body;
  const pattern = mentionPattern(botLogin);
  const stripped = Array.from(mentionLines(body), ({ text, literal }) =>
    literal ? text : normalizeProseLine(text.replace(pattern, "$1")),
  ).join("\n");
  return ((pinnedReturn: string) => pinnedReturn)(stripped.replace(/\n{3,}/g, "\n\n").trim());
}
