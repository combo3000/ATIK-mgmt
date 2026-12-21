// Runs the app's own code (index.html) on the server over a copy of the shared data, so the
// Telegram bot and the Monday report use exactly the same calculations and assistant tools
// as the in-app assistant. Read-only: nothing here is written back anywhere.
import fs from "node:fs";
import vm from "node:vm";

process.env.TZ = process.env.APP_TZ || "Europe/Kyiv"; // "today" and month boundaries as in Ukraine

export const APP_URL = (process.env.APP_URL || "https://combo3000.github.io/ATIK-mgmt/").replace(/\/?$/, "/");

let scripts = null;
function appScripts() {
  if (scripts) return scripts;
  const html = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m, i) => new vm.Script(m[1], { filename: "index.html#" + i }));
  return scripts;
}

// Anything the page touches in the DOM is a harmless no-op.
function stub() {
  const f = function () {};
  return new Proxy(f, {
    get(t, k) {
      if (k === Symbol.toPrimitive) return () => "";
      if (k === "then") return undefined;
      if (k === "length") return 0;
      return stub();
    },
    set() { return true; },
    apply() { return stub(); },
    construct() { return stub(); },
  });
}

export function createAppRuntime(state, { orders = [] } = {}) {
  const store = {};
  const url = new URL(APP_URL);
  const ctx = {
    console: { log() {}, info() {}, warn() {}, error: (...a) => console.error("[app]", ...a) },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    Blob, TextEncoder, URL, URLSearchParams, Intl,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    document: stub(),
    navigator: { userAgent: "atik-server", clipboard: undefined },
    location: { href: url.href, origin: url.origin, protocol: url.protocol, host: url.host, hostname: url.hostname, pathname: url.pathname, search: "", hash: "" },
    history: { replaceState() {}, pushState() {} },
    fetch: () => Promise.reject(new Error("offline")),
    addEventListener() {}, removeEventListener() {},
    alert() {}, confirm: () => false, prompt: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: () => 0,
  };
  ctx.window = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  for (const s of appScripts()) s.runInContext(ctx);
  ctx.__state = JSON.parse(JSON.stringify(state || {}));
  ctx.__orders = JSON.parse(JSON.stringify(orders || []));
  vm.runInContext("applyAppState(__state); ordersData=__orders;", ctx);

  return {
    // Same tools as the in-app assistant. Proposals come back with `link` (what the app should open).
    runTool(name, input) {
      ctx.__name = name; ctx.__input = JSON.parse(JSON.stringify(input || {}));
      const out = vm.runInContext("(function(){ var r; try{ r=asstRunTool(__name,__input); }catch(e){ r={error:String(e&&e.message||e)}; } return JSON.stringify(r&&r.action?{action:{label:r.action.label,link:r.action.link||null,pay:r.action.pay||null,expenses:r.action.expenses||null,text:r.action.text||null,skipped:r.action.skipped||null,buyer:r.action.buyer||null,warnings:r.action.warnings||null}}:r); })()", ctx);
      return JSON.parse(out || "null");
    },
    weeklyData() { return JSON.parse(vm.runInContext("JSON.stringify(buildWeeklyData())", ctx)); },
    // Totals for the iPhone widget: the same goal and sales numbers as the goal card in the app.
    widgetData() { return JSON.parse(vm.runInContext("(" + widgetData.toString() + ")()", ctx)); },
    today() { return vm.runInContext("todayISO()", ctx); },
    expenseCats() { return JSON.parse(vm.runInContext("JSON.stringify(EXPENSE_CATS)", ctx)); },
    reportReminders(month) { ctx.__month = month || null; return JSON.parse(vm.runInContext("JSON.stringify(reportReminderData(__month))", ctx)); },
  };
}

// Runs inside the app's context (journal, ordersData and the goal functions come from index.html).
/* global journal, ordersData, salesGoalProgress, goalPeriodRange, todayISO */
function widgetData() {
  const pr = salesGoalProgress(), today = todayISO();
  const day = (iso) => new Date(iso + "T12:00:00");
  const iso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  // Sales = totals of накладні by document date, [from, to)
  const sales = (from, to) => Math.round(journal.reduce((s, j) => s + (j.docType === "invoice" && j.invoiceDate >= from && j.invoiceDate < to ? j.total || 0 : 0), 0));
  const before = day(pr.range.from); before.setDate(0);
  const prev = goalPeriodRange(pr.goal.period, before);
  // The same day of the previous period (31 March → end of February)
  const months = { month: 1, quarter: 3, year: 12 }[pr.goal.period] || 1;
  const t = day(today), last = new Date(t.getFullYear(), t.getMonth() - months + 1, 0, 12);
  const same = new Date(last.getFullYear(), last.getMonth(), Math.min(t.getDate(), last.getDate()), 12);
  const next = new Date(same); next.setDate(next.getDate() + 1);
  const byMonth = [];
  for (let i = 5; i >= 0; i--) {
    const a = new Date(t.getFullYear(), t.getMonth() - i, 1, 12), b = new Date(t.getFullYear(), t.getMonth() - i + 1, 1, 12);
    byMonth.push({ month: iso(a).slice(0, 7), sales: sales(iso(a), iso(b)) });
  }
  return JSON.stringify({
    period: pr.goal.period, from: pr.range.from, to: pr.range.to, goal: Math.round(pr.goal.amount || 0), sales: pr.done,
    prevSales: sales(prev.from, prev.to), prevSameDay: sales(prev.from, iso(next)), sameDay: iso(same),
    newOrders: ordersData.filter((o) => o.status === "new").length, byMonth,
  });
}

// Link that opens the app with a proposal ready (the app reads ?do=… on start; nothing is saved by it).
export function appLink(link) {
  if (!link) return APP_URL;
  if (link.url) return link.url;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(link)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  return APP_URL + "?" + q.toString();
}
