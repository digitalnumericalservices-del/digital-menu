/* الكود المشترك بين index.html و qr.html */
/* لكل زبون ملفه: data/<client_id>.csv  (يُولَّد من xlsx/ بواسطة build_menus.py) */
const DATA_DIR = "data/";
const FETCH_TIMEOUT_MS = 12000;
const CACHE_PREFIX = "menu_csv_cache_v2_";
const CACHE_TIME_PREFIX = "menu_csv_cache_time_v2_";

function safeGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function safeSet(key, v) { try { localStorage.setItem(key, v); } catch { /* ignore */ } }

function normalize(s) {
  return (s || "").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").trim();
}

function parseCSV(text) {
  text = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (ch === '"' && inQuotes && next === '"') { cell += '"'; i++; }
    else if (ch === '"') { inQuotes = !inQuotes; }
    else if (ch === "," && !inQuotes) { row.push(cell.trim()); cell = ""; }
    else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && next === "\n") i++;
      row.push(cell.trim()); rows.push(row); row = []; cell = "";
    } else { cell += ch; }
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell.trim()); rows.push(row); }
  return rows.filter(r => r.some(c => c !== ""));
}

function csvToRecords(csvText) {
  const rows = parseCSV(csvText);
  if (rows.length < 2) throw new Error("empty sheet");
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => {
    const o = {};
    headers.forEach((h, i) => { o[h] = (r[i] || "").trim(); });
    return o;
  });
}

/* ===== النسخة الاحتياطية data/menus.json (تُولَّد مع ملفات CSV) ===== */
function langFields(prefix, v, rec) {
  if (v && typeof v === "object") {
    const vals = Object.values(v);
    rec[prefix] = v.ar ?? (vals.length ? vals[0] : "");
    for (const [l, txt] of Object.entries(v)) if (/^[a-z]{2}$/.test(l) && l !== "ar") rec[prefix + "_" + l] = txt;
  } else rec[prefix] = v ?? "";
}

function jsonToRecords(data) {
  const out = [];
  for (const [id, shop] of Object.entries(data)) {
    for (const it of shop.items || []) {
      const rec = {
        client_id: shop.client_id || id,
        accent_color: shop.accent_color || "",
        whatsapp: shop.whatsapp || "",
        price: String(it.price ?? ""), available: String(it.available),
        image: it.image || "", dish_photo_file: it.dish_photo_file || "", portion_size: it.portion_size || "",
      };
      langFields("shop_name", shop.shop_name, rec);
      langFields("tagline", shop.tagline, rec);
      langFields("currency", shop.currency, rec);
      langFields("category", it.category, rec);
      langFields("item_name", it.name, rec);
      langFields("description", it.description, rec);
      out.push(rec);
    }
  }
  return out;
}

async function fetchTextWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally { clearTimeout(timer); }
}

function describeError(e) {
  const m = (e && e.message) || "";
  if (e && e.name === "AbortError") return "timeout";
  if (/^HTTP \d+/.test(m)) return m;
  if (m === "BAD_FILE") return "fichier introuvable";
  if (m === "empty sheet") return "fichier vide";
  return "réseau";
}

/* ملف زبون واحد → { records, fromCache, reason, savedAt } */
async function loadClientRecords(id) {
  if (!/^[\w-]+$/.test(id || "")) throw new Error("HTTP 404");
  try {
    const text = await fetchTextWithTimeout(DATA_DIR + id + ".csv?t=" + Date.now());
    if (/^\s*<(!doctype|html)/i.test(text)) throw new Error("BAD_FILE");
    const records = csvToRecords(text);
    safeSet(CACHE_PREFIX + id, text);
    safeSet(CACHE_TIME_PREFIX + id, String(Date.now()));
    return { records, fromCache: false, reason: "", savedAt: Date.now() };
  } catch (e) {
    const reason = describeError(e);
    const cached = safeGet(CACHE_PREFIX + id);
    if (cached) {
      try {
        return { records: csvToRecords(cached), fromCache: true, reason, savedAt: Number(safeGet(CACHE_TIME_PREFIX + id)) || 0 };
      } catch { /* continue */ }
    }
    try { /* آخر ملاذ: data/menus.json */
      const shop = JSON.parse(await fetchTextWithTimeout(DATA_DIR + "menus.json"))[id];
      if (shop) return { records: jsonToRecords({ [id]: shop }), fromCache: true, reason, savedAt: 0 };
    } catch { /* ignore */ }
    throw e;
  }
}

/* loadRecords(id) ← زبون واحد (صفحة المنيو) ؛ loadRecords() ← كل الزبائن (الرئيسية و QR) */
async function loadRecords(clientId) {
  if (clientId) return loadClientRecords(clientId);
  const ids = JSON.parse(await fetchTextWithTimeout(DATA_DIR + "clients.json?t=" + Date.now()));
  const done = await Promise.allSettled(ids.map(loadClientRecords));
  const ok = done.filter(r => r.status === "fulfilled").map(r => r.value);
  if (!ok.length) throw (done[0] && done[0].reason) || new Error("no clients");
  return { records: ok.flatMap(r => r.records), fromCache: ok.some(r => r.fromCache), reason: "", savedAt: 0 };
}

function isNonEmptyValue(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function mergeShopMeta(rows) {
  const meta = {};
  for (const r of rows || []) {
    if (!r || typeof r !== "object") continue;
    for (const [k, v] of Object.entries(r)) {
      if (!isNonEmptyValue(meta[k]) && isNonEmptyValue(v)) {
        meta[k] = typeof v === "string" ? v.trim() : v;
      }
    }
  }
  return meta;
}

/* تجميع السجلات حسب المطعم مع دمج بيانات المتجر من جميع صفوف العميل */
function groupShops(records) {
  const map = new Map();
  for (const r of records || []) {
    const id = (r && r.client_id ? String(r.client_id) : "").trim();
    if (!id) continue;

    if (!map.has(id)) {
      map.set(id, { id, rows: [], items: [] });
    }
    const entry = map.get(id);
    entry.rows.push(r);
    if (isNonEmptyValue(r.item_name)) {
      entry.items.push(r);
    }
  }

  return [...map.values()].map(s => ({
    id: s.id,
    meta: mergeShopMeta(s.rows),
    items: s.items,
    categories: new Set(
      s.items
        .map(i => (i.category ? String(i.category).trim() : ""))
        .filter(Boolean)
    ).size,
  }));
}

function validColor(c) { return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c || ""); }
function validImage(u) { return /^https:\/\//i.test(u || ""); }
/* صورة الصنف: رابط https أو ملف داخل images/ (عمود dish_photo_file) */
function itemImageSrc(it) {
  if (validImage(it.image)) return it.image;
  const f = (it.dish_photo_file || "").trim();
  return /^[\w.\-]+\.(png|jpe?g|webp|gif)$/i.test(f) ? "images/" + f : "";
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/* أدوات السلة */
function parsePriceNumber(price) {
  const cleaned = String(price ?? "").replace(/[^0-9.,-]/g, "").replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function buildItemKey(item, idx = 0) {
  return `${item.category || ""}||${item.item_name || ""}||${item.price || ""}||${idx}`;
}

/* رابط Google Apps Script لتسجيل الطلبات المؤكدة في ورقة orders */
const ORDERS_WEBHOOK_URL = "https://script.google.com/macros/s/ضع_رابط_التطبيق_هنا/exec";

function logOrderToSheet(orderPayload) {
  if (!ORDERS_WEBHOOK_URL || ORDERS_WEBHOOK_URL.includes("ضع_رابط_التطبيق_هنا")) return;
  try {
    fetch(ORDERS_WEBHOOK_URL, {
      method: "POST",
      mode: "no-cors",
      keepalive: true,
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(orderPayload),
    }).catch(() => {});
  } catch (err) {
    console.warn("[menu] تعذّر إرسال الطلب إلى Google Sheet:", err);
  }
}
