import os
import sqlite3
import httpx
from pathlib import Path

DB_PATH = Path(__file__).with_name('crime_map_new.db')
if not DB_PATH.exists():
    print(f"DB not found at {DB_PATH}.")
    raise SystemExit(1)

con = sqlite3.connect(str(DB_PATH))
con.row_factory = sqlite3.Row
cur = con.cursor()
cur.execute("SELECT id, address FROM report WHERE sent_to_api=0 ORDER BY id ASC")
rows = cur.fetchall()
if not rows:
    print("No unsent reports found.")
else:
    print(f"Found {len(rows)} unsent reports. Testing geocoding via Nominatim:")
    client = httpx.Client(timeout=20, headers={"User-Agent":"CrimeMapBot/1.0"})
    for r in rows:
        addr = (r['address'] or '').strip()
        if not addr:
            print(f"- id={r['id']}: no address to geocode")
            continue
        params = {"q": addr + ", Усть-Каменогорск", "format":"json", "limit":1}
        try:
            resp = client.get('https://nominatim.openstreetmap.org/search', params=params)
            data = resp.json()
            if data:
                lat = data[0].get('lat'); lon = data[0].get('lon')
                print(f"- id={r['id']}: geocoded -> lat={lat}, lon={lon}")
            else:
                print(f"- id={r['id']}: no geocoding result for '{addr}'")
        except Exception as e:
            print(f"- id={r['id']}: geocode error: {e}")

con.close()
