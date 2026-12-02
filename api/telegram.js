// /api/telegram — the ATIK assistant in Telegram.
// POST: Telegram webhook (checked by the secret header). Only Telegram IDs in TELEGRAM_ALLOWED_IDS
//       get answers; anyone else is told their ID and nothing more.
// GET ?setup=<TELEGRAM_WEBHOOK_SECRET>: registers this URL as the bot's webhook (one-time setup).
//
// The bot is the same assistant as in the app: same prompt, same tools, run over a read-only copy
// of the shared data. Proposals become buttons that open the app with the draft ready; the person
// checks and confirms there. The bot never saves documents, never deletes, never writes to partners.
// Expenses, new buyers and payments are written only after a person presses the confirm button here.
import Anthropic from "@anthropic-ai/sdk";
import { waitUntil } from "@vercel/functions";
import { sendJson } from "./_lib/http.js";
import { getDoc, setDoc, listDocs } from "./_lib/firestore.js";
import { createAppRuntime, appLink, APP_URL } from "./_lib/app-runtime.js";
import { assistantStep } from "./assistant.js";
import { sendBackup } from "./telegram-backup.js";
import { reminderMessage } from "./_lib/reminders.js";
import { saveReminder, deliverDue, kyivNow } from "./_lib/user-reminders.js";
import { markPaid } from "./_lib/mark-paid.js";
import { saveExpenseDraft, resolveExpenseDraft } from "./_lib/expenses.js";
import { saveBuyerDraft, resolveBuyerDraft } from "./_lib/buyers.js";

export const config = { maxDuration: 60 };

const MAX_STEPS = 8;
const SESSION_TTL_MS = 3 * 60 * 60 * 1000; // a conversation is forgotten after 3 hours of silence
const SESSION_MAX = 12; // messages kept (user + assistant text only)

export const TELEGRAM_SYSTEM = `Ти відповідаєш у Telegram. Пиши коротко: кілька речень або короткий список, без таблиць і заголовків; жирний — **так**.
Кнопки від propose_* з'являються під твоїм повідомленням і відкривають додаток ATIK з готовою чернеткою; людина перевіряє й підтверджує там. Кнопка propose_mark_paid позначає оплату прямо тут, після натискання. Не обіцяй, що щось уже збережено чи надіслано.
Нагадування (set_reminder) бот ставить сам і напише цій людині у вказаний час; після успіху коротко підтверди дату й час.
Витрати (propose_expenses): бот сам покаже пронумерований список і кнопки «Зберегти» / «Скасувати» прямо тут. Не перелічуй рядки ще раз; напиши одне-два речення лише про те, що варто перевірити (неясна сума чи категорія, матеріали, які краще внести приходом на склад). Виправлення («3 — реклама», «прибери 5») — новий propose_expenses з повним виправленим списком.
Новий покупець (propose_buyer): бот сам покаже картку й кнопки «Додати» / «Скасувати» прямо тут. Не повторюй дані з картки; одним реченням скажи, чого бракує для документів (повна назва ФОП/ТОВ, ЄДРПОУ, IBAN), — це можна дописати пізніше в додатку. Виправлення — новий propose_buyer з повними даними.`;

export function allowedIds() {
  return (process.env.TELEGRAM_ALLOWED_IDS || "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("telegram", method, j.description || r.status);
  return j;
}

export function escHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
// The assistant's light markdown → Telegram HTML
export function toTelegramHtml(text) {
  return escHtml(text)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
    .replace(/^\s*[-*•]\s+/gm, "• ");
}
// Telegram allows 4096 characters per message; split on paragraph/line boundaries.
export function splitMessage(html, limit = 3900) {
  const parts = [];
  let rest = html;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function sendText(chatId, text, buttons = []) {
  const parts = splitMessage(toTelegramHtml(text || "…"));
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    await tg("sendMessage", {
      chat_id: chatId,
      text: parts[i],
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(last && buttons.length ? { reply_markup: { inline_keyboard: buttons.map((b) => [b.callback ? { text: b.label.slice(0, 60), callback_data: b.callback } : { text: b.label.slice(0, 60), url: b.url }]) } } : {}),
    });
  }
}

function kyivToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date());
}

// One conversation turn: the same loop as asstRun() in index.html.
export async function runAssistant({ history, text, content: userContent, runtime, client, today, chatId, deps = {} }) {
  const messages = [...history, { role: "user", content: userContent || text }];
  const texts = [];
  const actions = [];
  const drafts = [];
  let card = null;
  for (let step = 1; step <= MAX_STEPS; step++) {
    const r = await assistantStep({ messages, today, extraSystem: TELEGRAM_SYSTEM + `\nЗараз ${kyivNow()} за Києвом.` }, client);
    const content = r.content || [];
    messages.push({ role: "assistant", content });
    const results = [];
    for (const b of content) {
      if (b.type !== "tool_use") continue;
      const out = b.name === "set_reminder"
        ? await (deps.saveReminder || saveReminder)({ chatId, when: b.input && b.input.when, text: b.input && b.input.text })
        : runtime.runTool(b.name, b.input || {});
      if (out && out.action && out.action.expenses) {
        // Expenses are confirmed right here in Telegram: keep the draft, show the list and two buttons.
        const items = out.action.expenses;
        const id = await (deps.saveExpenseDraft || saveExpenseDraft)({ chatId, items });
        drafts.splice(0, drafts.length, out.action.text); // a corrected list replaces the previous one
        for (let i = actions.length - 1; i >= 0; i--) if (/^expx?:/.test(actions[i].callback || "")) actions.splice(i, 1);
        actions.push({ label: `✅ Зберегти (${items.length})`, callback: "exp:" + id }, { label: "✖️ Скасувати", callback: "expx:" + id });
        results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify({ proposed: true, lines: items.length, shown_to_user: "бот показав список і кнопки Зберегти/Скасувати", skipped: out.action.skipped || undefined }) });
        continue;
      }
      if (out && out.action && out.action.buyer) {
        // A new buyer is also confirmed right here: keep the draft, show the card and two buttons.
        const id = await (deps.saveBuyerDraft || saveBuyerDraft)({ chatId, buyer: out.action.buyer, allowDuplicate: !!(b.input && b.input.allow_duplicate) });
        card = out.action.text; // a corrected card replaces the previous one
        for (let i = actions.length - 1; i >= 0; i--) if (/^buyx?:/.test(actions[i].callback || "")) actions.splice(i, 1);
        actions.push({ label: "✅ Додати покупця", callback: "buy:" + id }, { label: "✖️ Скасувати", callback: "buyx:" + id });
        results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify({ proposed: true, shown_to_user: "бот показав картку покупця і кнопки Додати/Скасувати", warnings: out.action.warnings && out.action.warnings.length ? out.action.warnings : undefined }) });
        continue;
      }
      if (out && out.action) actions.push(out.action.pay ? { label: out.action.label, callback: "pay:" + out.action.pay.doc } : { label: out.action.label, url: appLink(out.action.link) });
      results.push({ type: "tool_result", tool_use_id: b.id, content: JSON.stringify(out && out.action ? { proposed: true, button: out.action.label } : out).slice(0, 60000) });
    }
    const t = content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (t) texts.push(t);
    if (r.stop_reason !== "tool_use" || !results.length) break;
    messages.push({ role: "user", content: results });
    const onlyActions = content.filter((b) => b.type === "tool_use").every((b) => /^propose_/.test(b.name));
    if (onlyActions) break;
  }
  let answer = texts.length ? texts[texts.length - 1] : actions.length ? "Підготував чернетку, відкрийте кнопкою нижче." : "Не вдалося відповісти, спробуйте переформулювати.";
  if (drafts.length || card) {
    const lead = texts.length ? texts[texts.length - 1] + "\n\n" : "";
    const exp = drafts.length ? drafts[0] + "\n\nПеревірте й натисніть «Зберегти». Щоб виправити, напишіть, наприклад: «3 — реклама» або «прибери 5»." : "";
    const buy = card ? card + "\n\nПеревірте й натисніть «Додати покупця». Щоб виправити, просто напишіть, що змінити." : "";
    answer = lead + [exp, buy].filter(Boolean).join("\n\n");
  }
  return { answer, actions };
}

const HELP = `Привіт! Я асистент ATIK. Питайте про продажі, залишки, борги точок, і я підготую чернетку документа чи повідомлення.

Наприклад:
• Скільки продали в жовтні?
• Хто з точок винен гроші?
• Що закінчується на складі?
• Зроби рахунок Бюро Вин на 10 тубусів 40 шт чорний сандал
• Рахунки 233 і 224 сплачені
• Нагадай завтра о 10 про рахунок 237
• 1900 шопіфай, 400 реклама фб (або фото чека, скрін нотатки зі списком витрат)
• Додай покупця: кав'ярня Зерно, Львів, під реалізацію, Оля +380… (або скрін реквізитів ФОП)

Чернетки відкриваються в додатку кнопкою, зберігаєте їх там ви. Витрати й нових покупців я покажу тут, і вони збережуться лише після кнопки «Зберегти» чи «Додати покупця». /reports покаже, хто з точок уже надіслав звіт за минулий місяць. /new почне розмову спочатку, /backup надішле резервну копію бази.`;

// Button "✅ Сплачено: …" pressed. Only allowed people; the payment is written only now.
export async function processCallback(cq, deps = {}) {
  const answer = (text) => (deps.tg || tg)("answerCallbackQuery", { callback_query_id: cq.id, text: text.slice(0, 190) });
  const uid = String(cq.from && cq.from.id || "");
  if (!allowedIds().includes(uid)) { await answer("Немає доступу"); return; }
  const who = [cq.from.first_name, cq.from.last_name].filter(Boolean).join(" ") || cq.from.username || "";
  const ex = /^(exp|expx):(.+)$/.exec(String(cq.data || ""));
  if (ex) return processExpenseButton(cq, ex[1] === "exp" ? "save" : "cancel", ex[2], who, answer, deps);
  const bu = /^(buy|buyx):(.+)$/.exec(String(cq.data || ""));
  if (bu) return processBuyerButton(cq, bu[1] === "buy" ? "save" : "cancel", bu[2], who, answer, deps);
  const m = /^pay:(.+)$/.exec(String(cq.data || ""));
  if (!m) { await answer("Ця кнопка вже не працює"); return; }
  const r = await (deps.markPaid || markPaid)(m[1], { who });
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  const send = deps.sendText || sendText;
  if (r.ok) {
    await answer("Позначено ✅");
    if (chatId) await send(chatId, `✅ ${r.label}: додано оплату ${Math.round(r.amount).toLocaleString("uk-UA").replace(/\u00a0/g, " ")} ₴${r.status === "paid" ? ", статус «оплачено»" : ""}. У додатку з'явиться після оновлення даних.`);
  } else {
    await answer(r.reason === "already" ? `${r.label} вже сплачено` : "Документ не знайдено");
  }
}

const uah = (n) => Math.round(n).toLocaleString("uk-UA").replace(/\u00a0/g, " ") + " ₴";

async function processExpenseButton(cq, action, draftId, who, answer, deps) {
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  const r = await (deps.resolveExpenseDraft || resolveExpenseDraft)(draftId, action, { who, chatId });
  const call = deps.tg || tg;
  // The buttons of that draft disappear so it can't be pressed again.
  if (chatId && cq.message.message_id && (r.ok || r.reason !== "not_found")) await call("editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (!r.ok) {
    await answer({ saved: "Ці витрати вже збережено", cancelled: "Цю чернетку скасовано", expired: "Чернетка застаріла, надішліть витрати ще раз" }[r.reason] || "Чернетку не знайдено");
    return;
  }
  const send = deps.sendText || sendText;
  if (r.cancelled) { await answer("Скасовано"); if (chatId) await send(chatId, "Добре, витрати не збережено."); return; }
  await answer("Збережено ✅");
  if (chatId) await send(chatId, `✅ Збережено витрат: ${r.count} на ${uah(r.total)}. У додатку: Продажі → OPEX (з'являться після оновлення даних).`);
}

const DEAL = { consignment: "під реалізацію", prepay: "передоплата" };
async function processBuyerButton(cq, action, draftId, who, answer, deps) {
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  const r = await (deps.resolveBuyerDraft || resolveBuyerDraft)(draftId, action, { who, chatId });
  const call = deps.tg || tg;
  if (chatId && cq.message.message_id && (r.ok || r.reason !== "not_found")) await call("editMessageReplyMarkup", { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } });
  const send = deps.sendText || sendText;
  if (!r.ok) {
    if (r.reason === "exists") { await answer("Такий покупець уже є"); if (chatId) await send(chatId, `Покупець «${r.name}» уже є в додатку, нового не додав. Якщо це інший заклад, напишіть мені про це.`); return; }
    await answer({ saved: "Цього покупця вже додано", cancelled: "Цю чернетку скасовано", expired: "Чернетка застаріла, напишіть ще раз" }[r.reason] || "Чернетку не знайдено");
    return;
  }
  if (r.cancelled) { await answer("Скасовано"); if (chatId) await send(chatId, "Добре, покупця не додано."); return; }
  await answer("Додано ✅");
  const b = r.buyer;
  if (chatId) await send(chatId, `✅ Додано покупця «${b.retailName || b.name}» (${DEAL[b.dealType] || b.dealType}). У додатку: Каталог → Покупці (з'явиться після оновлення даних). Тепер можу підготувати для нього накладну, рахунок чи посилання для замовлення.`);
}

// Photo of a receipt or a screenshot, or an image/PDF sent as a file → content block for Claude.
const MAX_FILE = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
export function mediaOf(msg) {
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const fit = msg.photo.filter((p) => !p.file_size || p.file_size <= MAX_FILE);
    const best = (fit.length ? fit : msg.photo)[(fit.length ? fit : msg.photo).length - 1];
    return { fileId: best.file_id, type: "image/jpeg", size: best.file_size || 0 };
  }
  const d = msg.document;
  if (d && (IMAGE_TYPES.has(d.mime_type) || d.mime_type === "application/pdf")) return { fileId: d.file_id, type: d.mime_type, size: d.file_size || 0 };
  return null;
}
async function downloadFile(fileId) {
  const f = await tg("getFile", { file_id: fileId });
  if (!f.ok || !f.result || !f.result.file_path) throw Object.assign(new Error("Не вдалося отримати файл з Telegram"), { status: 502 });
  const r = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${f.result.file_path}`);
  if (!r.ok) throw Object.assign(new Error("Не вдалося завантажити файл з Telegram"), { status: 502 });
  return Buffer.from(await r.arrayBuffer()).toString("base64");
}
export function mediaBlock(media, data) {
  return media.type === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
    : { type: "image", source: { type: "base64", media_type: media.type, data } };
}

export async function processUpdate(update, deps = {}) {
  if (update && update.callback_query) return processCallback(update.callback_query, deps);
  const msg = update && update.message;
  if (!msg || !msg.chat || msg.chat.type !== "private") return;
  const chatId = msg.chat.id;
  const uid = String(msg.from && msg.from.id || "");
  const send = deps.sendText || sendText;
  if (!allowedIds().includes(uid)) {
    await send(chatId, `Це приватний бот ATIK. Ваш Telegram ID: ${uid}\nЩоб отримати доступ, додайте цей номер у TELEGRAM_ALLOWED_IDS на Vercel.`);
    return;
  }
  const media = mediaOf(msg);
  const text = String(msg.text || msg.caption || "").trim() || (media ? "Ось файл без підпису. Якщо це витрати (чек, скрін нотатки, документ) — розбери всі рядки й підготуй чернетку витрат. Якщо це реквізити чи контакти закладу — запропонуй нового покупця (умову перепитай). Інакше коротко скажи, що бачиш, і спитай, що зробити." : "");
  if (!text) { await send(chatId, "Я розумію текст, фото (чеки, скріни нотаток) і PDF."); return; }
  if (media && media.size > MAX_FILE) { await send(chatId, "Файл завеликий (більше 5 МБ). Надішліть його як фото або зробіть скрін."); return; }
  const sessionPath = `tg_sessions/${chatId}`;
  const db = deps.db || { getDoc, setDoc, listDocs };
  if (/^\/(start|help)\b/.test(text)) { await send(chatId, HELP); return; }
  if (/^\/backup\b/.test(text)) {
    await send(chatId, "Готую резервну копію…");
    await (deps.sendBackup || sendBackup)([chatId]);
    return;
  }
  if (/^\/reports?\b/.test(text)) {
    const shared = await db.getDoc("shared/main");
    if (!shared || !shared.state) { await send(chatId, "Не бачу даних додатка в базі."); return; }
    const data = (deps.createRuntime || createAppRuntime)(shared.state).reportReminders();
    const m = reminderMessage(data, "status");
    await send(chatId, m.text, m.buttons);
    return;
  }
  if (/^\/new\b/.test(text)) { await db.setDoc(sessionPath, { messages: [], updatedAt: Date.now() }); await send(chatId, "Добре, починаємо спочатку."); return; }

  if (!deps.client) tg("sendChatAction", { chat_id: chatId, action: "typing" });
  const [session, shared, orders] = await Promise.all([
    db.getDoc(sessionPath).catch(() => null),
    db.getDoc("shared/main"),
    db.listDocs("orders").catch(() => []),
  ]);
  if (!shared || !shared.state) { await send(chatId, "Не бачу даних додатка в базі. Перевірте FIREBASE_SERVICE_ACCOUNT."); return; }
  const fresh = session && Date.now() - (session.updatedAt || 0) < SESSION_TTL_MS;
  const history = fresh && Array.isArray(session.messages) ? session.messages.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string") : [];
  const runtime = (deps.createRuntime || createAppRuntime)(shared.state, { orders });
  const content = media ? [mediaBlock(media, await (deps.downloadFile || downloadFile)(media.fileId)), { type: "text", text }] : undefined;
  const { answer, actions } = await runAssistant({ history, text, content, runtime, client: deps.client || new Anthropic(), today: kyivToday(), chatId, deps });
  await send(chatId, answer, actions);
  const kept = [...history, { role: "user", content: ((media ? (media.type === "application/pdf" ? "[PDF] " : "[фото] ") : "") + text).slice(0, 4000) },
    { role: "assistant", content: (answer + (actions.length ? "\n[Кнопки: " + actions.map((a) => a.label).join("; ") + "]" : "")).slice(0, 4000) }].slice(-SESSION_MAX);
  await db.setDoc(sessionPath, { messages: kept, updatedAt: Date.now() }).catch((e) => console.error("session save", e.message));
}

async function setup(req, res) {
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const url = `https://${host}/api/telegram`;
  const hook = await tg("setWebhook", { url, secret_token: process.env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
  await tg("setMyCommands", { commands: [{ command: "help", description: "Що я вмію" }, { command: "new", description: "Почати розмову спочатку" }, { command: "reports", description: "Хто з точок надіслав звіт за минулий місяць" }, { command: "backup", description: "Надіслати резервну копію бази" }] });
  res.status(hook.ok ? 200 : 502).setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(hook.ok ? `Готово: бот підключено до ${url}.\nНапишіть боту в Telegram будь-що, він підкаже ваш Telegram ID.` : `Не вдалося: ${hook.description || "перевірте TELEGRAM_BOT_TOKEN"}`);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!process.env.TELEGRAM_BOT_TOKEN || !secret) return sendJson(res, 503, { error: "TELEGRAM_BOT_TOKEN або TELEGRAM_WEBHOOK_SECRET не налаштовано" });
  if (req.method === "GET") {
    if (req.query && req.query.setup === secret) return setup(req, res);
    return sendJson(res, 200, { ok: true, app: APP_URL });
  }
  if (req.method !== "POST") return sendJson(res, 405, { error: "Лише POST" });
  if (req.headers["x-telegram-bot-api-secret-token"] !== secret) return sendJson(res, 401, { error: "Невірний секрет" });
  const update = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
  // Answer Telegram at once (so it does not resend the update) and keep working in the background.
  const m = update && (update.message || (update.callback_query && update.callback_query.message));
  const chatId = m && m.chat && m.chat.id;
  // Any message also delivers reminders that are due (a backup for the 10-minute timer).
  waitUntil(deliverDue(sendText).catch((e) => console.error("due reminders", e.message)));
  waitUntil(processUpdate(update).catch(async (e) => {
    console.error("telegram update failed", e);
    if (chatId) await sendText(chatId, e instanceof Anthropic.APIError && e.status === 429 ? "AI перевантажений, спробуйте за хвилину." : "⚠️ Не вдалося відповісти: " + (e.status ? e.message : "внутрішня помилка"));
  }));
  return sendJson(res, 200, { ok: true });
}
