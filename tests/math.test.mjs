import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(resolve(root, 'index.html'), 'utf8');

// Extract the pure market/haul/moisture/bid model block directly from index.html
const startMarker = '// --- MARKET PRICES ---';
const endMarker = '// --- SVG ICONS ---';
const startIdx = html.indexOf(startMarker);
const endIdx = html.indexOf(endMarker);
assert(startIdx !== -1 && endIdx > startIdx, 'Could not locate pure math section in index.html');

const mathSource = html.slice(startIdx, endIdx);
const sandbox = {
  T: { green: '#22C55E', yellow: '#EAB308', red: '#D94840' },
  Math,
  exports: {},
};
vm.runInNewContext(
  `${mathSource}\nexports = { SPECIES, HAUL, DIESEL_BASE, DIESEL_PER_GAL, MOISTURE_TONS, Z65, Z90, speciesById, priceMid, haulPerMbf, refMiles, classify, zoneOf, haversineMi, moistureGap, phi, evaluate };`,
  sandbox,
);
const model = sandbox.exports;

const sampleMill = {
  lat: 46.8721,
  lon: -113.994,
  cost: { logging: 140, haul: 160 },
  moisture: { flat: 50, assumed: 45 },
  mc: { p10: 42, p90: 54 },
};
const normalSeason = { id: 'normal', mult: 1.0, radiusScale: 1.0 };

describe('KYTHEREX procurement math', () => {
  it('matches BBER haul curve endpoints and round-trips refMiles', () => {
    assert.ok(Math.abs(model.haulPerMbf(30) - 12.51 * 8) < 1e-9);
    assert.ok(Math.abs(model.haulPerMbf(250) - 58.4 * 8) < 1e-9);
    assert.ok(model.haulPerMbf(120) > model.haulPerMbf(60));
    const ref = model.refMiles(sampleMill);
    assert.ok(Math.abs(model.haulPerMbf(ref) - sampleMill.cost.haul) < 1e-9);
  });

  it('classifies profit rings accurately with seasonal scaling', () => {
    assert.equal(model.classify(50, 1.0), 'profitable');
    assert.equal(model.classify(50.1, 1.0), 'marginal');
    assert.equal(model.classify(100, 1.0), 'marginal');
    assert.equal(model.classify(125, 1.0), 'unprofitable');
    assert.equal(model.classify(126, 1.0), null);
    assert.equal(model.classify(45, 0.8), 'marginal');
    assert.equal(model.zoneOf(20, 1.0), 'PROFITABLE');
    assert.equal(model.zoneOf(80, 1.0), 'MARGINAL');
    assert.equal(model.zoneOf(140, 1.0), 'UNECONOMIC');
  });

  it('computes symmetric haversine distances', () => {
    assert.equal(model.haversineMi(46.87, -114.0, 46.87, -114.0), 0);
    const d1 = model.haversineMi(46.8721, -113.994, 48.192, -114.3168);
    const d2 = model.haversineMi(48.192, -114.3168, 46.8721, -113.994);
    assert.ok(Math.abs(d1 - d2) < 1e-9);
    assert.ok(d1 > 85 && d1 < 100, `Expected Missoula-Kalispell ~92 mi, got ${d1}`);
  });

  it('computes moisture gap sign and magnitude accurately', () => {
    const exact = model.moistureGap(sampleMill, 45);
    assert.equal(exact.over, 0);
    assert.equal(exact.annual, 0);

    const wet = model.moistureGap(sampleMill, 55);
    const expectedAdj = 50 * (1 - 0.55) / (1 - 0.45);
    assert.ok(Math.abs(wet.adj - expectedAdj) < 1e-9);
    assert.ok(wet.over > 0);
    assert.ok(Math.abs(wet.annual - wet.over * 100000) < 1e-6);

    const dry = model.moistureGap(sampleMill, 35);
    assert.ok(dry.over < 0);
  });

  it('approximates standard normal CDF accurately', () => {
    assert.ok(Math.abs(model.phi(0) - 0.5) < 1e-6);
    assert.ok(Math.abs(model.phi(1.2815515655) - 0.9) < 1e-5);
    assert.ok(Math.abs(model.phi(-1.5) + model.phi(1.5) - 1) < 1e-6);
  });

  it('evaluates bid confidence and ceiling consistently', () => {
    const df = model.speciesById('df');
    const sliders = { stumpage: 120, diesel: 3.1, marginPct: 12 };
    const res = model.evaluate(sampleMill, null, normalSeason, df, sliders);
    assert.ok(Math.abs(res.mid - (df.low + df.high) / 2) < 1e-9);
    assert.ok(Math.abs(res.delivered - (120 + 140 + 160)) < 1e-9);
    assert.ok(res.conf >= 0 && res.conf <= 1);
    assert.ok(res.p90 > res.delivered && res.delivered > res.p10);

    // At stumpage == ceiling, bid confidence sits right at the 65% boundary;
    // slightly below ceiling must strictly recommend BID.
    const atCeiling = model.evaluate(sampleMill, null, normalSeason, df, {
      stumpage: res.ceiling,
      diesel: 3.1,
      marginPct: 12,
    });
    assert.ok(Math.abs(atCeiling.conf - 0.65) < 1e-4, `Expected ~0.65 at ceiling, got ${atCeiling.conf}`);

    const underCeiling = model.evaluate(sampleMill, null, normalSeason, df, {
      stumpage: res.ceiling - 1,
      diesel: 3.1,
      marginPct: 12,
    });
    assert.equal(underCeiling.rec, 'BID');

    const overpriced = model.evaluate(sampleMill, null, normalSeason, df, {
      stumpage: res.ceiling + 250,
      diesel: 3.1,
      marginPct: 12,
    });
    assert.equal(overpriced.rec, 'PASS');
  });
});
