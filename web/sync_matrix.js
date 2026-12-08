/* Sync Matrix renderer.
 *
 * Draws a payload produced by python/export_payload.py. Built to live in an
 * iframe: fills its frame, redraws on resize, and takes data two ways.
 *
 * Two ways to choose what to draw:
 *   - Library mode (default): read a manifest (live/index.json) listing every
 *     matrix, locality and day, and show Matrix/Locality/Date dropdowns. The
 *     last locality is Demo (generated sample windows, labelled DEMO DATA).
 *   - Single-file mode: data=<url> draws exactly that payload, no dropdowns.
 *
 * URL parameters
 *   manifest=<url>  Read this manifest instead of live/index.json.
 *   matrix=<id>     Initial matrix (default: first in the manifest).
 *   locality=<id>   Initial locality (default: first for that matrix; demo for
 *                   the demo data). Each
 *                   file is one locality and one day; the Locality dropdown
 *                   only appears when a matrix has more than one.
 *   date=<Y-M-D>    Initial day (default: newest for that locality).
 *   controls=0      Hide the dropdowns (e.g. the dashboard drives selection itself).
 *   daylight=0      Start with day/night shading switched off (toolbar switch).
 *   group=<id>      Y-axis grouping, e.g. group=provider, when the payload offers
 *                   alternatives ("Group by" control; default: the payload's own).
 *   icodmark=1      Draw the ICOD line and hatch the period after it (off by
 *                   default; ICOD is always shown in the badge and footer).
 *   data=<url>      Single-file mode. Works with a relative path, GitHub Pages
 *                   or raw.githubusercontent.com.
 *   refresh=<sec>   Re-fetch interval in seconds (default 0 = fetch once); in
 *                   library mode new days in the manifest appear in the dropdown.
 *   title=0         Hide the title block (the dashboard panel has its own header).
 *   theme=dark      Dark palette (default light).
 *   origin=<url>    Dashboard origin trusted for postMessage in both directions.
 *                   Without it only same-origin messages are accepted or sent.
 *
 * postMessage protocol
 *   in : {type: "sync-matrix:data", payload: {...}}       replace the data
 *   in : {type: "sync-matrix:select", matrix, locality, date}  choose from the manifest
 *   in : {type: "sync-matrix:export", format: "png"|"svg"}  download the chart
 *   out: {type: "sync-matrix:ready"}                       sent once on load
 *   out: {type: "sync-matrix:selection", matrix, locality, date}  selection changed
 *   out: {type: "sync-matrix:event-click", event: {...}}  user clicked an event
 *   out: {type: "sync-matrix:collection-request", demonstration: true, request: {...}}
 *        "Submit Collection Request" in a pinned popup (a demonstration:
 *        nothing is sent anywhere else; see COLLECTION REQUEST below)
 *
 * Clicking an access pins its popup (Esc, × or a click elsewhere closes it).
 * "How windows are calculated" (toolbar, or the footer when the toolbar is
 * hidden) explains the payload's own pass rules, row by row.
 */

(function () {
  "use strict";

  //============================================================================
  // CONFIGURATION
  //============================================================================

  const params = new URLSearchParams(window.location.search);
  const options = {
    dataUrl: params.get("data"),
    manifestUrl: params.get("manifest") || "live/index.json",
    showControls: params.get("controls") !== "0",
    showDaylight: params.get("daylight") !== "0",
    grouping: params.get("group"),
    showIcodMark: params.get("icodmark") === "1",
    refreshSeconds: Math.max(0, Number(params.get("refresh")) || 0),
    showTitle: params.get("title") !== "0",
    trustedOrigin: params.get("origin") || window.location.origin,
  };
  if (params.get("theme")) document.documentElement.dataset.theme = params.get("theme");

  const LAYOUT = {
    titleHeight: 42,
    axisHeight: 22,
    groupStripWidth: 18,
    labelGap: 8,
    marginRight: 14,
    rowMin: 18,
    rowMax: 44,
    bannerHeight: 24,
    footerHeight: 26,
    hourLabelGap: 6,
    nowTagHeight: 20, // the NOW tag's slot above the hour labels (only on today's chart)
    seclabHeight: 18, // the security label banner, at the very top and bottom
  };
  // Event boxes: colour = the group the row is shown in (phenomenology, or e.g.
  // provider under Group by Provider), so a strip and its boxes always match;
  // status = style (dash and fill), from the payload's status_styles. Neutral
  // ColorBrewer Greys when a group has no colour. Provenance stays per
  // phenomenology (the popup uses the row's phenomenology).
  const NEUTRAL = { color: "#525252", tint: "#d9d9d9" };

  const parseTime = d3.utcParse("%Y-%m-%dT%H:%M:%SZ");
  const formatTick = d3.utcFormat("%H%MZ");
  const formatFull = d3.utcFormat("%d %b %Y %H%MZ");
  const formatIcod = d3.utcFormat("%d %b %Y @ %H%MZ");
  const formatIcodShort = d3.utcFormat("%d %b %H%MZ");
  // ICOD age on exports (text, so the readable end of each colour): RdYlGn
  // green and red, Oranges for ageing (RdYlGn's amber is too light for text),
  // red for a missing ICOD; demo and unrated payloads stay ink.
  const EXPORT_ICOD_INK = { fresh: "#1a9850", ageing: "#d94801", stale: "#d73027", missing: "#cb181d" };
  const ICOD_MEANING = "ICOD (Information Cut-Off Date): when the data was grabbed. " +
    "Anything received after it is not reflected in this matrix.";

  const container = d3.select("#sync-matrix");
  const statusEl = container.select(".sm-status");
  const tooltip = d3.select(".sm-tooltip");

  const toolbar = d3.select(".sm-toolbar");
  const matrixSelect = d3.select("#sm-matrix");
  const localitySelect = d3.select("#sm-locality");
  const localityPicker = d3.select("#sm-locality-picker");
  const dateSelect = d3.select("#sm-date");
  const olderButton = d3.select("#sm-older");
  const newerButton = d3.select("#sm-newer");
  const formatDateOption = d3.utcFormat("%a %d %b %Y");
  const parseDay = d3.utcParse("%Y-%m-%d");

  let current = null;     // last good payload, already parsed
  let manifest = null;    // library mode only
  let selection = { matrix: params.get("matrix"), locality: params.get("locality"), date: params.get("date") };
  let dataUrl = options.dataUrl;
  let dataSource = options.dataUrl; // shown on exported images as provenance

  //============================================================================
  // DATA
  //============================================================================

  function parsePayload(raw) {
    if (!raw || !raw.window || !Array.isArray(raw.groups)) {
      throw new Error("Payload is missing window or groups");
    }
    const t = (s) => {
      const d = parseTime(s);
      if (!d) throw new Error("Bad timestamp: " + s);
      return d;
    };
    return {
      ...raw,
      window: { ...raw.window, start: t(raw.window.start), end: t(raw.window.end) },
      icod: raw.icod ? t(raw.icod) : null,
      events: (raw.events || []).map((e) => ({ ...e, start: t(e.start), end: t(e.end) })),
      daylight: raw.daylight && raw.daylight.elevations ? {
        ...raw.daylight,
        sun: Object.fromEntries(Object.entries(raw.daylight.sun || {}).map(([k, v]) => [k, t(v)])),
      } : null,
      markers: (raw.markers || []).map((m) => ({ ...m, time: t(m.time) })),
      banners: (raw.banners || []).map((b) => ({ ...b, start: t(b.start), end: t(b.end) })),
      status_styles: raw.status_styles || {},
    };
  }

  function setPayload(raw) {
    unpinTooltip();
    try {
      current = parsePayload(raw);
      setStatus("");
      render();
    } catch (err) {
      showError("Could not read payload: " + err.message);
    }
  }

  async function fetchJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  }

  async function fetchPayload() {
    if (!dataUrl) return;
    const requested = dataUrl;
    try {
      const raw = await fetchJson(requested);
      // Ignore a slow response for a selection the user has already left.
      if (requested === dataUrl) setPayload(raw);
    } catch (err) {
      showError("Could not load " + requested + " (" + err.message + ")");
    }
  }

  //============================================================================
  // LIBRARY MODE: MANIFEST + DROPDOWNS
  //============================================================================

  async function loadManifest() {
    const raw = await fetchJson(options.manifestUrl);
    if (!raw || !Array.isArray(raw.matrices) || !raw.matrices.length) {
      throw new Error("manifest lists no matrices");
    }
    manifest = raw;
  }

  function matrixById(id) {
    return manifest.matrices.find((m) => m.id === id) || manifest.matrices[0];
  }

  function localityById(matrix, id) {
    return matrix.localities.find((l) => l.id === id) || matrix.localities[0];
  }

  // Each file is one matrix, one locality, one day. Changing one choice keeps
  // the others where that combination exists, else falls back to the first
  // locality and to today (or the newest day if today has no file).
  function select(want, { notify = true } = {}) {
    const matrix = matrixById(want.matrix);
    const locality = localityById(matrix, want.locality);
    const today = new Date().toISOString().slice(0, 10);
    const day = locality.dates.find((d) => d.date === want.date) ||
      locality.dates.find((d) => d.date === today) || locality.dates[0];
    selection = { matrix: matrix.id, locality: locality.id, date: day.date };

    // Manifest paths are relative to the manifest, not to this page.
    dataUrl = new URL(day.file, new URL(options.manifestUrl, window.location.href)).href;
    dataSource = new URL(dataUrl).pathname;

    updateControls();
    rememberSelection();
    if (notify) postToParent({ type: "sync-matrix:selection", ...selection });
    fetchPayload();
  }

  function currentDates() {
    return localityById(matrixById(selection.matrix), selection.locality).dates;
  }

  function updateControls() {
    if (!manifest) return;
    const matrix = matrixById(selection.matrix);
    const dates = currentDates();

    matrixSelect.selectAll("option").data(manifest.matrices, (m) => m.id).join("option")
      .attr("value", (m) => m.id)
      .text((m) => m.label || m.title);
    matrixSelect.property("value", matrix.id);

    localitySelect.selectAll("option").data(matrix.localities, (l) => l.id).join("option")
      .attr("value", (l) => l.id)
      .text((l) => l.name + (l.demo ? " (generated sample)" : l.timezone ? " (" + l.timezone + ")" : ""));
    localitySelect.property("value", selection.locality);
    // Only worth a dropdown when this matrix has more than one locality.
    localityPicker.attr("hidden", matrix.localities.length > 1 ? null : true);

    const today = new Date().toISOString().slice(0, 10);
    dateSelect.selectAll("option").data(dates, (d) => d.date).join("option")
      .attr("value", (d) => d.date)
      .text((d) => formatDateOption(parseDay(d.date)) + (d.date === today ? " (today)" : "") +
        " · " + d.events + " events" +
        (d.icod ? " · ICOD " + formatIcodShort(parseTime(d.icod)) : " · no ICOD"));
    dateSelect.property("value", selection.date);

    // Dates are newest first, so "older" moves down the list.
    const i = dates.findIndex((d) => d.date === selection.date);
    olderButton.property("disabled", i >= dates.length - 1);
    newerButton.property("disabled", i <= 0);
  }

  function stepDate(delta) {
    const dates = currentDates();
    const i = dates.findIndex((d) => d.date === selection.date) + delta;
    if (i >= 0 && i < dates.length) select({ ...selection, date: dates[i].date });
  }

  function rememberSelection() {
    // Reflect the choice in the URL so a reload or shared link opens the same view.
    const url = new URL(window.location.href);
    for (const key of ["matrix", "locality", "date"]) url.searchParams.set(key, selection[key]);
    window.history.replaceState(null, "", url);
  }

  matrixSelect.on("change", (ev) => select({ ...selection, matrix: ev.target.value }));
  localitySelect.on("change", (ev) => select({ ...selection, locality: ev.target.value }));
  dateSelect.on("change", (ev) => select({ ...selection, date: ev.target.value }));
  olderButton.on("click", () => stepDate(1));
  newerButton.on("click", () => stepDate(-1));

  async function refresh() {
    if (manifest) {
      try {
        await loadManifest();
        updateControls(); // new days appear; the current view stays put
      } catch (err) {
        showError("Could not reload " + options.manifestUrl + " (" + err.message + ")");
      }
    }
    fetchPayload();
  }

  function setStatus(text) {
    statusEl.classed("error-banner", false).text(text);
  }

  function showError(text) {
    // Keep drawing the last good payload; just flag the failure in a corner.
    statusEl.classed("error-banner", Boolean(current)).text(text);
    console.error("[sync-matrix]", text);
  }

  //============================================================================
  // RENDER
  //============================================================================

  function measureLabelWidth(labels, className = "sm-row-label") {
    const probe = container.append("svg").attr("width", 0).attr("height", 0);
    let max = 0;
    probe.selectAll("text").data(labels).join("text")
      .attr("class", className).text((d) => d)
      .each(function () { max = Math.max(max, this.getBBox().width); });
    probe.remove();
    return Math.ceil(max);
  }

  function render() {
    if (!current) return;
    const p = current;
    const node = container.node();
    const width = node.clientWidth;
    const height = node.clientHeight;
    if (width < 50 || height < 50) return;

    container.select("svg.sm-root").remove();

    //--------------------------------------------------------------------------
    // Layout
    //--------------------------------------------------------------------------

    // The Y-axis grouping chosen in the "Group by" control (same rows either way).
    const groups = activeGroups(p);
    const rows = groups.flatMap((g) => g.rows.map((r) => ({ ...r, group: g })));
    const bannerLevels = p.banners.length ? d3.max(p.banners, (b) => b.level) + 1 : 0;

    // Group-only matrices (e.g. Simplified: one row per group) show just the group
    // bar with a horizontal label; sub-group matrices (Abstracted) show a narrow
    // rotated group strip plus a label per row.
    const groupOnly = groups.every((g) => g.rows.length === 1);
    const stripWidth = groupOnly
      ? measureLabelWidth(groups.map((g) => g.label), "sm-group-label") + 2 * LAYOUT.labelGap
      : LAYOUT.groupStripWidth;

    const left = stripWidth + LAYOUT.labelGap +
      (groupOnly ? 0 : measureLabelWidth(rows.map((r) => r.label)) + LAYOUT.labelGap);
    const right = LAYOUT.marginRight;
    // The security label banner: the highest label drawn, top and bottom (payloads without labels have none).
    const seclab = highestSeclab(p);
    const seclabSlot = seclab ? LAYOUT.seclabHeight : 0;
    const bottom = bannerLevels * LAYOUT.bannerHeight + LAYOUT.footerHeight + seclabSlot;
    const plotWidth = Math.max(100, width - left - right);

    // Every hour is labelled ("0000Z", "0100Z", ...). When the frame is too narrow
    // for them side by side, the labels turn vertical instead of being dropped.
    const hours = d3.utcHour.range(p.window.start, p.window.end);
    const hourLabelWidth = measureLabelWidth(hours.map(formatTick), "sm-axis-label");
    const rotateHours = plotWidth / Math.max(hours.length, 1) < hourLabelWidth + LAYOUT.hourLabelGap;
    const axisHeight = rotateHours ? hourLabelWidth + 12 : LAYOUT.axisHeight;

    // NOW gets its own slot above the hour labels, so it never covers one.
    const now = new Date();
    const showNow = now >= p.window.start && now <= p.window.end;
    const nowSlot = showNow ? LAYOUT.nowTagHeight : 0;
    const top = seclabSlot + (options.showTitle ? LAYOUT.titleHeight : 6) + nowSlot + axisHeight;
    const rowHeight = Math.max(LAYOUT.rowMin,
      Math.min(LAYOUT.rowMax, (height - top - bottom) / Math.max(rows.length, 1)));
    const plotHeight = rowHeight * rows.length;
    let svgHeight = top + plotHeight + bottom;

    const x = d3.scaleUtc().domain([p.window.start, p.window.end]).range([0, plotWidth]);
    const rowY = new Map(rows.map((r, i) => [r.id, i * rowHeight]));

    const svg = container.append("svg")
      .attr("class", "sm-root")
      .attr("width", width)
      .attr("height", svgHeight)
      .attr("role", "img")
      .attr("aria-label", (p.title || "Sync Matrix") + ", " + p.events.length + " events");

    //--------------------------------------------------------------------------
    // Title
    //--------------------------------------------------------------------------

    if (options.showTitle) {
      const title = svg.append("g").attr("transform", `translate(${left + plotWidth / 2},${seclabSlot})`);
      title.append("text").attr("class", "sm-title").attr("text-anchor", "middle").attr("y", 17).text(p.title || "");
      title.append("text").attr("class", "sm-subtitle").attr("text-anchor", "middle").attr("y", 33).text(p.subtitle || "");
    }

    const plot = svg.append("g").attr("transform", `translate(${left},${top})`);

    //--------------------------------------------------------------------------
    // Time axis: a label on every hour; the grid below keeps the finer ticks
    //--------------------------------------------------------------------------

    const tickMinutes = p.window.tick_minutes || 30;
    const ticks = d3.utcMinute.every(tickMinutes).range(p.window.start, p.window.end);

    const axis = plot.append("g").attr("class", "sm-axis")
      .call(d3.axisTop(x).tickValues(hours).tickFormat(formatTick).tickSize(4).tickPadding(3));
    if (rotateHours) {
      axis.selectAll("text")
        .attr("transform", "rotate(-90)")
        .attr("x", 7).attr("y", 0).attr("dy", "0.35em")
        .attr("text-anchor", "start");
    }

    //--------------------------------------------------------------------------
    // Background: night/twilight shading, grid, group dividers
    //--------------------------------------------------------------------------

    plot.append("rect").attr("class", "sm-plot-bg").attr("width", plotWidth).attr("height", plotHeight);
    updateDaylightToggle(p);
    updateGroupingControl(p);
    if (p.daylight && options.showDaylight) drawDaylight(svg, plot, p, x, plotWidth, plotHeight);

    // After ICOD the picture may be incomplete: hatch from the ICOD to the window end.
    // Off by default to keep the chart simple; ICOD stays in the badge and footer.
    const afterIcod = options.showIcodMark && p.icod && p.icod < p.window.end;
    if (afterIcod) {
      const hatch = svg.append("defs").append("pattern")
        .attr("id", "sm-hatch").attr("patternUnits", "userSpaceOnUse")
        .attr("width", 8).attr("height", 8).attr("patternTransform", "rotate(45)");
      hatch.append("line").attr("class", "sm-hatch-line").attr("x1", 0).attr("x2", 0).attr("y1", 0).attr("y2", 8);
      const hx = Math.max(0, x(p.icod));
      plot.append("rect")
        .attr("x", hx).attr("width", plotWidth - hx)
        .attr("y", 0).attr("height", plotHeight)
        .attr("fill", "url(#sm-hatch)")
        .append("title").text("After ICOD: data received after " + formatIcod(p.icod) + " is not reflected.");
    }

    const grid = plot.append("g").attr("class", "sm-grid");
    grid.selectAll("line.v").data(ticks).join("line")
      .attr("class", (d) => "v" + (d.getUTCMinutes() === 0 ? " hour" : ""))
      .attr("x1", (d) => x(d)).attr("x2", (d) => x(d))
      .attr("y1", 0).attr("y2", plotHeight);
    grid.selectAll("line.h").data(d3.range(1, rows.length)).join("line")
      .attr("class", "h")
      .attr("x1", 0).attr("x2", plotWidth)
      .attr("y1", (i) => i * rowHeight).attr("y2", (i) => i * rowHeight);

    let offset = 0;
    const groupSpans = groups.map((g) => {
      const span = { group: g, y: offset * rowHeight, h: g.rows.length * rowHeight };
      offset += g.rows.length;
      return span;
    });

    plot.append("g").selectAll("line").data(groupSpans.slice(1)).join("line")
      .attr("class", "sm-divider")
      .attr("x1", groupOnly ? -LAYOUT.labelGap : -LAYOUT.groupStripWidth - LAYOUT.labelGap).attr("x2", plotWidth)
      .attr("y1", (d) => d.y).attr("y2", (d) => d.y);

    //--------------------------------------------------------------------------
    // Row labels and group strips
    //--------------------------------------------------------------------------

    if (!groupOnly) {
      plot.append("g").selectAll("text").data(rows).join("text")
        .attr("class", "sm-row-label")
        .attr("text-anchor", "end")
        .attr("dominant-baseline", "central")
        .attr("x", -LAYOUT.labelGap)
        .attr("y", (r) => rowY.get(r.id) + rowHeight / 2)
        .text((r) => r.label);
    }

    const stripX = -left;
    const strips = plot.append("g").selectAll("g").data(groupSpans).join("g")
      .attr("transform", (d) => `translate(${stripX},${d.y})`);
    strips.append("rect")
      .attr("width", stripWidth).attr("height", (d) => d.h)
      .attr("fill", (d) => d.group.color || "#525252");
    strips.append("title").text((d) => d.group.label);
    strips.append("text")
      .attr("class", "sm-group-label")
      .attr("text-anchor", "middle").attr("dominant-baseline", "central")
      .attr("transform", (d) => groupOnly
        ? `translate(${stripWidth / 2},${d.h / 2})`
        : `translate(${stripWidth / 2},${d.h / 2}) rotate(-90)`)
      .attr("fill", (d) => readableInk(d.group.color || "#525252"))
      .text((d) => d.group.label)
      .each(function (d) {
        // Hide the rotated label when the group is too short to hold it.
        if (!groupOnly && this.getComputedTextLength() > d.h - 4) d3.select(this).remove();
      });

    //--------------------------------------------------------------------------
    // Events
    //--------------------------------------------------------------------------

    const pad = Math.min(4, rowHeight * 0.15);
    // Name events by what the Y-axis shows: the group (e.g. EO) in group-only
    // matrices, else the row. e.row stays the payload's row id.
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const phenomenologyOf = new Map(p.groups.flatMap((g) => g.rows.map((r) => [r.id, g])));
    const visibleEvents = p.events.filter((e) => rowY.has(e.row)).map((e) => {
      const r = rowById.get(e.row);
      return { ...e, group: r.group.label, where: groupOnly ? r.group.label : r.label,
               shownIn: r.group, phenomenology: phenomenologyOf.get(e.row) };
    });

    const events = plot.append("g").selectAll("g").data(visibleEvents).join("g")
      .attr("class", "sm-event")
      .attr("tabindex", 0)
      .attr("role", "button")
      .attr("aria-label", (e) => `${e.label || "Event"}, ${e.where}, ${formatFull(e.start)} to ${formatTick(e.end)}`);

    events.append("rect")
      .attr("x", (e) => x(Math.max(e.start, p.window.start)) + 1.5)
      .attr("y", (e) => rowY.get(e.row) + pad)
      .attr("width", (e) => Math.max(6, x(Math.min(e.end, p.window.end)) - x(Math.max(e.start, p.window.start)) - 3))
      .attr("height", rowHeight - pad * 2)
      .attr("rx", 2)
      .each(function (e) {
        styleBox(d3.select(this), e.shownIn || NEUTRAL, p.status_styles[e.status]);
      });

    events
      .on("mouseenter focus", (ev, e) => showTooltip(ev, e))
      .on("mousemove", (ev) => moveTooltip(ev))
      .on("mouseleave blur", hideTooltip)
      .on("click", (ev, e) => { notifyClick(e); pinTooltip(ev, e); })
      .on("keydown", (ev, e) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); notifyClick(e); pinTooltip(ev, e); }
      });

    //--------------------------------------------------------------------------
    // Markers: end of local day, now
    //--------------------------------------------------------------------------

    plot.append("g").selectAll("line").data(p.markers.filter((m) => m.kind === "end_of_local_day")).join("line")
      .attr("class", "sm-eod")
      .attr("x1", (m) => x(m.time)).attr("x2", (m) => x(m.time))
      .attr("y1", 0).attr("y2", plotHeight)
      .append("title").text((m) => m.label + " — " + formatFull(m.time));

    if (options.showIcodMark && p.icod && p.icod >= p.window.start && p.icod <= p.window.end) {
      const ix = x(p.icod);
      const flip = ix > plotWidth - 80;
      const icodMark = plot.append("g").attr("class", "sm-icod-mark");
      icodMark.append("line").attr("class", "sm-icod-line").attr("x1", ix).attr("x2", ix).attr("y1", 0).attr("y2", plotHeight);
      const tag = icodMark.append("text").attr("class", "sm-icod-tag")
        .attr("x", flip ? ix - 4 : ix + 4).attr("y", 11)
        .attr("text-anchor", flip ? "end" : "start")
        .text("ICOD " + formatTick(p.icod));
      const box = tag.node().getBBox();
      icodMark.insert("rect", "text").attr("class", "sm-icod-tag-bg")
        .attr("x", box.x - 2).attr("y", box.y - 1).attr("width", box.width + 4).attr("height", box.height + 2);
      icodMark.append("title").text(ICOD_MEANING);
    }

    if (showNow) {
      // The line runs through the plot; the tag sits in its slot above the hour
      // labels (kept inside the plot's width), with a pointer at the exact minute.
      const nx = x(now);
      plot.append("line").attr("class", "sm-now").attr("x1", nx).attr("x2", nx).attr("y1", 0).attr("y2", plotHeight);
      const tagY = -axisHeight - nowSlot / 2;
      const nowTag = plot.append("g").attr("class", "sm-now-mark");
      const text = nowTag.append("text").attr("class", "sm-now-tag").attr("text-anchor", "middle")
        .attr("y", tagY).attr("dy", "0.35em").text("NOW " + formatTick(now));
      const w = text.node().getComputedTextLength() + 10;
      const cx = Math.max(w / 2, Math.min(plotWidth - w / 2, nx));
      text.attr("x", cx);
      nowTag.insert("rect", "text").attr("class", "sm-now-tag-bg")
        .attr("x", cx - w / 2).attr("y", tagY - 7.5).attr("width", w).attr("height", 15).attr("rx", 3);
      nowTag.insert("path", "text").attr("class", "sm-now-tag-bg")
        .attr("d", `M${nx - 4},${tagY + 7}L${nx + 4},${tagY + 7}L${nx},${tagY + 11}Z`);
      nowTag.append("title").text("Now: " + formatFull(now));
    }

    plot.append("rect").attr("class", "sm-frame").attr("width", plotWidth).attr("height", plotHeight);

    //--------------------------------------------------------------------------
    // Banners
    //--------------------------------------------------------------------------

    const banners = plot.append("g").attr("transform", `translate(0,${plotHeight})`)
      .selectAll("g").data(p.banners).join("g")
      .attr("class", "sm-banner")
      .attr("transform", (b) => `translate(${x(b.start)},${b.level * LAYOUT.bannerHeight})`);
    banners.append("rect")
      .attr("width", (b) => Math.max(0, x(b.end) - x(b.start)))
      .attr("height", LAYOUT.bannerHeight)
      .attr("fill", (b) => b.fill);
    banners.append("text")
      .attr("x", (b) => (x(b.end) - x(b.start)) / 2).attr("y", LAYOUT.bannerHeight / 2)
      .attr("text-anchor", "middle").attr("dominant-baseline", "central")
      .attr("fill", (b) => b.text_color || "#ffffff")
      .text((b) => b.text);

    //--------------------------------------------------------------------------
    // Footer: ICOD and status legend
    //--------------------------------------------------------------------------

    const footerY = plotHeight + bannerLevels * LAYOUT.bannerHeight + 17;
    // ICOD is provenance: always shown, and flagged when missing or demo. It
    // lives in the toolbar badge; the footer carries it only when the toolbar
    // is hidden (controls=0 or single-file mode), so it is never lost.
    updateIcodBadge(p);
    let icodWidth = 0;
    if (toolbar.property("hidden")) {
      // A dot in the badge's colour, so an embedded chart shows the age too.
      plot.append("circle").attr("class", "sm-icod-dot").attr("cx", 5).attr("cy", footerY - 4).attr("r", 5)
        .attr("data-state", icodState(p, oldestIcod(p)));
      const icodText = plot.append("text").attr("class", "sm-icod").attr("x", 14).attr("y", footerY)
        .classed("warn", !oldestIcod(p)) // red only when the ICOD is missing; demo is grey, like the badge
        .text(icodLabel(p));
      icodText.append("title").text(ICOD_MEANING + " " + ageingRule(p));
      icodWidth = 14 + icodText.node().getComputedTextLength();
      // The toolbar's "How windows are calculated" button, here instead (not in exports).
      const methodLink = plot.append("text").attr("class", "sm-method-link").attr("x", icodWidth + 14).attr("y", footerY)
        .attr("role", "button").attr("tabindex", 0).text("How windows are calculated")
        .on("click", openMethod)
        .on("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); openMethod(); } });
      icodWidth += 14 + methodLink.node().getComputedTextLength();
    }

    const usedStatuses = Array.from(new Set(p.events.map((e) => e.status))).filter(Boolean);
    // Status legend in neutral grey: colour already means phenomenology (the strips).
    // Only worth showing when statuses differ; with one (e.g. all Predicted) it says nothing.
    const legendItems = usedStatuses.length > 1
      ? usedStatuses.map((s) => ({ label: s, style: p.status_styles[s] })) : [];
    if (afterIcod) legendItems.unshift({ label: "After ICOD", hatch: true });

    const legend = plot.append("g").attr("class", "sm-legend").attr("transform", `translate(${plotWidth},${footerY})`);
    let lx = 0;
    legendItems.slice().reverse().forEach((d) => {
      const item = legend.append("g");
      const text = item.append("text").attr("x", 14).text(d.label);
      const w = 14 + text.node().getComputedTextLength();
      lx -= w;
      item.attr("transform", `translate(${lx},0)`);
      const swatch = item.insert("rect", "text").attr("y", -9).attr("width", 10).attr("height", 10).attr("rx", 2);
      if (d.hatch) {
        swatch.attr("fill", "url(#sm-hatch)").attr("stroke", "var(--sm-icod)").attr("stroke-width", 1);
        item.append("title").text(ICOD_MEANING);
      } else {
        styleBox(swatch, NEUTRAL, d.style);
        swatch.attr("stroke-width", 2);
      }
      lx -= 14;
    });

    // Narrow frames: drop the legend to its own line instead of overlapping the ICOD.
    if (icodWidth && plotWidth + lx < icodWidth + 16) {
      legend.attr("transform", `translate(${plotWidth},${footerY + 18})`);
      svgHeight += 18;
      svg.attr("height", svgHeight);
    }

    if (seclab) {
      drawSeclabBanner(svg, seclab, width, 0, "top");
      drawSeclabBanner(svg, seclab, width, svgHeight - seclabSlot, "bottom");
    }
  }

  //============================================================================
  // SECURITY LABEL
  //============================================================================

  // Each event carries its own label ("seclab"); a rolled-up bar already has the
  // highest of its windows. The payload lists the labels lowest first: rank is
  // the position in that list, never the spelling ("RESTRICTED" < "UNCLASSIFIED"
  // as text). The chart is marked with the highest label among the events
  // drawn; a chart with none is marked with the library's ceiling.
  function highestSeclab(p) {
    const labels = p.seclabs && p.seclabs.labels;
    if (!labels || !labels.length) return null;
    const rank = new Map(labels.map((l, i) => [l.name, i]));
    const drawn = p.events.map((e) => e.seclab).filter((name) => rank.has(name));
    const name = drawn.length ? drawn.reduce((a, b) => (rank.get(b) > rank.get(a) ? b : a)) : p.seclabs.ceiling;
    const label = labels[rank.get(name)];
    return label ? { ...label, empty: !drawn.length } : null;
  }

  function seclabFor(p, name) {
    return ((p.seclabs && p.seclabs.labels) || []).find((l) => l.name === name);
  }

  function drawSeclabBanner(svg, label, width, y, where) {
    const banner = svg.append("g").attr("class", "sm-seclab sm-seclab-" + where)
      .attr("transform", `translate(0,${y})`);
    banner.append("rect").attr("width", width).attr("height", LAYOUT.seclabHeight).attr("fill", label.color);
    banner.append("text").attr("x", width / 2).attr("y", LAYOUT.seclabHeight / 2)
      .attr("text-anchor", "middle").attr("dominant-baseline", "central")
      .attr("fill", label.text_color || readableInk(label.color))
      .text(label.name);
    banner.append("title").text(label.empty
      ? `Security label: ${label.name}, this library's ceiling (no accesses shown).`
      : `Security label: ${label.name}, the highest label among the accesses shown. Each access's own label is in its popup.`);
  }

  //============================================================================
  // GROUP BY (Y-axis grouping)
  //============================================================================

  // A payload groups its rows one way ("groups", named by "grouping", e.g.
  // Phenomenology) and may offer others ("alt_groupings", e.g. Provider) over
  // the same rows. The choice is a URL parameter (group=provider), so it
  // survives changes of matrix, locality and date.

  const groupingPicker = d3.select("#sm-grouping");

  function groupingOptions(p) {
    const primary = { id: slug(p.grouping || "default"), label: p.grouping || "Default", groups: p.groups };
    return [primary, ...(p.alt_groupings || [])];
  }

  function activeGroups(p) {
    const chosen = (p.alt_groupings || []).find((g) => g.id === options.grouping);
    return chosen ? chosen.groups : p.groups;
  }

  function updateGroupingControl(p) {
    const choices = groupingOptions(p);
    // Only worth showing when there is something to switch between (e.g. not on Simplified).
    groupingPicker.attr("hidden", choices.length > 1 ? null : true);
    if (choices.length < 2) return;

    const active = (choices.find((c) => c.id === options.grouping) || choices[0]).id;
    groupingPicker.select(".sm-segmented").selectAll("button").data(choices, (c) => c.id).join("button")
      .attr("type", "button")
      .attr("role", "radio")
      .attr("aria-checked", (c) => String(c.id === active))
      .text((c) => c.label)
      .on("click", (ev, c) => {
        options.grouping = c.id === choices[0].id ? null : c.id;
        const url = new URL(window.location.href);
        if (options.grouping) url.searchParams.set("group", options.grouping);
        else url.searchParams.delete("group");
        window.history.replaceState(null, "", url);
        render();
      });
  }

  function slug(text) {
    return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  }

  //============================================================================
  // DAYLIGHT
  //============================================================================

  // Sun elevation (degrees) -> darkness 0..1. Each twilight stage steps darker:
  // civil (0 to -6), nautical (to -12), astronomical (to -18), then full night.
  const darkness = d3.scaleLinear().domain([-18, -12, -6, 0]).range([1, 0.8, 0.5, 0]).clamp(true);

  const daylightToggle = d3.select("#sm-daylight-toggle");

  function updateDaylightToggle(p) {
    // A payload without daylight data (config "Show Sunrise/Sunset?": false): grey the switch out.
    const available = Boolean(p.daylight);
    daylightToggle.property("checked", options.showDaylight).property("disabled", !available);
    d3.select(daylightToggle.node().parentNode)
      .classed("disabled", !available)
      .attr("title", available ? "Show or hide day/night shading for this locality"
                               : "This matrix has no day/night data");
  }

  daylightToggle.on("change", (ev) => {
    options.showDaylight = ev.target.checked;
    // Remember the choice in the URL alongside the selection.
    const url = new URL(window.location.href);
    if (options.showDaylight) url.searchParams.delete("daylight");
    else url.searchParams.set("daylight", "0");
    window.history.replaceState(null, "", url);
    render();
  });

  function drawDaylight(svg, plot, p, x, plotWidth, plotHeight) {
    const { elevations, step_minutes: step, sun } = p.daylight;
    const gradient = svg.append("defs").append("linearGradient")
      .attr("id", "sm-daylight").attr("gradientUnits", "userSpaceOnUse")
      .attr("x1", 0).attr("x2", plotWidth).attr("y1", 0).attr("y2", 0);

    gradient.selectAll("stop").data(elevations).join("stop")
      .attr("offset", (_, i) => x(d3.utcMinute.offset(p.window.start, i * step)) / plotWidth)
      .attr("stop-opacity", (e) => darkness(e))
      .style("stop-color", "var(--sm-night)");

    const times = ["dawn", "sunrise", "sunset", "dusk"]
      .filter((k) => sun[k]).map((k) => k[0].toUpperCase() + k.slice(1) + " " + formatTick(sun[k]));
    const loc = p.locality || {};
    const where = (loc.name ? " " + loc.name : "") +
      (loc.lat !== undefined ? ` (${loc.lat.toFixed(2)}, ${loc.lon.toFixed(2)})` : "");

    plot.append("rect").attr("class", "sm-daylight")
      .attr("width", plotWidth).attr("height", plotHeight)
      .attr("fill", "url(#sm-daylight)")
      .append("title")
      .text(`Daylight at${where}: ${times.join(" · ") || "no sunrise/sunset this day"}. ` +
        "Darker = sun further below the horizon (civil, nautical, astronomical twilight, night).");
  }

  //============================================================================
  // TOOLTIP
  //============================================================================

  // A hovered popup follows the pointer; a clicked one is pinned until closed,
  // so its "Submit Collection Request" link can be reached.
  let pinned = null; // {event, element, anchor: {clientX, clientY}, byKeyboard}

  function tooltipHtml(e, { pinnedView = false } = {}) {
    const parts = [
      `<strong>${escapeHtml(e.label || "Event")}</strong>`,
      `${escapeHtml(e.where || e.row)}${e.status ? " · " + escapeHtml(e.status) : ""}`,
      `<span class="muted">${formatFull(e.start)} – ${formatTick(e.end)}</span>`,
    ];
    if (e.notes) parts.push(`<span class="muted">${escapeHtml(e.notes)}</span>`);
    let html = parts.join("<br>");
    if (e.seclab) {
      // This access's own label, centred across the top like a document marking
      // (the chart banner shows the highest label drawn).
      const label = current && seclabFor(current, e.seclab);
      html = `<div class="sm-tooltip-seclab"${label ? ` style="background:${label.color};color:${label.text_color || readableInk(label.color)}"` : ""}>` +
             `${escapeHtml(e.seclab)}</div>` + html;
    }
    const g = e.phenomenology;
    const prov = g && current && current.provenance && current.provenance[g.id];
    if (prov) {
      const lines = [`<strong>${escapeHtml(g.label)} provenance</strong>`, escapeHtml(prov.source || "Source not given"),
                     prov.icod ? "ICOD " + formatIcod(parseTime(prov.icod)) + " (" + formatAge(parseTime(prov.icod)) + ")"
                               : "ICOD not provided"];
      if (prov.notes) lines.push(escapeHtml(prov.notes));
      html += `<div class="sm-tooltip-provenance" style="border-left-color:${g.color || "#525252"}">${lines.join("<br>")}</div>`;
    }
    if (pinnedView) {
      html = `<button type="button" class="sm-tooltip-close" aria-label="Close">×</button>` + html;
      if (requestable(e)) {
        html += `<div class="sm-request"><a href="#" class="sm-request-link" role="button">Submit Collection Request</a></div>`;
      }
    } else if (requestable(e)) {
      html += `<div class="sm-request-hint muted">Click to request collection</div>`;
    }
    return html;
  }

  function showTooltip(ev, e) {
    if (pinned) return; // a pinned popup stays until it is closed
    tooltip.html(tooltipHtml(e)).attr("hidden", null);
    moveTooltip(ev);
  }

  function pinTooltip(ev, e) {
    const box = ev.currentTarget.getBoundingClientRect();
    const anchor = ev.clientX === undefined || ev.type === "keydown"
      ? { clientX: box.right, clientY: box.top } : { clientX: ev.clientX, clientY: ev.clientY };
    pinned = { event: e, element: ev.currentTarget, anchor, byKeyboard: ev.type === "keydown" };
    tooltip.html(tooltipHtml(e, { pinnedView: true })).attr("hidden", null)
      .classed("pinned", true).attr("role", "dialog").attr("aria-label", (e.label || "Access") + " details");
    placeTooltip(anchor);
    tooltip.select(".sm-tooltip-close").on("click", () => unpinTooltip({ restoreFocus: true }));
    tooltip.select(".sm-request-link").on("click", (clickEv) => { clickEv.preventDefault(); submitRequest(e); });
    if (ev.type === "keydown") (tooltip.select(".sm-request-link").node() || tooltip.select(".sm-tooltip-close").node()).focus();
  }

  function unpinTooltip({ restoreFocus = false } = {}) {
    if (!pinned) return;
    const { element, byKeyboard } = pinned;
    pinned = null;
    tooltip.classed("pinned", false).attr("role", null).attr("aria-label", null).attr("hidden", true);
    // Back to the access for keyboard users (which shows its hover popup again).
    if (restoreFocus && byKeyboard && element && element.isConnected) element.focus();
  }

  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") unpinTooltip({ restoreFocus: true }); });
  document.addEventListener("click", (ev) => {
    // composedPath(): the request link is replaced while its click is handled,
    // so by now ev.target is no longer inside the popup.
    const path = ev.composedPath();
    if (pinned && !path.includes(tooltip.node()) && !path.some((n) => n.classList && n.classList.contains("sm-event"))) {
      unpinTooltip();
    }
  });

  function moveTooltip(ev) {
    if (pinned) return;
    placeTooltip(ev);
  }

  function placeTooltip(ev) {
    const tip = tooltip.node();
    // Keyboard focus has no pointer position; anchor to the element instead.
    let cx = ev.clientX, cy = ev.clientY;
    if (cx === undefined || ev.type === "focus") {
      const box = ev.currentTarget.getBoundingClientRect();
      cx = box.right; cy = box.top;
    }
    const pad = 12;
    let tx = cx + pad, ty = cy + pad;
    // Keep the tooltip inside the iframe; flip to the other side when needed.
    if (tx + tip.offsetWidth > window.innerWidth - 4) tx = cx - tip.offsetWidth - pad;
    if (ty + tip.offsetHeight > window.innerHeight - 4) ty = cy - tip.offsetHeight - pad;
    tooltip.style("left", Math.max(4, tx) + "px").style("top", Math.max(4, ty) + "px");
  }

  function hideTooltip() {
    if (pinned) return;
    tooltip.attr("hidden", true);
  }

  //============================================================================
  // HOW WINDOWS ARE CALCULATED
  //============================================================================
  // The method in words, with the numbers from the payload's own "rules":
  // the pass rules each drawn row was predicted with (config/catalogue.json
  // on that day). Rows with the same rule share a line. Nothing here is a
  // second copy of the thresholds.

  const methodDialog = d3.select("#sm-method");
  // Older data than this gets a "refresh before you request" warning.
  const REFRESH_BEFORE_REQUEST_HOURS = 24;

  function ruleKey(rule) {
    return [rule.min_elevation, rule.max_elevation ?? "", rule.needs_daylight ? 1 : 0].join("|");
  }

  function methodRows(p) {
    // Per group (matrix order): [{rule, rows: [names]}], rows sharing a rule together.
    const byGroup = new Map(p.groups.map((g) => [g.id, { group: g, lines: new Map() }]));
    Object.entries(p.rules || {}).forEach(([row, rule]) => {
      const entry = byGroup.get(rule.group);
      if (!entry) return;
      const key = ruleKey(rule);
      if (!entry.lines.has(key)) entry.lines.set(key, { rule, rows: [] });
      entry.lines.get(key).rows.push(row);
    });
    return Array.from(byGroup.values()).filter((e) => e.lines.size);
  }

  function methodHtml(p) {
    const place = escapeHtml((p.locality && p.locality.name) || "the locality");
    const day = formatFull(p.window.start).split(" ").slice(0, 3).join(" ");
    let html = `<header><h2 id="sm-method-title">How windows are calculated</h2>` +
               `<button type="button" class="sm-method-close" aria-label="Close">×</button></header>` +
               `<p class="sm-method-sub">${place} · ${escapeHtml(day)} (UTC)</p>`;
    if (!p.rules) {
      html += p.icod_source === "demo"
        ? `<p>These are <b>generated sample windows</b> (DEMO DATA), placed at random to show the layout. ` +
          `They are not computed from orbits.</p>`
        : `<p>This data file does not say how its windows were made. Its source: ${escapeHtml(p.source || "not given")}.</p>`;
      return html;
    }
    const rules = Object.values(p.rules);
    const daylight = rules.some((r) => r.needs_daylight);
    // The rows with a maximum elevation, named in the text, with rows sharing a rule on one line.
    const capped = new Map();
    Object.entries(p.rules).filter(([, r]) => r.max_elevation !== undefined).forEach(([row, rule]) => {
      const key = (rule.group || "") + "|" + ruleKey(rule); // never one line across phenomenologies
      if (!capped.has(key)) capped.set(key, { rule, rows: [] });
      capped.get(key).rows.push(row);
    });
    html += `<p>A window is the time a satellite is <b>above its row's minimum elevation</b>, seen from ${place}. ` +
            `Passes are predicted with Skyfield from Celestrak orbit elements downloaded ` +
            `${p.icod ? escapeHtml(formatIcod(p.icod)) : "(time not given)"} (the ICOD). A pass that runs over ` +
            `midnight UTC is cut at the day's edge.</p>`;
    html += `<table class="sm-method-rules"><thead><tr><th scope="col">Sensor rows</th>` +
            `<th scope="col">Minimum elevation</th><th scope="col">Maximum elevation</th><th scope="col">Daylight</th>` +
            `</tr></thead>`;
    methodRows(p).forEach(({ group, lines }) => {
      html += `<tbody><tr class="sm-method-group"><th colspan="4" scope="rowgroup" ` +
              `style="border-left-color:${group.color || "#525252"}">${escapeHtml(group.label)}</th></tr>`;
      lines.forEach(({ rule, rows }) => {
        html += `<tr><td>${rows.map(escapeHtml).join(", ")}</td>` +
                `<td>${rule.min_elevation}° <span class="muted">(incidence ≤ ${90 - rule.min_elevation}°)</span></td>` +
                `<td>${rule.max_elevation !== undefined
                  ? `${rule.max_elevation}° <span class="muted">(incidence ≥ ${90 - rule.max_elevation}°)</span>` : "—"}</td>` +
                `<td>${rule.needs_daylight ? "Sun up" : "Day or night"}</td></tr>`;
      });
      html += `</tbody>`;
    });
    html += `</table>`;
    html += `<h3>Minimum elevation</h3><p>Elevation is the satellite's angle above the horizon seen from ` +
            `${place}; 90° minus it is the incidence angle on the ground. A pass counts when the satellite rises ` +
            `above the row's minimum, and the window is the time it stays above it. The minimum stands in for the ` +
            `sensor's field of regard: it approximates the sensor's geometry, not the provider's tasking rules.</p>`;
    if (capped.size) {
      const lines = Array.from(capped.values());
      const sar = lines.every(({ rule }) => rule.group === "SAR");
      html += `<h3>Maximum elevation</h3><p>These rows also have a maximum elevation:</p><ul>` +
              lines.map(({ rule, rows }) => `<li><b>${rows.map(escapeHtml).join(", ")}</b>` +
                `${rule.group ? " (" + escapeHtml(rule.group) + ")" : ""}: elevation ${rule.min_elevation}°–` +
                `${rule.max_elevation}°, so incidence ${90 - rule.max_elevation}°–${90 - rule.min_elevation}°</li>`)
                .join("") + `</ul><p>` +
              (sar ? `They are synthetic aperture radar (SAR) satellites. SAR images to the side of its ground ` +
                     `track and cannot image the ground directly beneath it, so a pass that comes nearly overhead ` +
                     `is no use. ` : "") +
              `For these rows a pass counts only if its highest elevation, at the satellite's closest approach ` +
              `to ${place}, is between the row's minimum and maximum, so the incidence angle is in the range ` +
              `above. The window still spans the whole time above the minimum; the image itself is taken around ` +
              `the closest approach.</p>`;
    }
    if (daylight) {
      html += `<h3>Daylight</h3><p>Rows marked <b>Sun up</b> (optical) count a pass only when the sun is up ` +
              `at ${place} at the satellite's closest approach: between sunrise and sunset, so the sun's centre is ` +
              `above -0.833° (refraction plus the sun's radius). The chart's day/night shading is the ` +
              `sun's elevation there through the day.</p>`;
    }
    // Simplified draws one row per group: none of its rows is a sensor row with a rule.
    if (!p.groups.some((g) => g.rows.some((r) => p.rules[r.id]))) {
      html += `<h3>This view</h3><p>Each bar merges the overlapping passes of one phenomenology; its popup ` +
              `names them.</p>`;
    }
    html += `<h3>Not modelled</h3><ul>` +
            `<li><b>Access is not collection.</b> A window means the geometry allows it; tasking priority, ` +
            `satellite agility, power and downlink are not considered.</li>` +
            `<li><b>Weather is not checked.</b> No cloud forecast or cloud-cover limit is applied, so an ` +
            `optical or infrared window may be clouded out.</li>` +
            `<li><b>Accesses are evaluated from a point</b> (${place}), not from the polygon of an area of ` +
            `interest; a large area may be partly out of view in a window shown here.</li>` +
            `<li>Orbit predictions lose accuracy after a few days; the orbits are refreshed daily.</li></ul>`;
    const icod = oldestIcod(p);
    const old = icod && (Date.now() - icod) / 3.6e6 > REFRESH_BEFORE_REQUEST_HOURS;
    html += `<h3>Before a collection request</h3><p class="sm-method-refresh${old ? " stale" : ""}">` +
            `If the ICOD is more than ${REFRESH_BEFORE_REQUEST_HOURS} hours old and you intend to submit a ` +
            `collection request, refresh the data first so the windows come from current orbits.` +
            (icod ? ` <b>This chart's ICOD is ${escapeHtml(formatIcod(icod))}, ${escapeHtml(formatAge(icod))}.</b>`
                  : ` <b>This chart has no ICOD, so its age is unknown.</b>`) + `</p>`;
    return html;
  }

  function openMethod() {
    if (!current) return;
    unpinTooltip();
    const dialog = methodDialog.node();
    methodDialog.html(methodHtml(current));
    methodDialog.select(".sm-method-close").on("click", () => dialog.close());
    if (!dialog.open) dialog.showModal();
  }

  // A click on the backdrop (outside the panel's box) closes it; Esc is the dialog's own.
  methodDialog.on("click", (ev) => {
    const box = ev.currentTarget.getBoundingClientRect();
    const inside = ev.clientX >= box.left && ev.clientX <= box.right && ev.clientY >= box.top && ev.clientY <= box.bottom;
    if (!inside) ev.currentTarget.close();
  });
  d3.select("#sm-method-open").on("click", openMethod);

  //============================================================================
  // COLLECTION REQUEST (demonstration)
  //============================================================================
  // The vision is an abstracted workflow: the page hands over one request
  // object (which satellite, which pass, where, and the geometry at the pass
  // peak) and a downstream service turns it into a real tasking. Here nothing
  // is sent: the request is shown in the popup, marked "Demonstration —
  // request not sent", and offered to the dashboard by postMessage (to the
  // trusted origin only, never "*"). The requester is left out on purpose:
  // the downstream service knows who is signed in.
  //
  // Offered only for a predicted pass of one satellite (a catalogue NORAD
  // number; Simplified bars and Demo windows have none), that has a
  // security label, has not started, and is not demo data.

  const REQUEST_VERSION = 1;

  function requestable(e) {
    return Boolean(current && current.icod_source !== "demo" && e.norad && e.seclab && e.start > new Date());
  }

  function newRequestId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "req-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  // The row's group in a grouping, whichever grouping is on screen.
  function groupOfRow(groups, row) {
    const group = (groups || []).find((g) => g.rows.some((r) => r.id === row));
    return group ? group.label : null;
  }

  function collectionRequest(e) {
    const loc = current.locality || {};
    const providers = (current.alt_groupings || []).find((g) => g.id === "provider");
    return {
      version: REQUEST_VERSION,
      id: newRequestId(),
      requested_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      seclab: e.seclab,
      access: {
        id: e.id || null,
        satellite: e.row,
        norad: e.norad,
        label: e.label || null,
        start: e.start.toISOString().replace(/\.\d{3}Z$/, "Z"),
        end: e.end.toISOString().replace(/\.\d{3}Z$/, "Z"),
        status: e.status,
        phenomenology: groupOfRow(current.groups, e.row),
        provider: providers ? groupOfRow(providers.groups, e.row) : null,
      },
      pass: e.pass || null, // peak time, look and sun angles at the peak (optional in real feeds)
      // The data file's own "point" string; rebuilt from the numbers only for an older payload.
      target: { name: loc.name || null,
                point: loc.point || (loc.lon !== undefined ? `POINT(${loc.lon} ${loc.lat})` : null) },
      icod: current.icod ? current.icod.toISOString().replace(/\.\d{3}Z$/, "Z") : null,
      icod_source: current.icod_source || null,
    };
  }

  function submitRequest(e) {
    const section = tooltip.select(".sm-request");
    if (!requestable(e)) {
      section.html(`<span class="muted">This access has started; it can no longer be requested.</span>`);
      return;
    }
    const request = collectionRequest(e);
    section.html(`<div class="sm-request-demo"><strong>Demonstration — request not sent</strong>` +
                 `<pre>${escapeHtml(JSON.stringify(request, null, 2))}</pre></div>`);
    postToParent({ type: "sync-matrix:collection-request", demonstration: true, request });
    if (pinned) placeTooltip(pinned.anchor); // it grew; keep it inside the frame
  }

  //============================================================================
  // ICOD
  //============================================================================

  function formatAge(from) {
    const minutes = Math.round((Date.now() - from) / 60000);
    if (minutes < 0) return "in the future";
    if (minutes < 60) return minutes + "m ago";
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return hours + "h " + (minutes % 60) + "m ago";
    return Math.floor(hours / 24) + "d " + (hours % 24) + "h ago";
  }

  // How old the data is, from the payload's icod_ageing thresholds (hours):
  // fresh, ageing, stale. Demo data is grey and missing ICOD red, whatever the
  // age; a payload without thresholds is "unrated" (the plain ICOD colour).
  // The page redraws every minute, so the state moves on by itself.
  function icodState(p, icod) {
    if (!icod) return "missing";
    if (p.icod_source === "demo") return "demo";
    const ageing = p.icod_ageing;
    if (!ageing) return "unrated";
    const hours = (Date.now() - icod) / 3.6e6;
    return hours >= ageing.stale_after_hours ? "stale" : hours >= ageing.ageing_after_hours ? "ageing" : "fresh";
  }

  function ageingRule(p) {
    const a = p.icod_ageing;
    return a ? `Fresh under ${a.ageing_after_hours} h, ageing from ${a.ageing_after_hours} h, ` +
               `stale from ${a.stale_after_hours} h.` : "";
  }

  // The oldest ICOD across phenomenologies, so the badge, the footer and the
  // export's first line agree.
  function icodLabel(p) {
    const icod = oldestIcod(p);
    if (!icod) return "ICOD: not provided — data currency unknown";
    const state = icodState(p, icod);
    return "ICOD: " + formatIcod(icod) + " (" + formatAge(icod) +
      (state === "fresh" || state === "ageing" || state === "stale" ? " · " + state : "") + ")" +
      (p.icod_source === "demo" ? " · DEMO DATA" : "");
  }

  // Phenomenologies with their provenance, in the payload's group order.
  function phenomenologyProvenance(p) {
    return (p.groups || []).filter((g) => p.provenance && p.provenance[g.id])
      .map((g) => ({ group: g, prov: p.provenance[g.id] }));
  }

  function oldestIcod(p) {
    const icods = phenomenologyProvenance(p).map((x) => x.prov.icod).filter(Boolean).map(parseTime);
    return icods.length ? d3.min(icods) : p.icod;
  }

  function updateIcodBadge(p) {
    const icod = oldestIcod(p);
    const each = phenomenologyProvenance(p).map((x) => x.group.label + ": " +
      (x.prov.icod ? formatIcodShort(parseTime(x.prov.icod)) : "none") + (x.prov.source ? " (" + x.prov.source + ")" : ""));
    const state = icodState(p, icod);
    // Colour carries the age; the word says it too for ageing and stale (fresh needs no word).
    d3.select("#sm-icod-badge")
      .text(icod ? "ICOD " + formatIcodShort(icod) + " · " + formatAge(icod) +
                   (state === "ageing" || state === "stale" ? " · " + state.toUpperCase() : "") +
                   (p.icod_source === "demo" ? " · DEMO DATA" : "")
                 : "ICOD not provided")
      .attr("data-state", state)
      .attr("title", ICOD_MEANING + " " + ageingRule(p) +
                     (each.length ? " Oldest shown. " + each.join("; ") + "." :
                      p.icod_source ? " Source: " + p.icod_source + "." : ""));
  }

  // Fill: "solid" (the colour), "tint" (the light ramp colour), "none".
  function styleBox(sel, group, style) {
    const st = style || { fill: "tint" };
    sel.attr("stroke", group.color || NEUTRAL.color)
      .attr("stroke-width", null)
      .attr("stroke-dasharray", st.dash || null)
      .attr("fill", st.fill === "solid" ? group.color || NEUTRAL.color
                  : st.fill === "none" ? "none" : group.tint || NEUTRAL.tint)
      .attr("fill-opacity", st.fill === "solid" ? 0.8 : st.fill === "none" ? null : 0.9);
  }

  function readableInk(background) {
    // Dark text on light fills (e.g. yellow), white text on dark fills.
    return d3.lab(background).l > 65 ? "#252525" : "#ffffff";
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  //============================================================================
  // EXPORT (PNG / SVG for briefings)
  //============================================================================

  // The exported image is the chart as drawn, plus its provenance: title and
  // subtitle (even when title=0 hides them on the page), the ICOD, the data
  // file, the Y-axis grouping and the export time. Styles are copied inline so
  // the image looks the same outside the page (CSS classes and variables do not
  // travel with an SVG file).

  const EXPORT_STYLES = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray",
    "stroke-opacity", "opacity", "font-family", "font-size", "font-weight", "letter-spacing",
    "stop-color", "stop-opacity", "display"];
  const SVG_NS = "http://www.w3.org/2000/svg";
  const formatExportTime = d3.utcFormat("%d %b %Y @ %H%MZ");

  function exportFileName(ext) {
    const p = current;
    const parts = manifest
      ? [selection.matrix, selection.locality, selection.date]
      : [slug(p.title || "sync-matrix"), p.locality && p.locality.id, d3.utcFormat("%Y-%m-%d")(p.window.start)];
    const grouping = (groupingOptions(p).find((c) => c.id === options.grouping) || groupingOptions(p)[0]).id;
    if ((p.alt_groupings || []).length) parts.push(grouping);
    return parts.filter(Boolean).join("_") + "." + ext;
  }

  function exportSvgText() {
    const live = container.select("svg.sm-root").node();
    if (!live || !current) return null;
    const p = current;
    const clone = live.cloneNode(true);

    // Inline the computed styles, element by element (clone and live match 1:1).
    const liveEls = [live, ...live.querySelectorAll("*")];
    const cloneEls = [clone, ...clone.querySelectorAll("*")];
    liveEls.forEach((el, i) => {
      const cs = getComputedStyle(el);
      // Replace any style attribute (some use var(--…)) with resolved values.
      cloneEls[i].setAttribute("style", EXPORT_STYLES.map((k) => k + ":" + cs.getPropertyValue(k)).join(";"));
    });

    const width = +live.getAttribute("width");
    const height = +live.getAttribute("height");
    // The chart's security banners move to the image's very top and bottom, outside the
    // title and provenance added here; their old places in the chart are cut out.
    const seclab = highestSeclab(p);
    const cut = seclab ? LAYOUT.seclabHeight : 0;
    clone.querySelectorAll(".sm-seclab, .sm-method-link").forEach((el) => el.remove());
    const header = cut + (options.showTitle ? 0 : 44);
    const phenomenologyLines = exportProvenanceLines(p);
    const footer = 44 + phenomenologyLines.length * 15 + cut;
    const ink = getComputedStyle(document.body).color;
    const font = getComputedStyle(document.body).fontFamily;

    const chart = document.createElementNS(SVG_NS, "g");
    chart.setAttribute("transform", `translate(0,${header - cut})`);
    while (clone.firstChild) chart.appendChild(clone.firstChild);

    const total = height - 2 * cut + header + footer;
    const out = d3.select(clone)
      .attr("xmlns", SVG_NS)
      .attr("width", width).attr("height", total)
      .attr("viewBox", `0 0 ${width} ${total}`)
      .attr("style", `font-family:${font}`);
    out.append("rect").attr("width", "100%").attr("height", "100%")
      .attr("fill", getComputedStyle(document.body).backgroundColor);
    out.node().appendChild(chart);

    if (!options.showTitle) {
      out.append("text").attr("x", width / 2).attr("y", cut + 18).attr("text-anchor", "middle")
        .attr("style", `fill:${ink};font-size:15px;font-weight:700`).text(p.title || "");
      out.append("text").attr("x", width / 2).attr("y", cut + 34).attr("text-anchor", "middle")
        .attr("style", `fill:${ink};font-size:12px;font-weight:600;opacity:0.7`).text(p.subtitle || "");
    }

    const grouping = (groupingOptions(p).find((c) => c.id === options.grouping) || groupingOptions(p)[0]).label;
    const provenance = [
      icodLabel(p),
      [p.source ? "Source: " + p.source : null,
       dataSource ? "Data: " + dataSource : null,
       (p.alt_groupings || []).length ? "Y-axis: " + grouping : null,
       seclab ? "Security label: " + seclab.name + (seclab.empty ? " (library ceiling; no accesses shown)"
                                                                 : " (highest among accesses shown)") : null,
       "Exported " + formatExportTime(new Date())].filter(Boolean).join(" · "),
    ];
    out.selectAll("text.sm-export-provenance").data(provenance).join("text")
      .attr("class", "sm-export-provenance")
      .attr("x", 8).attr("y", (_, i) => height - 2 * cut + header + 18 + i * 15)
      .attr("style", (_, i) => `fill:${i === 0 ? (EXPORT_ICOD_INK[icodState(p, oldestIcod(p))] || ink) : ink};` +
        `font-size:11px;font-weight:${i === 0 ? 700 : 400}`)
      .text((d) => d);

    // Per-phenomenology provenance (what the legacy banners carried), colour-keyed.
    const top = height - 2 * cut + header + 18 + provenance.length * 15;
    const rows = out.selectAll("g.sm-export-phenomenology").data(phenomenologyLines).join("g")
      .attr("class", "sm-export-phenomenology")
      .attr("transform", (_, i) => `translate(8,${top + i * 15})`);
    rows.selectAll("rect").data((d) => d.colors).join("rect")
      .attr("x", (_, j) => j * 12).attr("y", -9).attr("width", 10).attr("height", 10).attr("rx", 2)
      .attr("style", (c) => `fill:${c}`);
    rows.append("text").attr("x", (d) => d.colors.length * 12 + 4)
      .attr("style", `fill:${ink};font-size:11px`).text((d) => d.text);

    if (seclab) {
      [0, total - cut].forEach((y) => {
        const banner = out.append("g").attr("class", "sm-seclab").attr("transform", `translate(0,${y})`);
        banner.append("rect").attr("width", width).attr("height", cut).attr("style", `fill:${seclab.color}`);
        banner.append("text").attr("x", width / 2).attr("y", cut / 2 + 4).attr("text-anchor", "middle")
          .attr("style", `fill:${seclab.text_color || readableInk(seclab.color)};font-size:11px;font-weight:700;letter-spacing:0.08em`)
          .text(seclab.name);
      });
    }

    return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);
  }

  function exportProvenanceLines(p) {
    // Phenomenologies whose provenance is just the matrix's share one line.
    const items = phenomenologyProvenance(p);
    const all = p.provenance && p.provenance.all;
    const same = (prov) => all && prov.source === all.source && prov.icod === all.icod && !prov.notes;
    const lines = [];
    const shared = items.filter((x) => same(x.prov));
    if (shared.length) {
      lines.push({ colors: shared.map((x) => x.group.color),
                   text: shared.map((x) => x.group.label).join(", ") + ": source and ICOD as above" });
    }
    items.filter((x) => !same(x.prov)).forEach(({ group, prov }) => {
      lines.push({ colors: [group.color],
                   text: [group.label,
                          prov.source && (!all || prov.source !== all.source) ? prov.source : null,
                          prov.icod ? "ICOD " + formatIcod(parseTime(prov.icod)) : "ICOD not provided",
                          prov.notes].filter(Boolean).join(" · ") });
    });
    return lines;
  }

  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  async function exportImage(format) {
    const svgText = exportSvgText();
    if (!svgText) return;
    const svgBlob = new Blob([svgText], { type: "image/svg+xml" });
    if (format === "svg") return download(svgBlob, exportFileName("svg"));

    // PNG: draw the SVG onto a canvas at 2x for crisp slides.
    const img = new Image();
    const url = URL.createObjectURL(svgBlob);
    try {
      img.src = url;
      await img.decode();
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth * scale;
      canvas.height = img.naturalHeight * scale;
      const ctx = canvas.getContext("2d");
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0);
      const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      download(png, exportFileName("png"));
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  d3.selectAll("#sm-export button").on("click", (ev) => exportImage(ev.currentTarget.dataset.format));

  //============================================================================
  // DASHBOARD MESSAGING
  //============================================================================

  function postToParent(message) {
    if (window.parent === window) return;
    window.parent.postMessage(message, options.trustedOrigin);
  }

  function notifyClick(e) {
    postToParent({
      type: "sync-matrix:event-click",
      event: { ...e, start: e.start.toISOString(), end: e.end.toISOString() },
      icod: current && current.icod ? current.icod.toISOString() : null,
      icod_source: current ? current.icod_source || null : null,
    });
  }

  window.addEventListener("message", (ev) => {
    if (ev.origin !== options.trustedOrigin) return;
    if (!ev.data) return;
    if (ev.data.type === "sync-matrix:data") {
      dataSource = "pushed by the dashboard (postMessage)";
      setPayload(ev.data.payload);
    }
    if (ev.data.type === "sync-matrix:export") exportImage(ev.data.format === "svg" ? "svg" : "png");
    if (ev.data.type === "sync-matrix:select" && manifest) {
      const { matrix, locality, date } = ev.data;
      select({ matrix: matrix || selection.matrix, locality: locality || selection.locality,
               date: date || selection.date }, { notify: false });
    }
  });

  //============================================================================
  // STARTUP
  //============================================================================

  let pending = null;
  new ResizeObserver(() => {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(render);
  }).observe(container.node());

  setInterval(render, 60 * 1000); // keep the NOW line moving between refreshes

  async function start() {
    setStatus("Loading…");
    if (options.dataUrl) {
      fetchPayload(); // single-file mode: no manifest, no dropdowns
    } else {
      try {
        await loadManifest();
        toolbar.attr("hidden", options.showControls ? null : true);
        select(selection, { notify: false });
      } catch (err) {
        showError("Could not load " + options.manifestUrl + " (" + err.message + ")");
      }
    }
    if (options.refreshSeconds) setInterval(refresh, options.refreshSeconds * 1000);
    postToParent({ type: "sync-matrix:ready" });
  }

  start();
})();
