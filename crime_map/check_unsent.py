import os
import sqlite3
import json
from pathlib import Path

DB_PATH = Path(__file__).with_name('crime_map_new.db')
if not DB_PATH.exists():
    print(f"DB not found at {DB_PATH}. Check DB_URL in .env or init_db() created a different file.")
    raise SystemExit(1)

con = sqlite3.connect(str(DB_PATH))
con.row_factory = sqlite3.Row
cur = con.cursor()
try:
    cur.execute("SELECT id, tg_user_id, category, description, address, lat, lon, sent_to_api, created_at FROM report ORDER BY id DESC LIMIT 200")
    rows = cur.fetchall()
    if not rows:
        print("No reports found in DB.")
    else:
        out = []
        for r in rows:
            out.append({
                'id': r['id'],
                'tg_user_id': r['tg_user_id'],
                'category': r['category'],
                'description': r['description'],
                'address': r['address'],
                'lat': r['lat'],
                'lon': r['lon'],
                'sent_to_api': bool(r['sent_to_api']),
                'created_at': r['created_at']
            })
        print(json.dumps(out, ensure_ascii=False, indent=2))
finally:
    con.close()
