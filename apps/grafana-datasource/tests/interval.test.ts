import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { bucketSeconds } from "../src/interval";

const maxSeconds = 31 * 86_400;
const units = [["", 1], ["s", 1], ["m", 60], ["h", 3600], ["d", 86400], ["w", 604800]] as const;

test("duration widths agree with integer seconds through the 31-day cap", () =>
  hegel.test(tc => {
    const [suffix, width] = tc.draw(gs.sampledFrom(units));
    const unitsCount = tc.draw(gs.integers({ minValue: 1, maxValue: Math.floor(maxSeconds / width) }));
    expect(bucketSeconds(` \t${unitsCount}${suffix} `)).toBe(unitsCount * width);
    expect(bucketSeconds(unitsCount * width)).toBe(unitsCount * width);
  }));

test("decimal durations agree with exact scaled seconds across unit and precision variants", () =>
  hegel.test(tc => {
    const [suffix, width] = tc.draw(gs.sampledFrom(units));
    const precision = tc.draw(gs.integers({ minValue: 1, maxValue: 8 }));
    const scale = 10 ** precision;
    const whole = tc.draw(gs.integers({ minValue: 0, maxValue: Math.floor(maxSeconds / width) }));
    const places = tc.draw(gs.integers({ minValue: 0, maxValue: scale - 1 }));
    const trailingZeros = "0".repeat(tc.draw(gs.integers({ minValue: 0, maxValue: 12 })));
    const text = `${whole}.${String(places).padStart(precision, "0")}${trailingZeros}${suffix}`;
    // The cap and precision keep the scaled oracle below Number.MAX_SAFE_INTEGER.
    const scaled = (whole * scale + places) * width;
    const expected = scaled / scale;
    if (scaled % scale === 0 && expected > 0 && expected <= maxSeconds) {
      expect(bucketSeconds(text)).toBe(expected);
    } else {
      expect(() => bucketSeconds(text)).toThrow("Granularity");
    }
  }));

test("rejects out-of-range, malformed and fractional-second granularity", () =>
  hegel.test(tc => {
    const whole = tc.draw(gs.integers({ minValue: 0, maxValue: maxSeconds }));
    const excessive = tc.draw(gs.integers({ minValue: maxSeconds + 1, maxValue: Number.MAX_SAFE_INTEGER }));
    const invalid = tc.draw(gs.sampledFrom([0, -whole - 1, whole + 0.5, `${whole}.5s`, `${whole}.000000000000000000001s`, `${whole}ms`, `${whole}m1s`, `${whole}\0s`, "", excessive, `${excessive}s`, NaN, Infinity]));
    expect(() => bucketSeconds(invalid)).toThrow("Granularity");
  }));
