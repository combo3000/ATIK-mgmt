// New buyers from the assistant: draft in the app code, confirmation by button in Telegram, exact write.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeValue, decodeFields } from "../api/_lib/firestore.js";
import { createAppRuntime } from "../api/_lib/app-runtime.js";
import { appendBuyer, resolveBuyerDraft, newBuyerRecord } from "../api/_lib/buyers.js";
import { runAssistant, processCallback } from "../api/telegram.js";

const plain = (x) => JSON.parse(JSON.stringify(x));
function fakeClient(steps) {
  const calls = [];
  return { calls, beta: { messages: { create: async (req) => { calls.push(plain(req)); const s = steps[Math.min(calls.length - 1, steps.length - 1)]; return { stop_reason: s.stop, content: s.content, usage: {}, model: "m" }; } } } };
}
const state = { buyers: [{ id: "b1", name: "Бюро Вин (Goodwine)", retailName: "Бюро Вин", fullName: "ТОВ Гудвайн", edrpou: "12345678", isRetail: true }],
  leads: [{ id: "l1", name: "Зерно", stage: "sample" }] };

test("app turns the assistant's input into a buyer like the form does", () => {
  const rt = createAppRuntime(state);
  const out = rt.runTool("propose_buyer", { name: "Зерно", deal_type: "consignment", address: "Львів, Городоцька 1", contact_name: "Оля", phone: "+380671112233", instagram: "zerno.lviv", iban: "ua21 3052 9900 0002 6001 2345 6789 0" });
  const b = out.action.buyer;
  assert.equal(b.name, "Зерно");
  assert.equal(b.fullName, "Зерно");
  assert.equal(b.receiver, "Оля");
  assert.equal(b.retailName, "Зерно");
  assert.equal(b.dealType, "consignment");
  assert.equal(b.isRetail, true);
  assert.equal(b.instagram, "@zerno.lviv");
  assert.equal(b.iban, "UA213052990000026001234567890");
  assert.equal(b.channel, "instagram", "same order as the funnel: telegram, instagram, phone");
  assert.equal(b.id, undefined, "id is given on save");
  assert.match(out.action.text, /Умова: Під реалізацію \(70% від полиці\)/);
  assert.ok(out.action.warnings.some((w) => /воронці/.test(w)));
});

test("no term → ask; existing buyer → not proposed unless confirmed as another place", () => {
  const rt = createAppRuntime(state);
  assert.match(rt.runTool("propose_buyer", { name: "Нова кава" }).error, /умову/);
  const dup = rt.runTool("propose_buyer", { name: "бюро вин", deal_type: "prepay" });
  assert.match(dup.error, /уже є: Бюро Вин/);
  assert.match(rt.runTool("propose_buyer", { name: "Гудвайн 2", deal_type: "prepay", edrpou: "12345678" }).error, /уже є/);
  const ok = rt.runTool("propose_buyer", { name: "бюро вин", deal_type: "prepay", allow_duplicate: true });
  assert.equal(ok.action.buyer.dealType, "prepay");
  assert.ok(rt.runTool("propose_buyer", { name: "Бюро", deal_type: "prepay" }).action.warnings.some((w) => /Схожі/.test(w)));
});

test("bot shows the card with Add/Cancel buttons; a correction replaces it", async () => {
  const rt = createAppRuntime(state);
  const drafts = [];
  const client = fakeClient([
    { stop: "tool_use", content: [{ type: "text", text: "Для накладних ще знадобиться ФОП і ЄДРПОУ." }, { type: "tool_use", id: "t1", name: "propose_buyer", input: { name: "Кава Тут", deal_type: "prepay", phone: "+380" } }] },
  ]);
  const r = await runAssistant({ history: [], text: "додай покупця", runtime: rt, client, today: "2026-12-02", chatId: 7,
    deps: { saveBuyerDraft: async (d) => { drafts.push(d); return "B1"; } } });
  assert.equal(drafts[0].buyer.name, "Кава Тут");
  assert.equal(drafts[0].allowDuplicate, false);
  assert.deepEqual(r.actions.map((a) => a.callback), ["buy:B1", "buyx:B1"]);
  assert.match(r.answer, /^Для накладних/);
  assert.match(r.answer, /Новий покупець\*\*\nНазва: Кава Тут\nУмова: Передоплата/);
  assert.equal(client.calls.length, 1, "proposal ends the loop");
});

test("appendBuyer adds once, keeps everything else byte for byte, refuses a same-name twin", async () => {
  const stateFields = encodeValue({ journal: [{ id: "d1" }], buyers: [{ id: "b1", name: "Бюро Вин", isRetail: true }] }).mapValue.fields;
  const raw = { updateTime: "T1", fields: { state: { mapValue: { fields: stateFields } }, revision: { stringValue: "rev_old" } } };
  const writes = [];
  const deps = { getRaw: async () => raw, commit: async (w) => { writes.push(w[0]); } };
  const r = await appendBuyer("D1", { name: "Зерно", fullName: "Зерно", dealType: "consignment", isRetail: true, iban: null }, { who: "Настя", deps });
  assert.equal(r.added, 1);
  const w = writes[0];
  assert.equal(w.currentDocument.updateTime, "T1");
  const st = decodeFields(w.update.fields.state.mapValue.fields);
  assert.equal(st.buyers.length, 2);
  assert.equal(st.buyers[1].id, "c_tgD1");
  assert.equal(st.buyers[1].dealType, "consignment");
  assert.equal(st.buyers[1].iban, null);
  assert.deepEqual(w.update.fields.state.mapValue.fields.journal, stateFields.journal);
  assert.equal(newBuyerRecord("D1", { name: "Зерно" }, [{ id: "c_tgD1" }]).already, true);
  const twin = await appendBuyer("D2", { name: "бюро вин", dealType: "prepay" }, { deps });
  assert.equal(twin.exists, "Бюро Вин");
  assert.equal(writes.length, 1);
  assert.equal((await appendBuyer("D3", { name: "бюро вин", dealType: "prepay" }, { allowDuplicate: true, deps })).added, 1);
});

test("Add button writes once; Cancel and other chats don't", async () => {
  const docs = { "tg_buyer_drafts/D1": { chatId: "7", buyer: { name: "Зерно", dealType: "consignment" }, status: "draft", createdAt: Date.now() } };
  let appended = 0;
  const deps = { getDoc: async (p) => docs[p] || null, setDoc: async (p, v) => { docs[p] = v; }, appendBuyer: async () => { appended++; return { added: 1 }; } };
  assert.equal((await resolveBuyerDraft("D1", "save", { chatId: 8, deps })).reason, "not_found");
  assert.equal((await resolveBuyerDraft("D1", "save", { chatId: 7, deps })).buyer.name, "Зерно");
  assert.equal((await resolveBuyerDraft("D1", "save", { chatId: 7, deps })).reason, "saved");
  assert.equal(appended, 1);

  process.env.TELEGRAM_ALLOWED_IDS = "7";
  const calls = [], sent = [];
  const cq = (data) => ({ id: "q", data, from: { id: 7, first_name: "Настя" }, message: { message_id: 3, chat: { id: 7 } } });
  const tgDeps = { tg: async (m, b) => calls.push([m, b]), sendText: async (c, t) => sent.push(t) };
  await processCallback(cq("buy:D5"), { ...tgDeps, resolveBuyerDraft: async (id, action) => (assert.equal(action, "save"), { ok: true, buyer: { name: "Зерно", dealType: "consignment" } }) });
  assert.match(sent[0], /Додано покупця «Зерно» \(під реалізацію\)/);
  await processCallback(cq("buyx:D5"), { ...tgDeps, resolveBuyerDraft: async () => ({ ok: true, cancelled: true }) });
  assert.match(sent[1], /не додано/);
  await processCallback(cq("buy:D6"), { ...tgDeps, resolveBuyerDraft: async () => ({ ok: false, reason: "exists", name: "Бюро Вин" }) });
  assert.match(sent[2], /«Бюро Вин» уже є/);
});
