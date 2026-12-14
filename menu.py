import csv
import json
import os
import re
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
XLSX_DIR = BASE_DIR / "xlsx"

DEFAULT_SHEET_CSV_URLS = [
    "https://docs.google.com/spreadsheets/d/"
    "1pG8DJqpFxUjSWO51SP03UaixdK3IgGV5JJXBPF7vkSI/export?format=csv&gid=0",
]


def normalize_cell(val) -> str:
    if val is None:
        return ""
    return str(val).strip()


def split_sheet_urls(raw_env: str) -> list[str]:
    if not raw_env:
        return []
    parts = re.split(r"[\r\n,]+", raw_env)
    urls = [p.strip() for p in parts if p.strip()]
    seen = set()
    unique = []
    for u in urls:
        if u not in seen:
            seen.add(u)
            unique.append(u)
    return unique


def alt_gviz_url(csv_url: str) -> str | None:
    m = re.search(r"/spreadsheets/d/(?!e/)([^/]+)/", csv_url)
    if not m:
        return None
    gid_match = re.search(r"[?&]gid=(\d+)", csv_url)
    gid = gid_match.group(1) if gid_match else "0"
    return f"https://docs.google.com/spreadsheets/d/{m.group(1)}/gviz/tq?tqx=out:csv&gid={gid}"


def fetch_csv_text(url: str, timeout: int = 20) -> str:
    sep = "&" if "?" in url else "?"
    target = f"{url}{sep}t=1"
    req = urllib.request.Request(
        target,
        headers={"User-Agent": "Mozilla/5.0 (menu-builder)"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    text = raw.decode("utf-8-sig", errors="replace")
    if re.match(r"^\s*<(!doctype|html)", text, flags=re.I):
        raise RuntimeError("Sheet returned HTML (check sharing / publish settings)")
    return text


def load_csv_with_fallback(url: str) -> str:
    try:
        return fetch_csv_text(url)
    except Exception:
        alt = alt_gviz_url(url)
        if alt:
            return fetch_csv_text(alt)
        raise


def parse_csv_records(csv_text: str) -> list[dict[str, str]]:
    reader = csv.reader(csv_text.splitlines())
    rows = [r for r in reader if any(normalize_cell(c) for c in r)]
    if len(rows) < 2:
        return []
    headers = [normalize_cell(h) for h in rows[0]]
    records: list[dict[str, str]] = []
    for r in rows[1:]:
        rec = {}
        for idx, h in enumerate(headers):
            if h:
                rec[h] = normalize_cell(r[idx]) if idx < len(r) else ""
        if any(rec.values()):
            records.append(rec)
    return records


def load_xlsx_records(xlsx_dir: Path) -> list[dict[str, str]]:
    if not xlsx_dir.exists() or not xlsx_dir.is_dir():
        return []
    try:
        import openpyxl  # type: ignore
    except ImportError:
        return []

    records: list[dict[str, str]] = []
    for path in sorted(xlsx_dir.glob("*.xlsx")):
        if path.name.startswith("~$"):
            continue
        wb = openpyxl.load_workbook(path, data_only=True)
        ws = wb.active
        rows_iter = ws.iter_rows(values_only=True)
        try:
            raw_headers = next(rows_iter)
        except StopIteration:
            continue
        headers = [normalize_cell(h) for h in raw_headers]
        for row in rows_iter:
            if not row or not any(normalize_cell(c) for c in row):
                continue
            rec = {}
            for idx, h in enumerate(headers):
                if h:
                    rec[h] = normalize_cell(row[idx]) if idx < len(row) else ""
            if any(rec.values()):
                records.append(rec)
    return records


def group_by_client(records: list[dict[str, str]]) -> dict[str, list[dict[str, str]]]:
    grouped: dict[str, list[dict[str, str]]] = {}
    for rec in records:
        cid = normalize_cell(rec.get("client_id", ""))
        if not cid or not re.match(r"^[\w-]+$", cid):
            continue
        grouped.setdefault(cid, []).append(rec)
    return grouped


def merge_shop_meta(rows: list[dict[str, str]]) -> dict[str, str]:
    meta: dict[str, str] = {}
    for r in rows:
        for k, v in r.items():
            if not normalize_cell(meta.get(k, "")) and normalize_cell(v):
                meta[k] = normalize_cell(v)
    return meta


def collect_lang_map(rows: list[dict[str, str]], base_field: str) -> dict[str, str]:
    result: dict[str, str] = {}
    meta = merge_shop_meta(rows)
    if meta.get(base_field):
        result["ar"] = meta[base_field]
    for r in rows:
        for k, v in r.items():
            m = re.match(rf"^{re.escape(base_field)}_([a-z]{{2}})$", k)
            if m and normalize_cell(v) and m.group(1) not in result:
                result[m.group(1)] = normalize_cell(v)
    return result


def build_menus_json_obj(grouped: dict[str, list[dict[str, str]]]) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for cid, rows in grouped.items():
        meta = merge_shop_meta(rows)
        items_list = []
        for r in rows:
            if not normalize_cell(r.get("item_name", "")):
                continue
            name_map = {"ar": normalize_cell(r.get("item_name", ""))}
            desc_map = {"ar": normalize_cell(r.get("description", ""))}
            cat_map = {"ar": normalize_cell(r.get("category", ""))}
            for k, v in r.items():
                if not normalize_cell(v):
                    continue
                if m := re.match(r"^item_name_([a-z]{2})$", k):
                    name_map[m.group(1)] = normalize_cell(v)
                elif m := re.match(r"^description_([a-z]{2})$", k):
                    desc_map[m.group(1)] = normalize_cell(v)
                elif m := re.match(r"^category_([a-z]{2})$", k):
                    cat_map[m.group(1)] = normalize_cell(v)

            avail_raw = normalize_cell(r.get("available", "TRUE")).upper()
            available = avail_raw not in ("FALSE", "0", "NO", "OFF")

            items_list.append({
                "category": cat_map,
                "name": name_map,
                "description": desc_map,
                "price": normalize_cell(r.get("price", "")),
                "available": available,
                "image": normalize_cell(r.get("image", "")),
                "dish_photo_file": normalize_cell(r.get("dish_photo_file", "")),
                "portion_size": normalize_cell(r.get("portion_size", "")),
            })

        out[cid] = {
            "client_id": cid,
            "shop_name": collect_lang_map(rows, "shop_name"),
            "tagline": collect_lang_map(rows, "tagline"),
            "currency": collect_lang_map(rows, "currency"),
            "accent_color": meta.get("accent_color", "#d97706"),
            "whatsapp": meta.get("whatsapp", ""),
            "items": items_list,
        }
    return out


def write_client_csv(out_path: Path, rows: list[dict[str, str]]) -> None:
    headers: list[str] = []
    for r in rows:
        for k in r.keys():
            if k not in headers:
                headers.append(k)
    with out_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=headers, extrasaction="ignore")
        writer.writeheader()
        for r in rows:
            writer.writerow({h: normalize_cell(r.get(h, "")) for h in headers})


def main() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    env_urls = split_sheet_urls(normalize_cell(os.environ.get("SHEET_CSV_URL", "")))
    urls = env_urls if env_urls else DEFAULT_SHEET_CSV_URLS

    records: list[dict[str, str]] = []
    for url in urls:
        try:
            csv_text = load_csv_with_fallback(url)
            batch = parse_csv_records(csv_text)
            records.extend(batch)
            print(f"[menu.py] Loaded {len(batch)} rows from {url}")
        except Exception as exc:
            print(f"[menu.py] Warning loading {url}: {exc}")

    if not records:
        records = load_xlsx_records(XLSX_DIR)
        print(f"[menu.py] Loaded {len(records)} rows from xlsx/ fallback.")

    if not records:
        print("[menu.py] No records found. Nothing written.")
        return

    grouped = group_by_client(records)
    client_ids = sorted(grouped.keys())

    for cid in client_ids:
        write_client_csv(DATA_DIR / f"{cid}.csv", grouped[cid])

    with (DATA_DIR / "clients.json").open("w", encoding="utf-8") as f:
        json.dump(client_ids, f, ensure_ascii=False, indent=2)

    menus_obj = build_menus_json_obj(grouped)
    with (DATA_DIR / "menus.json").open("w", encoding="utf-8") as f:
        json.dump(menus_obj, f, ensure_ascii=False, indent=2)

    print(f"[menu.py] Generated {len(client_ids)} client CSVs + clients.json + menus.json in {DATA_DIR}")


if __name__ == "__main__":
    main()
