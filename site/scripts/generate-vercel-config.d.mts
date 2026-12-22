export type VercelHeaderRoute = {
  readonly src: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly continue: true;
};

export type VercelDestRoute = {
  readonly src: string;
  readonly dest: string;
};

export type VercelHandleRoute = {
  readonly handle: "filesystem";
};

export type VercelRoute = VercelHeaderRoute | VercelDestRoute | VercelHandleRoute;

export type VercelConfig = {
  readonly $schema: string;
  readonly framework: string;
  readonly installCommand: string;
  readonly buildCommand: string;
  readonly outputDirectory: string;
  readonly routes: readonly VercelRoute[];
  readonly functions: Readonly<Record<string, { readonly includeFiles: string }>>;
};

export type VercelConfigCheckResult = {
  readonly ok: boolean;
  readonly reason: string | null;
};

export function buildVercelConfig(): VercelConfig;
export function renderVercelConfig(): string;
export function checkVercelConfig(configPath?: string): VercelConfigCheckResult;
export function emitVercelConfig(configPath?: string): string;
