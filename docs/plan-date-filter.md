# Plan: dashboard date-range filter (ticket 005)

Target file once approved: `docs/plan-date-filter.md` (identical content).
Audience: a fresh session with no context. Do the steps in order. Line numbers are approximate, so search by function name.

## 0. Background (read this first)
BrewOps is a FastAPI + SQLite app for office coffee machines. Code is in `src/brewops/`. Run it with `uv run start` (http://localhost:8123). Seed data: `uv run seed`. Tests: `uv run pytest`.

The dashboard shows all-time numbers only. Goal: the user picks a date range and the numbers and charts follow it (`tickets/005-date-filter.md`).

Data flow today:
- `src/brewops/frontend/app.js` `loadDashboard()` calls `GET /api/stats`, then `GET /api/machines`, then `GET /api/machines/{id}` per machine. None take parameters.
- `src/brewops/api/main.py`: routes `stats` (~line 332) and `machine_health` (~line 342) call `get_stats` and `get_machine_health` in `src/brewops/db/queries.py` (~lines 178 and 207).
- Timestamps in the DB are naive local text, `'YYYY-MM-DD HH:MM:SS'` (`brew_events.timestamp`, `maintenance_events.timestamp`). No timezone, no `T`, no `Z`.
- Seed data covers 2026-04-01 to 2026-07-04. Today is 2026-12-08, so the default must stay "no filter".

## 1. Decisions (already made, do not change)
- **Default = no filter.** With no params everything behaves exactly as today. No "last N days" presets.
- **Query params** on `GET /api/stats` and `GET /api/machines/{machine_id}`: `from` and `to`, both optional, both `YYYY-MM-DD`, both inclusive (the whole `to` day is included).
- **Follows the range:** `total_brews`, `per_drink`, `per_day`, and per machine `brew_count` and `specialty`.
- **Stays all-time:** `last_brew`, `last_maintenance`, `recent_errors`, and the "machines" tile.
- Dates are naive local. Never convert via UTC.

## 2. Step 1 — queries (`src/brewops/db/queries.py`)

2a. Add a helper near the top:
```python
def _range_bounds(date_from, date_to):
    """Return (start, end_exclusive): 'YYYY-MM-DD HH:MM:SS' strings or None each.
    The end is midnight of the day AFTER date_to, so the whole end day is included."""
```
- `start = f"{date_from} 00:00:00"` if `date_from` else `None`.
- `end = (date.fromisoformat(date_to) + timedelta(days=1)).isoformat() + " 00:00:00"` if `date_to` else `None`.

2b. `get_stats(conn)` becomes `get_stats(conn, date_from=None, date_to=None)`. It runs three queries:
- `total_brews`: add `WHERE timestamp >= ?` and/or `timestamp < ?`, only for the bounds that are set.
- `per_drink`: it LEFT JOINs `drink_types` to `brew_events`. **Put the range conditions in the join's `ON` clause** (`AND be.timestamp >= ? AND be.timestamp < ?`), **not in `WHERE`**. A `WHERE` turns it into an inner join and drinks with zero brews disappear. Every drink must still appear with count 0 (`tests/test_db.py` ~line 178 asserts `cappuccino` is 0).
- `per_day`: `SELECT DATE(timestamp) AS day, COUNT(*) ... GROUP BY DATE(timestamp) ORDER BY day`, with the same `WHERE` as `total_brews`.
- Build the optional clauses and params as two lists. Never format dates into the SQL string. Always use `?` placeholders.

2c. `get_machine_health(conn, machine_id)` becomes `get_machine_health(conn, machine_id, date_from=None, date_to=None)`.
- Apply the range to `brew_count` and `specialty` only.
- Leave `last_brew`, `last_maintenance` and `recent_errors` untouched.
- `specialty` stays `None` and `brew_count` is 0 when there are no brews in range.

Calls without the new args must return identical results to today.

## 3. Step 2 — API (`src/brewops/api/main.py`)

3a. Add a dependency:
```python
def date_range(
    date_from: str | None = Query(None, alias="from"),
    date_to: str | None = Query(None, alias="to"),
):
```
- `from` is a Python keyword, hence the `alias`.
- Treat an empty string (`?from=`) as not set.
- Validate with `date.fromisoformat`. On failure raise `HTTPException(422, "'from' and 'to' must be YYYY-MM-DD")`. (A string `detail` matters: `fetchJSON` in `app.js` shows `body.detail` as the error message.)
- If both are set and `date_from > date_to`, raise `HTTPException(422, "'from' must not be after 'to'")`.
- Return `(date_from, date_to)`.
- **Do not reuse `parse_timestamp`.** It rejects future dates, and a future end date is valid here.

3b. Use it in the `stats` and `machine_health` routes (`Depends(date_range)`) and pass the values to the query functions. Keep the existing 404 for an unknown machine. `/api/machines` and `/api/drink-types` stay unchanged.

3c. `scripts/setup_check.py` and `scripts/lab_a_check.py` call `/api/stats` with no params and must keep working.

## 4. Step 3 — frontend

### 4a. `src/brewops/frontend/index.html`
1. Add a filter bar as the **first child of `<section id="dashboard">`**, above `<div class="stat-tiles">`:
```html
<div class="filter-bar">
  <label for="filter-from">From</label>
  <input type="date" id="filter-from">
  <label for="filter-to">To</label>
  <input type="date" id="filter-to">
  <button type="button" id="filter-reset">Reset</button>
  <p id="filter-hint" class="hint" role="status"></p>
</div>
```
   - Both inputs start empty, which means all-time. Native date inputs only, no library. `tests/test_frontend.py` forbids any `http://` or `https://` string in the frontend files.
   - Use the existing `.hint` class (already used for the "Log a brew" paragraph).
2. Give the tile labels ids, so JS can change them:
   - `<span class="tile-label" id="total-brews-label">brews total</span>`
   - `<span class="tile-label" id="brews-today-label">brews on last active day</span>`
3. Under the "Brews over time" `<svg id="timeline">` add: `<p id="timeline-empty" class="hint" hidden>No brews in this range.</p>`.
4. Under `<div id="drink-bars">` add: `<p id="drinks-empty" class="hint" hidden>No brews in this range.</p>`.

### 4b. `src/brewops/frontend/app.js` — function by function
There are no tests for this file beyond static string checks, so follow this list exactly.

**New: `getRange()`** (put it in the `// ---- dashboard ----` section)
- Returns `{ from, to }` read from `#filter-from` and `#filter-to` `.value`. Each is `""` or a raw `YYYY-MM-DD` string.
- Never create a `Date` from these strings and never call `toISOString()` on them (UTC parsing shifts the day).

**New: `rangeQuery()`**
- Uses `getRange()` and `URLSearchParams`. Includes `from` and/or `to` only when non-empty.
- Returns `""` when neither is set, otherwise `"?" + params.toString()`.

**New: `rangeIsActive()`**
- Returns true if either input is non-empty.

**New: `updateRangeLabels()`**
- If a range is active:
  - `#total-brews-label` becomes "brews in range".
  - `#brews-today-label` becomes "brews on last active day in range".
  - `#filter-hint` becomes "Showing 2026-06-01 to 2026-06-02". With only `from` it says "Showing from 2026-06-01", with only `to` it says "Showing up to 2026-06-02".
- Otherwise: restore "brews total" and "brews on last active day", and clear the hint.

**Changed: `loadDashboard()`** (currently fetches `/api/stats`, `/api/machines`, `/api/machines/{id}` with no params)
- At the top, read `const { from, to } = getRange();`. If both are set and `from > to` (plain string comparison works for `YYYY-MM-DD`):
  - set `#filter-hint` to "'From' is after 'To'." and `return` without calling the API. Old numbers stay on screen.
- Change `fetchJSON("/api/stats")` to `fetchJSON("/api/stats" + rangeQuery())`.
- Change `` fetchJSON(`/api/machines/${m.id}`) `` to `` fetchJSON(`/api/machines/${m.id}${rangeQuery()}`) ``.
- Leave `fetchJSON("/api/machines")` unchanged. `#machine-count` is not filtered.
- Call `updateRangeLabels()` after the stats arrive and the DOM is updated.
- `#brews-today` logic stays: last entry of `per_day`, or 0 if empty.
- Stale responses: keep a module-level counter `let loadToken = 0;`. Do `const token = ++loadToken;` at the start, and after every `await` check `if (token !== loadToken) return;` so a slow earlier request cannot overwrite a newer one.
- Pass the range into `renderMachineCards` (see below).

**Changed: `renderTimeline(perDay)`** (currently `svg.innerHTML = ""; if (perDay.length === 0) return;`, which leaves a blank chart)
- Keep clearing the SVG.
- If `perDay.length === 0`: show `#timeline-empty` (remove its `hidden` attribute), hide the `<svg>` (`svg.hidden = true`, or set `svg.style.display = "none"`), and return.
- Otherwise: hide `#timeline-empty`, show the `<svg>`, and draw bars as today.
- **Do not put the message inside the SVG as `<text>`.** The SVG has `preserveAspectRatio="none"` and `viewBox="0 0 600 130"`, which stretches content non-uniformly, so SVG text would be distorted. Use the HTML `<p>`.

**Changed: `renderDrinkBars(perDrink)`**
- Keep the rows as today (all drinks, zero counts, `Math.max(1, ...)` already guards divide-by-zero).
- After building the rows, compute `total = sum of counts`. Show `#drinks-empty` only when `total === 0 && rangeIsActive()`, otherwise hide it.

**Changed: `renderMachineCards(healths)`**
- Add a parameter `filtered` (boolean) and pass `rangeIsActive()` from `loadDashboard()`.
- When `filtered` is true:
  - the brews line reads `${m.brew_count} brews in range · last ${...}` (the "last" part is all-time),
  - the "Last maintenance" line gets ` (all time)` appended,
  - the "Recent errors" line label becomes "Recent errors (all time):".
- Keep `Specialty: ${m.specialty.label} (${m.specialty.count})` exactly as is. `tests/test_frontend.py` asserts the `"Specialty:"` string exists. With `specialty === null` it renders nothing, as today.

**New: `setupFilter()`** (called once at the bottom of the file, next to `loadDashboard()` and `setupForms()`)
- On `change` of `#filter-from` and `#filter-to`: call `loadDashboard()` and catch errors (write `error.message` to `#filter-hint`, never replace `#total-brews` with "!").
- On click of `#filter-reset`: set both input values to `""`, clear `#filter-hint`, call `loadDashboard()`.

**Unchanged on purpose**
- `submitForm`: it already calls `loadDashboard()` after a successful POST, and `loadDashboard()` reads the inputs, so the range is kept. Do not clear the inputs there.
- `setupForms`, `fillSelect`, `localNow`, `fetchJSON`.
- The initial `loadDashboard().catch(...)` at the bottom (its "!" fallback is fine for the first load).

**Optional (skip unless trivial):** read `?from=&to=` from `location.search` into the inputs on page load, and write them back with `history.replaceState` in `loadDashboard()`.

### 4c. What the per-day chart does when the range has zero brews
- The API returns 200 with `per_day: []`, `total_brews: 0`, and `per_drink` with every drink at 0.
- `renderTimeline([])` clears the SVG, hides it, and shows the HTML message "No brews in this range." in its place (previously it silently left an empty box).
- When brews appear again, the SVG is shown and the message hidden.
- The total tile shows 0, "brews on last active day in range" shows 0, the drink bars are all zero with "No brews in this range." underneath, and machine cards show "0 brews in range" with no specialty line.

### 4d. Other edge cases
- **from after to:** the client blocks it and shows the hint, so the server never gets that request. The server also returns 422 for direct calls.
- **Only one side set:** valid. `from` alone means "that day onward", `to` alone means "up to and including that day".
- **Range outside the data (e.g. 2027) or in the far past:** same as the empty range.
- **Days with no brews inside a non-empty range:** `per_day` omits them and the timeline draws one bar per returned day, so gaps are compressed. Accepted for v1. If you want to fix it, zero-fill client-side only when both ends are set, using local date arithmetic (`new Date(y, m-1, d)`, never UTC).
- **Brew logged outside the active range:** it won't appear in the numbers, which is expected. The range stays set.

### 4e. `src/brewops/frontend/style.css`
- `.filter-bar`: `display:flex; flex-wrap:wrap; align-items:center; gap:.5rem;` with a margin below it like the other panels.
- `#filter-hint` takes `flex-basis:100%` (or `margin:0`) so it sits on its own line.
- The existing `.form-panel select, input` rule (~lines 403-416) is scoped to the log forms, so give `.filter-bar input[type="date"]` its own padding, border and font.
- Check the media queries at ~lines 482 and 502 so the bar wraps and does not overflow on narrow screens.

## 5. Step 4 — tests
Existing tests must pass unchanged.

`tests/test_db.py` (see `test_stats_math` ~line 166):
- Partial range: `total_brews`, `per_drink`, `per_day` are filtered.
- Inclusive end day: a brew at `2026-06-02 15:30:00` counts when `date_to="2026-06-02"`.
- Single-day range (`from == to`).
- Empty range: `total_brews == 0`, `per_day == []`, and `per_drink` still lists every drink with 0.
- `get_machine_health` with a range: `brew_count` and `specialty` follow it, and `last_brew`, `last_maintenance` and `recent_errors` don't.

`tests/test_api.py` (the `db` fixture seeds brews on 2026-06-01 (x2) and 2026-06-02):
- `/api/stats?from=2026-06-02` gives 1. `?to=2026-06-01` gives 2. `?from=2026-06-01&to=2026-06-02` gives 3.
- An empty range returns 200 with zeros.
- `?from=banana` gives 422. `?from=2026-06-03&to=2026-06-01` gives 422.
- `/api/machines/{id}?from=...` is filtered. An unknown id is still 404.
- No params: same result as before.

`tests/test_frontend.py` (static checks only, there is no JS runner):
- `index.html` contains `filter-from`, `filter-to`, `filter-reset`, `timeline-empty`.
- `app.js` contains `rangeQuery` and `filter-reset`.
- Don't break the existing assertions (`loadDashboard`, `"Specialty:"`, no `http(s)://` strings).

## 6. Verification checklist
1. `uv run pytest` passes.
2. `uv run seed && uv run start`, open http://localhost:8123.
3. With no dates set, the numbers match what the dashboard showed before the change.
4. From = To = 2026-06-01: the total tile, drink bars, timeline (one bar) and machine-card brew counts shrink. Last brew, last maintenance and errors on the cards do not change, and say "(all time)".
5. `curl 'localhost:8123/api/stats?from=2026-06-01&to=2026-06-01'`: `total_brews` equals the number of brews on that day (cross-check with `sqlite3`), which proves the end day is included.
6. A range in 2027: zeros, the timeline shows "No brews in this range." instead of a chart, and there are no console errors. Then pick a valid range again and confirm the chart returns.
7. From after To: hint message, no request fires in the network tab, old numbers stay. `curl '...?from=2026-06-03&to=2026-06-01'` returns 422.
8. Pick a range, then log a brew. The dashboard reloads and the range is still set.
9. Reset restores the all-time numbers and the original labels.
10. Change the dates quickly several times: the final screen matches the final inputs (the `loadToken` guard).

## 7. Out of scope
Presets, URL state (optional only), one endpoint instead of per-machine fetches, filtering maintenance data, an index on `maintenance_events.timestamp`.
