// New buyers (points) from the Telegram bot.
// 1) The assistant proposes a buyer (propose_buyer); the bot keeps it as a draft in
//    tg_buyer_drafts/<id> and shows it with «✅ Додати» / «✖️ Скасувати» buttons.
// 2) Only when a person presses «Додати» is the buyer added to state.buyers in shared/main
//    (exact read-modify-write in state-append.js: only the buyers list changes).
// The buyer id comes from the draft id, so pressing the button twice never adds it twice.
import { getDoc, setDoc } from "./firestore.js";
import { appendToStateList, fieldOf } from "./state-append.js";
import { newDraftId } from "./expenses.js";

const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const low = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

export async function saveBuyerDraft({ chatId, buyer, allowDuplicate = false, db = { setDoc } }) {
  const id = newDraftId();
  await db.setDoc(`tg_buyer_drafts/${id}`, { chatId: String(chatId), buyer, allowDuplicate: !!allowDuplicate, status: "draft", createdAt: Date.now() });
  return id;
}

// Pure part: the record to add, or why not (already added by this draft / same name added meanwhile).
export function newBuyerRecord(draftId, buyer, existing, { who = "", allowDuplicate = false, now = new Date() } = {}) {
  const id = "c_tg" + draftId;
  if (existing.some((x) => x.id === id)) return { already: true };
  if (!allowDuplicate) {
    const n = low(buyer.name);
    const twin = existing.find((x) => !x.isD2C && [x.name, x.retailName].some((v) => low(v) === n));
    if (twin) return { exists: twin.retailName || twin.name };
  }
  return { record: { ...buyer, id, source: "telegram", addedBy: who ? "Telegram: " + who : "Telegram", createdAt: now.toISOString() } };
}

export async function appendBuyer(draftId, buyer, { who = "", allowDuplicate = false, deps = {} } = {}) {
  let res = null;
  const r = await appendToStateList("buyers", (values) => {
    const existing = values.map((v) => ({ id: fieldOf(v, "id"), name: fieldOf(v, "name"), retailName: fieldOf(v, "retailName"),
      isD2C: !!(v.mapValue && v.mapValue.fields && v.mapValue.fields.isD2C && v.mapValue.fields.isD2C.booleanValue) }));
    res = newBuyerRecord(draftId, buyer, existing, { who, allowDuplicate });
    return res.record ? [res.record] : [];
  }, { who, deps });
  return { added: r.added, already: !!(res && res.already), exists: (res && res.exists) || null };
}

// Button pressed: «save» or «cancel». Returns what to tell the person.
export async function resolveBuyerDraft(draftId, action, { who = "", chatId, deps = {} } = {}) {
  const db = { getDoc, setDoc, ...deps };
  const path = `tg_buyer_drafts/${draftId}`;
  const d = await db.getDoc(path);
  if (!d || !d.buyer || !d.buyer.name || (chatId != null && String(d.chatId) !== String(chatId))) return { ok: false, reason: "not_found" };
  if (d.status === "saved") return { ok: false, reason: "saved" };
  if (d.status === "cancelled") return { ok: false, reason: "cancelled" };
  if (Date.now() - (d.createdAt || 0) > DRAFT_TTL_MS) return { ok: false, reason: "expired" };
  if (action === "cancel") {
    await db.setDoc(path, { ...d, status: "cancelled" });
    return { ok: true, cancelled: true };
  }
  const r = await (deps.appendBuyer || appendBuyer)(draftId, d.buyer, { who, allowDuplicate: d.allowDuplicate });
  if (r.exists) return { ok: false, reason: "exists", name: r.exists };
  await db.setDoc(path, { ...d, status: "saved", savedAt: Date.now(), savedBy: who });
  return { ok: true, buyer: d.buyer };
}
