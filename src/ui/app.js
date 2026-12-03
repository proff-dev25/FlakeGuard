/* FlakeGuard UI — vanilla SPA. No build step, no CDNs, no dependencies.
 * Tabs: Dashboard | Heatmap | Quarantine | Owners | Trends | Policy | History | Docs.
 * Tab data is lazy-loaded on first open and cached in memory; ingest/reset
 * invalidates the caches. Every API call carries the XTransformPort marker.
 */
(() => {
  "use strict";

  // Spec helper: every API call carries the XTransformPort marker.
  const api = (p, opts) =>
    fetch(p + (p.includes("?") ? "&" : "?") + "XTransformPort=" + window.XT_PORT, opts).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });

  const TABS = ["dashboard", "heatmap", "quarantine", "owners", "trends", "policy", "history", "docs"];
  const STATE_LABEL = { quarantined: "quarantined", failing: "failing", flaky: "flaky", stable: "stable" };
  const SORT_DEFAULT_DIR = { score: -1, runs: -1, flips: -1, testKey: 1, state: 1 };

  const state = {
    report: null,
    heatmap: null,
    quarantine: null,
    trends: null,
    policy: null,
    history: null,
    docs: null,
    sortKey: "score",
    sortDir: -1,
    drawerKey: null,
    loaded: { dashboard: false, heatmap: false, quarantine: false, owners: false, trends: false, policy: false, history: false, docs: false },
  };

  const $ = (sel) => document.querySelector(sel);
  const panes = {
    dashboard: $("#pane-dashboard"),
    heatmap: $("#pane-heatmap"),
    quarantine: $("#pane-quarantine"),
    owners: $("#pane-owners"),
    trends: $("#pane-trends"),
    policy: $("#pane-policy"),
    history: $("#pane-history"),
    docs: $("#pane-docs"),
    creator: $("#pane-creator") /* __creator_tab_support__ */,
  };
  const errorBanner = $("#error-banner");

  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  function showError(on) {
    errorBanner.classList.toggle("hidden", !on);
  }

  function setVersion(v) {
    const badge = $("#version-badge");
    if (badge && v) badge.textContent = "v" + v;
  }

  function toast(msg, kind) {
    const wrap = $("#toasts");
    if (!wrap) return;
    const el = document.createElement("div");
    el.className = "toast " + (kind || "");
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => {
      el.classList.add("gone");
      setTimeout(() => el.remove(), 350);
    }, 3400);
  }

  const SKELETON_DASH =
    '<div class="skeleton card-skel"></div><div class="skeleton card-skel"></div>' +
    '<div class="skeleton card-skel"></div><div class="skeleton card-skel"></div>' +
    '<div class="skeleton" style="height:260px"></div>';
  const SKELETON_LIST =
    '<div class="skeleton card-skel"></div><div class="skeleton card-skel"></div>' +
    '<div class="skeleton card-skel"></div><div class="skeleton card-skel"></div>';

  function statCard(cls, label, value) {
    return (
      '<div class="card stat ' + cls + '">' +
      '<div class="stat-label">' + esc(label) + '</div>' +
      '<div class="stat-value">' + esc(value) + "</div></div>"
    );
  }

  function stateChip(st) {
    return '<span class="chip state-' + esc(st) + '"><span class="dot"></span>' + esc(STATE_LABEL[st] || st) + "</span>";
  }

  function fmtPct(x) {
    return (Math.round(x * 100) / 100).toFixed(2);
  }

  function shortTime(iso) {
    return String(iso || "").replace("T", " ").slice(0, 16);
  }

  // ── Ingest card (shared markup for the Dashboard) ───────────
  function ingestCardHtml() {
    return (
      '<div class="card target-card">' +
      '<h3 class="card-title">Ingest CI test reports</h3>' +
      '<div class="subtle" style="margin-bottom:4px">Point FlakeGuard at any report file or directory on this machine (absolute path, or relative to the FlakeGuard root). Formats auto-detected per file: canonical FlakeGuard JSON · JUnit XML · Jest/Vitest --json. Runs are deduped by runId; auto-quarantine runs at ingest time.</div>' +
      '<div class="target-row">' +
      '<input id="ingest-path" class="target-input" type="text" spellcheck="false" placeholder="fixtures/demo-ci/runs" aria-label="Report file or directory to ingest" />' +
      '<button class="btn" id="ingest-btn" type="button">Ingest</button>' +
      '<button class="btn ghost" id="reset-btn" type="button" title="Wipe user ingests and restore the bundled fixture">↺ Reset to fixture</button>' +
      "</div>" +
      '<textarea id="ingest-paste" class="ingest-paste" spellcheck="false" placeholder="…or paste a raw report here (canonical JSON / JUnit XML / Jest --json)" aria-label="Paste a raw report"></textarea>' +
      '<div class="target-row">' +
      '<button class="btn" id="paste-btn" type="button">Ingest pasted report</button>' +
      '<span class="subtle">suite override:</span>' +
      '<input id="paste-suite" class="target-input suite-input" type="text" spellcheck="false" placeholder="web" aria-label="Suite override" />' +
      '<span id="ingest-status" class="subtle" role="status"></span>' +
      "</div></div>"
    );
  }

  function exportButtonsHtml() {
    return (
      '<span class="btn-group">' +
      '<button class="btn ghost" id="export-json" type="button" title="Download the snapshot as JSON">⬇ JSON</button>' +
      '<button class="btn ghost" id="export-md" type="button" title="Download the flake report as Markdown">⬇ MD</button>' +
      '<button class="btn ghost" id="export-csv" type="button" title="Download the scored tests as CSV">⬇ CSV</button>' +
      "</span>"
    );
  }

  // ── Dashboard ───────────────────────────────────────────────
  function sortedTests(report) {
    const key = state.sortKey;
    const dir = state.sortDir;
    return [...report.tests].sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }

  function leaderboardHtml(report) {
    const arrow = (k) => (state.sortKey === k ? (state.sortDir === -1 ? " ▼" : " ▲") : "");
    const rows = sortedTests(report)
      .map((t) => {
        const scoreCls = t.score >= 60 ? "score-hot" : t.score >= 25 ? "score-warm" : "";
        return (
          '<tr class="rowlink" data-key="' + esc(t.testKey) + '">' +
          '<td class="key" title="' + esc(t.testKey) + '">' + esc(t.testKey) + "</td>" +
          "<td>" + esc(t.suite) + "</td>" +
          '<td class="num">' + t.runs + "</td>" +
          '<td class="num">' + t.flips + "</td>" +
          '<td class="num ' + scoreCls + '">' + t.score + "</td>" +
          "<td>" + stateChip(t.state) + "</td>" +
          '<td class="mono">' + (t.owner ? esc(t.owner) : '<span class="subtle">(unmapped)</span>') + "</td>" +
          '<td class="subtle">›</td>' +
          "</tr>"
        );
      })
      .join("");
    return (
      '<div class="card">' +
      '<h3 class="card-title">Worst tests — click a row for the run-by-run timeline</h3>' +
      '<div class="scroll-x"><table class="matrix"><thead><tr>' +
      "<th>TEST</th>" +
      "<th>SUITE</th>" +
      '<th class="sortable" data-sort="runs">RUNS' + arrow("runs") + "</th>" +
      '<th class="sortable" data-sort="flips">FLIPS' + arrow("flips") + "</th>" +
      '<th class="sortable" data-sort="score">SCORE' + arrow("score") + "</th>" +
      '<th class="sortable" data-sort="state">STATE' + arrow("state") + "</th>" +
      "<th>OWNER</th><th></th>" +
      "</tr></thead><tbody>" +
      (rows || '<tr><td colspan="8" class="subtle">no tests tracked — ingest a report above</td></tr>') +
      "</tbody></table></div></div>"
    );
  }

  const RULE_TITLES = {
    F001: "Chronic alternator",
    F002: "Chronic failure — broken, not flaky",
    F003: "Expired quarantine",
    F004: "Retry budget blown",
    F005: "Flake debt with no owner",
    F006: "Low-confidence verdict",
  };

  function findingsHtml(report) {
    const groups = new Map();
    for (const f of report.findings) {
      const arr = groups.get(f.code) ?? [];
      arr.push(f);
      groups.set(f.code, arr);
    }
    if (groups.size === 0) {
      return '<div class="card"><h3 class="card-title">Findings</h3><div class="empty">No findings — the suite is clean. 🎉</div></div>';
    }
    let html = '<div class="card"><h3 class="card-title">Findings — grouped by rule</h3>';
    for (const [code, list] of groups) {
      html +=
        '<div class="group-head">' +
        '<span class="code-chip ' + esc(list[0].severity) + '">' + esc(code) + "</span>" +
        '<span class="group-title">' + esc(RULE_TITLES[code] || code) + "</span>" +
        '<span class="group-count">×' + list.length + "</span></div>";
      for (const f of list) {
        html +=
          '<div class="finding">' +
          '<div class="finding-head">' +
          '<span class="code-chip ' + esc(f.severity) + '">' + esc(f.severity) + "</span>" +
          '<span class="finding-title">' + esc(f.title) + "</span>" +
          "</div>" +
          '<div class="finding-msg">' + esc(f.detail) + "</div>" +
          '<div class="finding-evidence">' + esc(f.test || "") + (f.test ? " · " : "") + esc(f.evidence) + "</div>" +
          '<div class="finding-fix"><span class="arrow">→ Fix:</span> ' + esc(f.fix) + "</div>" +
          "</div>";
      }
    }
    return html + "</div>";
  }

  function renderDashboard(report) {
    const s = report.stats;
    panes.dashboard.innerHTML =
      '<div class="toolbar">' +
      "<div>" +
      '<h2 class="h-title">Dashboard</h2>' +
      '<div class="subtle">snapshot ' + esc(shortTime(report.meta.generatedAt)) + " · " +
      (report.meta.codeownersLoaded ? "CODEOWNERS loaded" : "no CODEOWNERS") +
      " · policy flakeScoreThreshold " + report.policy.flakeScoreThreshold + " / autoQuarantineScore " + report.policy.autoQuarantineScore +
      "</div></div>" +
      '<div class="btn-group">' + exportButtonsHtml() + "</div>" +
      "</div>" +
      ingestCardHtml() +
      '<div class="stats">' +
      statCard("runs", "Runs ingested", s.runsIngested) +
      statCard("total", "Tests tracked", s.testsTracked) +
      statCard("flaky", "Flaky", s.flaky) +
      statCard("failing", "Failing", s.failing) +
      statCard("quarantined", "Quarantined", s.quarantined) +
      statCard("worst", "Worst score", s.worstScore) +
      "</div>" +
      leaderboardHtml(report) +
      '<div style="height:16px"></div>' +
      findingsHtml(report);

    bindExportButtons();
    const ingestBtn = $("#ingest-btn");
    if (ingestBtn) ingestBtn.addEventListener("click", () => void onIngestPath());
    const pathInput = $("#ingest-path");
    if (pathInput) pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void onIngestPath(); });
    const pasteBtn = $("#paste-btn");
    if (pasteBtn) pasteBtn.addEventListener("click", () => void onIngestPaste());
    const resetBtn = $("#reset-btn");
    if (resetBtn) resetBtn.addEventListener("click", () => void onReset());
    panes.dashboard.querySelectorAll("th.sortable").forEach((th) => {
      th.addEventListener("click", () => {
        const k = th.dataset.sort;
        if (state.sortKey === k) state.sortDir = -state.sortDir;
        else {
          state.sortKey = k;
          state.sortDir = SORT_DEFAULT_DIR[k] ?? -1;
        }
        if (state.report) renderDashboard(state.report);
      });
    });
    panes.dashboard.querySelectorAll("tr.rowlink").forEach((tr) => {
      tr.addEventListener("click", () => openDrawer(tr.dataset.key));
    });
  }

  // ── Ingest / reset actions ──────────────────────────────────
  function setIngestStatus(text) {
    const el = $("#ingest-status");
    if (el) el.textContent = text;
  }

  function setIngestBusy(on) {
    const ids = ["ingest-btn", "paste-btn", "reset-btn"];
    ids.forEach((id) => {
      const b = $(id);
      if (b) b.disabled = on;
    });
  }

  async function onIngestPath() {
    const input = $("#ingest-path");
    const path = input && input.value ? input.value.trim() : "";
    if (!path) {
      setIngestStatus("✗ enter a report file or directory path first");
      return;
    }
    setIngestBusy(true);
    setIngestStatus("ingesting…");
    try {
      const data = await api("/api/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      applySnapshot(data.snapshot);
      const errs = (data.results || []).filter((r) => r.error);
      setIngestStatus(
        "✓ +" + data.added + " run(s), " + data.duplicates + " duplicate(s) skipped" +
        (data.autoQuarantined ? ", " + data.autoQuarantined + " auto-quarantined" : "") +
        (errs.length ? " · " + errs.length + " file error(s)" : ""),
      );
      if (errs.length) toast("some files failed to parse: " + errs[0].error, "error");
      else toast("ingested +" + data.added + " run(s)", "success");
      showError(false);
    } catch (err) {
      setIngestStatus("✗ " + (err && err.message ? err.message : "ingest failed"));
      toast("ingest failed — " + (err && err.message ? err.message : "unknown error"), "error");
    } finally {
      setIngestBusy(false);
    }
  }

  async function onIngestPaste() {
    const ta = $("#ingest-paste");
    const text = ta && ta.value ? ta.value : "";
    if (!text.trim()) {
      setIngestStatus("✗ paste a report first");
      return;
    }
    const suiteInput = $("#paste-suite");
    const suite = suiteInput && suiteInput.value.trim() ? suiteInput.value.trim() : undefined;
    setIngestBusy(true);
    setIngestStatus("ingesting pasted report…");
    try {
      const data = await api("/api/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ json: text, suite }),
      });
      applySnapshot(data.snapshot);
      setIngestStatus("✓ pasted report ingested — +" + data.added + " run(s), " + data.duplicates + " duplicate(s) skipped");
      toast("pasted report ingested", "success");
      showError(false);
    } catch (err) {
      setIngestStatus("✗ " + (err && err.message ? err.message : "ingest failed"));
      toast("paste ingest failed — " + (err && err.message ? err.message : "unknown error"), "error");
    } finally {
      setIngestBusy(false);
    }
  }

  async function onReset() {
    setIngestBusy(true);
    setIngestStatus("restoring fixture-only state…");
    try {
      const data = await api("/api/reset", { method: "POST" });
      applySnapshot(data.snapshot);
      setIngestStatus("✓ store reset — fixture-only state restored (policy back to defaults)");
      toast("store reset to the bundled fixture", "success");
      showError(false);
    } catch (err) {
      setIngestStatus("✗ " + (err && err.message ? err.message : "reset failed"));
      toast("reset failed", "error");
    } finally {
      setIngestBusy(false);
    }
  }

  // ── Export ──────────────────────────────────────────────────
  async function downloadExport(format) {
    const res = await fetch("/api/export?format=" + format + "&XTransformPort=" + window.XT_PORT);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download =
      format === "md" ? "flakeguard-report.md"
      : format === "csv" ? "flakeguard-tests.csv"
      : "flakeguard-snapshot.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function bindExportButtons() {
    const bind = (id, format) => {
      const btn = $(id);
      if (!btn) return;
      btn.addEventListener("click", async () => {
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = "…";
        try {
          await downloadExport(format);
          btn.textContent = "✓ downloaded";
          toast("exported " + format.toUpperCase(), "success");
        } catch (err) {
          btn.textContent = "✗ failed";
          toast("export failed", "error");
        } finally {
          setTimeout(() => {
            btn.textContent = label;
            btn.disabled = false;
          }, 1500);
        }
      });
    };
    bind("#export-json", "json");
    bind("#export-md", "md");
    bind("#export-csv", "csv");
  }

  // ── Drawer (run-by-run timeline) ────────────────────────────
  function openDrawer(testKey) {
    if (!state.report) return;
    const t = state.report.tests.find((x) => x.testKey === testKey);
    if (!t) return;
    state.drawerKey = testKey;
    const drawer = $("#drawer");
    const overlay = $("#drawer-overlay");
    if (!drawer || !overlay) return;

    const metrics = [
      ["score", t.score],
      ["runs", t.runs],
      ["passed", t.passed],
      ["failed", t.failed],
      ["skipped", t.skipped],
      ["flips", t.flips],
      ["streak", t.maxFailStreak],
      ["max retries", t.maxRetries],
      ["flipRate", fmtPct(t.flipRate)],
      ["failRateW", fmtPct(t.failRateW)],
      ["retryRate", fmtPct(t.retryRate)],
      ["first seen", shortTime(t.firstSeen)],
    ];
    const rows = t.occurrences
      .map((o) => {
        const icon = o.status === "passed" ? '<span class="tl-icon-ok">✓</span>' : o.status === "failed" ? '<span class="tl-icon-bad">✗</span>' : '<span class="tl-icon-skip">−</span>';
        return (
          '<div class="tl-row">' +
          "<span>" + esc(shortTime(o.startedAt)) + "</span>" +
          "<span>" + icon + "</span>" +
          "<span>" + o.durationMs + "ms" + (o.retries > 0 ? ' <span class="tl-retry">↻' + o.retries + "</span>" : "") + "</span>" +
          '<span class="tl-runid" title="' + esc(o.runId) + '">' + esc(o.runId) + "</span>" +
          "</div>"
        );
      })
      .join("");

    drawer.innerHTML =
      '<div class="drawer-head">' +
      '<div class="drawer-title">' + esc(t.testKey) + "</div>" +
      '<button class="drawer-close" id="drawer-close" type="button">✕ close</button>' +
      "</div>" +
      '<div class="drawer-chips">' +
      stateChip(t.state) +
      '<span class="chip"><span class="dot" style="background:var(--accent)"></span>score ' + t.score + "</span>" +
      "<span class=\"chip\">" + esc(t.suite) + "</span>" +
      "<span class=\"chip\">" + (t.owner ? esc(t.owner) : "(unmapped)") + "</span>" +
      "</div>" +
      '<div class="drawer-metrics">' +
      metrics.map(([label, v]) => '<div class="m"><div class="m-label">' + esc(String(label)) + '</div><div class="m-value">' + esc(String(v)) + "</div></div>").join("") +
      "</div>" +
      "<h4 style='margin:0 0 8px'>Run-by-run timeline (" + t.occurrences.length + " occurrences)</h4>" +
      '<div class="card" style="padding:8px 10px">' + (rows || '<div class="subtle">no occurrences</div>') + "</div>";

    drawer.classList.remove("hidden");
    overlay.classList.remove("hidden");
    const close = $("#drawer-close");
    if (close) close.addEventListener("click", closeDrawer);
  }

  function closeDrawer() {
    state.drawerKey = null;
    const drawer = $("#drawer");
    const overlay = $("#drawer-overlay");
    if (drawer) drawer.classList.add("hidden");
    if (overlay) overlay.classList.add("hidden");
  }

  // ── Heatmap ─────────────────────────────────────────────────
  function renderHeatmap(h) {
    const max = Math.max(1, h.max || 0);
    const head = h.weeks.map((w) => "<th>" + esc(w) + "</th>").join("");
    const body = h.suites
      .map((suite, i) => {
        const cells = h.grid[i]
          .map((n) => {
            if (n <= 0) return '<td><div class="heat-cell zero">·</div></td>';
            const ratio = n / max;
            const alpha = 0.15 + ratio * 0.75;
            const color = ratio >= 0.67 ? "239, 68, 68" : ratio >= 0.34 ? "249, 115, 22" : "167, 139, 250";
            return '<td><div class="heat-cell" style="background:rgba(' + color + "," + alpha.toFixed(2) + ')" title="' + esc(suite) + " · " + n + ' problem test(s)">' + n + "</div></td>";
          })
          .join("");
        return '<tr><td class="suite">' + esc(suite) + "</td>" + cells + "</tr>";
      })
      .join("");
    panes.heatmap.innerHTML =
      '<div class="toolbar"><div>' +
      '<h2 class="h-title">Flake heatmap — suite × ISO week</h2>' +
      '<div class="subtle">' + esc(h.note) + "</div></div>" +
      '<div class="btn-group">' + exportButtonsHtml() + "</div></div>" +
      '<div class="card"><div class="scroll-x"><table class="heat-grid">' +
      "<thead><tr><th>SUITE</th>" + head + "</tr></thead><tbody>" + body + "</tbody></table></div>" +
      '<div class="heat-legend"><span class="subtle">0</span>' +
      '<span class="heat-swatch" style="background:rgba(167,139,250,0.25)"></span>' +
      '<span class="heat-swatch" style="background:rgba(249,115,22,0.55)"></span>' +
      '<span class="heat-swatch" style="background:rgba(239,68,68,0.9)"></span>' +
      '<span class="subtle">max ' + max + "</span></div></div>";
    bindExportButtons();
  }

  // ── Quarantine ──────────────────────────────────────────────
  function qCard(e, kind) {
    return (
      '<div class="q-card ' + kind + '">' +
      '<div class="q-test">' + esc(e.testKey) + "</div>" +
      '<div class="q-meta">' +
      '<span class="chip ' + (kind === "active" ? "state-quarantined" : "state-failing") + '">' + kind + "</span>" +
      '<span class="subtle">rule: ' + esc(e.rule) + " · score " + e.score + "</span>" +
      '<span class="subtle">' + esc(shortTime(e.createdAt)) + " → " + esc(shortTime(e.expiresAt)) + "</span>" +
      "</div>" +
      (e.reason ? '<div class="subtle" style="margin-top:6px">' + esc(e.reason) + "</div>" : "") +
      "</div>"
    );
  }

  function renderQuarantine(data) {
    const activeCards = data.active.map((e) => qCard(e, "active")).join("");
    const expiredCards = data.expired.map((e) => qCard(e, "expired")).join("");
    panes.quarantine.innerHTML =
      '<div class="toolbar"><div>' +
      '<h2 class="h-title">Quarantine board</h2>' +
      '<div class="subtle">' + data.activeCount + " active · " + data.expiredCount + " expired · apply quarantines every test with score ≥ autoQuarantineScore</div></div>" +
      '<button class="btn" id="apply-btn" type="button">⚡ Apply policy now</button></div>' +
      '<div class="board-cols">' +
      '<div><p class="board-col-title"><span class="chip state-quarantined">active</span> hiding (but on a budget)</p>' +
      (activeCards || '<div class="empty">nothing actively quarantined</div>') + "</div>" +
      '<div><p class="board-col-title"><span class="chip state-failing">expired</span> can\'t hide forever (F003)</p>' +
      (expiredCards || '<div class="empty">no expired quarantines — the gate is clean on this front</div>') + "</div>" +
      "</div>";
    const btn = $("#apply-btn");
    if (btn) {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const res = await api("/api/quarantine/apply", { method: "POST" });
          state.quarantine = null;
          state.loaded.quarantine = false;
          applySnapshot(res.snapshot);
          toast(res.applied.length ? "quarantined " + res.applied.length + " test(s)" : "no new quarantines — all qualifying tests already active", "success");
        } catch (err) {
          toast("apply failed — " + (err && err.message ? err.message : "unknown"), "error");
        } finally {
          btn.disabled = false;
          void loadQuarantine();
        }
      });
    }
  }

  // ── Owners ──────────────────────────────────────────────────
  function renderOwners(data) {
    const report = state.report;
    const cards = data.owners
      .map((o) => {
        const tests = report ? report.tests.filter((t) => (t.owner ?? "(unmapped)") === o.owner) : [];
        const rows = tests
          .map(
            (t) =>
              "<tr>" +
              '<td class="key" title="' + esc(t.testKey) + '">' + esc(t.testKey) + "</td>" +
              '<td class="num">' + t.score + "</td>" +
              "<td>" + stateChip(t.state) + "</td>" +
              "</tr>",
          )
          .join("");
        return (
          '<div class="owner-card' + (o.owner === "(unmapped)" ? " unmapped" : "") + '">' +
          '<div class="owner-head"><span class="owner-name">' + esc(o.owner) + "</span>" +
          (o.owner === "(unmapped)" ? '<span class="chip high">F005</span>' : "") +
          "</div>" +
          '<div class="owner-stats"><span>tests <b>' + o.tests + "</b></span><span>flaky <b>" + o.flaky + "</b></span>" +
          "<span>failing <b>" + o.failing + "</b></span><span>quarantined <b>" + o.quarantined + "</b></span>" +
          "<span>worst <b>" + o.worstScore + "</b></span></div>" +
          (rows
            ? '<div class="scroll-x"><table class="matrix"><thead><tr><th>TEST</th><th>SCORE</th><th>STATE</th></tr></thead><tbody>' + rows + "</tbody></table></div>"
            : '<div class="subtle">no tests in the current snapshot</div>') +
          "</div>"
        );
      })
      .join("");
    panes.owners.innerHTML =
      '<div class="toolbar"><div>' +
      '<h2 class="h-title">Owners — flake debt routing</h2>' +
      '<div class="subtle">per-owner rollup from CODEOWNERS (last match wins); "(unmapped)" = F005</div></div></div>' +
      '<div class="owner-cards">' + (cards || '<div class="empty">no owners — load a CODEOWNERS file via CLI `ingest --codeowners`</div>') + "</div>";
  }

  // ── Trends (v0.2) ───────────────────────────────────────────
  const SPARK_BLOCKS = "▁▂▃▄▅▆▇█";

  function sparkline(values) {
    const max = values.reduce((m, v) => Math.max(m, v), 0);
    return values.map((v) => SPARK_BLOCKS[max > 0 ? Math.round((v / max) * (SPARK_BLOCKS.length - 1)) : 0]).join("");
  }

  // Same cell-shading pattern as the heatmap: violet → orange → red intensity.
  function trendRow(label, values, title) {
    const max = values.reduce((m, v) => Math.max(m, v), 0);
    const cells = values
      .map((n) => {
        if (n <= 0) return '<td><div class="heat-cell zero">·</div></td>';
        const ratio = n / max;
        const alpha = (0.15 + ratio * 0.75).toFixed(2);
        const color = ratio >= 0.67 ? "239, 68, 68" : ratio >= 0.34 ? "249, 115, 22" : "167, 139, 250";
        return '<td><div class="heat-cell" style="background:rgba(' + color + "," + alpha + ')" title="' + esc(title) + " · " + n + '">' + n + "</div></td>";
      })
      .join("");
    return '<tr><td class="suite">' + esc(label) + "</td>" + cells + "</tr>";
  }

  function renderTrends(t) {
    const weeks = t.weeks || [];
    const lastWeek = weeks.length ? weeks[weeks.length - 1] : null;
    const worstScore = t.topOffenders.length ? t.topOffenders[0].score : 0;
    const weekHead = weeks.map((w) => "<th>" + esc(w.week) + "</th>").join("");
    const offenderRows = t.topOffenders
      .map((o) => {
        const scoreCls = o.score >= 60 ? "score-hot" : o.score >= 25 ? "score-warm" : "";
        return (
          "<tr>" +
          '<td class="key" title="' + esc(o.testKey) + '">' + esc(o.testKey) + "</td>" +
          '<td class="mono">' + (o.owner ? esc(o.owner) : '<span class="subtle">(unmapped)</span>') + "</td>" +
          '<td class="num ' + scoreCls + '">' + o.score + "</td>" +
          "<td>" + stateChip(o.state) + "</td>" +
          '<td class="spark" title="weekly fails, oldest → current week">' + sparkline(o.series.map((s) => s.fails)) + "</td>" +
          "</tr>"
        );
      })
      .join("");
    const regRows = t.regressions
      .map(
        (r) =>
          "<tr>" +
          '<td class="key" title="' + esc(r.testKey) + '">' + esc(r.testKey) + "</td>" +
          '<td class="mono">' + (r.owner ? esc(r.owner) : '<span class="subtle">(unmapped)</span>') + "</td>" +
          '<td class="num">' + r.priorScore + " → " + r.recentScore + "</td>" +
          '<td class="num score-hot">+' + r.delta + "</td>" +
          '<td class="num">' + r.runsRecent + "/" + r.runsPrior + "</td>" +
          "</tr>",
      )
      .join("");
    panes.trends.innerHTML =
      '<div class="toolbar"><div>' +
      '<h2 class="h-title">Trends — weekly flake, regressions &amp; waste</h2>' +
      '<div class="subtle">' + weeks.length + " ISO weeks · snapshot " + esc(shortTime(t.meta.generatedAt)) + "</div></div>" +
      '<div class="btn-group">' + exportButtonsHtml() + "</div></div>" +
      '<div class="stats">' +
      statCard("worst", "Waste estimate", t.waste.human) +
      statCard("failing", "Regressions", t.regressions.length) +
      statCard("flaky", "Problem tests last week", lastWeek ? lastWeek.problemTests : 0) +
      statCard("total", "Worst current score", worstScore) +
      "</div>" +
      '<div class="card"><h3 class="card-title">Weekly flake — runs · failures · problem tests (last 8 ISO weeks, zero-filled)</h3>' +
      '<div class="scroll-x"><table class="heat-grid"><thead><tr><th>METRIC</th>' + weekHead + "</tr></thead><tbody>" +
      trendRow("runs", weeks.map((w) => w.runs), "runs ingested") +
      trendRow("failures", weeks.map((w) => w.failures), "failed test results") +
      trendRow("problem tests", weeks.map((w) => w.problemTests), "distinct tests with ≥1 failed run") +
      "</tbody></table></div></div>" +
      '<div class="card" style="margin-top:16px"><h3 class="card-title">Top offenders — worst current score · ▁▂▃▄▅▆▇█ = weekly fails</h3>' +
      (offenderRows
        ? '<div class="scroll-x"><table class="matrix"><thead><tr><th>TEST</th><th>OWNER</th><th>SCORE</th><th>STATE</th><th>WEEKLY FAILS</th></tr></thead><tbody>' + offenderRows + "</tbody></table></div>"
        : '<div class="empty">no tests tracked yet — ingest a report on the Dashboard</div>') +
      "</div>" +
      '<div class="card" style="margin-top:16px"><h3 class="card-title">Regressions — score jumped ≥ 10 to ≥ 25 (recent 14d vs prior 14d)</h3>' +
      (regRows
        ? '<div class="scroll-x"><table class="matrix"><thead><tr><th>TEST</th><th>OWNER</th><th>SCORE</th><th>+Δ</th><th>RUNS (recent/prior)</th></tr></thead><tbody>' + regRows + "</tbody></table></div>"
        : '<div class="empty">(no regressions)</div>') +
      "</div>" +
      '<div class="subtle" style="margin-top:14px">' + esc(t.note) + " · " + esc(t.waste.note) + "</div>";
    bindExportButtons();
  }

  async function loadTrends() {
    const pane = panes.trends;
    if (state.trends) {
      renderTrends(state.trends);
      state.loaded.trends = true;
      return;
    }
    pane.innerHTML = SKELETON_DASH;
    try {
      state.trends = await api("/api/trends");
      renderTrends(state.trends);
      state.loaded.trends = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load trends.</div>';
      showError(true);
    }
  }

  // ── Policy ──────────────────────────────────────────────────
  const POLICY_FIELDS = [
    { key: "flakeScoreThreshold", label: "flakeScoreThreshold", hint: "score ≥ this marks a test flaky (0-100)" },
    { key: "minRuns", label: "minRuns", hint: "minimum counted runs before evidence is trusted" },
    { key: "autoQuarantineScore", label: "autoQuarantineScore", hint: "score ≥ this auto-quarantines at ingest / apply (0-100)" },
    { key: "quarantineDays", label: "quarantineDays", hint: "quarantine lifetime in days" },
    { key: "retryBudget", label: "retryBudget", hint: "retries tolerated per run before F004" },
    { key: "maxFailingRuns", label: "maxFailingRuns", hint: "longest tolerated failure streak before F002" },
  ];

  function renderPolicy(policy) {
    const fields = POLICY_FIELDS.map(
      (f) =>
        '<div class="form-field">' +
        '<label for="pf-' + f.key + '">' + f.label + "</label>" +
        '<input id="pf-' + f.key + '" type="number" step="1" value="' + policy[f.key] + '" />' +
        '<div class="hint">' + f.hint + "</div></div>",
    ).join("");
    panes.policy.innerHTML =
      '<div class="toolbar"><div>' +
      '<h2 class="h-title">Policy — the 6 guardrail knobs</h2>' +
      '<div class="subtle">drives scoring verdicts, auto-quarantine and the rules; persisted to data/policy.json</div></div></div>' +
      '<div class="card"><div class="form-grid">' + fields + "</div>" +
      '<div class="target-row" style="margin-top:14px">' +
      '<button class="btn" id="policy-save" type="button">Save policy</button>' +
      '<span id="policy-status" class="subtle" role="status"></span>' +
      "</div></div>" +
      // v0.2 — CI gate card (appended; the policy form above is untouched)
      '<div class="card" style="margin-top:16px"><h3 class="card-title">CI gate</h3>' +
      '<div class="subtle">Same verdict as `flakeguard gate --max-score N`: fails when any non-quarantined test scores above N or any quarantine has expired (F003).</div>' +
      '<div class="target-row">' +
      '<label class="subtle" for="gate-max">max score</label>' +
      '<input id="gate-max" class="target-input suite-input" type="number" min="0" max="100" step="1" value="50" aria-label="Gate max score" />' +
      '<button class="btn" id="gate-run" type="button">Run gate</button>' +
      '<span id="gate-status" class="subtle" role="status"></span>' +
      "</div>" +
      '<div id="gate-result"></div></div>';
    const gateBtn = $("#gate-run");
    if (gateBtn) gateBtn.addEventListener("click", () => void runGate());
    const btn = $("#policy-save");
    if (btn) {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        const status = $("#policy-status");
        const body = {};
        for (const f of POLICY_FIELDS) {
          const el = $("#pf-" + f.key);
          if (el) body[f.key] = Number(el.value);
        }
        try {
          const res = await api("/api/policy", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          state.policy = res.policy;
          applySnapshot(res.snapshot);
          if (status) status.textContent = "✓ policy saved — re-scored the store";
          toast("policy saved", "success");
          showError(false);
        } catch (err) {
          if (status) status.textContent = "✗ " + (err && err.message ? err.message : "save failed");
          toast("policy rejected — " + (err && err.message ? err.message : "invalid values"), "error");
        } finally {
          btn.disabled = false;
        }
      });
    }
  }

  function gateVerdictHtml(g) {
    if (g.ok) {
      return '<div class="gate-ok">✓ gate passed — 0 failing tests above score ' + g.maxScore + " · 0 expired quarantines</div>";
    }
    const failing = g.failing || [];
    const expired = g.expiredQuarantines || [];
    const failRows = failing
      .map(
        (f) =>
          "<tr>" +
          '<td class="key" title="' + esc(f.testKey) + '">' + esc(f.testKey) + "</td>" +
          '<td class="num score-hot">' + f.score + "</td>" +
          "<td>" + esc(f.state) + "</td>" +
          '<td class="mono">' + (f.owner ? esc(f.owner) : '<span class="subtle">(unmapped)</span>') + "</td>" +
          "</tr>",
      )
      .join("");
    const expRows = expired
      .map(
        (e) =>
          "<tr>" +
          '<td class="key" title="' + esc(e.testKey) + '">' + esc(e.testKey) + "</td>" +
          "<td>" + esc(shortTime(e.expiresAt)) + "</td>" +
          "</tr>",
      )
      .join("");
    return (
      '<div class="gate-bad">✗ gate failed — ' + failing.length + " failing test(s) above score " + g.maxScore +
      " · " + expired.length + " expired quarantine(s)</div>" +
      (failRows
        ? '<div class="scroll-x"><table class="matrix"><thead><tr><th>FAILING TEST</th><th>SCORE</th><th>STATE</th><th>OWNER</th></tr></thead><tbody>' + failRows + "</tbody></table></div>"
        : "") +
      (expRows
        ? '<div class="scroll-x" style="margin-top:10px"><table class="matrix"><thead><tr><th>EXPIRED QUARANTINE</th><th>EXPIRED AT</th></tr></thead><tbody>' + expRows + "</tbody></table></div>"
        : "")
    );
  }

  async function runGate() {
    const input = $("#gate-max");
    const status = $("#gate-status");
    const result = $("#gate-result");
    const btn = $("#gate-run");
    const raw = input && input.value.trim() !== "" ? Number(input.value) : NaN;
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) {
      if (status) status.textContent = "✗ max score must be a number between 0 and 100";
      return;
    }
    if (btn) btn.disabled = true;
    if (status) status.textContent = "running gate…";
    try {
      const g = await api("/api/gate?max-score=" + raw);
      if (result) result.innerHTML = gateVerdictHtml(g);
      if (status) status.textContent = "✓ checked " + shortTime(g.checkedAt);
      showError(false);
    } catch (err) {
      if (status) status.textContent = "✗ " + (err && err.message ? err.message : "gate failed to run");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ── History ─────────────────────────────────────────────────
  function renderHistory(entries) {
    const list = entries && entries.length
      ? entries
          .map((e) => {
            const t = String(e.at || "").replace("T", " ").slice(0, 19);
            return (
              '<button class="history-item" data-id="' + e.id + '" type="button">' +
              '<span class="history-target"><span class="history-badge">#' + e.id + "</span>" + esc(e.source) +
              (e.runs ? ' <span class="subtle">+' + e.runs + " runs</span>" : "") + "</span>" +
              '<span class="history-meta">' + esc(t) + " · " + esc(e.summary) + "</span>" +
              "</button>"
            );
          })
          .join("")
      : '<div class="empty">no ingests recorded yet</div>';
    panes.history.innerHTML =
      '<div class="toolbar"><div>' +
      '<h2 class="h-title">Ingest history</h2>' +
      '<div class="subtle">the last 8 ingests (boot seed, user ingests, pastes, fixture resets) — click one to revisit its point-in-time snapshot</div></div></div>' +
      '<div class="card"><div class="history-list">' + list + "</div></div>";
    panes.history.querySelectorAll(".history-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const entry = (state.history ?? []).find((x) => String(x.id) === btn.dataset.id);
        if (!entry) return;
        applySnapshot(entry.snapshot);
        toast("restored snapshot #" + entry.id + " — point-in-time view (not persisted)", "success");
        switchTab("dashboard");
      });
    });
  }

  // ── Docs ────────────────────────────────────────────────────
  function renderDocs(data) {
    panes.docs.innerHTML = '<div class="docs">' + data.html + "</div>";
  }

  // ── snapshot application / invalidation ─────────────────────
  function applySnapshot(report) {
    state.report = report;
    state.policy = report.policy;
    state.loaded.dashboard = true;
    // everything derived from the store is now stale — docs stay cached
    state.heatmap = null;
    state.quarantine = null;
    state.loaded.heatmap = false;
    state.loaded.quarantine = false;
    state.loaded.owners = false;
    state.trends = null;
    state.loaded.trends = false;
    state.loaded.history = false;
    if (state.drawerKey) closeDrawer();
    setVersion(report.meta.version);
    renderDashboard(report);
    if (!panes.heatmap.classList.contains("hidden")) void loadHeatmap();
    if (!panes.quarantine.classList.contains("hidden")) void loadQuarantine();
    if (!panes.owners.classList.contains("hidden")) void loadOwners();
    if (!panes.trends.classList.contains("hidden")) void loadTrends();
    if (!panes.history.classList.contains("hidden")) void loadHistory();
  }

  async function loadHeatmap() {
    const pane = panes.heatmap;
    if (state.heatmap) {
      renderHeatmap(state.heatmap);
      state.loaded.heatmap = true;
      return;
    }
    pane.innerHTML = SKELETON_DASH;
    try {
      state.heatmap = await api("/api/heatmap");
      renderHeatmap(state.heatmap);
      state.loaded.heatmap = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load the heatmap.</div>';
      showError(true);
    }
  }

  async function loadQuarantine() {
    const pane = panes.quarantine;
    if (state.quarantine) {
      renderQuarantine(state.quarantine);
      state.loaded.quarantine = true;
      return;
    }
    pane.innerHTML = SKELETON_LIST;
    try {
      state.quarantine = await api("/api/quarantine");
      renderQuarantine(state.quarantine);
      state.loaded.quarantine = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load the quarantine board.</div>';
      showError(true);
    }
  }

  async function loadOwners() {
    const pane = panes.owners;
    pane.innerHTML = SKELETON_LIST;
    try {
      const data = await api("/api/owners");
      renderOwners(data);
      state.loaded.owners = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load owners.</div>';
      showError(true);
    }
  }

  async function loadPolicy() {
    const pane = panes.policy;
    pane.innerHTML = SKELETON_LIST;
    try {
      const data = state.policy ? { policy: state.policy } : await api("/api/policy");
      state.policy = data.policy;
      renderPolicy(state.policy);
      state.loaded.policy = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load the policy.</div>';
      showError(true);
    }
  }

  async function loadHistory() {
    const pane = panes.history;
    pane.innerHTML = SKELETON_LIST;
    try {
      const data = await api("/api/history");
      state.history = data.entries ?? [];
      renderHistory(state.history);
      state.loaded.history = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load history.</div>';
      showError(true);
    }
  }

  async function loadDocs() {
    const pane = panes.docs;
    pane.innerHTML = '<div class="skeleton" style="height:320px"></div>';
    try {
      const data = state.docs ?? (await api("/api/docs"));
      state.docs = data;
      renderDocs(data);
      state.loaded.docs = true;
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load the docs.</div>';
      showError(true);
    }
  }

  async function loadDashboard() {
    const pane = panes.dashboard;
    if (state.report) {
      renderDashboard(state.report);
      state.loaded.dashboard = true;
      return;
    }
    pane.innerHTML = SKELETON_DASH;
    try {
      const report = await api("/api/report");
      applySnapshot(report);
      showError(false);
    } catch (err) {
      pane.innerHTML = '<div class="empty">Could not load the dashboard.</div>';
      showError(true);
    }
  }

  // ── tab wiring ──────────────────────────────────────────────
  const loaders = {
    dashboard: loadDashboard,
    heatmap: loadHeatmap,
    quarantine: loadQuarantine,
    owners: loadOwners,
    trends: loadTrends,
    policy: loadPolicy,
    history: loadHistory,
    docs: loadDocs,
  };

  async function loadTab(tab) {
    if (tab === "creator") { state.loaded.creator = true; return; } /* __creator_tab_support__ */
    if (state.loaded[tab]) return;
    await loaders[tab]();
  }

  function switchTab(tab) {
    document.querySelectorAll(".tab").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
      b.setAttribute("aria-selected", b.dataset.tab === tab ? "true" : "false");
    });
    Object.entries(panes).forEach(([name, el]) => el.classList.toggle("hidden", name !== tab));
    void loadTab(tab);
  }

  document.querySelectorAll(".tab").forEach((b) => {
    b.addEventListener("click", () => switchTab(b.dataset.tab));
  });

  const overlay = $("#drawer-overlay");
  if (overlay) overlay.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrawer();
  });

  switchTab("dashboard");
})();
