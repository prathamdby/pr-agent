import type { Config } from "../settings/index.ts";
import type { SecretRegistry } from "./contracts.ts";

export const MIN_REGISTERED_SECRET_LEN = 8;

const PEM_BOUNDARY_RE = /^-----+(?:BEGIN|END)\b/;

function collectSecretVariants(secret: string): string[] {
  if (secret.length < MIN_REGISTERED_SECRET_LEN) return [];
  const variants = new Set<string>();
  const addVariant = (candidate: string) => {
    if (candidate.length >= MIN_REGISTERED_SECRET_LEN) {
      variants.add(candidate);
    }
  };

  const addEncodedForms = (value: string) => {
    addVariant(value);
    const jsonEscaped = JSON.stringify(value).slice(1, -1);
    addVariant(jsonEscaped);
    try {
      addVariant(encodeURIComponent(value));
    } catch {}
    const utf8 = Buffer.from(value, "utf8");
    addVariant(utf8.toString("base64"));
    addVariant(utf8.toString("base64url"));
  };

  addEncodedForms(secret);
  const trimmed = secret.trim();
  if (trimmed !== secret && trimmed.length >= MIN_REGISTERED_SECRET_LEN) {
    addEncodedForms(trimmed);
  }

  if (secret.includes("\n") || secret.includes("\r") || secret.includes("-----BEGIN")) {
    for (const rawLine of secret.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length < MIN_REGISTERED_SECRET_LEN) continue;
      if (PEM_BOUNDARY_RE.test(line)) continue;
      addVariant(line);
      addVariant(JSON.stringify(line).slice(1, -1));
      try {
        addVariant(encodeURIComponent(line));
      } catch {}
    }
  }

  return [...variants];
}

export class ProcessSecretRegistry implements SecretRegistry {
  private readonly variants = new Set<string>();
  private sorted: string[] = [];
  private dirty = false;

  get size(): number {
    return this.variants.size;
  }

  register(secret: string): void {
    if (secret.length < MIN_REGISTERED_SECRET_LEN) return;
    const before = this.variants.size;
    for (const variant of collectSecretVariants(secret)) {
      this.variants.add(variant);
    }
    if (this.variants.size !== before) {
      this.dirty = true;
    }
  }

  registerMany(secrets: readonly string[]): void {
    for (const secret of secrets) {
      this.register(secret);
    }
  }

  clear(): void {
    if (this.variants.size === 0) return;
    this.variants.clear();
    this.sorted = [];
    this.dirty = false;
  }

  redact(text: string): string {
    if (this.variants.size === 0 || text.length < MIN_REGISTERED_SECRET_LEN) return text;
    if (this.dirty) {
      this.sorted = [...this.variants].toSorted((a, b) => b.length - a.length);
      this.dirty = false;
    }
    let out = text;
    for (const secret of this.sorted) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[redacted]");
      }
    }
    return out;
  }
}

export function createSecretRegistry(): ProcessSecretRegistry {
  return new ProcessSecretRegistry();
}

export const processSecretRegistry = createSecretRegistry();

export function registerConfigSecrets(
  cfg: Pick<Config, "github" | "models" | "webhook" | "runtime" | "posthog">,
  registry: SecretRegistry = processSecretRegistry,
): void {
  const candidates: readonly (string | undefined)[] = [
    cfg.github.privateKey,
    cfg.webhook.secret,
    cfg.runtime.databaseUrl,
    ...Object.values(cfg.models.providerKeys),
    cfg.posthog.projectToken,
  ];
  for (const candidate of candidates) {
    if (candidate != null && candidate.length >= MIN_REGISTERED_SECRET_LEN) {
      registry.register(candidate);
    }
  }
}
