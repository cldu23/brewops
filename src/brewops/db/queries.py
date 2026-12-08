"""Read and write queries. All timestamps are naive local time strings."""

import sqlite3
from datetime import date, timedelta
from typing import Any


def _range_bounds(date_from: str | None, date_to: str | None) -> tuple[str | None, str | None]:
    """Return (start, end_exclusive): 'YYYY-MM-DD HH:MM:SS' strings or None each.
    The end is midnight of the day AFTER date_to, so the whole end day is included."""
    start = f"{date_from} 00:00:00" if date_from else None
    end = (date.fromisoformat(date_to) + timedelta(days=1)).isoformat() + " 00:00:00" if date_to else None
    return start, end


def get_machines(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT id, name, floor, has_telemetry FROM machines ORDER BY id")
    return [dict(r) | {"has_telemetry": bool(r["has_telemetry"])} for r in rows]


def get_machine(conn: sqlite3.Connection, machine_id: int) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT id, name, floor, has_telemetry FROM machines WHERE id = ?", (machine_id,)
    ).fetchone()
    if row is None:
        return None
    return dict(row) | {"has_telemetry": bool(row["has_telemetry"])}


def get_drink_types(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT id, name, label FROM drink_types ORDER BY id")
    return [dict(r) for r in rows]


def drink_type_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute("SELECT 1 FROM drink_types WHERE name = ?", (name,)).fetchone()
    return row is not None


def insert_brew(
    conn: sqlite3.Connection,
    machine_id: int,
    drink_type: str,
    timestamp: str,
    duration_s: float,
    temp_c: float,
    source: str,
) -> int:
    cur = conn.execute(
        """
        INSERT INTO brew_events (machine_id, drink_type, timestamp, duration_s, temp_c, source)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (machine_id, drink_type, timestamp, duration_s, temp_c, source),
    )
    return cur.lastrowid


def insert_maintenance(
    conn: sqlite3.Connection,
    machine_id: int,
    type: str,
    timestamp: str,
    note: str | None = None,
    error_code: str | None = None,
) -> int:
    cur = conn.execute(
        """
        INSERT INTO maintenance_events (machine_id, type, timestamp, note, error_code)
        VALUES (?, ?, ?, ?, ?)
        """,
        (machine_id, type, timestamp, note, error_code),
    )
    return cur.lastrowid


def get_stats(conn: sqlite3.Connection, date_from: str | None = None, date_to: str | None = None) -> dict[str, Any]:
    """Dashboard numbers: totals, per-drink, per-day."""
    start, end = _range_bounds(date_from, date_to)

    # total_brews
    where_clauses = []
    params = []
    if start:
        where_clauses.append("timestamp >= ?")
        params.append(start)
    if end:
        where_clauses.append("timestamp < ?")
        params.append(end)
    where_sql = " AND ".join(where_clauses)
    total_query = "SELECT COUNT(*) AS n FROM brew_events"
    if where_sql:
        total_query += " WHERE " + where_sql
    total = conn.execute(total_query, params).fetchone()["n"]

    # per_drink - range conditions go in the ON clause to preserve zero-count drinks
    join_conditions = "be.drink_type = dt.name"
    if start:
        join_conditions += " AND be.timestamp >= ?"
    if end:
        join_conditions += " AND be.timestamp < ?"
    drink_params = []
    if start:
        drink_params.append(start)
    if end:
        drink_params.append(end)
    per_drink = [
        dict(r)
        for r in conn.execute(
            f"""
            SELECT dt.name, dt.label, COUNT(be.id) AS count
            FROM drink_types dt
            LEFT JOIN brew_events be ON {join_conditions}
            GROUP BY dt.id
            ORDER BY dt.id
            """,
            drink_params
        )
    ]

    # per_day
    per_day_where = []
    per_day_params = []
    if start:
        per_day_where.append("timestamp >= ?")
        per_day_params.append(start)
    if end:
        per_day_where.append("timestamp < ?")
        per_day_params.append(end)
    per_day_where_sql = " AND ".join(per_day_where)
    per_day_query = """
            SELECT DATE(timestamp) AS day, COUNT(*) AS count
            FROM brew_events"""
    if per_day_where_sql:
        per_day_query += " WHERE " + per_day_where_sql
    per_day_query += """
            GROUP BY DATE(timestamp)
            ORDER BY day
            """
    per_day = [
        dict(r)
        for r in conn.execute(per_day_query, per_day_params)
    ]
    return {"total_brews": total, "per_drink": per_drink, "per_day": per_day}


def get_machine_health(conn: sqlite3.Connection, machine_id: int, date_from: str | None = None, date_to: str | None = None) -> dict[str, Any] | None:
    """Machine card: brew activity plus maintenance history."""
    machine = get_machine(conn, machine_id)
    if machine is None:
        return None

    start, end = _range_bounds(date_from, date_to)

    # brew_count - filtered by date range
    brew_where = []
    brew_params = [machine_id]
    brew_where.append("machine_id = ?")
    if start:
        brew_where.append("timestamp >= ?")
        brew_params.append(start)
    if end:
        brew_where.append("timestamp < ?")
        brew_params.append(end)
    brew_where_sql = " AND ".join(brew_where)

    brew_count_result = conn.execute(
        f"""
        SELECT COUNT(*) AS count
        FROM brew_events WHERE {brew_where_sql}
        """,
        brew_params,
    ).fetchone()

    # last_brew - all-time, not filtered
    last_brew_result = conn.execute(
        """
        SELECT MAX(timestamp) AS last_brew
        FROM brew_events WHERE machine_id = ?
        """,
        (machine_id,),
    ).fetchone()

    # specialty - most common drink in range (ties broken alphabetically by name)
    specialty_params = [machine_id]
    specialty_where = ["b.machine_id = ?"]
    if start:
        specialty_where.append("b.timestamp >= ?")
        specialty_params.append(start)
    if end:
        specialty_where.append("b.timestamp < ?")
        specialty_params.append(end)
    specialty_where_sql = " AND ".join(specialty_where)

    specialty_row = conn.execute(
        f"""
        SELECT dt.label, COUNT(*) AS count
        FROM brew_events b
        JOIN drink_types dt ON dt.name = b.drink_type
        WHERE {specialty_where_sql}
        GROUP BY dt.id
        ORDER BY count DESC, dt.name ASC
        LIMIT 1
        """,
        specialty_params,
    ).fetchone()

    # last_maintenance and recent_errors - all-time, not filtered
    last_maintenance = conn.execute(
        """
        SELECT type, timestamp, note, error_code
        FROM maintenance_events
        WHERE machine_id = ? AND type != 'error'
        ORDER BY timestamp DESC LIMIT 1
        """,
        (machine_id,),
    ).fetchone()
    recent_errors = [
        dict(r)
        for r in conn.execute(
            """
            SELECT timestamp, error_code, note
            FROM maintenance_events
            WHERE machine_id = ? AND type = 'error'
            ORDER BY timestamp DESC LIMIT 5
            """,
            (machine_id,),
        )
    ]

    return machine | {
        "brew_count": brew_count_result["count"],
        "last_brew": last_brew_result["last_brew"],
        "specialty": {"label": specialty_row["label"], "count": specialty_row["count"]} if specialty_row else None,
        "last_maintenance": dict(last_maintenance) if last_maintenance else None,
        "recent_errors": recent_errors,
    }
