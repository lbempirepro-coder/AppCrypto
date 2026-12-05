/* LB Terminal — dashboard PAPER (temps réel).
   Modes : "live" (serveur local, SSE /api/stream) ou "static" (GitHub Pages) :
   - chargement initial = snapshot chiffré (git, 60 s) ;
   - temps réel = relais PubNub (événements chiffrés AES-GCM, clé dans le #fragment du lien, jamais envoyée) ;
   - cours de marché = WebSockets publics des exchanges (Binance → OKX → Coinbase → Kraken, bascule automatique). */
(() => {
const TZ = "Europe/Paris";
const ORDER = ["arb-cex", "polymarket-updown", "memecoin-v3"];
const COLORS = ["#38d6ff", "#19d38a", "#9b7bff", "#ff6bd6", "#ffb020", "#ff7a45"];
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function toDate(ts) { if (ts == null) return null; const d = typeof ts === "number" ? new Date(ts * 1000) : new Date(ts); return isNaN(d) ? null : d; }
const fmtTime = (ts, sec = true) => { const d = toDate(ts); return d ? d.toLocaleTimeString("fr-FR", {timeZone: TZ, hour: "2-digit", minute: "2-digit", second: sec ? "2-digit" : undefined}) : "—"; };
const fmtDT = ts => { const d = toDate(ts); return d ? d.toLocaleString("fr-FR", {timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"}) : "—"; };
const nf = (v, d) => Number(v).toLocaleString("fr-FR", {minimumFractionDigits: d, maximumFractionDigits: d});
const usd = (v, d = 2) => v == null || isNaN(v) ? "—" : nf(v, d) + " $";
const sgn = (v, d = 2) => v == null || isNaN(v) ? "—" : (v > 0 ? "+" : "") + usd(v, d);
const pct = (v, d = 2) => v == null || isNaN(v) ? "—" : (v > 0 ? "+" : "") + nf(v, d) + " %";
const sol = (v, d = 4) => v == null || isNaN(v) ? "—" : nf(v, d) + " SOL";
const solS = (v, d = 4) => v == null || isNaN(v) ? "—" : (v > 0 ? "+" : "") + nf(v, d) + " SOL";
const cls = v => v > 0 ? "pos" : v < 0 ? "neg" : "flat";
const num = (v, d = 4) => v == null || v === "" ? "—" : (typeof v === "number" ? v.toLocaleString("fr-FR", {maximumFractionDigits: d}) : esc(v));
function ago(ts) { const d = toDate(ts); if (!d) return "—"; const s = (Date.now() - d) / 1000; if (s < 60) return `il y a ${Math.max(0, s | 0)} s`; if (s < 3600) return `il y a ${s / 60 | 0} min`; if (s < 86400) return `il y a ${s / 3600 | 0} h`; return fmtDT(ts); }
const FM = {usd: v => usd(v), sgn: v => sgn(v), pct: v => pct(v, 3), pctp: v => nf(v, 1) + " %", int: v => String(Math.round(v)), sol: v => sol(v), solS: v => solS(v), ddn: v => pct(-v), solD: v => sol(v, 4)};

let STATE = null, charts = [], seenFeed = new Set(), firstFeed = true, lastRoute = null;
const LIVEMODE = {relay: false, lat: null, last: 0, kind: "local"};
const PRICES = {}, PRICE_SRC = {name: "—"};

/* ---------- helpers DOM : mises à jour sans clignotement ---------- */
function setHTML(el, html) {
  if (!el || el.__h === html) return;
  const st = el.scrollTop; el.innerHTML = html; el.__h = html; if (st) el.scrollTop = st;
}
function animateNum(el, to, f) {
  const from = el.__n; el.__n = to;
  if (to == null || isNaN(to)) { el.textContent = "—"; return; }
  if (from == null || isNaN(from) || from === to) { el.textContent = FM[f](to); return; }
  const t0 = performance.now(), dur = 450, id = (el.__a = (el.__a || 0) + 1);
  const step = now => { if (el.__a !== id) return; const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = FM[f](from + (to - from) * e); if (k < 1) requestAnimationFrame(step); else el.textContent = FM[f](to); };
  requestAnimationFrame(step);
  el.classList.remove("up", "down"); void el.offsetWidth; el.classList.add(to > from ? "up" : "down");
}
/* items: [{k,l,n,f,sc (colore selon le signe),big,sub}] */
function patchKpis(box, items) {
  if (!box) return;
  const sig = items.map(i => i.k).join("|");
  if (box.__sig !== sig) {
    box.__sig = sig;
    box.innerHTML = items.map(i => `<div class="kpi ${i.big ? "big" : ""}" data-k="${i.k}"><div class="l">${i.l}</div><div class="v mono"></div><div class="sub mono"></div></div>`).join("");
  }
  for (const i of items) {
    const c = box.querySelector(`[data-k="${i.k}"]`); if (!c) continue;
    const v = $(".v", c); animateNum(v, i.n, i.f);
    v.classList.toggle("pos", !!i.sc && i.n > 0); v.classList.toggle("neg", !!i.sc && i.n < 0);
    const sb = $(".sub", c), t = i.sub || ""; if (sb.__t !== t) { sb.innerHTML = t; sb.__t = t; }
  }
}
function syncSeries(series, data, key, structural) {
  const last = series.__last || 0;
  if (structural || !series.__init || (data.length && data[0].time > last)) { series.setData(data); series.__init = true; }
  else for (const p of data) if (p.time >= last) series.update(p);
  series.__last = data.length ? data[data.length - 1].time : last;
}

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

/* ---------- données dérivées d'un système ---------- */
const isSol = s => s.status_extra?.unit === "SOL" && s.status_extra.equity_sol != null;
const capBasis = s => isSol(s) ? Number(s.status_extra.capital_start_sol || 10) : s.capital_start_usd;
function solPx(s) { const p = PRICES.SOL; return (p && Date.now() - p.t < 20000) ? p.v : Number(s.status_extra?.sol_usd || 0); }
function disp(s) {   // chiffres affichés : live si disponible
  const k = s.kpi, ex = s.status_extra || {};
  if (isSol(s)) {
    const px = solPx(s), eqS = ex.equity_sol, cap = Number(ex.capital_start_sol || 10);
    return {sol: true, eqS, pnlS: eqS - cap, pctS: (eqS / cap - 1) * 100, realS: ex.realized_pnl_sol, unrS: ex.unrealized_pnl_sol, px,
            eq: eqS * px, pnl: (eqS - cap) * px, pct: (eqS / cap - 1) * 100, live: !!(PRICES.SOL && Date.now() - PRICES.SOL.t < 20000)};
  }
  const lv = s.live;
  if (lv && Date.now() / 1000 - lv.t < 30) return {eq: lv.equity_usd, pnl: lv.pnl_usd, pct: lv.pnl_pct, live: true};
  return {eq: k.equity_usd, pnl: k.pnl_usd, pct: k.pnl_pct, live: false};
}

/* ---------- routing ---------- */
function route() { const h = location.hash.replace(/^#\/?/, ""); const [a, b, c] = h.split("/"); if (a === "s" && b) return {page: "sys", id: b, tab: c || "perf"}; if (a === "agents") return {page: "agents"}; return {page: "home"}; }
window.addEventListener("hashchange", () => render(true));
const shortName = s => ({"arb-cex": "Arbitrage CEX", "polymarket-updown": "UP/DOWN Polymarket", "memecoin-v3": "Memecoin v3"}[s.id] || s.label);
function nav() {
  const r = route(), sys = STATE?.systems || [];
  setHTML($("#nav"), `<a href="#/" class="${r.page === "home" ? "on" : ""}">Vue d'ensemble</a>` +
    sys.map(s => `<a href="#/s/${s.id}" class="${r.id === s.id ? "on" : ""}"><span class="dot ${s.running ? "run" : ""}"></span>${esc(shortName(s))}${s.is_demo ? " · démo" : ""}</a>`).join("") +
    `<a href="#/agents" class="${r.page === "agents" ? "on" : ""}">Salle des agents</a>`);
}
const tags = s => `<div class="tags">${s.is_demo ? '<span class="tag demo">DÉMO · données fictives</span>' : '<span class="tag paper">PAPER</span>'}<span class="tag ${s.running ? "run" : "stop"}">${s.running ? "● En marche" : "■ Arrêté"}</span>${disp(s).live ? '<span class="tag livec">● LIVE</span>' : ""}</div>`;

let renderT = null;
function scheduleRender() { if (renderT) return; renderT = setTimeout(() => { renderT = null; render(false); }, 220); }
function render(force) {
  if (!STATE) return;
  nav();
  const r = route(), key = JSON.stringify(r) + "|" + STATE.systems.map(x => x.id).join(",");
  const structural = force || key !== lastRoute;
  if (structural) { clearCharts(); lastRoute = key; firstFeed = true; seenFeed = new Set(); }
  if (r.page === "home") home(structural);
  else if (r.page === "agents") agentsPage(structural);
  else sysPage(r, structural);
}

/* ---------- vue d'ensemble ---------- */
let homeSeries = {}, sparkSeries = {};
function cardPnl(s) {
  const d = disp(s);
  if (d.sol) return `<span class="${cls(d.pnlS)}">${solS(d.pnlS)} · ${pct(d.pctS)}</span> <span style="color:var(--dim);font-size:12px">sur ${sol(capBasis(s), 0)} · ≈ ${sgn(d.pnl)}</span>`;
  return `<span class="${cls(d.pnl)}">${sgn(d.pnl)} · ${pct(d.pct)}</span> <span style="color:var(--dim);font-size:12px">sur ${usd(s.capital_start_usd, 0)}</span>`;
}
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
    $("#cards").innerHTML = sys.map(s => `
      <div class="panel sys-card" onclick="location.hash='#/s/${s.id}'" id="card-${s.id}">
        <div class="top"><div><div class="name">${esc(shortName(s))}</div><div style="color:var(--dim);font-size:12px">${esc(s.label)}</div></div><div data-f="tags"></div></div>
        <div class="eq mono" data-f="eq"></div><div class="mono" data-f="pnl"></div><div class="mono eqsub" data-f="eqsub"></div>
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
    const k = s.kpi, d = disp(s);
    setHTML($('[data-f="tags"]', c), tags(s));
    const eqEl = $('[data-f="eq"]', c);
    if (d.sol) { eqEl.__f = "sol"; animateNum(eqEl, d.eqS, "sol"); } else animateNum(eqEl, d.eq, "usd");
    setHTML($('[data-f="pnl"]', c), cardPnl(s));
    setHTML($('[data-f="eqsub"]', c), d.sol ? `<span style="color:var(--dim)">≈ ${usd(d.eq)} · SOL à ${usd(d.px)}</span>` : "");
    patchKpis($('[data-f="kpis"]', c), [
      {k: "wr", l: "Taux de réussite", n: k.win_rate, f: "pctp"}, {k: "nt", l: "Trades", n: k.n_trades, f: "int"},
      {k: "fe", l: "Frais", n: k.fees_usd, f: "usd"}, {k: "dd", l: "Drawdown max", n: k.max_dd_pct, f: "ddn", sc: false}]);
    const data = dedupe(s.curve), b = capBasis(s);
    syncSeries(sparkSeries[s.id], data, "sp" + s.id, structural);
    syncSeries(homeSeries[s.id], data.map(p => ({time: p.time, value: (p.value / b - 1) * 100})), "h" + s.id, structural);
  });
  if (structural) charts.forEach(c => c.timeScale().fitContent());
  setHTML($("#cmp-tbl"), `<table><thead><tr><th>Système</th><th>Statut</th><th class="r">Capital départ</th><th class="r">Équité</th><th class="r">P&L</th><th class="r">P&L %</th><th class="r">Réussite</th><th class="r">Trades</th><th class="r">Ouverts</th><th class="r">Frais</th><th class="r">DD max</th><th>Mise à jour</th></tr></thead><tbody>` +
    sys.map(s => { const k = s.kpi, d = disp(s); return `<tr onclick="location.hash='#/s/${s.id}'" style="cursor:pointer"><td><b>${esc(shortName(s))}</b>${s.is_demo ? ' <span class="tag demo">DÉMO</span>' : ""}</td><td>${s.running ? '<span class="pos">● en marche</span>' : '<span class="neg">■ arrêté</span>'}</td><td class="r mono">${d.sol ? sol(capBasis(s), 0) : usd(s.capital_start_usd)}</td><td class="r mono">${d.sol ? sol(d.eqS) : usd(d.eq)}</td><td class="r mono ${cls(d.sol ? d.pnlS : d.pnl)}">${d.sol ? solS(d.pnlS) : sgn(d.pnl)}</td><td class="r mono ${cls(d.pct)}">${pct(d.pct, 3)}</td><td class="r mono">${k.win_rate == null ? "—" : k.win_rate + " %"}</td><td class="r mono">${k.n_trades}</td><td class="r mono">${k.n_open}</td><td class="r mono">${usd(k.fees_usd)}</td><td class="r mono neg">${pct(-k.max_dd_pct)}</td><td class="mono">${fmtDT(s.last_update)}</td></tr>`; }).join("") + "</tbody></table>");
  feedInto($("#mini-feed"), allFeed().slice(0, 40), true);
}
function allFeed() { const out = []; for (const s of STATE.systems.filter(x => !x.is_demo)) for (const f of (s.feed || [])) out.push({...f, _sys: shortName(s), _demo: s.is_demo}); return out.sort((a, b) => (toDate(b.ts) - toDate(a.ts))); }

/* ---------- page système ---------- */
let eqSeries = null, liveSeries = null;
function sysPage(r, structural) {
  const s = STATE.systems.find(x => x.id === r.id);
  if (!s) { $("#view").innerHTML = `<div class="empty">Système introuvable ou sans données pour l'instant.</div>`; return; }
  if (structural) {
    $("#view").innerHTML = `
      <div class="head"><div><h1>${esc(s.label)}</h1><p id="sys-sub"></p></div><div id="sys-tags"></div></div>
      ${s.is_demo ? `<div class="demo-banner">⚠️ <span><b>DONNÉES DE DÉMO FICTIVES.</b> Le vrai système n'a encore rien écrit dans son dossier live. Ces chiffres servent uniquement à tester l'affichage et disparaîtront dès les premières vraies données.</span></div>` : ""}
      <div class="tabs"><a href="#/s/${s.id}/perf" class="${r.tab === "perf" ? "on" : ""}">Performance</a><a href="#/s/${s.id}/agents" class="${r.tab === "agents" ? "on" : ""}">Salle des agents</a></div>
      <div id="tab"></div>`;
    if (r.tab === "agents") $("#tab").innerHTML = roomHTML();
    else {
      $("#tab").innerHTML = `
        <div class="kpis wide" id="kp"></div>
        <div class="grid g2" style="margin-top:14px">
          <div class="panel"><div class="panel-h"><h2>Courbe d'équité${isSol(s) ? " (en SOL)" : ""}</h2><span class="mono" id="eq-last" style="font-size:12px;color:var(--mut)"></span></div><div id="eqc" class="chart"></div>
            <div class="legend" id="eqleg" style="margin-top:6px"></div></div>
          <div class="panel"><div class="panel-h"><h2>Agents en direct</h2><a href="#/s/${s.id}/agents" style="font-size:12px">Salle des agents →</a></div><div id="mini-feed" class="feed" style="max-height:340px"></div></div>
        </div>
        <div id="smallcap"></div>
        <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Positions ouvertes</h2><span id="nopen" class="tag"></span></div><div class="tbl" id="open"></div></div>
        <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Historique des trades</h2><span id="ntr" class="tag"></span></div><div class="tbl" id="hist"></div></div>
        <div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Notes du système</h2></div><div class="note" id="notes"></div></div>`;
      const c = mkChart($("#eqc"));
      const up = s.kpi.pnl_usd >= 0, sl = isSol(s);
      eqSeries = c.addAreaSeries({lineColor: up ? "#19d38a" : "#ff4d6d", topColor: up ? "rgba(25,211,138,.25)" : "rgba(255,77,109,.22)", bottomColor: "rgba(0,0,0,0)", lineWidth: 2, priceFormat: {type: "custom", formatter: v => sl ? sol(v, 4) : usd(v)}});
      eqSeries.createPriceLine({price: capBasis(s), color: "#56627a", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "départ"});
      liveSeries = sl ? null : c.addLineSeries({color: "#38d6ff", lineWidth: 1, lineStyle: 0, priceFormat: {type: "custom", formatter: v => usd(v)}, lastValueVisible: true, priceLineVisible: false, title: "live"});
    }
  }
  setHTML($("#sys-tags"), tags(s));
  $("#sys-sub").textContent = `Dernière mise à jour : ${fmtDT(s.last_update)} (${ago(s.last_update)}) · capital de départ ${isSol(s) ? sol(capBasis(s), 0) : usd(s.capital_start_usd, 0)}`;
  if (r.tab === "agents") { fillRoom([s]); return; }
  const k = s.kpi, d = disp(s), ex = s.status_extra || {};
  if (d.sol) {
    patchKpis($("#kp"), [
      {k: "eq", l: "Équité", n: d.eqS, f: "sol", big: 1, sub: `≈ ${usd(d.eq)}`}, {k: "pnl", l: "P&L total", n: d.pnlS, f: "solS", sc: 1, big: 1, sub: `≈ ${sgn(d.pnl)}`},
      {k: "pp", l: "P&L %", n: d.pctS, f: "pct", sc: 1, big: 1},
      {k: "re", l: "Réalisé", n: d.realS, f: "solS", sc: 1, sub: `≈ ${sgn(d.realS * d.px)}`}, {k: "un", l: "Latent", n: d.unrS, f: "solS", sc: 1, sub: `≈ ${sgn(d.unrS * d.px)}`},
      {k: "wr", l: "Taux de réussite", n: k.win_rate, f: "pctp"}, {k: "nt", l: "Trades", n: k.n_trades, f: "int", sub: `${k.n_closed} clos`}, {k: "fe", l: "Frais payés", n: k.fees_usd, f: "usd"},
      {k: "dd", l: "Drawdown max", n: k.max_dd_pct, f: "ddn"}, {k: "dc", l: "Drawdown actuel", n: k.cur_dd_pct, f: "ddn"}, {k: "px", l: "SOL / USD", n: d.px, f: "usd"}]);
  } else {
    patchKpis($("#kp"), [
      {k: "eq", l: d.live ? "Équité · live" : "Équité", n: d.eq, f: "usd", big: 1}, {k: "pnl", l: "P&L total", n: d.pnl, f: "sgn", sc: 1, big: 1}, {k: "pp", l: "P&L %", n: d.pct, f: "pct", sc: 1, big: 1},
      {k: "re", l: "Réalisé", n: k.realized_pnl_usd, f: "sgn", sc: 1}, {k: "un", l: "Latent", n: k.unrealized_pnl_usd, f: "sgn", sc: 1},
      {k: "wr", l: "Taux de réussite", n: k.win_rate, f: "pctp"}, {k: "nt", l: "Trades", n: k.n_trades, f: "int", sub: `${k.n_closed} clos`}, {k: "fe", l: "Frais payés", n: k.fees_usd, f: "usd"},
      {k: "dd", l: "Drawdown max", n: k.max_dd_pct, f: "ddn"}, {k: "dc", l: "Drawdown actuel", n: k.cur_dd_pct, f: "ddn"}]);
  }
  const data = dedupe(s.curve);
  syncSeries(eqSeries, data, "eq", structural);
  if (liveSeries) { const lh = dedupe(s.liveHist || []); if (lh.length) syncSeries(liveSeries, lh, "lv", structural); }
  if (structural) charts[0]?.timeScale().fitContent();
  $("#eq-last").textContent = data.length ? `${data.length} points · dernier ${fmtTime(data[data.length - 1].time)}` : "aucun point";
  setHTML($("#eqleg"), `<span><i style="background:${k.pnl_usd >= 0 ? "#19d38a" : "#ff4d6d"}"></i>Équité officielle du système</span>${liveSeries ? '<span><i style="background:#38d6ff"></i>Valorisation live (cours temps réel)</span>' : ""}`);
  feedInto($("#mini-feed"), (s.feed || []).slice(0, 40));
  setHTML($("#smallcap"), smallCap(s));
  $("#nopen").textContent = (s.open_positions || []).length + " ouverte(s)";
  setHTML($("#open"), tradesTable(s.open_positions || [], true));
  $("#ntr").textContent = k.n_trades + " trades";
  setHTML($("#hist"), tradesTable(s.trades || [], false));
  setHTML($("#notes"), esc(s.notes || "—"));
}
function smallCap(s) {
  const ex = s.status_extra || {}, pf = ex.portefeuilles, sc = ex.scaled;
  if (pf && typeof pf === "object") {
    const rows = Object.entries(pf).map(([n, p]) => { const cap = p.capital_depart_usd, eq = p.equity_usd, pnl = p.pnl_net_realise_usd;
      return `<tr><td><b>${n === "main" ? "Principal" : esc(n.replace("small", "Petit capital "))}</b></td><td class="r mono">${usd(cap)}</td><td class="r mono">${usd(eq)}</td><td class="r mono ${cls(pnl)}">${sgn(pnl, 4)}</td><td class="r mono">${num(p.pnl_arb_usd)}</td><td class="r mono">${num(p.cout_reequilibrage_usd)}</td><td class="r mono">${num(p.trades)}</td><td class="r mono">${num(p.refus_min_ordre)}</td><td class="r mono">${num(p.refus_inventaire)}</td><td class="r mono">${num(p.virements)}</td></tr>`; }).join("");
    return `<div class="panel small-cap" style="margin-top:14px"><div class="panel-h"><h2>Vue « petit capital réel »</h2><span class="tag paper">simulé en parallèle</span></div><div class="tbl"><table><thead><tr><th>Portefeuille</th><th class="r">Capital départ</th><th class="r">Équité</th><th class="r">P&L net réalisé</th><th class="r">Gain arbitrage</th><th class="r">Coût rééquil.</th><th class="r">Trades</th><th class="r">Refus min. ordre</th><th class="r">Refus inventaire</th><th class="r">Virements</th></tr></thead><tbody>${rows}</tbody></table></div><div class="note">Même stratégie rejouée avec un petit capital : les minimums d'ordre et les frais fixes ne se réduisent pas, d'où des résultats différents.</div></div>`;
  }
  if (sc && typeof sc === "object") {
    const rows = Object.entries(sc).sort((a, b) => a[1].capital_usd - b[1].capital_usd).map(([n, p]) => `<tr><td><b>Petit capital ${num(p.capital_usd, 0)} $</b></td><td class="r mono ${cls(p.pnl_net_usd)}">${sgn(p.pnl_net_usd)}</td><td class="r mono ${cls(p.rendement_net_pct)}">${pct(p.rendement_net_pct)}</td><td class="r mono">${sgn(p.pnl_trading_usd)}</td><td class="r mono">${usd(p.frais_polymarket_usd)}</td><td class="r mono">${usd(p.cout_vps_prorata_usd)}</td><td class="r mono">${usd(p.frais_fixes_depot_retrait_usd)}</td></tr>`).join("");
    return `<div class="panel small-cap" style="margin-top:14px"><div class="panel-h"><h2>Vue « petit capital réel »</h2><span class="tag paper">simulé en parallèle</span></div><div class="tbl"><table><thead><tr><th>Capital</th><th class="r">P&L net</th><th class="r">Rendement net</th><th class="r">P&L trading</th><th class="r">Frais Polymarket</th><th class="r">VPS (prorata)</th><th class="r">Frais fixes</th></tr></thead><tbody>${rows}</tbody></table></div><div class="note">Mêmes paris ramenés à ce capital (minimum de 5 parts, VPS et frais fixes qui ne baissent pas avec le capital).</div></div>`;
  }
  const sm = s.small_capital;
  if (sm) return `<div class="panel" style="margin-top:14px"><div class="panel-h"><h2>Vue « petit capital réel »</h2></div><div class="kpis wide"><div class="kpi"><div class="l">Capital</div><div class="v mono">${usd(sm.capital_usd)}</div></div><div class="kpi"><div class="l">Équité</div><div class="v mono">${usd(sm.equity_usd)}</div></div><div class="kpi"><div class="l">P&L</div><div class="v mono ${cls(sm.pnl_usd)}">${sgn(sm.pnl_usd)}</div></div></div></div>`;
  return "";
}
function tradesTable(rows, open) {
  if (!rows.length) return `<div class="empty">${open ? "Aucune position ouverte" : "Aucun trade pour l'instant"}</div>`;
  return `<table><thead><tr><th>Heure (Paris)</th><th>ID</th><th>Marché</th><th>Sens</th><th>Venue</th><th class="r">Taille</th><th class="r">Entrée</th>${open ? "" : '<th class="r">Sortie</th>'}<th class="r">Frais</th>${open ? "" : '<th class="r">P&L</th>'}<th>Statut</th><th>Raison</th></tr></thead><tbody>` +
    rows.map(t => `<tr><td class="mono">${fmtDT(t.ts)}</td><td class="mono" style="color:var(--dim)">${esc(String(t.id).slice(0, 10))}</td><td><b>${esc(t.market)}</b></td><td>${esc(t.side)}</td><td>${esc(t.venue)}</td><td class="r mono">${usd(t.size_usd)}</td><td class="r mono">${num(t.entry_price, 6)}</td>${open ? "" : `<td class="r mono">${num(t.exit_price, 6)}</td>`}<td class="r mono">${usd(t.fees_usd, 4)}</td>${open ? "" : `<td class="r mono ${cls(t.pnl_usd)}">${t.pnl_usd == null ? "—" : sgn(t.pnl_usd, 4)}</td>`}<td>${t.status === "closed" ? '<span class="tag">clos</span>' : '<span class="tag run">ouvert</span>'}</td><td class="reason">${esc(t.reason)}</td></tr>`).join("") + "</tbody></table>";
}

/* ---------- salle des agents (cartes persistantes : animations non interrompues) ---------- */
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
  const box = $("#agents"); if (!box) return;
  const cards = [];
  for (const s of (multi ? systems.filter(x => !x.is_demo) : systems)) for (const a of (s.agents || [])) cards.push({...a, _sys: shortName(s), _demo: s.is_demo, _id: s.id});
  if (!cards.length) { setHTML(box, `<div class="empty">Aucun agent n'a encore parlé.</div>`); }
  else {
    if (box.__h) { box.innerHTML = ""; box.__h = null; }
    const keep = new Set();
    for (const a of cards) {
      const key = a._id + "|" + a.agent; keep.add(key);
      let el = [...box.children].find(x => x.dataset.key === key);
      const name = String(a.agent || "?"), h = hue(name);
      if (!el) {
        const ini = name.split(/[\s_-]+/).map(w => w[0]).join("").slice(0, 2).toUpperCase();
        el = document.createElement("div"); el.dataset.key = key; el.className = "agent";
        el.innerHTML = `<div class="ah"><div class="av" style="background:linear-gradient(135deg,hsl(${h} 75% 52%),hsl(${(h + 50) % 360} 70% 38%))">${esc(ini)}</div><div style="min-width:0"><div class="nm">${esc(name)}</div><div class="rl"></div></div></div><div class="stl" style="margin-top:10px"></div><div class="msg"></div><div class="ft"><span class="ag"></span><span class="mono tm"></span></div>`;
        box.appendChild(el);
      }
      const st = a.status || "idle", stale = (Date.now() - toDate(a.ts)) / 1000 > 300, busy = st === "analyse" && !stale, vote = st === "vote" && !stale;
      el.classList.toggle("busy", busy); el.classList.toggle("vote", vote); el.classList.toggle("alert", st === "alerte");
      const rl = (a.role || "") + (multi ? ` · ${a._sys}` : "") + (a._demo ? " · DÉMO" : "");
      const stl = `<span class="st st-${esc(st)}">${esc(st)}${(busy || vote) ? ' <span class="typing"><i></i><i></i><i></i></span>' : ""}</span>${a.market ? ` <span class="tag" style="margin-left:4px">${esc(a.market)}</span>` : ""}`;
      const rlE = $(".rl", el); if (rlE.textContent !== rl) rlE.textContent = rl;
      const stE = $(".stl", el); if (stE.__h !== stl) { stE.innerHTML = stl; stE.__h = stl; }
      const mE = $(".msg", el); if (mE.__t !== a.message) { mE.textContent = a.message ?? ""; mE.__t = a.message; el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
      $(".ag", el).textContent = ago(a.ts); $(".tm", el).textContent = fmtTime(a.ts);
    }
    [...box.children].forEach(x => { if (x.dataset && x.dataset.key && !keep.has(x.dataset.key)) x.remove(); });
  }
  const feed = multi ? allFeed() : (systems[0].feed || []).map(f => ({...f, _sys: shortName(systems[0])}));
  feedInto($("#feed"), feed.slice(0, 150), multi);
}
function feedInto(el, items, showSys) {
  if (!el) return;
  const html = items.length ? items.map(f => {
    const id = f.ts + "|" + f.agent + "|" + (f.message || "").slice(0, 40);
    const isNew = !firstFeed && !seenFeed.has(id); seenFeed.add(id);
    return `<div class="fi ${isNew ? "new" : ""}"><div class="t mono">${fmtTime(f.ts)}</div><div><span class="who">${esc(f.agent)}</span> <span class="st st-${esc(f.status || "idle")}" style="font-size:9.5px;padding:1px 6px">${esc(f.status || "")}</span>${showSys && f._sys ? `<span class="sys">${esc(f._sys)}${f._demo ? " · démo" : ""}</span>` : ""}<div class="tx">${esc(f.message)}</div></div></div>`;
  }).join("") : `<div class="empty">En attente des premiers messages…</div>`;
  // on compare sans les classes "new" pour ne pas reconstruire inutilement
  const norm = html.replace(/ new"/g, '"');
  if (el.__n !== norm) { const st = el.scrollTop; el.innerHTML = html; el.__n = norm; el.__h = html; if (st) el.scrollTop = st; }
  firstFeed = false;
}

/* ---------- indicateur LIVE ---------- */
function setConn(kind, label, title) { const c = $("#conn"); c.className = "conn " + kind; $("b", c).textContent = label; c.title = title || ""; }
setInterval(() => {
  if (LIVEMODE.kind === "local") return;
  const age = (Date.now() - LIVEMODE.last) / 1000;
  if (LIVEMODE.last && age < 8) setConn("on", LIVEMODE.lat != null ? `LIVE · ${Math.round(LIVEMODE.lat)} ms` : "LIVE", "Relais temps réel connecté (chiffré)");
  else if (STATE) setConn("warn", "relais coupé · données 60 s", "Le relais temps réel ne répond pas : repli sur les données publiées toutes les 60 s (reconnexion automatique).");
  else setConn("off", "connexion…");
}, 1000);

/* ---------- données : application ---------- */
function blankSys(id) { return {id, label: id, is_demo: false, running: false, notes: "", last_update: null, capital_start_usd: 10000, small_capital: null, status_extra: {}, curve: [], curve_unit: "USD",
  kpi: {equity_usd: 0, pnl_usd: 0, pnl_pct: 0, realized_pnl_usd: 0, unrealized_pnl_usd: 0, n_trades: 0, n_closed: 0, n_open: 0, win_rate: null, fees_usd: 0, max_dd_pct: 0, cur_dd_pct: 0},
  open_positions: [], trades: [], agents: [], feed: [], live: null, liveHist: []}; }
function sortSys() { STATE.systems.sort((a, b) => { const i = ORDER.indexOf(a.id), j = ORDER.indexOf(b.id); return (i < 0 ? 99 : i) - (j < 0 ? 99 : j); }); }
function onData(snap) {   // snapshot complet (SSE local / git) : on garde l'état live déjà reçu
  const old = new Map((STATE?.systems || []).map(s => [s.id, s]));
  for (const s of snap.systems) { const o = old.get(s.id); s.live = o?.live || null; s.liveHist = o?.liveHist || []; }
  STATE = snap; sortSys(); $("#lastsync").textContent = "Synchro : " + fmtTime(snap.ts) + " (Paris)"; scheduleRender();
}
function applySystem(sid, d) {
  let s = STATE.systems.find(x => x.id === sid);
  if (!s) { s = blankSys(sid); STATE.systems.push(s); sortSys(); }
  if (d.meta) Object.assign(s, d.meta);
  if (d.kpi) s.kpi = d.kpi;
  if (d.curve && d.curve.length) { const last = s.curve.length ? s.curve[s.curve.length - 1][0] : 0; for (const p of d.curve) if (p[0] > last) s.curve.push(p); if (s.curve.length > 1500) s.curve = s.curve.slice(-1200); }
  if (d.agents) for (const a of d.agents) { const i = s.agents.findIndex(x => x.agent === a.agent); if (i < 0) s.agents.push(a); else if (!(toDate(a.ts) < toDate(s.agents[i].ts))) s.agents[i] = a; }
  if (d.feed && d.feed.length) { const have = new Set(s.feed.map(f => f.ts + "|" + f.agent + "|" + String(f.message).slice(0, 60))); const add = d.feed.filter(f => !have.has(f.ts + "|" + f.agent + "|" + String(f.message).slice(0, 60))); if (add.length) { s.feed = add.concat(s.feed).sort((a, b) => toDate(b.ts) - toDate(a.ts)).slice(0, 150); } }
  if (d.trades) { const m = new Map(s.trades.map(t => [t.id, t])); for (const t of d.trades) m.set(t.id, {...(m.get(t.id) || {}), ...t}); s.trades = [...m.values()].sort((a, b) => toDate(b.ts) - toDate(a.ts)).slice(0, 200); }
  if (d.open_rows) { const m = new Map(s.open_positions.map(t => [t.id, t])); for (const t of d.open_rows) m.set(t.id, t); s.open_positions = [...m.values()]; }
  if (d.open_ids) { const ids = new Set(d.open_ids); s.open_positions = s.open_positions.filter(t => ids.has(t.id)); }
  if (d.live) { s.live = d.live; const t = Math.round(d.live.t); const lh = s.liveHist; if (!lh.length || lh[lh.length - 1][0] < t) lh.push([t, d.live.equity_usd]); if (lh.length > 900) lh.splice(0, lh.length - 900); }
  if (d.live_hist && d.live_hist.length) { const m = new Map(s.liveHist.map(p => [p[0], p[1]])); for (const p of d.live_hist) m.set(p[0], p[1]); s.liveHist = [...m].sort((a, b) => a[0] - b[0]).slice(-900); }
}
function applyMsg(p, replay) {
  if (!STATE) return;
  if (p.s) for (const [sid, d] of Object.entries(p.s)) applySystem(sid, d);
  if (p.t === "u" || p.t === "k") $("#lastsync").textContent = "Live : " + fmtTime(p.ts / 1000) + " (Paris)";
  scheduleRender();
}

/* ---------- transport : mode local (SSE) ---------- */
function startLive() {
  LIVEMODE.kind = "local";
  let es, poll;
  const startPoll = () => { if (poll) return; setConn("on", "polling 2 s"); poll = setInterval(async () => { try { const r = await fetch("api/full", {credentials: "same-origin"}); if (r.ok) onData(await r.json()); else setConn("off", "hors ligne"); } catch (e) { setConn("off", "hors ligne"); } }, 2000); };
  try {
    es = new EventSource("api/stream");
    es.onopen = () => setConn("on", "LIVE · SSE");
    es.onmessage = e => { setConn("on", "LIVE · SSE"); onData(JSON.parse(e.data)); };
    es.onerror = () => { setConn("off", "reconnexion…"); setTimeout(() => { if (es.readyState === 2) startPoll(); }, 4000); };
  } catch (e) { startPoll(); }
}

/* ---------- transport : mode statique (GitHub Pages) = git + relais chiffré ---------- */
const b64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function startStatic(cfg) {
  LIVEMODE.kind = "static";
  const m = location.hash.match(/k=([A-Za-z0-9_-]+)/);
  if (m) { localStorage.setItem("lbk", m[1]); history.replaceState(null, "", location.pathname + location.search + "#/"); }
  const k = localStorage.getItem("lbk");
  if (!k) { $("#view").innerHTML = `<div class="empty">Accès protégé : ouvre le lien complet (avec la clé).</div>`; return; }
  const keyBytes = b64(k);
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const decode = async obj => {
    const pt = new Uint8Array(await crypto.subtle.decrypt({name: "AES-GCM", iv: b64(obj.iv)}, key, b64(obj.ct)));
    return JSON.parse(new TextDecoder().decode(fflate.unzlibSync(pt)));
  };

  /* 1) git : chargement initial + repli toutes les 15 s */
  let gitTs = null;
  const gitTick = async () => {
    try {
      const b = Math.floor(Date.now() / 1000 / cfg.bucket); let j = null;
      for (const d of [1, 2, 3, 4, 5]) { const r = await fetch(`${cfg.base}d-${b - d}.json`, {cache: "no-store"}); if (r.ok) { j = await r.json(); break; } }
      if (!j) throw new Error("pas de données");
      const pt = await crypto.subtle.decrypt({name: "AES-GCM", iv: b64(j.iv)}, key, b64(j.ct));
      const snap = JSON.parse(new TextDecoder().decode(pt));
      if (snap.ts === gitTs) return; gitTs = snap.ts;
      const relayOk = LIVEMODE.last && (Date.now() - LIVEMODE.last) < 8000;
      if (!STATE || !relayOk) onData(snap);        // si le relais est vivant, il est plus frais que git
      if (!STATE) return;
    } catch (e) { if (!STATE) setConn("off", "clé invalide / hors ligne"); }
  };
  await gitTick(); setInterval(gitTick, cfg.every || 15000);

  /* 2) relais PubNub */
  const hk = await crypto.subtle.importKey("raw", keyBytes, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hk, new TextEncoder().encode("lb-relay-v1")));
  const CH = "lbt" + [...sig].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
  const PN = "https://ps.pndsn.com";
  let chain = Promise.resolve(), ctl = null, gen = 0;
  const handle = (obj, replay) => { chain = chain.then(async () => {
    try {
      const p = await decode(obj);
      if (!replay) { LIVEMODE.last = Date.now(); const lat = Date.now() - p.ts; if (lat > -2000 && lat < 60000) LIVEMODE.lat = LIVEMODE.lat == null ? lat : LIVEMODE.lat * 0.7 + lat * 0.3; }
      if (p.t !== "h") applyMsg(p, replay);
    } catch (e) { /* message d'une autre clé / corrompu : ignoré */ }
  }); return chain; };
  async function relayLoop() {
    const my = ++gen; if (ctl) ctl.abort(); ctl = new AbortController(); const sigl = ctl.signal;
    let tt = "0", back = 1000;
    try {   // historique récent (contient la dernière keyframe) -> état complet immédiatement
      const r = await fetch(`${PN}/v2/history/sub-key/demo/channel/${CH}?count=40`, {signal: sigl});
      const h = await r.json();
      for (const o of h[0]) await handle(o, true);
      tt = String(h[2] || "0");
    } catch (e) {}
    while (my === gen) {
      try {
        const r = await fetch(`${PN}/subscribe/demo/${CH}/0/${tt}`, {signal: sigl});
        if (!r.ok) throw new Error("http " + r.status);
        const d = await r.json(); tt = String(d[1]); back = 1000;
        for (const o of d[0]) handle(o, false);
      } catch (e) { if (sigl.aborted) return; await new Promise(res => setTimeout(res, back)); back = Math.min(back * 2, 8000); }
    }
  }
  const startRelay = () => { relayLoop(); };
  // on attend d'avoir un état (git) pour appliquer les deltas ; sinon l'historique crée les systèmes lui-même
  startRelay();
  document.addEventListener("visibilitychange", () => { if (!document.hidden && (Date.now() - LIVEMODE.last) > 6000) startRelay(); });
  window.addEventListener("online", startRelay);
  if (!STATE) { STATE = {ts: new Date().toISOString(), systems: []}; }
}

/* ---------- cours de marché en direct (WebSockets publics, bascule automatique) ---------- */
const TICKS = [["BTC", "Bitcoin"], ["ETH", "Ethereum"], ["SOL", "Solana"]];
const FEEDS = [
  {name: "Binance", url: "wss://stream.binance.com:9443/stream?streams=btcusdt@miniTicker/ethusdt@miniTicker/solusdt@miniTicker",
   parse: m => m.data && m.data.s ? [[m.data.s.replace("USDT", ""), +m.data.c]] : null},
  {name: "OKX", url: "wss://ws.okx.com:8443/ws/v5/public", sub: ["BTC", "ETH", "SOL"].map(x => ({op: "subscribe", args: [{channel: "tickers", instId: x + "-USDT"}]})),
   parse: m => m.data && m.data[0] && m.data[0].last ? [[m.arg.instId.split("-")[0], +m.data[0].last]] : null},
  {name: "Coinbase", url: "wss://ws-feed.exchange.coinbase.com", sub: [{type: "subscribe", product_ids: ["BTC-USD", "ETH-USD", "SOL-USD"], channels: ["ticker"]}],
   parse: m => m.type === "ticker" && m.price ? [[m.product_id.split("-")[0], +m.price]] : null},
  {name: "Kraken", url: "wss://ws.kraken.com/v2", sub: [{method: "subscribe", params: {channel: "ticker", symbol: ["BTC/USD", "ETH/USD", "SOL/USD"]}}],
   parse: m => m.channel === "ticker" && m.data && m.data[0] ? [[m.data[0].symbol.split("/")[0], +m.data[0].last]] : null},
];
const HIST = {BTC: [], ETH: [], SOL: []};
let tickBox = null;
function buildTicker() {
  tickBox = $("#ticker"); if (!tickBox) return;
  tickBox.innerHTML = TICKS.map(([s, n]) => `<div class="tk" data-s="${s}"><span class="tn">${s}</span><span class="tp mono">—</span><svg class="tsp" viewBox="0 0 60 18" preserveAspectRatio="none"><polyline points="" fill="none" stroke-width="1.4"/></svg></div>`).join("") + `<div class="tk src"><span class="tn">Source</span><span class="tp mono" id="psrc">connexion…</span></div>`;
}
function paintTick(sym) {
  const el = tickBox && tickBox.querySelector(`[data-s="${sym}"]`); if (!el) return;
  const p = PRICES[sym]; if (!p) return;
  const tp = $(".tp", el); const old = el.__v; el.__v = p.v;
  tp.textContent = nf(p.v, p.v >= 1000 ? 2 : p.v >= 10 ? 3 : 4) + " $";
  if (old != null && old !== p.v) { el.classList.remove("up", "down"); void el.offsetWidth; el.classList.add(p.v > old ? "up" : "down"); }
}
function startPrices() {
  buildTicker();
  let idx = 0, ws = null, lastTick = 0, openedAt = 0, gen = 0;
  const attempt = () => {
    const my = ++gen, f = FEEDS[idx % FEEDS.length]; openedAt = Date.now(); lastTick = 0;
    $("#psrc") && ($("#psrc").textContent = f.name + "…");
    try { ws = new WebSocket(f.url); } catch (e) { idx++; setTimeout(attempt, 500); return; }
    ws.onopen = () => { for (const s of (f.sub || [])) ws.send(JSON.stringify(s)); };
    ws.onmessage = ev => {
      try {
        const out = f.parse(JSON.parse(ev.data)); if (!out) return;
        const now = Date.now(); lastTick = now; PRICE_SRC.name = f.name;
        for (const [sym, v] of out) { if (!isFinite(v)) continue; PRICES[sym] = {v, t: now}; if (HIST[sym]) paintTick(sym); }
        const ps = $("#psrc"); if (ps && ps.textContent !== f.name + " ●") ps.textContent = f.name + " ●";
      } catch (e) {}
    };
    ws.onclose = ws.onerror = () => { if (my !== gen) return; gen++; idx++; setTimeout(attempt, 800); };
  };
  attempt();
  // chien de garde : pas de tick pendant 7 s (ou jamais après 6 s) -> source suivante (ex. flux géobloqué sur mobile)
  setInterval(() => {
    const now = Date.now(); if (!ws) return;
    if ((lastTick && now - lastTick > 7000) || (!lastTick && now - openedAt > 6000)) { try { ws.onclose = ws.onerror = null; ws.close(); } catch (e) {} gen++; idx++; attempt(); }
  }, 1000);
  // mini-courbes 1 s + rafraîchissement des chiffres dépendant du cours (SOL)
  setInterval(() => {
    for (const sym of Object.keys(HIST)) {
      const p = PRICES[sym]; if (!p) continue; const h = HIST[sym]; h.push(p.v); if (h.length > 60) h.shift();
      const el = tickBox && tickBox.querySelector(`[data-s="${sym}"] polyline`); if (!el || h.length < 2) continue;
      const mn = Math.min(...h), mx = Math.max(...h), rg = (mx - mn) || 1;
      el.setAttribute("points", h.map((v, i) => `${(i / 59 * 60).toFixed(1)},${(16 - (v - mn) / rg * 14).toFixed(1)}`).join(" "));
      el.setAttribute("stroke", h[h.length - 1] >= h[0] ? "#19d38a" : "#ff4d6d");
    }
    if (STATE && STATE.systems.some(isSol)) scheduleRender();
  }, 1000);
}

startPrices();
if (window.LB_STATIC) startStatic(window.LB_STATIC); else startLive();
})();
