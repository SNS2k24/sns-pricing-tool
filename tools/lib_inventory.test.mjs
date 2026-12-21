import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPart } from './lib_inventory.mjs';

const ser = (sns_pn, description = '') => classifyPart({ sns_pn, description }).serialised;

test('cables, batteries, conduit, misc are bulk', () => {
  assert.equal(ser('CAT6-1m', 'CAT6 cable per metre'), false);
  assert.equal(ser('CR123A', 'CR123A Battery Replacement'), false);
  assert.equal(ser('16x10TRUNKING', 'DETA 16 x 10mm Trunking - 4m'), false);
  assert.equal(ser('SNSLABOUR', 'SNS Labour for MISC work'), false);
});

test('products that merely mention a battery or cable stay serialised', () => {
  assert.equal(ser('DHI-ARD1233-W2', 'DAHUA AIRSHIELD SERIES WIRELESS PIR WHITE PET UP TO 18KG 12M 1xCR123A BATTERY'), true);
  assert.equal(ser('EB300', 'EcoFlow EB300 River 3 Battery Pack'), true);
  assert.equal(ser('EUFY-C31', 'Eufy C31 Video Doorbell (Battery/240V)'), true);
  assert.equal(ser('DAHUA 16ch NVR WIZSENSE', 'WIZSENSE 16CH BLK AI NVR'), true);
});
