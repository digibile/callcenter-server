import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeIranPhone, normalizePhone, sameNumber } from "../src/phone.ts";

test("mobile formats", () => {
  for (const s of ["09301752648", "+989301752648", "00989301752648", "9301752648", "۰۹۳۰۱۷۵۲۶۴۸", "0930 175 2648"]) {
    assert.equal(normalizeIranPhone(s), "989301752648", s);
  }
});
test("landline formats", () => {
  for (const s of ["02173076996", "2173076996", "982173076996", "+98 21 7307 6996"]) {
    assert.equal(normalizeIranPhone(s), "982173076996", s);
  }
});
test("short code kept, junk rejected", () => {
  assert.equal(normalizeIranPhone("14000"), "14000");
  assert.equal(normalizeIranPhone("abc"), null);
  assert.equal(normalizeIranPhone(""), null);
});
test("sameNumber across API formats", () => {
  assert.ok(sameNumber("982173076996", "2173076996"));
  assert.ok(!sameNumber("982173076996", "989301752648"));
});

test("international numbers are kept, not rejected", () => {
  assert.equal(normalizePhone("+44 20 7946 0958"), "442079460958");
  assert.equal(normalizePhone("0044 20 7946 0958"), "442079460958");
  assert.equal(normalizePhone("+90 532 123 45 67"), "905321234567");
  assert.equal(normalizePhone("+1 (415) 555-0132"), "14155550132");
  assert.equal(normalizePhone("442079460958"), "442079460958");
});
test("normalizePhone still handles Iranian and short codes", () => {
  assert.equal(normalizePhone("09301752648"), "989301752648");
  assert.equal(normalizePhone("+98 930 175 2648"), "989301752648");
  assert.equal(normalizePhone("14000"), "14000");
  assert.equal(normalizePhone("abc"), null);
  assert.equal(normalizePhone("+12"), null);
});
