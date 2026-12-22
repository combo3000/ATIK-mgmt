// Totals for the iPhone widget: same numbers as the goal card, written to the sheet, no names, throttled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppRuntime } from "../api/_lib/app-runtime.js";
import { updateWidgetSheet } from "../api/widget-sheet.js";

const iso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const now = new Date(), y = now.getFullYear(), m = now.getMonth();
const inv = (id, date, total, docType = "invoice") => ({ id, invoiceNum: id, invoiceDate: date, docType, total, items: [], buyerId: "b1", status: "created" });
const state = {
  buyers: [{ id: "b1", name: "ФОП Таємна", isRetail: true }],
  settings: { salesGoal: { amount: 100000, period: "month" } },
  journal: [
    inv("1", iso(new Date(y, m, 1)), 40000), inv("2", iso(now), 2500.4), inv("3", iso(now), 9999, "bill"),
    inv("4", iso(new Date(y, m - 1, 1)), 30000), inv("5", iso(new Date(y, m, 0)), 5000), inv("6", iso(new Date(y, m - 2, 10)), 7000),
  ],
};
const orders = [{ status: "new" }, { status: "confirmed" }, { status: "new" }];

test("widget totals match the app's goal card", () => {
  const rt = createAppRuntime(state, { orders });
  const d = rt.widgetData(), g = rt.weeklyData().goal;
  assert.equal(d.sales, 42500);
  assert.equal(d.sales, g.done);
  assert.equal(d.goal, 100000);
  assert.equal(d.prevSales, 35000);
  const prevLast = new Date(y, m, 0).getDate();
  assert.equal(d.prevSameDay, now.getDate() >= prevLast ? 35000 : 30000);
  assert.equal(d.newOrders, 2);
  assert.deepEqual(d.byMonth.map((x) => x.sales), [0, 0, 0, 7000, 35000, 42500]);
});

test("a yearly or quarterly goal compares with the previous period", () => {
  for (const period of ["quarter", "year"]) {
    const d = createAppRuntime({ ...state, settings: { salesGoal: { amount: 1, period } } }).widgetData();
    assert.equal(d.period, period);
    assert.ok(d.sameDay < d.from, "the compared day is before this period");
    assert.ok(d.prevSameDay <= d.prevSales);
  }
});

test("the sheet gets totals only, at most once in 25 minutes", async () => {
  const puts = [];
  let last = null;
  const deps = {
    getDoc: async () => ({ state }), listDocs: async () => orders,
    sheets: async (path, init) => { if (init) { puts.push({ path, body: init.body }); last = JSON.parse(init.body).values[1][1]; return {}; } return last ? { values: [[last]] } : {}; },
  };
  const t = Date.now();
  assert.equal(await updateWidgetSheet({ ...deps, now: t }), true);
  assert.equal(await updateWidgetSheet({ ...deps, now: t + 10 * 60000 }), false);
  assert.equal(await updateWidgetSheet({ ...deps, now: t + 30 * 60000 }), true);
  assert.equal(puts.length, 2);
  assert.equal(puts[0].path, "Widget!A1:C17?valueInputOption=RAW");
  assert.ok(!puts[0].body.includes("Таємна"));
});
