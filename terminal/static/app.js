/* LB Terminal — dashboard PAPER. Modes : "live" (SSE /api/stream, repli polling 2 s) ou "static" (snapshot chiffré AES-GCM). */
(() => {
const TZ = "Europe/Paris";
const COLORS = ["#38d6ff", "#19d38a", "#9b7bff", "#ff6bd6", "#ffb020", "#ff7a45"];
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const fmtTime = (ts, sec = true) => { const d = toDate(ts); return d ? d.toLocaleTimeString("fr-FR", {timeZone: TZ, hour: "2-digit", minute: "2-digit", second: sec ? "2-digit" : undefined}) : "—"; };
const fmtDT = ts => { const d = toDate(ts); return d ? d.toLocaleString("fr-FR", {timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"}) : "—"; };
function toDate(ts) { if (ts == null) return null; const d = typeof ts === "number" ? new Date(ts * 1000) : new Date(ts); return isNaN(d) ? null : d; }
const usd = (v, d = 2) => v == null || isNaN(v) ? "—" : Number(v).toLocaleString("fr-FR", {minimumFractionDigits: d, maximumFractionDigits: d}) + " $";
const sgn = (v, d = 2) => v == null ? "—" : (v > 0 ? "+" : "") + usd(v, d);
const pct = (v, d = 2) => v == null ? "—" : (v > 0 ? "+" : "") + Number(v).toLocaleString("fr-FR", {maximumFractionDigits: d, minimumFractionDigits: d}) + " %";
const cls = v => v > 0 ? "pos" : v < 0 ? "neg" : "flat";
const num = (v, d = 4) => v == null || v === "" ? "—" : (typeof v === "number" ? v.toLocaleString("fr-FR", {maximumFractionDigits: d}) : esc(v));
function ago(ts) { const d = toDate(ts); if (!d) return "—"; const s = (Date.now() - d) / 1000; if (s < 60) return `il y a ${Math.max(0, s | 0)} s`; if (s < 3600) return `il y a ${s / 60 | 0} min`; if (s < 86400) return `il y a ${s / 3600 | 0} h`; return fmtDT(ts); }

let STATE = null, charts = [], seenFeed = new Set(), firstFeed = true, lastRoute = null;

/* ---------- horloge ---------- */
setInterval(() => { $("#clock").textContent = new Date().toLocaleTimeString("fr-FR", {timeZone: TZ}) + " Paris"; }, 1000);

/* ---------- charts ---------- */
function mkChart(el, opts = {}) {
  const c = LightweightCharts.createChart(el, {
    autoSize: true, layout: {attributionLogo: false, background: {color: "transparent"}, textColor: "#7f8ba3", fontFamily: "JetBrains Mono, monospace", fontSize: 11},
    grid: {vertLines: {color: "rgba(26,36,56,.45)"}, horzLines: {color: "rgba(26,36,56,.45)"}},
    rightPriceScale: {borderColor: "#1a2438"}, timeScale: {borderColor: "#1a2438", timeVisible: true, secondsVisible: false,
      tickMarkFormatter: t => new Date(t * 1000).toLocaleTimeString("fr-FR", {timeZone: TZ, hour: "2-digit", minute: "2-digit"})},
    localization: {locale: "fr-FR", timeFormatter: t => fmtDT(t)}, crosshair: {mode: 1}, handleScroll: !opts.static, handleScale: !opts.static, ...opts.extra,
  });
  charts.push(c); return c;
}
function dedupe(curve) { const m = new Map(); for (const [t, v] of curve) m.set(t, v); return [...m].sort((a, b) => a[0] - b[0]).map(([time, value]) => ({time, value})); }
function clearCharts() { charts.forEach(c => { try { c.remove(); } catch (e) {} }); charts = []; }

/* ---------- routing ---------- */
function route() { const h = location.hash.replace(/^#\/?/, ""); const [a, b, c] = h.split("/"); if (a === "s" && b) return {page: "sys", id: b, tab: c || "perf"}; if (a === "agents") return {page: "agents"}; return {page: "home"}; }
window.addEventListener("hashchange", () => render(true));

function nav() {
  const r = route(), sys = STATE?.systems || [];
  $("#nav").innerHTML = `<a href="#/" class="${r.page === "home" ? "on" : ""}">Vue d'ensemble</a>` +
    sys.map(s => `<a href="#/s/${s.id}" class="${r.id === s.id ? "on" : ""}"><span class="dot ${s.running ? "run" : ""}"></span>${esc(shortName(s))}${s.is_demo ? " · démo" : ""}</a>`).join("") +
    `<a href="#/agents" class="${r.page === "agents" ? "on" : ""}">Salle des agents</a>`;
}
const shortName = s => ({"arb-cex": "Arbitrage CEX", "polymarket-updown": "UP/DOWN Polymarket", "memecoin-v3": "Memecoin v3"}[s.id] || s.label);
const tags = s => `<div class="tags">${s.is_demo ? '<span class="tag demo">DÉMO · données fictives</span>' : '<span class="tag paper">PAPER</span>'}<span class="tag ${s.running ? "run" : "stop"}">${s.running ? "● En marche" : "■ Arrêté"}</span></div>`;

function render(force) {
  if (!STATE) return;
  nav();
  const r = route(), key = JSON.stringify(r);
  const structural = force || key !== lastRoute;
  if (structural) { clearCharts(); lastRoute = key; firstFeed = true; seenFeed = new Set(); }
  if (r.page === "home") home(structural);
  else if (r.page === "agents") agentsPage(structural);
  else sysPage(r, structural);
}

/* ---------- vue d'ensemble ---------- */
let homeSeries = {}, sparkSeries = {};
function home(structural) {
  const sys = STATE.systems;
  if (structural) {
    homeSeries = {}; sparkSeries = {};
    $("#view").innerHTML = `
      <div class="head"><div><h1>Vue d'ensemble</h1><p>Comparaison des systèmes de paper trading en temps réel</p></div><span class="tag paper">● PAPER · simulation</span></div>
      <div id="cards" class="grid g3"></div>
      <div class="grid g2" style="margin-top:14px">
        <div class="panel"><div class="panel-h"><h2>Performance comparée (% du capital)</h2><div id="lg" class="legend"></div></div><div id="cmp" class="chart"></div></div>
        <div class="panel"><div class="panel-h"><h2>Activité des agents</h2><a href="#/agents" style="font-size:12px">Tout voir →</a></div><div id="mini-feed" class="feed" style="max-height:340px"></div></div>
      </div>
      <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Tableau comparatif</h2></div><div class="tbl" id="cmp-tbl"></div></div>`;
    $("#cards").innerHTML = sys.map((s, i) => `
      <div class="panel sys-card" onclick="location.hash='#/s/${s.id}'" id="card-${s.id}">
        <div class="top"><div><div class="name">${esc(shortName(s))}</div><div style="color:var(--dim);font-size:12px">${esc(s.label)}</div></div>${tags(s)}</div>
        <div class="eq mono" data-f="eq"></div><div class="mono" data-f="pnl"></div>
        <div class="spark" id="sp-${s.id}"></div>
        <div class="kpis" data-f="kpis"></div>
      </div>`).join("");
    const cmp = mkChart($("#cmp"));
    sys.forEach((s, i) => {
      homeSeries[s.id] = cmp.addLineSeries({color: COLORS[i % COLORS.length], lineWidth: 2, lineStyle: s.is_demo ? 2 : 0, priceFormat: {type: "custom", formatter: v => pct(v)}, title: s.is_demo ? "démo" : ""});
      const sp = mkChart($("#sp-" + s.id), {static: true, extra: {rightPriceScale: {visible: false}, timeScale: {visible: false}, grid: {vertLines: {visible: false}, horzLines: {visible: false}}, crosshair: {vertLine: {visible: false}, horzLine: {visible: false}}}});
      const up = s.kpi.pnl_usd >= 0;
      sparkSeries[s.id] = sp.addAreaSeries({lineColor: up ? "#19d38a" : "#ff4d6d", topColor: up ? "rgba(25,211,138,.28)" : "rgba(255,77,109,.25)", bottomColor: "rgba(0,0,0,0)", lineWidth: 2, priceLineVisible: false, lastValueVisible: false});
    });
    $("#lg").innerHTML = sys.map((s, i) => `<span><i style="background:${COLORS[i % COLORS.length]}"></i>${esc(shortName(s))}${s.is_demo ? " (démo)" : ""}</span>`).join("");
  }
  sys.forEach(s => {
    const c = $("#card-" + s.id); if (!c) return;
    const k = s.kpi;
    $('[data-f="eq"]', c).textContent = usd(k.equity_usd);
    $('[data-f="pnl"]', c).innerHTML = `<span class="${cls(k.pnl_usd)}">${sgn(k.pnl_usd)} · ${pct(k.pnl_pct)}</span> <span style="color:var(--dim);font-size:12px">sur ${usd(s.capital_start_usd, 0)}</span>`;
    $('[data-f="kpis"]', c).innerHTML = kpi("Taux de réussite", k.win_rate == null ? "—" : k.win_rate + " %") + kpi("Trades", k.n_trades) + kpi("Frais", usd(k.fees_usd)) + kpi("Drawdown max", `<span class="${k.max_dd_pct > 0 ? "neg" : ""}">${pct(-k.max_dd_pct)}</span>`);
    const data = dedupe(s.curve);
    sparkSeries[s.id]?.setData(data);
    homeSeries[s.id]?.setData(data.map(p => ({time: p.time, value: (p.value / s.capital_start_usd - 1) * 100})));
  });
  if (structural) charts.forEach(c => c.timeScale().fitContent());
  $("#cmp-tbl").innerHTML = `<table><thead><tr><th>Système</th><th>Statut</th><th class="r">Capital départ</th><th class="r">Équité</th><th class="r">P&L</th><th class="r">P&L %</th><th class="r">Réussite</th><th class="r">Trades</th><th class="r">Ouverts</th><th class="r">Frais</th><th class="r">DD max</th><th>Mise à jour</th></tr></thead><tbody>` +
    sys.map(s => { const k = s.kpi; return `<tr onclick="location.hash='#/s/${s.id}'" style="cursor:pointer"><td><b>${esc(shortName(s))}</b>${s.is_demo ? ' <span class="tag demo">DÉMO</span>' : ""}</td><td>${s.running ? '<span class="pos">● en marche</span>' : '<span class="neg">■ arrêté</span>'}</td><td class="r mono">${usd(s.capital_start_usd)}</td><td class="r mono">${usd(k.equity_usd)}</td><td class="r mono ${cls(k.pnl_usd)}">${sgn(k.pnl_usd)}</td><td class="r mono ${cls(k.pnl_pct)}">${pct(k.pnl_pct, 3)}</td><td class="r mono">${k.win_rate == null ? "—" : k.win_rate + " %"}</td><td class="r mono">${k.n_trades}</td><td class="r mono">${k.n_open}</td><td class="r mono">${usd(k.fees_usd)}</td><td class="r mono neg">${pct(-k.max_dd_pct)}</td><td class="mono">${fmtDT(s.last_update)}</td></tr>`; }).join("") + "</tbody></table>";
  feedInto($("#mini-feed"), allFeed().slice(0, 40), true);
}
const kpi = (l, v, big) => `<div class="kpi ${big ? "big" : ""}"><div class="l">${l}</div><div class="v mono">${v}</div></div>`;
function allFeed() { const out = []; for (const s of STATE.systems.filter(x => !x.is_demo)) for (const f of (s.feed || [])) out.push({...f, _sys: shortName(s), _demo: s.is_demo}); return out.sort((a, b) => (toDate(b.ts) - toDate(a.ts))); }

/* ---------- page système ---------- */
let eqSeries = null;
function sysPage(r, structural) {
  const s = STATE.systems.find(x => x.id === r.id);
  if (!s) { $("#view").innerHTML = `<div class="empty">Système introuvable ou sans données pour l'instant.</div>`; return; }
  if (structural) {
    $("#view").innerHTML = `
      <div class="head"><div><h1>${esc(s.label)}</h1><p id="sys-sub"></p></div>${tags(s)}</div>
      ${s.is_demo ? `<div class="demo-banner">⚠️ <span><b>DONNÉES DE DÉMO FICTIVES.</b> Le vrai système n'a encore rien écrit dans son dossier live. Ces chiffres servent uniquement à tester l'affichage et disparaîtront dès les premières vraies données.</span></div>` : ""}
      <div class="tabs"><a href="#/s/${s.id}/perf" class="${r.tab === "perf" ? "on" : ""}">Performance</a><a href="#/s/${s.id}/agents" class="${r.tab === "agents" ? "on" : ""}">Salle des agents</a></div>
      <div id="tab"></div>`;
    if (r.tab === "agents") $("#tab").innerHTML = roomHTML();
    else {
      $("#tab").innerHTML = `
        <div class="kpis wide" id="kp"></div>
        <div class="grid g2" style="margin-top:14px">
          <div class="panel"><div class="panel-h"><h2>Courbe d'équité</h2><span class="mono" id="eq-last" style="font-size:12px;color:var(--mut)"></span></div><div id="eqc" class="chart"></div></div>
          <div class="panel"><div class="panel-h"><h2>Agents en direct</h2><a href="#/s/${s.id}/agents" style="font-size:12px">Salle des agents →</a></div><div id="mini-feed" class="feed" style="max-height:340px"></div></div>
        </div>
        <div id="smallcap"></div>
        <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Positions ouvertes</h2><span id="nopen" class="tag"></span></div><div class="tbl" id="open"></div></div>
        <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Historique des trades</h2><span id="ntr" class="tag"></span></div><div class="tbl" id="hist"></div></div>
        <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Notes du système</h2></div><div class="note" id="notes"></div></div>`;
      const c = mkChart($("#eqc"));
      const up = s.kpi.pnl_usd >= 0;
      eqSeries = c.addAreaSeries({lineColor: up ? "#19d38a" : "#ff4d6d", topColor: up ? "rgba(25,211,138,.25)" : "rgba(255,77,109,.22)", bottomColor: "rgba(0,0,0,0)", lineWidth: 2, priceFormat: {type: "custom", formatter: v => usd(v)}});
      eqSeries.createPriceLine({price: s.capital_start_usd, color: "#56627a", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "départ"});
    }
  }
  $("#sys-sub").textContent = `Dernière mise à jour : ${fmtDT(s.last_update)} (${ago(s.last_update)}) · capital de départ ${usd(s.capital_start_usd, 0)}`;
  if (r.tab === "agents") { fillRoom([s]); return; }
  const k = s.kpi;
  $("#kp").innerHTML = kpi("Équité", usd(k.equity_usd), 1) + kpi("P&L total", `<span class="${cls(k.pnl_usd)}">${sgn(k.pnl_usd)}</span>`, 1) + kpi("P&L %", `<span class="${cls(k.pnl_pct)}">${pct(k.pnl_pct, 3)}</span>`, 1) +
    kpi("Réalisé", `<span class="${cls(k.realized_pnl_usd)}">${sgn(k.realized_pnl_usd)}</span>`) + kpi("Latent", `<span class="${cls(k.unrealized_pnl_usd)}">${sgn(k.unrealized_pnl_usd)}</span>`) +
    kpi("Taux de réussite", k.win_rate == null ? "—" : k.win_rate + " %") + kpi("Trades", `${k.n_trades} <span style="color:var(--dim);font-size:11px">(${k.n_closed} clos)</span>`) + kpi("Frais payés", usd(k.fees_usd)) +
    kpi("Drawdown max", `<span class="neg">${pct(-k.max_dd_pct)}</span>`) + kpi("Drawdown actuel", `<span class="${k.cur_dd_pct > 0 ? "neg" : ""}">${pct(-k.cur_dd_pct)}</span>`);
  const data = dedupe(s.curve);
  eqSeries.setData(data);
  if (structural) charts[0]?.timeScale().fitContent();
  $("#eq-last").textContent = data.length ? `${data.length} points · dernier ${fmtTime(data[data.length - 1].time)}` : "aucun point";
  feedInto($("#mini-feed"), (s.feed || []).slice(0, 40));
  $("#smallcap").innerHTML = smallCap(s);
  $("#nopen").textContent = (s.open_positions || []).length + " ouverte(s)";
  $("#open").innerHTML = tradesTable(s.open_positions || [], true);
  $("#ntr").textContent = k.n_trades + " trades";
  $("#hist").innerHTML = tradesTable(s.trades || [], false);
  $("#notes").innerHTML = esc(s.notes || "—");
}
function smallCap(s) {
  const pf = s.status_extra?.portefeuilles;
  let rows = "";
  if (pf && typeof pf === "object") {
    rows = Object.entries(pf).map(([n, p]) => { const cap = p.capital_depart_usd, eq = p.equity_usd, pnl = p.pnl_net_realise_usd;
      return `<tr><td><b>${n === "main" ? "Principal" : esc(n.replace("small", "Petit capital "))}</b></td><td class="r mono">${usd(cap)}</td><td class="r mono">${usd(eq)}</td><td class="r mono ${cls(pnl)}">${sgn(pnl, 4)}</td><td class="r mono">${num(p.pnl_arb_usd)}</td><td class="r mono">${num(p.cout_reequilibrage_usd)}</td><td class="r mono">${num(p.trades)}</td><td class="r mono">${num(p.refus_min_ordre)}</td><td class="r mono">${num(p.refus_inventaire)}</td><td class="r mono">${num(p.virements)}</td></tr>`; }).join("");
    return `<div class="panel small-cap" style="margin-top:14px"><div class="panel-h"><h2>Vue « petit capital réel »</h2><span class="tag paper">simulé en parallèle</span></div><div class="tbl"><table><thead><tr><th>Portefeuille</th><th class="r">Capital départ</th><th class="r">Équité</th><th class="r">P&L net réalisé</th><th class="r">Gain arbitrage</th><th class="r">Coût rééquil.</th><th class="r">Trades</th><th class="r">Refus min. ordre</th><th class="r">Refus inventaire</th><th class="r">Virements</th></tr></thead><tbody>${rows}</tbody></table></div><div class="note">Même stratégie rejouée avec un petit capital : les minimums d'ordre et les frais fixes ne se réduisent pas, d'où des résultats différents.</div></div>`;
  }
  const sc = s.small_capital;
  if (sc) return `<div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Vue « petit capital réel »</h2></div><div class="kpis wide">${kpi("Capital", usd(sc.capital_usd))}${kpi("Équité", usd(sc.equity_usd))}${kpi("P&L", `<span class="${cls(sc.pnl_usd)}">${sgn(sc.pnl_usd)}</span>`)}</div><div class="note">${sc.scaled ? "Mise à l'échelle proportionnelle (indicative : les minimums d'ordre et frais fixes ne se réduisent pas)." : esc(sc.notes || "")}</div></div>`;
  return "";
}
function tradesTable(rows, open) {
  if (!rows.length) return `<div class="empty">${open ? "Aucune position ouverte" : "Aucun trade pour l'instant"}</div>`;
  return `<table><thead><tr><th>Heure (Paris)</th><th>ID</th><th>Marché</th><th>Sens</th><th>Venue</th><th class="r">Taille</th><th class="r">Entrée</th>${open ? "" : '<th class="r">Sortie</th>'}<th class="r">Frais</th>${open ? "" : '<th class="r">P&L</th>'}<th>Statut</th><th>Raison</th></tr></thead><tbody>` +
    rows.map(t => `<tr><td class="mono">${fmtDT(t.ts)}</td><td class="mono" style="color:var(--dim)">${esc(String(t.id).slice(0, 10))}</td><td><b>${esc(t.market)}</b></td><td>${esc(t.side)}</td><td>${esc(t.venue)}</td><td class="r mono">${usd(t.size_usd)}</td><td class="r mono">${num(t.entry_price, 6)}</td>${open ? "" : `<td class="r mono">${num(t.exit_price, 6)}</td>`}<td class="r mono">${usd(t.fees_usd, 4)}</td>${open ? "" : `<td class="r mono ${cls(t.pnl_usd)}">${t.pnl_usd == null ? "—" : sgn(t.pnl_usd, 4)}</td>`}<td>${t.status === "closed" ? '<span class="tag">clos</span>' : '<span class="tag run">ouvert</span>'}</td><td class="reason">${esc(t.reason)}</td></tr>`).join("") + "</tbody></table>";
}

/* ---------- salle des agents ---------- */
function roomHTML() {
  return `<div class="room"><div><div class="panel-h"><h2>Agents & analystes</h2><span class="legend"><span class="st st-analyse">analyse</span><span class="st st-vote">vote</span><span class="st st-décision">décision</span><span class="st st-alerte">alerte</span><span class="st st-idle">idle</span></span></div><div id="agents" class="agents"></div></div>
    <div class="panel"><div class="panel-h"><h2>Flux en direct</h2><span class="conn on"><i></i><b>live</b></span></div><div id="feed" class="feed"></div></div></div>`;
}
function agentsPage(structural) {
  if (structural) $("#view").innerHTML = `<div class="head"><div><h1>Salle des agents</h1><p>Tous les agents et analystes des systèmes réels, en temps réel${STATE.systems.some(x => x.is_demo) ? " · les systèmes en démo sont exclus (visibles sur leur page)" : ""}</p></div><span class="tag paper">● PAPER</span></div>${roomHTML()}`;
  fillRoom(STATE.systems, true);
}
function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function fillRoom(systems, multi) {
  const cards = [];
  for (const s of (multi ? systems.filter(x => !x.is_demo) : systems)) for (const a of (s.agents || [])) cards.push({...a, _sys: shortName(s), _demo: s.is_demo});
  $("#agents").innerHTML = cards.length ? cards.map(a => {
    const st = a.status || "idle", busy = st === "analyse", vote = st === "vote", alert = st === "alerte";
    const stale = (Date.now() - toDate(a.ts)) / 1000 > 300;
    const name = String(a.agent || "?"), h = hue(name);
    const ini = name.split(/[\s_-]+/).map(w => w[0]).join("").slice(0, 2).toUpperCase();
    return `<div class="agent ${!stale && busy ? "busy" : ""} ${!stale && vote ? "vote" : ""} ${alert ? "alert" : ""}">
      <div class="ah"><div class="av" style="background:linear-gradient(135deg,hsl(${h} 75% 52%),hsl(${(h + 50) % 360} 70% 38%))">${esc(ini)}</div>
      <div style="min-width:0"><div class="nm">${esc(name)}</div><div class="rl">${esc(a.role || "")}${multi ? ` · ${esc(a._sys)}` : ""}${a._demo ? " · DÉMO" : ""}</div></div></div>
      <div style="margin-top:10px"><span class="st st-${esc(st)}">${esc(st)}${(busy || vote) && !stale ? ' <span class="typing"><i></i><i></i><i></i></span>' : ""}</span>${a.market ? ` <span class="tag" style="margin-left:4px">${esc(a.market)}</span>` : ""}</div>
      <div class="msg">${esc(a.message)}</div>
      <div class="ft"><span>${ago(a.ts)}</span><span class="mono">${fmtTime(a.ts)}</span></div></div>`;
  }).join("") : `<div class="empty">Aucun agent n'a encore parlé.</div>`;
  const feed = multi ? allFeed() : (systems[0].feed || []).map(f => ({...f, _sys: shortName(systems[0])}));
  feedInto($("#feed"), feed.slice(0, 150), multi);
}
function feedInto(el, items, showSys) {
  if (!el) return;
  el.innerHTML = items.length ? items.map(f => {
    const id = f.ts + "|" + f.agent + "|" + (f.message || "").slice(0, 40);
    const isNew = !firstFeed && !seenFeed.has(id); seenFeed.add(id);
    return `<div class="fi ${isNew ? "new" : ""}"><div class="t mono">${fmtTime(f.ts)}</div><div><span class="who">${esc(f.agent)}</span> <span class="st st-${esc(f.status || "idle")}" style="font-size:9.5px;padding:1px 6px">${esc(f.status || "")}</span>${showSys && f._sys ? `<span class="sys">${esc(f._sys)}${f._demo ? " · démo" : ""}</span>` : ""}<div class="tx">${esc(f.message)}</div></div></div>`;
  }).join("") : `<div class="empty">En attente des premiers messages…</div>`;
  firstFeed = false;
}

/* ---------- transport ---------- */
function setConn(on, label) { const c = $("#conn"); c.className = "conn " + (on ? "on" : "off"); $("b", c).textContent = label; }
function onData(snap) { STATE = snap; $("#lastsync").textContent = "Synchro : " + fmtTime(snap.ts) + " (Paris)"; render(false); }

function startLive() {
  let es, poll;
  const startPoll = () => { if (poll) return; setConn(true, "polling 2 s"); poll = setInterval(async () => { try { const r = await fetch("api/full", {credentials: "same-origin"}); if (r.ok) onData(await r.json()); else setConn(false, "hors ligne"); } catch (e) { setConn(false, "hors ligne"); } }, 2000); };
  try {
    es = new EventSource("api/stream");
    es.onopen = () => setConn(true, "LIVE");
    es.onmessage = e => { setConn(true, "LIVE"); onData(JSON.parse(e.data)); };
    es.onerror = () => { setConn(false, "reconnexion…"); setTimeout(() => { if (es.readyState === 2) startPoll(); }, 4000); };
  } catch (e) { startPoll(); }
}

/* mode statique (GitHub Pages) : snapshot chiffré, clé dans le fragment #k=... (jamais envoyée au serveur) */
const b64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function startStatic(cfg) {
  const m = location.hash.match(/k=([A-Za-z0-9_-]+)/);
  if (m) { localStorage.setItem("lbk", m[1]); history.replaceState(null, "", location.pathname + location.search + "#/"); }
  const k = localStorage.getItem("lbk");
  if (!k) { $("#view").innerHTML = `<div class="empty">Accès protégé : ouvre le lien complet (avec la clé).</div>`; return; }
  const key = await crypto.subtle.importKey("raw", b64(k), "AES-GCM", false, ["decrypt"]);
  let lastTs = null;
  const tick = async () => {
    try {
      const b = Math.floor(Date.now() / 1000 / cfg.bucket);
      let j = null;
      for (const d of [1, 2, 3, 4, 5]) { const r = await fetch(`${cfg.base}d-${b - d}.json`, {cache: "no-store"}); if (r.ok) { j = await r.json(); break; } }
      if (!j) throw new Error("pas de données");
      const pt = await crypto.subtle.decrypt({name: "AES-GCM", iv: b64(j.iv)}, key, b64(j.ct));
      const snap = JSON.parse(new TextDecoder().decode(pt));
      const age = (Date.now() - toDate(snap.ts)) / 1000;
      setConn(age < 300, age < 300 ? `synchro ${Math.round(age)} s` : `retard ${Math.round(age / 60)} min`);
      if (snap.ts !== lastTs) { lastTs = snap.ts; onData(snap); }
    } catch (e) { setConn(false, "clé invalide / hors ligne"); }
  };
  tick(); setInterval(tick, cfg.every || 15000);
}

if (window.LB_STATIC) startStatic(window.LB_STATIC); else startLive();
})();
