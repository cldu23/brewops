// BrewOps frontend — vanilla JS, no dependencies, no build step.

async function fetchJSON(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.detail || `${response.status} ${response.statusText}`);
  }
  return response.json();
}

// ---- dashboard ----

function getRange() {
  const from = document.getElementById("filter-from").value;
  const to = document.getElementById("filter-to").value;
  return { from, to };
}

function rangeQuery() {
  const { from, to } = getRange();
  const params = new URLSearchParams();
  if (from) params.append("from", from);
  if (to) params.append("to", to);
  const query = params.toString();
  return query ? "?" + query : "";
}

function rangeIsActive() {
  const { from, to } = getRange();
  return from !== "" || to !== "";
}

function updateRangeLabels() {
  const { from, to } = getRange();
  const totalBrewsLabel = document.getElementById("total-brews-label");
  const brewsTodayLabel = document.getElementById("brews-today-label");
  const filterHint = document.getElementById("filter-hint");

  if (rangeIsActive()) {
    totalBrewsLabel.textContent = "brews in range";
    brewsTodayLabel.textContent = "brews on last active day in range";

    if (from && to) {
      filterHint.textContent = `Showing ${from} to ${to}`;
    } else if (from) {
      filterHint.textContent = `Showing from ${from}`;
    } else {
      filterHint.textContent = `Showing up to ${to}`;
    }
  } else {
    totalBrewsLabel.textContent = "brews total";
    brewsTodayLabel.textContent = "brews on last active day";
    filterHint.textContent = "";
  }
}


function renderDrinkBars(perDrink) {
  const container = document.getElementById("drink-bars");
  const emptyMessage = document.getElementById("drinks-empty");
  container.innerHTML = "";
  const max = Math.max(1, ...perDrink.map((d) => d.count));
  for (const drink of perDrink) {
    const row = document.createElement("div");
    row.className = "bar-row";
    row.innerHTML = `
      <span class="bar-label">${drink.label}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${(drink.count / max) * 100}%"></span></span>
      <span class="bar-count">${drink.count}</span>`;
    container.appendChild(row);
  }
  const total = perDrink.reduce((sum, d) => sum + d.count, 0);
  if (total === 0 && rangeIsActive()) {
    emptyMessage.removeAttribute("hidden");
  } else {
    emptyMessage.setAttribute("hidden", "");
  }
}

function renderTimeline(perDay) {
  const svg = document.getElementById("timeline");
  const emptyMessage = document.getElementById("timeline-empty");
  svg.innerHTML = "";
  if (perDay.length === 0) {
    emptyMessage.removeAttribute("hidden");
    svg.hidden = true;
    return;
  }
  emptyMessage.setAttribute("hidden", "");
  svg.hidden = false;
  const width = 600;
  const height = 130;
  const max = Math.max(...perDay.map((d) => d.count));
  const barWidth = width / perDay.length;
  perDay.forEach((day, i) => {
    const barHeight = (day.count / max) * (height - 10);
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", i * barWidth);
    rect.setAttribute("y", height - barHeight);
    rect.setAttribute("width", Math.max(0.5, barWidth - 0.6));
    rect.setAttribute("height", barHeight);
    rect.setAttribute("class", "timeline-bar");
    const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
    title.textContent = `${day.day}: ${day.count} brews`;
    rect.appendChild(title);
    svg.appendChild(rect);
  });
}

function renderMachineCards(healths, filtered) {
  const container = document.getElementById("machine-cards");
  container.innerHTML = "";
  for (const m of healths) {
    const card = document.createElement("div");
    card.className = "card";
    const brewLine = filtered
      ? `${m.brew_count} brews in range · last ${m.last_brew ? m.last_brew.slice(0, 16) : "never"}`
      : `${m.brew_count} brews · last ${m.last_brew ? m.last_brew.slice(0, 16) : "never"}`;
    const maintenance = m.last_maintenance
      ? `${m.last_maintenance.type} on ${m.last_maintenance.timestamp.slice(0, 10)}`
      : "none on record";
    const maintenanceLine = filtered
      ? `Last maintenance: ${maintenance} (all time)`
      : `Last maintenance: ${maintenance}`;
    const errorsLabel = filtered ? "Recent errors (all time):" : "Recent errors:";
    const errors = m.recent_errors.length
      ? `<p class="errors">${errorsLabel} ${m.recent_errors
          .map((e) => `${e.error_code || "?"} (${e.timestamp.slice(0, 10)})`)
          .join(", ")}</p>`
      : "";
    const specialty = m.specialty
      ? `<p>Specialty: ${m.specialty.label} (${m.specialty.count})</p>`
      : "";
    card.innerHTML = `
      <h3>${m.name}</h3>
      <p class="badge">${m.has_telemetry ? "telemetry" : "manual log"}</p>
      <p>${brewLine}</p>
      <p>${maintenanceLine}</p>
      ${specialty}
      ${errors}`;
    container.appendChild(card);
  }
}

let loadToken = 0;

async function loadDashboard() {
  const token = ++loadToken;
  const { from, to } = getRange();

  if (from && to && from > to) {
    document.getElementById("filter-hint").textContent = "'From' is after 'To'.";
    return;
  }

  try {
    const stats = await fetchJSON("/api/stats" + rangeQuery());
    if (token !== loadToken) return;
    document.getElementById("total-brews").textContent = stats.total_brews;
    const lastDay = stats.per_day[stats.per_day.length - 1];
    document.getElementById("brews-today").textContent = lastDay ? lastDay.count : 0;
    renderDrinkBars(stats.per_drink);
    renderTimeline(stats.per_day);

    const machines = await fetchJSON("/api/machines");
    if (token !== loadToken) return;
    document.getElementById("machine-count").textContent = machines.length;
    const healths = await Promise.all(machines.map((m) => fetchJSON(`/api/machines/${m.id}${rangeQuery()}`)));
    if (token !== loadToken) return;
    renderMachineCards(healths, rangeIsActive());
    updateRangeLabels();
  } catch (error) {
    if (token !== loadToken) return;
    document.getElementById("filter-hint").textContent = error.message;
  }
}

// ---- forms ----

function localNow() {
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  return now.toISOString().slice(0, 16); // datetime-local format
}

function fillSelect(select, items, valueKey, labelKey) {
  select.innerHTML = "";
  for (const item of items) {
    const option = document.createElement("option");
    option.value = item[valueKey];
    option.textContent = item[labelKey];
    select.appendChild(option);
  }
}

async function setupForms() {
  const machines = await fetchJSON("/api/machines");
  const drinks = await fetchJSON("/api/drink-types");
  fillSelect(document.getElementById("brew-machine"), machines, "id", "name");
  fillSelect(document.getElementById("brew-drink"), drinks, "name", "label");
  fillSelect(document.getElementById("maintenance-machine"), machines, "id", "name");
  document.getElementById("brew-timestamp").value = localNow();
  document.getElementById("maintenance-timestamp").value = localNow();

  document.getElementById("brew-form").addEventListener("submit", (event) =>
    submitForm(event, "/api/brews", "brew-message", () => ({
      machine_id: Number(document.getElementById("brew-machine").value),
      drink_type: document.getElementById("brew-drink").value,
      timestamp: document.getElementById("brew-timestamp").value,
    }))
  );

  document.getElementById("maintenance-form").addEventListener("submit", (event) =>
    submitForm(event, "/api/maintenance", "maintenance-message", () => ({
      machine_id: Number(document.getElementById("maintenance-machine").value),
      type: document.getElementById("maintenance-type").value,
      timestamp: document.getElementById("maintenance-timestamp").value,
      note: document.getElementById("maintenance-note").value || null,
    }))
  );
}

async function submitForm(event, url, messageId, buildPayload) {
  event.preventDefault();
  const message = document.getElementById(messageId);
  message.textContent = "";
  message.className = "message";
  try {
    await fetchJSON(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload()),
    });
    message.textContent = "Logged.";
    message.classList.add("ok");
    await loadDashboard();
  } catch (error) {
    message.textContent = error.message;
    message.classList.add("error");
  }
}

function setupFilter() {
  const filterFrom = document.getElementById("filter-from");
  const filterTo = document.getElementById("filter-to");
  const filterReset = document.getElementById("filter-reset");

  filterFrom.addEventListener("change", () => {
    loadDashboard().catch((error) => {
      document.getElementById("filter-hint").textContent = error.message;
    });
  });

  filterTo.addEventListener("change", () => {
    loadDashboard().catch((error) => {
      document.getElementById("filter-hint").textContent = error.message;
    });
  });

  filterReset.addEventListener("click", () => {
    filterFrom.value = "";
    filterTo.value = "";
    document.getElementById("filter-hint").textContent = "";
    loadDashboard();
  });
}

loadDashboard().catch((error) => {
  document.getElementById("total-brews").textContent = "!";
  console.error("Dashboard failed to load:", error);
});
setupForms().catch((error) => console.error("Form setup failed:", error));
setupFilter();
