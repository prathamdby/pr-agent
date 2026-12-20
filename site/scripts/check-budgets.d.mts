export type BudgetReport = {
  coldEntryJs: { bytes: number; assets: Array<{ file: string; bytes: number }> };
  routeStartupJs: { bytes: number; assets: Array<{ file: string; bytes: number }> };
  firstViewCss: { bytes: number; assets: Array<{ file: string; bytes: number }> };
};
export type Budgets = { coldEntryJs: number; routeStartupJs: number; firstViewCss: number };
export function analyzeBuild(distDir: string): BudgetReport;
export function checkBudgets(
  distDir: string,
  budgets?: Budgets,
): { report: BudgetReport; failures: string[] };
