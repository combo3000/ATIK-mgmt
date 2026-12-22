// /api/widget-sheet — writes sales totals to the private Google Sheet that the iPhone widget reads.
// Called by .github/workflows/reminders.yml. Safe to call any time: it answers without any numbers,
// and writes at most once in 25 minutes. The sheet holds totals only: no buyers, no documents.
import { sendJson, httpError } from "./_lib/http.js";
import { getDoc, listDocs, accessToken } from "./_lib/firestore.js";
import { createAppRuntime } from "./_lib/app-runtime.js";

export const config = { maxDuration: 60 };

const SHEET_ID = process.env.WIDGET_SHEET_ID || "1i5zXB4Sdxad8JvEcYIxE2kEOpP3qdC7YQvuUadBDwLg";
const MIN_GAP_MS = 25 * 60 * 1000;

export function sheetRows(d, updated) {
  return [
    ["key", "value", "Що це"],
    ["updated", updated, "Коли застосунок записав ці цифри (UTC)"],
    ["period", d.period, "Період цілі: month, quarter або year"],
    ["from", d.from, "Початок періоду"],
    ["to", d.to, "Початок наступного періоду"],
    ["goal", d.goal, "Ціль продажів, ₴"],
    ["sales", d.sales, "Продажі періоду за накладними, ₴"],
    ["prev_sales", d.prevSales, "Продажі всього попереднього періоду, ₴"],
    ["prev_same_day", d.prevSameDay, "Продажі попереднього періоду на цю ж дату, ₴"],
    ["same_day", d.sameDay, "Дата, з якою порівнюємо"],
    ["new_orders", d.newOrders, "Нові непідтверджені замовлення, шт"],
    ...d.byMonth.map((m) => ["sales_" + m.month, m.sales, "Продажі за місяць, ₴"]),
  ];
}

async function sheets(path, init = {}) {
  const { token } = await accessToken("https://www.googleapis.com/auth/spreadsheets");
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("sheets", r.status, j.error && j.error.message);
    const off = r.status === 403 && /has not been used|disabled/i.test((j.error && j.error.message) || "");
    throw httpError(502, off ? "Увімкніть Google Sheets API у проєкті atik-16335" : r.status === 403 || r.status === 404 ? "Дайте сервісному акаунту Firebase доступ «Редактор» до таблиці ATIK Widget" : "Google Sheets: " + r.status);
  }
  return j;
}

export async function updateWidgetSheet(deps = {}) {
  const call = deps.sheets || sheets, now = deps.now || Date.now();
  const old = await call("Widget!B2");
  const last = Date.parse(old && old.values && old.values[0] && old.values[0][0]);
  if (now - last < MIN_GAP_MS) return false;
  const [shared, orders] = await Promise.all([(deps.getDoc || getDoc)("shared/main"), (deps.listDocs || listDocs)("orders")]);
  if (!shared || !shared.state) throw httpError(502, "Немає даних додатка в базі");
  const values = sheetRows(createAppRuntime(shared.state, { orders }).widgetData(), new Date(now).toISOString());
  await call(`Widget!A1:C${values.length}?valueInputOption=RAW`, { method: "PUT", body: JSON.stringify({ values }) });
  return true;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    await updateWidgetSheet();
    return sendJson(res, 200, { ok: true });
  } catch (e) {
    console.error("widget sheet failed", e);
    return sendJson(res, e.status || 500, { error: e.status ? e.message : "Внутрішня помилка" });
  }
}
