/* Snowfall Alert: Uttarakhand snow watch. Plain JS, no build step. */
(function () {
  "use strict";

  const API = "https://api.open-meteo.com/v1/forecast";
  const REFRESH_MS = 15 * 60 * 1000;      // auto-refresh every 15 minutes (Open-Meteo updates current conditions every 15 min)
  const RETRY_MS = [60 * 1000, 3 * 60 * 1000, 10 * 60 * 1000]; // back-off after a failed refresh
  const BATCH = 20;                         // coordinates per API request
  const TIMEOUT_MS = 20000;
  const CACHE_KEY = "snowfall-alert.v1";
  const TZ = "Asia/Kolkata";

  const PLACES = (window.PLACES || []).map((p, i) => ({ ...p, id: i }));
  const LEVELS = ["none", "low", "medium", "high"];
  const LEVEL_LABEL = { none: "None", low: "Low", medium: "Medium", high: "High" };
  const TYPE_LABEL = { hill: "Hill station", pilgrim: "Pilgrimage", trek: "Trek & peak", town: "Town" };
  const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);

  const state = {
    data: {},            // id -> { current, days[] }
    updatedAt: null,     // ms timestamp of the last successful fetch
    loading: false,
    failures: 0,
    timer: null,
    filters: { q: "", region: "all", type: "all", sort: "snow", snowOnly: false, view: "list" },
    open: new Set(),
  };

  const $ = (s) => document.querySelector(s);
  const el = {
    list: $("#list"), status: $("#status"), refresh: $("#refreshBtn"), error: $("#errorBanner"),
    search: $("#search"), sort: $("#sort"), snowOnly: $("#snowOnly"), count: $("#resultCount"),
    highlights: $("#highlights"), live: $("#liveDot"), liveLabel: $("#liveLabel"), mapWrap: $("#mapWrap"), placeCount: $("#placeCount"),
  };
  el.placeCount.textContent = PLACES.length;

  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const round = (n) => (n == null || isNaN(n) ? "–" : Math.round(n));
  const fmtCm = (cm) => (cm >= 10 ? Math.round(cm) : cm >= 1 ? cm.toFixed(1).replace(/\.0$/, "") : cm.toFixed(1));
  const timeFmt = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", timeZone: TZ });
  const dayFmt = new Intl.DateTimeFormat("en-IN", { weekday: "short", timeZone: "UTC" });
  const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

  function dayName(iso, idx) {
    if (idx === 0) return "Today";
    if (idx === 1) return "Tmrw";
    return dayFmt.format(new Date(iso + "T00:00:00Z"));
  }

  // Open-Meteo returns local IST times like "2026-12-12T21:15".
  function asOf(iso) {
    const [, hh, mm] = iso.match(/T(\d\d):(\d\d)/) || [];
    if (!hh) return "";
    const h = +hh % 12 || 12;
    return `${h}:${mm} ${+hh < 12 ? "am" : "pm"}`;
  }

  function whenTxt(day) {
    return day.idx === 0 ? "today" : day.idx === 1 ? "tomorrow" : "on " + dayName(day.time, day.idx);
  }

  function weatherIcon(code, isDay = 1) {
    if (code == null) return "·";
    if (SNOW_CODES.has(code)) return "❄️";
    if (code === 0) return isDay ? "☀️" : "🌙";
    if (code <= 2) return isDay ? "🌤️" : "☁️";
    if (code === 3) return "☁️";
    if (code === 45 || code === 48) return "☁️";
    if (code >= 95) return "⛈️";
    if (code >= 51 && code <= 67) return "🌧️";
    if (code >= 80 && code <= 82) return "🌦️";
    return "☁️";
  }

  function weatherText(code) {
    const t = {
      0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Freezing fog",
      51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 56: "Freezing drizzle", 57: "Freezing drizzle",
      61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
      71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains", 80: "Showers", 81: "Showers",
      82: "Heavy showers", 85: "Snow showers", 86: "Heavy snow showers", 95: "Thunderstorm", 96: "Thunderstorm, hail", 99: "Thunderstorm, hail",
    };
    return t[code] || "—";
  }

  /* Snow chance for one day, from snowfall (cm), chance of precipitation (%),
     the day's weather code and its temperatures. */
  function snowChance(d) {
    const s = d.snow || 0;
    const p = d.prob == null ? (s > 0 ? 50 : 0) : d.prob;
    const snowy = SNOW_CODES.has(d.code);
    let level = "none";
    if ((s >= 5 && p >= 50) || s >= 10) level = "high";
    else if ((s >= 1 && p >= 30) || s >= 3) level = "medium";
    else if (s >= 0.1 || snowy) level = "low";
    else if (d.precip > 0 && p >= 40 && d.tmin <= 0 && d.tmax <= 4) level = "low"; // cold and wet: flurries possible
    const rank = LEVELS.indexOf(level);
    return { level, rank, score: rank * 1000 + s * 10 + p / 10 };
  }

  // ---------- data ----------
  function buildUrl(batch) {
    const q = new URLSearchParams({
      latitude: batch.map((p) => p.lat).join(","),
      longitude: batch.map((p) => p.lon).join(","),
      elevation: batch.map((p) => p.elev).join(","),
      current: "temperature_2m,apparent_temperature,weather_code,snow_depth,wind_speed_10m,is_day",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,snowfall_sum,precipitation_sum,precipitation_probability_max",
      timezone: TZ,
      forecast_days: "7",
    });
    return API + "?" + q.toString();
  }

  async function fetchJson(url) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) {
        let reason = "";
        try { reason = (await res.json()).reason || ""; } catch (_) { /* not JSON */ }
        throw new Error("HTTP " + res.status + (reason ? ": " + reason : ""));
      }
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  function parse(r) {
    const d = r.daily || {};
    const days = (d.time || []).map((time, i) => {
      const day = {
        time,
        code: d.weather_code?.[i],
        tmax: d.temperature_2m_max?.[i],
        tmin: d.temperature_2m_min?.[i],
        snow: d.snowfall_sum?.[i] ?? 0,
        precip: d.precipitation_sum?.[i] ?? 0,
        prob: d.precipitation_probability_max?.[i],
      };
      day.chance = snowChance(day);
      return day;
    });
    const c = r.current || {};
    return {
      current: {
        temp: c.temperature_2m, feels: c.apparent_temperature, code: c.weather_code,
        depth: c.snow_depth, wind: c.wind_speed_10m, isDay: c.is_day, time: c.time,
      },
      days,
    };
  }

  async function fetchAll() {
    const batches = [];
    for (let i = 0; i < PLACES.length; i += BATCH) batches.push(PLACES.slice(i, i + BATCH));
    const results = await Promise.allSettled(batches.map(async (b) => {
      let json;
      try { json = await fetchJson(buildUrl(b)); }
      catch (e) { json = await fetchJson(buildUrl(b)); } // one retry per batch
      const arr = Array.isArray(json) ? json : [json];
      if (arr.length !== b.length) throw new Error("Unexpected response size");
      return b.map((p, i) => [p.id, parse(arr[i])]);
    }));
    const fresh = {};
    let failed = 0, lastErr = null;
    results.forEach((r) => {
      if (r.status === "fulfilled") r.value.forEach(([id, v]) => (fresh[id] = v));
      else { failed++; lastErr = r.reason; }
    });
    return { fresh, failed, total: batches.length, lastErr };
  }

  function saveCache() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ updatedAt: state.updatedAt, data: state.data })); } catch (_) { /* storage full or blocked */ }
  }
  function loadCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (c && c.data && c.updatedAt) { state.data = c.data; state.updatedAt = c.updatedAt; return true; }
    } catch (_) { /* ignore broken cache */ }
    return false;
  }

  async function refresh(manual = false) {
    if (state.loading) return;
    state.loading = true;
    clearTimeout(state.timer);
    el.refresh.classList.add("spinning");
    el.refresh.disabled = true;
    setLive("loading");
    setStatus(manual ? "Refreshing…" : (state.updatedAt ? "Updating…" : "Loading forecasts…"));
    let next = REFRESH_MS;
    try {
      if (!navigator.onLine) throw new Error("You appear to be offline");
      const { fresh, failed, total, lastErr } = await fetchAll();
      if (failed === total) throw lastErr || new Error("No data");
      Object.assign(state.data, fresh);
      state.updatedAt = Date.now();
      state.failures = 0;
      state.ok = true;
      saveCache();
      if (failed) showError(`Some places could not be updated (${failed} of ${total} requests failed); showing their last saved forecast.`, false);
      else hideError();
    } catch (e) {
      state.failures++;
      state.ok = false;
      next = RETRY_MS[Math.min(state.failures - 1, RETRY_MS.length - 1)];
      const has = Object.keys(state.data).length > 0;
      const why = e && e.name === "AbortError" ? "the weather service took too long to answer" : (e && e.message) || "unknown error";
      showError(`Couldn't fetch new forecasts (${esc(why)}). ${has ? "Showing the last saved data. " : ""}Trying again in ${Math.round(next / 60000)} min.`, true);
    } finally {
      state.loading = false;
      state.nextAt = Date.now() + next;
      state.timer = setTimeout(() => refresh(false), next);
      el.refresh.classList.remove("spinning");
      el.refresh.disabled = false;
      render();
      tickStatus();
    }
  }

  // ---------- status ----------
  function setStatus(text) { el.status.textContent = text; }
  function setLive(mode) {
    el.live.className = "live-dot " + mode;
    el.liveLabel.textContent = { live: "Live", stale: "Out of date", loading: "Updating", offline: "Offline" }[mode] || "";
  }
  function tickStatus() {
    if (state.loading) return;
    // Timers pause while a laptop sleeps or a tab is in the background: catch up if overdue.
    if (state.nextAt && Date.now() > state.nextAt + 30000 && document.visibilityState === "visible") { refresh(false); return; }
    if (!state.updatedAt) { setLive(navigator.onLine ? "stale" : "offline"); setStatus("No data yet"); return; }
    const agoMs = Date.now() - state.updatedAt;
    const ago = Math.max(0, Math.floor(agoMs / 60000));
    const leftS = Math.max(0, Math.round((state.nextAt - Date.now()) / 1000));
    const agoTxt = ago === 0 ? "just now" : ago === 1 ? "1 min ago" : ago + " min ago";
    const nextTxt = leftS < 60 ? `${leftS} s` : `${Math.ceil(leftS / 60)} min`;
    setLive(!navigator.onLine ? "offline" : state.ok === false || agoMs > REFRESH_MS * 2 ? "stale" : "live");
    setStatus(`Updated ${timeFmt.format(state.updatedAt)} IST (${agoTxt}) · next update in ${nextTxt}`);
  }
  setInterval(tickStatus, 15000);

  function showError(html, withRetry) {
    el.error.innerHTML = `<span>${html}</span>` + (withRetry ? ` <button type="button" class="btn small" id="retryBtn">Try now</button>` : "");
    el.error.hidden = false;
    const b = document.getElementById("retryBtn");
    if (b) b.addEventListener("click", () => refresh(true));
  }
  function hideError() { el.error.hidden = true; el.error.innerHTML = ""; }

  // ---------- derived ----------
  function summary(p) {
    const d = state.data[p.id];
    if (!d) return null;
    let best = null, total = 0, firstSnow = -1;
    d.days.forEach((day, i) => {
      total += day.snow || 0;
      if (!best || day.chance.score > best.chance.score) best = { ...day, idx: i };
      if (firstSnow < 0 && day.chance.rank > 0) firstSnow = i;
    });
    return { ...d, best, total, firstSnow };
  }

  function visiblePlaces() {
    const f = state.filters;
    const q = f.q.trim().toLowerCase();
    let rows = PLACES.map((p) => ({ p, s: summary(p) }))
      .filter(({ p }) => f.region === "all" || p.region === f.region)
      .filter(({ p }) => f.type === "all" || p.type === f.type)
      .filter(({ p }) => !q || (p.name + " " + p.district + " " + (p.note || "") + " " + p.region).toLowerCase().includes(q))
      .filter(({ s }) => !f.snowOnly || (s && s.best && s.best.chance.rank > 0));
    const v = (x, k) => (x.s ? k(x.s) : -Infinity);
    const sorters = {
      snow: (a, b) => v(b, (s) => s.best.chance.score) - v(a, (s) => s.best.chance.score) || v(b, (s) => s.total) - v(a, (s) => s.total) || b.p.elev - a.p.elev,
      total: (a, b) => v(b, (s) => s.total) - v(a, (s) => s.total) || b.p.elev - a.p.elev,
      cold: (a, b) => v(b, (s) => -(s.current.temp ?? 99)) - v(a, (s) => -(s.current.temp ?? 99)),
      elev: (a, b) => b.p.elev - a.p.elev,
      name: (a, b) => a.p.name.localeCompare(b.p.name),
    };
    rows.sort(sorters[f.sort] || sorters.snow);
    return rows;
  }

  // ---------- render ----------
  function render() {
    renderHighlights();
    renderList();
    if (state.filters.view === "map") renderMap();
  }

  function renderHighlights() {
    const all = PLACES.map((p) => ({ p, s: summary(p) })).filter((x) => x.s);
    if (!all.length) { el.highlights.innerHTML = ""; return; }
    const snowy = all.filter((x) => x.s.best.chance.rank > 0);
    const snowingNow = all.filter((x) => SNOW_CODES.has(x.s.current.code));
    const top = [...all].sort((a, b) => b.s.total - a.s.total)[0];
    const coldest = [...all].sort((a, b) => (a.s.current.temp ?? 99) - (b.s.current.temp ?? 99))[0];
    const soonest = snowy.filter((x) => x.s.firstSnow >= 0).sort((a, b) => a.s.firstSnow - b.s.firstSnow || b.s.best.chance.score - a.s.best.chance.score)[0];
    const hill = all.filter((x) => x.p.type === "hill").sort((a, b) => b.s.best.chance.score - a.s.best.chance.score)[0];
    const card = (label, big, sub, id) => `
      <button class="hl" type="button" ${id != null ? `data-jump="${id}"` : ""}>
        <span class="hl-label">${label}</span>
        <span class="hl-big">${big}</span>
        <span class="hl-sub">${sub}</span>
      </button>`;
    el.highlights.innerHTML = [
      card("Snowing right now", `${snowingNow.length}<small> / ${all.length}</small>`,
        snowingNow.length ? esc(snowingNow.sort((a, b) => b.p.elev - a.p.elev).slice(0, 3).map((x) => x.p.name).join(", ")) + (snowingNow.length > 3 ? "…" : "") : "no snow falling at the moment",
        snowingNow.length ? snowingNow[0].p.id : null),
      card("Snow expected this week", `${snowy.length}<small> / ${all.length}</small>`, "places with some chance of snow", null),
      top && top.s.total > 0
        ? card("Most snow (7 days)", esc(top.p.name), `about ${fmtCm(top.s.total)} cm in total`, top.p.id)
        : card("Most snow (7 days)", "—", "no snowfall in the forecast", null),
      coldest ? card("Coldest right now", esc(coldest.p.name), `${round(coldest.s.current.temp)}°C at ${coldest.p.elev.toLocaleString("en-IN")} m`, coldest.p.id) : "",
      hill && hill.s.best.chance.rank > 0
        ? card("Best hill-station bet", esc(hill.p.name), `${LEVEL_LABEL[hill.s.best.chance.level]} ${whenTxt(hill.s.best)}${hill.s.best.snow > 0 ? `, ${fmtCm(hill.s.best.snow)} cm` : ""}`, hill.p.id)
        : soonest ? card("Next snow", esc(soonest.p.name), dayName(soonest.s.days[soonest.s.firstSnow].time, soonest.s.firstSnow), soonest.p.id) : "",
    ].join("");
  }

  function dayCell(day, i) {
    const c = day.chance;
    const amt = day.snow >= 0.1 ? `${fmtCm(day.snow)} cm` : c.level === "none" ? "" : "flurries";
    const prob = day.prob == null ? "" : `${day.prob}%`;
    const title = `${dayName(day.time, i)} ${dateFmt.format(new Date(day.time + "T00:00:00Z"))}: ${weatherText(day.code)}, ${round(day.tmin)}° to ${round(day.tmax)}°C, snow chance ${LEVEL_LABEL[c.level]}${day.snow >= 0.1 ? ` (${fmtCm(day.snow)} cm)` : ""}, ${prob || "?"} chance of precipitation`;
    return `
      <li class="day lvl-${c.level}" title="${esc(title)}">
        <span class="d-name">${dayName(day.time, i)}</span>
        <span class="d-icon" aria-hidden="true">${weatherIcon(day.code)}</span>
        <span class="d-temp"><b>${round(day.tmax)}°</b> ${round(day.tmin)}°</span>
        <span class="d-snow">${LEVEL_LABEL[c.level]}</span>
        <span class="d-amt">${amt || "&nbsp;"}</span>
        <span class="d-prob" aria-label="chance of precipitation">${prob ? "💧" + prob : "&nbsp;"}</span>
        <span class="sr-only">${esc(title)}</span>
      </li>`;
  }

  function placeCard({ p, s }) {
    if (!s) {
      return `<article class="card loading" id="place-${p.id}"><header><h2>${esc(p.name)}</h2><p class="meta">${esc(p.district)} · ${p.elev.toLocaleString("en-IN")}&nbsp;m</p></header><div class="skeleton"></div></article>`;
    }
    const c = s.current, best = s.best;
    const depthCm = c.depth != null ? Math.round(c.depth * 100) : 0;
    const bestTxt = best.chance.rank > 0
      ? `${LEVEL_LABEL[best.chance.level]} chance of snow ${whenTxt(best)}${best.snow >= 0.1 ? ` · ~${fmtCm(best.snow)} cm` : ""}`
      : "No snow expected this week";
    return `
      <article class="card lvl-${best.chance.level}" id="place-${p.id}">
        <header>
          <div>
            <h2>${esc(p.name)}</h2>
            <p class="meta">${esc(p.district)} · ${esc(p.region)} · ${p.elev.toLocaleString("en-IN")}&nbsp;m</p>
            <p class="tags"><span class="tag">${TYPE_LABEL[p.type] || ""}</span>${p.note ? `<span class="tag soft">${esc(p.note)}</span>` : ""}</p>
          </div>
          <div class="now">
            <span class="now-temp">${round(c.temp)}<sup>°C</sup></span>
            ${SNOW_CODES.has(c.code) ? `<span class="snowing-now">❄ Snowing now</span>` : ""}
            <span class="now-desc"><span class="now-icon" aria-hidden="true">${weatherIcon(c.code, c.isDay)}</span> ${weatherText(c.code)}</span>
            <span class="now-feels">Feels ${round(c.feels)}° · wind ${round(c.wind)} km/h</span>
            ${c.time ? `<span class="now-asof">Now, as of ${asOf(c.time)} IST</span>` : ""}
          </div>
        </header>
        <p class="best"><span class="badge lvl-${best.chance.level}">${LEVEL_LABEL[best.chance.level]}</span> ${bestTxt}${s.total >= 0.1 ? ` <span class="total">· week total ${fmtCm(s.total)} cm</span>` : ""}</p>
        ${depthCm >= 1 ? `<p class="ground">⛄ About ${depthCm} cm of snow on the ground</p>` : ""}
        <ol class="days" aria-label="7-day forecast for ${esc(p.name)}">${s.days.map(dayCell).join("")}</ol>
      </article>`;
  }

  function renderList() {
    const rows = visiblePlaces();
    const loaded = rows.filter((r) => r.s).length;
    el.count.textContent = rows.length
      ? `${rows.length} place${rows.length === 1 ? "" : "s"}${loaded < rows.length && state.updatedAt ? ` (${rows.length - loaded} without data)` : ""}`
      : "";
    el.list.innerHTML = rows.length ? rows.map(placeCard).join("") : `<p class="empty">No places match. Try clearing the search or filters.</p>`;
  }

  // ---------- map ----------
  let map = null, markerLayer = null;
  const LEVEL_COLOR = { high: "#6d4aff", medium: "#1f7ae0", low: "#38bdf8", none: "#94a3b8" };
  function renderMap() {
    if (!window.L) {
      el.mapWrap.querySelector("#map").innerHTML = `<p class="empty">The map could not load. The list still works.</p>`;
      return;
    }
    if (!map) {
      map = L.map("map", { scrollWheelZoom: false }).setView([30.1, 79.2], 8);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 13, minZoom: 6,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);
      markerLayer = L.layerGroup().addTo(map);
    }
    setTimeout(() => map.invalidateSize(), 50);
    markerLayer.clearLayers();
    const rows = visiblePlaces();
    const pts = [];
    rows.forEach(({ p, s }) => {
      const lvl = s ? s.best.chance.level : "none";
      const m = L.circleMarker([p.lat, p.lon], {
        radius: lvl === "high" ? 10 : lvl === "medium" ? 8.5 : 7,
        color: "#fff", weight: 1.5, fillColor: LEVEL_COLOR[lvl], fillOpacity: 0.95,
      });
      const body = s
        ? `<strong>${esc(p.name)}</strong> <span class="pop-meta">${p.elev.toLocaleString("en-IN")}&nbsp;m</span><br>
           Now ${round(s.current.temp)}°C, ${weatherText(s.current.code)}<br>
           Snow: <b>${LEVEL_LABEL[lvl]}</b>${s.total >= 0.1 ? ` · ${fmtCm(s.total)} cm this week` : ""}<br>
           <div class="pop-days">${s.days.map((d, i) => `<span class="pd lvl-${d.chance.level}" title="${LEVEL_LABEL[d.chance.level]}">${dayName(d.time, i).slice(0, 3)}</span>`).join("")}</div>
           <a href="#place-${p.id}" data-jump="${p.id}">Show forecast ↓</a>`
        : `<strong>${esc(p.name)}</strong><br>No data yet`;
      m.bindPopup(body);
      m.bindTooltip(p.name, { direction: "top", offset: [0, -6] });
      m.addTo(markerLayer);
      pts.push([p.lat, p.lon]);
    });
    if (pts.length && !map._fitted) { map.fitBounds(pts, { padding: [24, 24] }); map._fitted = true; }
  }

  // ---------- controls ----------
  function jumpTo(id) {
    setView("list");
    // make sure it's visible: clear filters that would hide it
    const rows = visiblePlaces();
    if (!rows.some((r) => r.p.id === +id)) {
      Object.assign(state.filters, { q: "", region: "all", type: "all", snowOnly: false });
      el.search.value = ""; el.snowOnly.checked = false;
      syncChips(); renderList();
    }
    const card = document.getElementById("place-" + id);
    if (card) {
      card.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
      card.classList.add("flash");
      setTimeout(() => card.classList.remove("flash"), 1600);
    }
  }

  function syncChips() {
    document.querySelectorAll("[data-region]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.region === state.filters.region)));
    document.querySelectorAll("[data-type]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.type === state.filters.type)));
    document.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === state.filters.view)));
  }

  function setView(v) {
    state.filters.view = v;
    el.mapWrap.hidden = v !== "map";
    syncChips();
    if (v === "map") renderMap();
  }

  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-region],[data-type],[data-view],[data-jump]");
    if (!t) return;
    if (t.dataset.jump != null) { e.preventDefault(); if (map) map.closePopup(); jumpTo(t.dataset.jump); return; }
    if (t.dataset.view) { setView(t.dataset.view); return; }
    if (t.dataset.region) state.filters.region = t.dataset.region;
    if (t.dataset.type) state.filters.type = t.dataset.type;
    syncChips(); render();
  });
  let searchT;
  el.search.addEventListener("input", () => {
    clearTimeout(searchT);
    searchT = setTimeout(() => { state.filters.q = el.search.value; render(); }, 120);
  });
  el.sort.addEventListener("change", () => { state.filters.sort = el.sort.value; render(); });
  el.snowOnly.addEventListener("change", () => { state.filters.snowOnly = el.snowOnly.checked; render(); });
  el.refresh.addEventListener("click", () => refresh(true));

  // Keep it fresh when the tab comes back or the connection returns.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && (!state.updatedAt || Date.now() - state.updatedAt > REFRESH_MS)) refresh(false);
    else tickStatus();
  });
  window.addEventListener("online", () => refresh(false));
  window.addEventListener("offline", () => showError("You're offline. Showing the last saved forecasts; they'll update when you reconnect.", false));

  // ---------- falling snow ----------
  (function snow() {
    const cv = document.getElementById("snowfall");
    if (!cv || matchMedia("(prefers-reduced-motion: reduce)").matches) { if (cv) cv.remove(); return; }
    const ctx = cv.getContext("2d");
    let w, h, flakes;
    function size() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const box = cv.parentElement.getBoundingClientRect();
      w = cv.width = box.width * dpr; h = cv.height = box.height * dpr;
      cv.style.width = box.width + "px"; cv.style.height = box.height + "px";
      const n = Math.round(Math.min(70, box.width / 18));
      flakes = Array.from({ length: n }, () => ({ x: Math.random() * w, y: Math.random() * h, r: (Math.random() * 1.8 + 0.6) * dpr, v: Math.random() * 0.6 + 0.3, d: Math.random() * Math.PI * 2 }));
    }
    function frame() {
      if (document.visibilityState === "visible") {
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = "rgba(255,255,255,0.8)";
        ctx.beginPath();
        for (const f of flakes) {
          f.y += f.v * (f.r * 0.6); f.d += 0.01; f.x += Math.sin(f.d) * 0.4;
          if (f.y > h) { f.y = -5; f.x = Math.random() * w; }
          ctx.moveTo(f.x, f.y); ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      requestAnimationFrame(frame);
    }
    size(); addEventListener("resize", size); requestAnimationFrame(frame);
  })();

  // ---------- start ----------
  if (loadCache()) {
    state.nextAt = Date.now();
    render();
    setStatus(`Showing saved forecast from ${timeFmt.format(state.updatedAt)} IST · updating…`);
  } else {
    render(); // skeleton cards
  }
  refresh(false);

  // Exposed for debugging in the console.
  window.snowfallAlert = { state, refresh, snowChance };
})();
