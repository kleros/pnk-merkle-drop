import { BigNumber } from "ethers";

/**
 * Resolves the period a run generates and everything derived from it: its first instant, the first instant
 * after it, the previous period's first instant, the KIP-66 staking target and the week each chain's drop is
 * seeded as.
 *
 * Left to itself the period is the calendar month before the run, decided the moment the run starts — so a
 * run that crosses midnight UTC on the 1st generates a different period than the one it was started for,
 * silently. Callers that cannot tolerate that (a scheduled run, a re-run days later) pin it instead. Both
 * paths resolve to the period's month and derive everything from that, so they cannot drift apart.
 *
 * @param {string} [period] The period to generate, as `YYYY-MM`. Defaults to the month before `now`.
 * @param {Date} [now] When the run happens.
 */
export function periodDates(period, now = new Date()) {
  let periodYear;
  let periodMonth; // 0-indexed, as Date.UTC takes it

  if (period === undefined) {
    periodYear = now.getUTCFullYear();
    periodMonth = now.getUTCMonth() - 1; // the month before this one
  } else {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
    if (!match) {
      throw new Error(`--period must look like YYYY-MM, got "${period}"`);
    }
    periodYear = Number(match[1]);
    periodMonth = Number(match[2]) - 1;
  }

  // Date.UTC normalises out-of-range months, so a month of -1 rolls back into the previous year
  const startDate = new Date(Date.UTC(periodYear, periodMonth, 1));
  const endDate = new Date(Date.UTC(periodYear, periodMonth + 1, 1));
  const previousDate = new Date(Date.UTC(periodYear, periodMonth - 1, 1));

  const periodName = startDate.toISOString().slice(0, 7);
  if (endDate.getTime() > now.getTime()) {
    const opensOn = endDate.toISOString().slice(0, 10);
    throw new Error(`${periodName} has not finished yet — it cannot be snapshotted until ${opensOn}`);
  }

  // How many periods have elapsed since September 2025, which both schedules below are anchored on.
  // Counted off the period itself rather than the run's month, so pinning the period shifts the
  // reward target and the seeding week numbers with it.
  const baseYear = 2025;
  const baseMonth = 8; // September is 8 in Date.UTC
  const monthDiff = (startDate.getUTCFullYear() - baseYear) * 12 + startDate.getUTCMonth() - baseMonth;
  if (monthDiff < 0) {
    throw new Error(`${periodName} is before September 2025, which the reward schedule is anchored on`);
  }

  // target starts at 33 % for September 2025 and increases by 0.2 % each period, max 50 %
  const targetPercentage = Math.min(33 + 0.2 * monthDiff, 50); // % as float
  const target = BigNumber.from(Math.floor(targetPercentage * 1e7)); // scale to 1 e-7 units
  // mainnetPeriod starts at 55 for September 2025 and also increases by 1 each period
  // gnosisPeriod starts at 50 for September 2025 and increases by 1 each period
  // only used for _week argument in merkledrop.seedAllocations()
  const periods = { 1: 55 + monthDiff, 100: 50 + monthDiff };

  return { startDate, endDate, previousDate, target, periods };
}
