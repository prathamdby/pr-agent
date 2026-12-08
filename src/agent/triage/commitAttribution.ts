import { AppError } from "../../errors/appError.ts";
import type { BotIdentity } from "../../github/appAuth.ts";

export type GitPerson = {
  readonly name: string;
  readonly email: string;
};

export type TriageCommitAttribution = {
  readonly person: GitPerson;
  readonly coAuthoredBy: readonly GitPerson[];
  readonly source: "human" | "app";
};

const invalidNameChars = /[<>\p{Cc}\p{Zl}\p{Zp}]/u;
const mailbox = /^[^<>\s@\p{Cc},;:"()\\]+@[^<>\s@\p{Cc},;:"()\\]+$/u;
const githubUserLogin = /^[a-z0-9_-]+$/i;

function validGitPerson(person: GitPerson) {
  return (
    person.name.trim().length > 0 &&
    !invalidNameChars.test(person.name) &&
    mailbox.test(person.email)
  );
}

function requireGitPerson(person: GitPerson) {
  if (!validGitPerson(person)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_identity_invalid",
      message: "Invalid Git commit identity",
    });
  }
  return person;
}

export function githubNoreplyEmail(userId: number, login: string) {
  return `${userId}+${login}@users.noreply.github.com`;
}

export function botGitPerson(bot: BotIdentity) {
  return requireGitPerson({ name: bot.login, email: githubNoreplyEmail(bot.userId, bot.login) });
}

export function buildTriageCommitAttribution({
  botIdentity,
  triggerer,
}: {
  readonly botIdentity: BotIdentity;
  readonly triggerer: GitPerson | null;
}) {
  const bot = botGitPerson(botIdentity);
  return (
    triggerer !== null && validGitPerson(triggerer)
      ? { person: triggerer, coAuthoredBy: [bot], source: "human" }
      : { person: bot, coAuthoredBy: [], source: "app" }
  ) satisfies TriageCommitAttribution;
}

export function gitPersonFromGithubUser(user: {
  readonly id: number;
  readonly login: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly type?: string;
}) {
  const login = user.login?.trim();
  if (
    !login ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    !githubUserLogin.test(login) ||
    user.type === "Bot"
  ) {
    return null;
  }
  const name = user.name?.replace(/[<>\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim() || login;
  const email = user.email?.trim() || githubNoreplyEmail(user.id, login);
  const person = { name, email };
  return validGitPerson(person) ? person : null;
}

export function formatCoAuthoredByTrailer(person: GitPerson) {
  const { name, email } = requireGitPerson(person);
  return `Co-authored-by: ${name} <${email}>`;
}
