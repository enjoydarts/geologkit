#!/usr/bin/env python3
"""Benchmark local SQLite query patterns for 30 days of telemetry. Not a D1 rows_read benchmark."""
import json
import os
import sqlite3
import tempfile
import time

RECORDS = 138_240
DAY_MS = 86_400_000
BASE_MS = 1_800_000_000_000

with tempfile.TemporaryDirectory(prefix="geologkit-benchmark-") as temp:
    path = os.path.join(temp, "telemetry.sqlite")
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=OFF")
    db.execute("PRAGMA synchronous=OFF")
    db.executescript("""
    CREATE TABLE telemetry_records(device_id TEXT NOT NULL,record_id TEXT NOT NULL,kind TEXT NOT NULL,
      observed_at_ms INTEGER,received_at_ms INTEGER NOT NULL,boot_id TEXT NOT NULL,monotonic_ms INTEGER NOT NULL,
      time_quality TEXT NOT NULL,digest TEXT NOT NULL,payload_json TEXT NOT NULL,
      PRIMARY KEY(device_id,record_id));
    CREATE INDEX telemetry_by_time ON telemetry_records(device_id,kind,observed_at_ms,record_id);
    """)
    rows = []
    for i in range(RECORDS):
        kind = "location" if i % 3 == 0 else ("environment" if i % 3 == 1 else "health")
        offset = i * (30 * DAY_MS // RECORDS)
        day = offset // DAY_MS
        observed = BASE_MS + offset
        data = json.dumps({"i": i, "kind": kind}, separators=(",", ":"))
        rows.append(("synthetic-device", f"boot-{day:02d}-{i:06d}", kind, observed,
                     observed + 1000, "synthetic-boot", offset, "estimated", "synthetic", data))
    start = time.perf_counter()
    db.executemany("INSERT INTO telemetry_records VALUES(?,?,?,?,?,?,?,?,?,?)", rows)
    db.commit()
    insert_ms = (time.perf_counter() - start) * 1000

    def timed_range(label, days):
        lo, hi = BASE_MS + (30 - days) * DAY_MS, BASE_MS + 30 * DAY_MS
        sql = "SELECT record_id,observed_at_ms FROM telemetry_records WHERE device_id=? AND kind=? AND observed_at_ms>=? AND observed_at_ms<? ORDER BY observed_at_ms,record_id LIMIT ?"
        start = time.perf_counter()
        result = db.execute(sql, ("synthetic-device", "location", lo, hi, 1000)).fetchall()
        elapsed = (time.perf_counter() - start) * 1000
        plan = [r[3] for r in db.execute("EXPLAIN QUERY PLAN " + sql, ("synthetic-device", "location", lo, hi, 1000))]
        return {"range": label, "returned": len(result), "elapsed_ms": round(elapsed, 3), "plan": plan}

    ranges = [timed_range("1d", 1), timed_range("7d", 7), timed_range("30d", 30)]
    cursor_sql = "SELECT record_id,observed_at_ms FROM telemetry_records WHERE device_id=? AND kind='location' AND observed_at_ms>=? AND observed_at_ms<? AND (observed_at_ms,record_id)>(?,?) ORDER BY observed_at_ms,record_id LIMIT ?"
    lo, hi, cursor, cursor_id, page_size, page_count = BASE_MS, BASE_MS + 30 * DAY_MS, 0, "", 500, 0
    start = time.perf_counter()
    while True:
        page = db.execute(cursor_sql, ("synthetic-device", lo, hi, cursor, cursor_id, page_size)).fetchall()
        if not page:
            break
        cursor, cursor_id = page[-1][1], page[-1][0]
        page_count += 1
    cursor_ms = (time.perf_counter() - start) * 1000
    cursor_plan = [r[3] for r in db.execute("EXPLAIN QUERY PLAN " + cursor_sql, ("synthetic-device", lo, hi, 0, "", page_size))]
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    db.close()
    print(json.dumps({"record_count": RECORDS, "synthetic_span_days": 30, "insert_ms": round(insert_ms, 1),
      "ranges": ranges, "cursor": {"page_size": page_size, "pages": page_count, "elapsed_ms": round(cursor_ms, 1), "plan": cursor_plan},
      "database_bytes": os.path.getsize(path), "note": "Local SQLite only. These numbers do not represent Cloudflare D1 meta.rows_read or latency."}, indent=2))
