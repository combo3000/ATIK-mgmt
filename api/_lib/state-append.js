// Adds records to one list inside shared/main (state.expenses, state.buyers) from the Telegram bot.
// Exact read-modify-write like mark-paid.js: only that list changes, every other byte is written
// back as read, and the write fails (and is retried) if anyone saved in between.
// `pick(existingValues)` gets the list as stored (Firestore values) and returns the plain records to add.
import { getRaw, commit, encodeValue } from "./firestore.js";

const SYNC_SCHEMA = 3;

export async function appendToStateList(key, pick, { who = "", deps = {} } = {}) {
  const fs = { getRaw, commit, ...deps };
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = await fs.getRaw("shared/main");
    if (!raw || !raw.fields || !raw.fields.state) throw Object.assign(new Error("Немає даних додатка в базі"), { status: 502 });
    const stateFields = (raw.fields.state.mapValue && raw.fields.state.mapValue.fields) || {};
    const values = (stateFields[key] && stateFields[key].arrayValue && stateFields[key].arrayValue.values) || [];
    const add = pick(values);
    if (!add.length) return { added: 0 };
    const prevRev = (raw.fields.revision && raw.fields.revision.stringValue) || null;
    const revision = "rev_" + Date.now() + "_tg" + Math.random().toString(36).slice(2, 6);
    try {
      await fs.commit([{
        update: { name: "shared/main", fields: {
          state: { mapValue: { fields: { ...stateFields, [key]: { arrayValue: { values: [...values, ...add.map(encodeValue)] } } } } },
          schema: encodeValue(SYNC_SCHEMA),
          revision: encodeValue(revision),
          prevRevision: encodeValue(prevRev),
          updatedBy: encodeValue({ uid: "telegram-bot", email: null, name: "Telegram: " + (who || "бот") }),
        } },
        updateMask: { fieldPaths: ["state", "schema", "revision", "prevRevision", "updatedBy"] },
        currentDocument: { updateTime: raw.updateTime },
        updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
      }]);
      return { added: add.length, records: add };
    } catch (e) {
      if (!e.conflict) throw e; // someone saved at the same moment: read again and retry
    }
  }
  throw Object.assign(new Error("База зайнята, спробуйте ще раз"), { status: 503 });
}

// The string value of a field of a stored record (Firestore map value).
export function fieldOf(v, name) {
  const f = v && v.mapValue && v.mapValue.fields && v.mapValue.fields[name];
  return f && typeof f.stringValue === "string" ? f.stringValue : null;
}
