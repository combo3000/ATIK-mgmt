// Expenses: draft from the assistant, confirmation by button in Telegram, exact write, app totals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeValue, decodeFields } from "../api/_lib/firestore.js";
import { createAppRuntime } from "../api/_lib/app-runtime.js";
import { appendExpenses, resolveExpenseDraft, newExpenseRecords } from "../api/_lib/expenses.js";
import { runAssistant, processCallback, processUpdate, mediaOf } from "../api/telegram.js";
import { ACTION_TOOLS } from "../api/_lib/assistant-tools.js";

const plain = (x) => JSON.parse(JSON.stringify(x));
function fakeClient(steps) {
  const calls = [];
  return { calls, beta: { messages: { create: async (req) => { calls.push(plain(req)); const s = steps[Math.min(calls.length - 1, steps.length - 1)]; return { stop_reason: s.stop, content: s.content, usage: {}, model: "m" }; } } } };
}
const list = [
  { date: "2026-11-30", amount: 1900, category: "services", note: "шопіфай" },
  { date: "2026-11-30", amount: "2 000", category: "materials", note: "наліпки на тубуси" },
  { date: "bad", amount: 550, category: "nope", note: "участь на фесті Рівне" },
  { date: "2026-11-30", amount: 0, category: "ads", note: "нуль" },
];

test("tool categories match the app's categories", () => {
  const rt = createAppRuntime({});
  const app = rt.expenseCats().map((c) => c.id);
  const tool = ACTION_TOOLS.find((t) => t.name === "propose_expenses").input_schema.properties.items.items.properties.category.enum;
  assert.deepEqual(tool, app);
});

test("app normalizes a draft and shows it as text; OPEX counts expenses except materials", () => {
  const rt = createAppRuntime({ expenses: [
    { id: "e1", date: "2026-11-02", amount: 400, category: "ads", note: "фб" },
    { id: "e2", date: "2026-11-03", amount: 5000, category: "materials", note: "наліпки" },
    { id: "e3", date: "2026-11-04", amount: 3300, category: "packaging", note: "коробки для софіко" },
  ], opexStore: { "2026-11": { ads: 100, rent: 0, salary: 0, delivery: 0, other: 0 } } });
  const out = rt.runTool("propose_expenses", { items: list });
  const items = out.action.expenses;
  assert.equal(items.length, 3, "zero amount skipped");
  assert.equal(items[1].amount, 2000);
  assert.equal(items[2].category, "other");
  assert.match(items[2].date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(out.action.skipped.length === 1);
  assert.match(out.action.text, /Разом: 4 450 ₴/);
  assert.match(out.action.text, /наліпки\/тубуси\/палички/);
  const g = rt.runTool("get_expenses", { from: "2026-11", to: "2026-11" });
  assert.equal(g.total, 8700);
  assert.equal(g.opexTotal, 3700, "packaging counts in OPEX, materials don't");
  assert.equal(g.manualOpexMonths[0].sum, 100);
  assert.ok(rt.runTool("propose_expenses", { items: [{ amount: 0 }] }).error);
});

test("bot shows the list with Save/Cancel buttons; a correction replaces the draft", async () => {
  const rt = createAppRuntime({});
  const drafts = [];
  const client = fakeClient([
    { stop: "tool_use", content: [{ type: "text", text: "Наліпки краще ще внести приходом на склад." }, { type: "tool_use", id: "t1", name: "propose_expenses", input: { items: list.slice(0, 2) } }] },
  ]);
  const r = await runAssistant({ history: [], text: "витрати", runtime: rt, client, today: "2026-11-29", chatId: 7,
    deps: { saveExpenseDraft: async ({ chatId, items }) => { drafts.push({ chatId, items }); return "D1"; } } });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].items.length, 2);
  assert.deepEqual(r.actions.map((a) => a.callback), ["exp:D1", "expx:D1"]);
  assert.match(r.answer, /^Наліпки краще/);
  assert.match(r.answer, /1\) 1 900 ₴ · Сервіси й підписки · шопіфай/);
  const tr = client.calls.length; // proposal ends the loop
  assert.equal(tr, 1);
});

test("appendExpenses adds lines once, keeps everything else byte for byte", async () => {
  const stateFields = encodeValue({ journal: [{ id: "d1", total: 5 }], expenses: [{ id: "x", amount: 1 }] }).mapValue.fields;
  const raw = { updateTime: "T1", fields: { state: { mapValue: { fields: stateFields } }, revision: { stringValue: "rev_old" } } };
  const writes = [];
  const deps = { getRaw: async () => raw, commit: async (w) => { writes.push(w[0]); } };
  const items = [{ date: "2026-11-30", amount: 1900, category: "services", note: "шопіфай" }];
  assert.equal((await appendExpenses("D1", items, { who: "Тарас", deps })).added, 1);
  const w = writes[0];
  assert.equal(w.currentDocument.updateTime, "T1");
  const st = decodeFields(w.update.fields.state.mapValue.fields);
  assert.equal(st.expenses.length, 2);
  assert.equal(st.expenses[1].id, "tg_D1_0");
  assert.equal(st.expenses[1].source, "telegram");
  assert.deepEqual(w.update.fields.state.mapValue.fields.journal, stateFields.journal);
  // Already there (double press) → nothing written
  assert.equal(newExpenseRecords("D1", items, new Set(["tg_D1_0"])).length, 0);
  // No expenses list yet → created
  const raw2 = { updateTime: "T2", fields: { state: { mapValue: { fields: encodeValue({ journal: [] }).mapValue.fields } } } };
  await appendExpenses("D2", items, { deps: { getRaw: async () => raw2, commit: async (w2) => writes.push(w2[0]) } });
  assert.equal(decodeFields(writes[1].update.fields.state.mapValue.fields).expenses.length, 1);
});

test("Save button writes once; Cancel and other chats don't", async () => {
  const docs = { "tg_expense_drafts/D1": { chatId: "7", items: [{ date: "2026-11-30", amount: 400, category: "ads", note: "фб" }], status: "draft", createdAt: Date.now() } };
  let appended = 0;
  const deps = { getDoc: async (p) => docs[p] || null, setDoc: async (p, v) => { docs[p] = v; }, appendExpenses: async () => { appended++; return { added: 1 }; } };
  assert.equal((await resolveExpenseDraft("D1", "save", { chatId: 8, deps })).reason, "not_found");
  const ok = await resolveExpenseDraft("D1", "save", { chatId: 7, who: "Тарас", deps });
  assert.equal(ok.total, 400);
  assert.equal((await resolveExpenseDraft("D1", "save", { chatId: 7, deps })).reason, "saved");
  assert.equal(appended, 1);

  process.env.TELEGRAM_ALLOWED_IDS = "7";
  const calls = [], sent = [];
  await processCallback({ id: "q", data: "expx:D9", from: { id: 7, first_name: "Тарас" }, message: { message_id: 3, chat: { id: 7 } } }, {
    tg: async (m, b) => calls.push([m, b]), sendText: async (c, t) => sent.push(t),
    resolveExpenseDraft: async (id, action) => (assert.equal(action, "cancel"), { ok: true, cancelled: true }),
  });
  assert.deepEqual(calls.map((c) => c[0]), ["editMessageReplyMarkup", "answerCallbackQuery"]);
  assert.match(sent[0], /не збережено/);
  await processCallback({ id: "q", data: "exp:D9", from: { id: 99 } }, { tg: async (m, b) => calls.push([m, b]) });
  assert.match(calls.at(-1)[1].text, /Немає доступу/);
});

test("photos and PDFs go to the assistant as image/document blocks", async () => {
  assert.equal(mediaOf({ photo: [{ file_id: "s", file_size: 10 }, { file_id: "b", file_size: 900 }] }).fileId, "b");
  assert.equal(mediaOf({ document: { file_id: "p", mime_type: "application/pdf" } }).type, "application/pdf");
  assert.equal(mediaOf({ document: { file_id: "z", mime_type: "application/zip" } }), null);
  process.env.TELEGRAM_ALLOWED_IDS = "7";
  const saved = {};
  const db = { getDoc: async (p) => (p === "shared/main" ? { state: {} } : null), setDoc: async (p, v) => { saved[p] = plain(v); }, listDocs: async () => [] };
  const client = fakeClient([{ stop: "end_turn", content: [{ type: "text", text: "Не бачу сум на фото." }] }]);
  const sent = [];
  await processUpdate({ message: { chat: { id: 7, type: "private" }, from: { id: 7 }, photo: [{ file_id: "b", file_size: 900 }] } },
    { db, client, sendText: async (c, t) => sent.push(t), downloadFile: async () => "QUJD" });
  const content = client.calls[0].messages[0].content;
  assert.equal(content[0].type, "image");
  assert.equal(content[0].source.data, "QUJD");
  assert.equal(content[1].type, "text");
  assert.match(saved["tg_sessions/7"].messages[0].content, /^\[фото\]/);
});
