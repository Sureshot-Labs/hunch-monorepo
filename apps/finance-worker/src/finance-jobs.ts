type CollectFeesOptions = {
  archiveLegacy?: boolean;
  dryRun?: boolean;
  readOnly?: boolean;
};

type CollectFeesRunResult = {
  dryRunCount: number;
  collected: number;
  skippedLive: number;
  skippedNoCharge: number;
  skippedNothing: number;
  skippedError: number;
};

type ReconcileFeesOptions = {
  dryRun?: boolean;
  limit?: number;
  minAgeSec?: number;
};

type ReconcileKalshiExecutionsOptions = {
  dryRun?: boolean;
  limit?: number;
  minAgeSec?: number;
  maxAgeSec?: number;
};

type ReconcileTelegramTradeIntentsOptions = {
  executingGraceMs?: number;
};

type RewardsPayoutOptions = {
  dryRun?: boolean;
  confirmOnly?: boolean;
  sendOnly?: boolean;
  failPending?: boolean;
  limit?: number;
  chainId?: string;
};

type RewardsTreasurySweepOptions = {
  execute?: boolean;
  dryRun?: boolean;
  chainId?: string;
  maxUsd?: string;
};

type ApiCacheWarmJobOptions = {
  force?: boolean;
};

type PrivyDeletionReconcileOptions = {
  limit?: number;
};

type FinanceJobsModule = {
  runLimitlessPositionProjectionJob: () => Promise<{ claimed: number }>;
  runVerifiedBuyRepairJob: () => Promise<unknown>;
  runStandaloneFinancialReconciliationJob: () => Promise<unknown>;
  runFeesCollectJob: (
    overrides?: Partial<CollectFeesOptions>,
  ) => Promise<CollectFeesRunResult>;
  runFeesReconcileJob: (
    overrides?: Partial<ReconcileFeesOptions>,
  ) => Promise<unknown>;
  runKalshiExecutionReconcileJob: (
    overrides?: Partial<ReconcileKalshiExecutionsOptions>,
  ) => Promise<unknown>;
  runTelegramTradeIntentReconcileJob: (
    overrides?: Partial<ReconcileTelegramTradeIntentsOptions>,
  ) => Promise<unknown>;
  runPositionResolutionNotificationJob: () => Promise<unknown>;
  runPrivyDeletionReconcileJob: (
    overrides?: Partial<PrivyDeletionReconcileOptions>,
  ) => Promise<unknown>;
  runRewardsPayoutJob: (
    overrides?: Partial<RewardsPayoutOptions>,
  ) => Promise<unknown>;
  runTreasurySweepJob: (
    overrides?: Partial<RewardsTreasurySweepOptions>,
  ) => Promise<unknown>;
  runApiCacheWarmJob: (
    overrides?: Partial<ApiCacheWarmJobOptions>,
  ) => Promise<unknown>;
};

type FinanceJobsModuleLoader = () => Promise<FinanceJobsModule>;

let modulePromise: Promise<FinanceJobsModule> | null = null;
let standaloneJobPromise: Promise<unknown> | null = null;
let verifiedBuyJobPromise: Promise<unknown> | null = null;
let limitlessPositionJobPromise: Promise<{ claimed: number }> | null = null;
let financeJobsModuleLoader: FinanceJobsModuleLoader =
  loadFinanceJobsModuleDefault;

async function loadFinanceJobsModuleDefault(): Promise<FinanceJobsModule> {
  const isTsxRuntime = import.meta.url.endsWith(".ts");
  if (isTsxRuntime) {
    const sourceUrl = new URL(
      "../../api/src/jobs/finance-jobs.ts",
      import.meta.url,
    );
    return (await import(sourceUrl.href)) as FinanceJobsModule;
  }

  const moduleId: string = "api/jobs/finance-jobs";
  return (await import(moduleId)) as FinanceJobsModule;
}

async function getFinanceJobsModule(): Promise<FinanceJobsModule> {
  if (!modulePromise) {
    modulePromise = financeJobsModuleLoader();
  }
  return modulePromise;
}

export function setFinanceJobsModuleLoaderForTests(
  loader: FinanceJobsModuleLoader,
): void {
  modulePromise = null;
  financeJobsModuleLoader = loader;
}

export function resetFinanceJobsModuleLoaderForTests(): void {
  modulePromise = null;
  financeJobsModuleLoader = loadFinanceJobsModuleDefault;
}

export async function loadFinanceJobsModuleForSmoke(): Promise<FinanceJobsModule> {
  return getFinanceJobsModule();
}

export function runStandaloneFinancialReconciliationJob(): Promise<unknown> {
  // A scheduler timeout stops waiting, not the underlying evidence reads.
  // Retain single-flight ownership until the actual batch settles.
  standaloneJobPromise ??= getFinanceJobsModule()
    .then((jobs) => jobs.runStandaloneFinancialReconciliationJob())
    .finally(() => {
      standaloneJobPromise = null;
    });
  return standaloneJobPromise;
}

export function runVerifiedBuyRepairJob(): Promise<unknown> {
  // Do not release single-flight on scheduler timeout; observation may still run.
  verifiedBuyJobPromise ??= getFinanceJobsModule()
    .then((jobs) => jobs.runVerifiedBuyRepairJob())
    .finally(() => {
      verifiedBuyJobPromise = null;
    });
  return verifiedBuyJobPromise;
}

export function runLimitlessPositionProjectionJob(): Promise<{
  claimed: number;
}> {
  limitlessPositionJobPromise ??= getFinanceJobsModule()
    .then((jobs) => jobs.runLimitlessPositionProjectionJob())
    .finally(() => {
      limitlessPositionJobPromise = null;
    });
  return limitlessPositionJobPromise;
}

export async function runFeesCollectJob(
  overrides?: Partial<CollectFeesOptions>,
): Promise<CollectFeesRunResult> {
  const jobs = await getFinanceJobsModule();
  return jobs.runFeesCollectJob(overrides);
}

export async function runFeesReconcileJob(
  overrides?: Partial<ReconcileFeesOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runFeesReconcileJob(overrides);
}

export async function runKalshiExecutionReconcileJob(
  overrides?: Partial<ReconcileKalshiExecutionsOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runKalshiExecutionReconcileJob(overrides);
}

export async function runTelegramTradeIntentReconcileJob(
  overrides?: Partial<ReconcileTelegramTradeIntentsOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runTelegramTradeIntentReconcileJob(overrides);
}

export async function runPositionResolutionNotificationJob(): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runPositionResolutionNotificationJob();
}

export async function runPrivyDeletionReconcileJob(
  overrides?: Partial<PrivyDeletionReconcileOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runPrivyDeletionReconcileJob(overrides);
}

export async function runRewardsPayoutJob(
  overrides?: Partial<RewardsPayoutOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runRewardsPayoutJob(overrides);
}

export async function runTreasurySweepJob(
  overrides?: Partial<RewardsTreasurySweepOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runTreasurySweepJob(overrides);
}

export async function runApiCacheWarmJob(
  overrides?: Partial<ApiCacheWarmJobOptions>,
): Promise<unknown> {
  const jobs = await getFinanceJobsModule();
  return jobs.runApiCacheWarmJob(overrides);
}
