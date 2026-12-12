import type { PropertyOptions } from "@anomaly/tear/pbt";

export type FuzzTarget = {
  readonly name: string;
  readonly spec: string;
  readonly description: string;
  readonly run: (options: PropertyOptions) => Promise<void>;
};
