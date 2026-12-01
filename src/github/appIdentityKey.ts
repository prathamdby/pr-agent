import { createHash } from "node:crypto";

type GithubAppIdentityConfig = {
  readonly github: {
    readonly appId: string;
    readonly privateKey: string;
  };
};

const identityKeyCache = new WeakMap<
  GithubAppIdentityConfig["github"],
  { readonly appId: string; readonly privateKey: string; readonly hash: string }
>();

export function githubAppIdentityKey(cfg: GithubAppIdentityConfig) {
  const github = cfg.github;
  const cached = identityKeyCache.get(github);
  if (cached && cached.appId === github.appId && cached.privateKey === github.privateKey) {
    return cached.hash;
  }
  const hash = createHash("sha256")
    .update(JSON.stringify([github.appId, github.privateKey]))
    .digest("hex");
  identityKeyCache.set(github, { appId: github.appId, privateKey: github.privateKey, hash });
  return hash;
}
