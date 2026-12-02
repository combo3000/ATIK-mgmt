// Expenses from the Telegram bot.
// 1) The assistant proposes a list (propose_expenses); the bot keeps it as a draft in
//    tg_expense_drafts/<id> and shows it with «✅ Зберегти» / «✖️ Скасувати» buttons.
// 2) Only when a person presses «Зберегти» are the lines added to state.expenses in shared/main.
// The write is the exact read-modify-write in state-append.js: only the expenses list changes.
// Expense ids come from the draft id, so pressing the button twice never adds the lines twice.
import { getDoc, setDoc } from "./firestore.js";
import { appendToStateList, fieldOf } from "./state-append.js";

const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function newDraftId(now = Date.now()) {
  return now.toString(36) + Math.random().toString(36).slice(2, 6);
}

export async function saveExpenseDraft({ chatId, items, db = { setDoc } }) {
  const id = newDraftId();
  await db.setDoc(`tg_expense_drafts/${id}`, { chatId: String(chatId), items, status: "draft", createdAt: Date.now() });
  return id;
}

// Pure part: which of the draft's lines are not in the list yet.
export function newExpenseRecords(draftId, items, existingIds, { who = "", now = new Date() } = {}) {
  return items.map((e, i) => ({
    id: `tg_${draftId}_${i}`,
    date: e.date, amount: e.amount, category: e.category, note: e.note || "",
    source: "telegram", by: who ? "Telegram: " + who : "Telegram", createdAt: now.toISOString(),
  })).filter((r) => !existingIds.has(r.id));
}

export async function appendExpenses(draftId, items, { who = "", deps = {} } = {}) {
  const r = await appendToStateList("expenses", (values) => {
    const ids = new Set(values.map((v) => fieldOf(v, "id")).filter(Boolean));
    return newExpenseRecords(draftId, items, ids, { who });
  }, { who, deps });
  return { added: r.added };
}

// Button pressed: «save» or «cancel». Returns what to tell the person.
export async function resolveExpenseDraft(draftId, action, { who = "", chatId, deps = {} } = {}) {
  const db = { getDoc, setDoc, ...deps };
  const path = `tg_expense_drafts/${draftId}`;
  const d = await db.getDoc(path);
  if (!d || !Array.isArray(d.items) || (chatId != null && String(d.chatId) !== String(chatId))) return { ok: false, reason: "not_found" };
  if (d.status === "saved") return { ok: false, reason: "saved" };
  if (d.status === "cancelled") return { ok: false, reason: "cancelled" };
  if (Date.now() - (d.createdAt || 0) > DRAFT_TTL_MS) return { ok: false, reason: "expired" };
  if (action === "cancel") {
    await db.setDoc(path, { ...d, status: "cancelled" });
    return { ok: true, cancelled: true };
  }
  const r = await (deps.appendExpenses || appendExpenses)(draftId, d.items, { who });
  await db.setDoc(path, { ...d, status: "saved", savedAt: Date.now(), savedBy: who });
  const total = d.items.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  return { ok: true, count: d.items.length, added: r.added, total };
}
