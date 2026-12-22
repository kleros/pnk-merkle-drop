import assert from "assert/strict";
import { describe, it } from "node:test";
import { scheduledTarget } from "../src/invariants.js";
import { periodDates } from "../src/period.js";

const day = (date) => date.toISOString().slice(0, 10);

describe("period", () => {
  it("defaults to the month before the run, in UTC", () => {
    const startOf = (now) => day(periodDates(undefined, new Date(now)).startDate);
    assert.equal(startOf("2026-12-04T15:00:00Z"), "2026-11-01");
    // a month counts as over from the first instant of the next one
    assert.equal(startOf("2026-12-01T00:00:00Z"), "2026-11-01");
    assert.equal(startOf("2026-11-30T23:59:59.999Z"), "2026-10-01");
    assert.equal(startOf("2027-01-15T00:00:00Z"), "2026-12-01");
  });

  it("pins the period it is given, whenever the run happens", () => {
    // the November 2026 drop, seeded as week 69 on Ethereum and 64 on Gnosis
    const november = periodDates("2026-11", new Date("2027-03-02T00:00:00Z"));
    assert.deepEqual([november.startDate, november.endDate, november.previousDate].map(day), [
      "2026-11-01",
      "2026-12-01",
      "2026-10-01",
    ]);
    assert.deepEqual(november.periods, { 1: 69, 100: 64 });
    assert.equal(november.target.toString(), scheduledTarget("2026-11").toString());
    // September 2026, seeded as weeks 67 and 62, and the first period of the schedules
    assert.deepEqual(periodDates("2026-09").periods, { 1: 67, 100: 62 });
    const first = periodDates("2025-09");
    assert.deepEqual(first.periods, { 1: 55, 100: 50 });
    assert.equal(first.target.toNumber(), 330000000);
    // a January compounds on the December before
    const january = periodDates("2026-01", new Date("2026-02-01T00:00:00Z"));
    assert.deepEqual([january.previousDate, january.endDate].map(day), ["2025-12-01", "2026-02-01"]);
  });

  it("refuses a period that hasn't ended, that comes before the schedules, or that isn't YYYY-MM", () => {
    const now = new Date("2026-12-04T00:00:00Z");
    assert.throws(
      () => periodDates("2026-12", now),
      /^Error: 2026-12 has not finished yet — it cannot be snapshotted until 2027-01-01$/
    );
    assert.throws(() => periodDates("2027-05", now), /has not finished yet/);
    assert.throws(() => periodDates("2025-08", now), /2025-08 is before September 2025/);
    for (const period of ["2026-13", "2026-00", "2026-1", "26-11", "2026-11-01", " 2026-11", ""]) {
      assert.throws(() => periodDates(period, now), /--period must look like YYYY-MM/, JSON.stringify(period));
    }
  });
});
