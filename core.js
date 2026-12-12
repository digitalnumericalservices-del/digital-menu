/* الكود المشترك بين index.html و qr.html */
const SHEET_CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vTF7_WrX0EoqA5abmK3LPu5q_RQEtwTaTXdNM1MkQUhaPA5D_BkyHjVXI7bVp7EilHISwTj5Cz3eqJZ/pub?gid=707694502&single=true&output=csv";
const FALLBACK_JSON = "menus.json";
const FETCH_TIMEOUT_MS = 8000;
const CACHE_KEY = "menu_csv_cache_v1";

function safeGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function safeSet(key, v) { try { localStorage.setItem(key, v); } catch { /* ignore */ } }

function normalize(s) {
  return (s || "").toLowerCase()
    .normalize("NFD").replace(/[̀-ًͯ-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").trim();
}

function parseCSV(text) {
  text = text.replace(/^﻿/, "");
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

function jsonToRecords(data) {
  const out = [];
  for (const [id, shop] of Object.entries(data)) {
    for (const it of shop.items || []) {
      const rec = {
        client_id: id, shop_name: shop.name, tagline: shop.tagline,
        currency: shop.currency, accent_color: shop.accent_color,
        whatsapp: shop.whatsapp || "",
        category: it.category, item_name: it.name, description: it.description,
        price: String(it.price), available: String(it.available), image: it.image || "",
      };
      for (const k of Object.keys(shop)) {
        const m = k.match(/^(name|tagline|currency)_([a-z]{2})$/);
        if (m) rec[(m[1] === "name" ? "shop_name" : m[1]) + "_" + m[2]] = shop[k];
      }
      for (const k of Object.keys(it)) {
        const m = k.match(/^(name|description|category)_([a-z]{2})$/);
        if (m) rec[(m[1] === "name" ? "item_name" : m[1]) + "_" + m[2]] = it[k];
      }
      out.push(rec);
    }
  }
  return out;
}

async function fetchWithTimeout(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res;
  } finally { clearTimeout(timer); }
}

/* يرجع { records, fromCache } */
async function loadRecords() {
  try {
    const sep = SHEET_CSV_URL.includes("?") ? "&" : "?";
    const res = await fetchWithTimeout(SHEET_CSV_URL + sep + "t=" + Date.now());
    const text = await res.text();
    const records = csvToRecords(text);
    safeSet(CACHE_KEY, text);
    return { records, fromCache: false };
  } catch (e) {
    const cached = safeGet(CACHE_KEY);
    if (cached) {
      try { return { records: csvToRecords(cached), fromCache: true }; } catch { /* continue */ }
    }
    const res = await fetchWithTimeout(FALLBACK_JSON);
    return { records: jsonToRecords(await res.json()), fromCache: true };
  }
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
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/* أدوات السلة وواتساب */
function parsePriceNumber(price) {
  const cleaned = String(price ?? "").replace(/[^0-9.,-]/g, "").replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function cleanWhatsAppPhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  return digits.length >= 8 && digits.length <= 15 ? digits : "";
}

function buildItemKey(item, idx = 0) {
  return `${item.category || ""}||${item.item_name || ""}||${item.price || ""}||${idx}`;
}
