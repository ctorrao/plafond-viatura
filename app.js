"use strict";
/* Plafond Viatura — gestão mensal de plafond (combustível, portagens, estacionamento).
   Local-first: dados em IndexedDB neste dispositivo.
   Sincronização manual com a pasta privada da aplicação no Google Drive
   (scope drive.appdata), com fusão registo a registo. */

const CATEGORIES = {
  estacionamento: "Estacionamento",
  portagens: "Portagens",
  combustivel: "Combustível"
};
const ALERT_THRESHOLDS = [0.5, 0.8, 1.0];
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";

/* ---------- Utilidades ---------- */
const $ = (id) => document.getElementById(id);
const eur = new Intl.NumberFormat("pt-PT", { style: "currency", currency: "EUR", useGrouping: "always" });
const fmtEUR = (cents) => eur.format(cents / 100);

function parseAmountToCents(text) {
  if (typeof text !== "string") return null;
  const clean = text.trim().replace(/\s/g, "").replace("€", "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  return Math.round(parseFloat(clean) * 100);
}
function centsToInput(cents) {
  return (cents / 100).toFixed(2).replace(".", ",");
}
function todayISO() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function monthKey(isoDate) { return isoDate.slice(0, 7); } // AAAA-MM
function currentMonthKey() { return todayISO().slice(0, 7); }
function shiftMonth(key, delta) {
  const [y, m] = key.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}
function monthLabel(key) {
  const [y, m] = key.split("-").map(Number);
  const nome = new Intl.DateTimeFormat("pt-PT", { month: "long" }).format(new Date(y, m - 1, 1));
  return nome.charAt(0).toUpperCase() + nome.slice(1) + " " + y;
}
function newId() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(16).slice(2));
}
let toastTimer = null;
function toast(msg, acaoRotulo, acaoFn) {
  const el = $("toast");
  el.textContent = msg;
  if (acaoRotulo && acaoFn) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = acaoRotulo; b.className = "toast-acao";
    b.addEventListener("click", () => { el.hidden = true; acaoFn(); });
    el.appendChild(b);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, acaoFn ? 6000 : 3500);
}

/* ---------- Fusão de dados (sync) ----------
   Cada registo e as definições têm updatedAt (ms). Na fusão ganha a
   versão mais recente de cada registo; registos apagados são mantidos
   como tombstones (deleted: true) para a eliminação se propagar. */
function mergeData(local, remote) {
  const byId = new Map();
  for (const r of (local.records || [])) byId.set(r.id, r);
  for (const r of (remote.records || [])) {
    const existing = byId.get(r.id);
    if (!existing || (r.updatedAt || 0) > (existing.updatedAt || 0)) byId.set(r.id, r);
  }
  let settings = local.settings || null;
  if (remote.settings && (!settings || (remote.settings.updatedAt || 0) > (settings.updatedAt || 0))) {
    settings = remote.settings;
  }
  return { version: 1, settings, records: Array.from(byId.values()) };
}

/* ---------- IndexedDB ---------- */
const DB_NAME = "plafond-viatura";
const DB_STORE = "state";
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function dbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(DB_STORE).objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function dbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- Estado ---------- */
let data = { version: 1, settings: null, records: [] };
let meta = { lastSyncAt: null, dirtyCount: 0, driveFileId: null, notifiedThresholds: {} };
let viewMonth = currentMonthKey();
let editingId = null;
let cloudPending = null; // null = ainda não verificado nesta sessão
let lastRemote = null; // último estado conhecido do Drive (para contagens exatas)

async function loadState() {
  const saved = await dbGet("data");
  if (saved) data = saved;
  const savedMeta = await dbGet("meta");
  if (savedMeta) meta = savedMeta;
}
async function saveData(markDirty) {
  await dbSet("data", data);
  if (markDirty) meta.dirtyCount += 1;
  await dbSet("meta", meta);
  renderSyncInfo();
}
function activeRecords() { return data.records.filter((r) => !r.deleted); }
function monthRecords(key) {
  return activeRecords()
    .filter((r) => monthKey(r.date) === key)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.updatedAt - a.updatedAt));
}
function monthTotal(key) {
  return monthRecords(key).reduce((sum, r) => sum + r.amountCents, 0);
}

/* ---------- Render ---------- */
function show(viewId) {
  for (const id of ["view-setup", "view-home", "view-settings"]) $(id).hidden = id !== viewId;
  $("btn-add").hidden = viewId !== "view-home";
}
function contarDiferencas(local, remote) {
  const remoteById = new Map((remote.records || []).map((r) => [r.id, r]));
  const localById = new Map((local.records || []).map((r) => [r.id, r]));
  let up = 0, down = 0;
  for (const r of (local.records || [])) {
    const o = remoteById.get(r.id);
    if (!o || (r.updatedAt || 0) > (o.updatedAt || 0)) up += 1;
  }
  for (const r of (remote.records || [])) {
    const o = localById.get(r.id);
    if (!o || (r.updatedAt || 0) > (o.updatedAt || 0)) down += 1;
  }
  const ls = local.settings, rs = remote.settings;
  if (ls && (!rs || (ls.updatedAt || 0) > (rs.updatedAt || 0))) up += 1;
  if (rs && (!ls || (rs.updatedAt || 0) > (ls.updatedAt || 0))) down += 1;
  return { up, down };
}
function pendentesLocais() {
  return lastRemote ? contarDiferencas(data, lastRemote).up : meta.dirtyCount;
}
let aSincronizar = false;
function renderSyncInfo() {
  // Sem Client ID configurado, a lógica de sync não aparece:
  // badges escondidos e botões de sync bloqueados.
  const syncConfigurado = !!clientIdGoogle();
  const up = syncConfigurado ? pendentesLocais() : 0;
  const down = syncConfigurado && cloudPending > 0 ? cloudPending : 0;
  const parts = [];
  if (!syncConfigurado) {
    parts.push("Sincronização não configurada: falta o Client ID em Definições → Sincronização.");
  } else if (meta.lastSyncAt) {
    parts.push("Última sincronização: " + new Intl.DateTimeFormat("pt-PT", {
      day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
    }).format(new Date(meta.lastSyncAt)));
  } else {
    parts.push("Ainda não sincronizado.");
  }
  if (up > 0) parts.push("↑ " + up + " alteração(ões) locais por enviar.");
  if (down > 0) parts.push("↓ " + down + " alteração(ões) no Drive por receber.");
  if ($("sync-info")) $("sync-info").textContent = parts.join(" ");
  $("settings-sync-info").textContent = parts.join(" ");
  const badgeUp = $("sync-badge-up"), badgeDown = $("sync-badge-down");
  if (badgeUp) { badgeUp.hidden = up === 0; badgeUp.textContent = up > 0 ? "↑" + up : ""; }
  if (badgeDown) { badgeDown.hidden = down === 0; badgeDown.textContent = down > 0 ? "↓" + down : ""; }
  for (const id of ["btn-sync", "btn-settings-sync", "btn-discard-local", "btn-setup-sync"]) {
    const b = $(id);
    if (b) b.disabled = !syncConfigurado || aSincronizar;
  }
  const btnSync = $("btn-sync");
  if (btnSync) btnSync.title = syncConfigurado
    ? "Sincronizar com o Google Drive"
    : "Sincronização não configurada (falta o Client ID em Definições → Sincronização)";
  atualizarPill();
}
function atualizarPill() {
  const pill = $("sync-pill");
  if (!pill) return;
  const up = pendentesLocais();
  if (!clientIdGoogle()) {
    pill.textContent = "● Apenas neste dispositivo";
    pill.className = "sync-pill warn";
  } else if (up > 0 || cloudPending > 0) {
    const bits = [];
    if (up > 0) bits.push("↑ " + up + " por enviar");
    if (cloudPending > 0) bits.push("↓ " + cloudPending + " no Drive por receber");
    pill.textContent = "● " + bits.join(" · ");
    pill.className = "sync-pill warn";
  } else if (meta.lastSyncAt) {
    pill.textContent = "● Sincronizado às " + new Date(meta.lastSyncAt).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" });
    pill.className = "sync-pill ok";
  } else {
    pill.textContent = "● Ainda não sincronizado";
    pill.className = "sync-pill warn";
  }
}

function ultimoPrecoLitroCents() {
  const fuels = activeRecords().filter((r) => r.category === "combustivel" && r.extra &&
    (r.extra.pricePerLitreCents || (r.extra.litres && r.amountCents)))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!fuels.length) return null;
  const r = fuels[0];
  return r.extra.pricePerLitreCents || Math.round(r.amountCents / r.extra.litres);
}
function renderTank(remainingCents) {
  const fill = $("tank-fill"), pctEl = $("tank-pct"), info = $("tank-info");
  if (!fill) return;
  const cap = data.settings && data.settings.tankCapacityL;
  const preco = (data.settings && data.settings.fuelPriceCents) || ultimoPrecoLitroCents();
  let pct = 0;
  if (!cap) { pctEl.textContent = "—"; info.textContent = "Configura o depósito nas Definições"; }
  else if (!preco) { pctEl.textContent = "—"; info.textContent = "Regista combustível com preço/litro"; }
  else {
    const litros = Math.max(0, remainingCents) / preco;
    pct = Math.min(100, litros / cap * 100);
    pctEl.textContent = Math.round(litros / cap * 100) + "%";
    info.textContent = litros.toFixed(1).replace(".", ",") + " L";
  }
  const hgt = 72 * pct / 100;
  fill.setAttribute("y", String(86 - hgt));
  fill.setAttribute("height", String(hgt));
  fill.setAttribute("fill", pct >= 50 ? "url(#tank-grad)" : pct >= 20 ? "#f5a623" : "#ef5350");
  const surf = $("tank-surface");
  if (surf) { surf.setAttribute("cy", String(86 - hgt)); surf.setAttribute("opacity", hgt > 2 ? ".85" : "0"); }
}
function mesesNavegaveis() {
  const meses = new Set(activeRecords().map((r) => monthKey(r.date)));
  meses.add(currentMonthKey());
  return Array.from(meses).sort();
}
function renderHome() {
  if (!data.settings || !data.settings.plafondCents) { show("view-setup"); return; }
  const navegaveis = mesesNavegaveis();
  if (!navegaveis.includes(viewMonth)) {
    viewMonth = navegaveis.filter((m) => m < viewMonth).pop() || currentMonthKey();
  }
  show("view-home");
  const plafond = data.settings.plafondCents;
  const isCurrent = viewMonth === currentMonthKey();
  const spent = monthTotal(viewMonth);
  const remaining = plafond - spent;
  const ratio = plafond > 0 ? spent / plafond : 0;

  $("month-label").textContent = monthLabel(viewMonth);
  $("btn-prev-month").disabled = navegaveis.indexOf(viewMonth) <= 0;
  $("btn-next-month").disabled = navegaveis.indexOf(viewMonth) >= navegaveis.length - 1;
  $("hero-label").textContent = isCurrent ? "Restante este mês" : "Restante nesse mês";
  const heroValue = $("hero-remaining");
  heroValue.textContent = fmtEUR(remaining);
  heroValue.classList.toggle("over", remaining < 0);
  const bar = $("progress-bar");
  bar.style.width = Math.min(100, ratio * 100) + "%";
  bar.className = ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "";
  bar.parentElement.setAttribute("aria-valuenow", String(Math.round(Math.min(100, ratio * 100))));
  $("hero-spent").textContent = "Gasto: " + fmtEUR(spent);
  $("hero-plafond").textContent = "Plafond: " + fmtEUR(plafond);

  const banner = $("alert-banner");
  const crossed = isCurrent ? ALERT_THRESHOLDS.filter((t) => ratio >= t).pop() : undefined;
  const dismissed = localStorage.getItem("pv-alert-dismissed");
  if (crossed !== undefined && dismissed !== viewMonth + ":" + crossed) {
    $("alert-text").textContent = crossed >= 1
      ? "Plafond atingido ou ultrapassado (" + Math.round(ratio * 100) + "%)."
      : "Já utilizaste " + Math.round(ratio * 100) + "% do plafond deste mês.";
    banner.dataset.dismissKey = viewMonth + ":" + crossed;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  const totals = { estacionamento: 0, portagens: 0, combustivel: 0 };
  for (const r of monthRecords(viewMonth)) totals[r.category] += r.amountCents;
  const maxCat = Math.max(1, ...Object.values(totals));
  $("category-totals").innerHTML = Object.keys(CATEGORIES).map((cat) => {
    const iconBtn = document.querySelector('[data-quick="' + cat + '"] svg');
    const icon = iconBtn ? '<span class="total-icon">' + iconBtn.outerHTML + "</span>" : "";
    return '<li><div class="total-row"><span class="total-name">' + icon + CATEGORIES[cat] + "</span><strong>" + fmtEUR(totals[cat]) +
      '</strong></div><div class="total-bar"><div style="width:' + Math.round(totals[cat] / maxCat * 100) + '%"></div></div></li>';
  }).join("");

  const records = monthRecords(viewMonth);
  $("records-empty").hidden = records.length > 0;
  $("records-list").innerHTML = records.map((r) => {
    const noteBits = [r.note, r.extra && r.extra.place,
      r.extra && r.extra.odometerKm ? r.extra.odometerKm.toLocaleString("pt-PT") + " km" : null,
      r.extra && r.extra.fullTank ? "depósito cheio" : null]
      .filter(Boolean).join(" · ");
    return '<li data-id="' + r.id + '"><span class="record-main"><span>' +
      CATEGORIES[r.category] + " · dia " + parseInt(r.date.slice(8, 10), 10) + "</span>" +
      (noteBits ? '<span class="record-note">' + escapeHtml(noteBits) + "</span>" : "") +
      '</span><span class="record-amount">' + fmtEUR(r.amountCents) + "</span></li>";
  }).join("");
  for (const li of $("records-list").querySelectorAll("li")) {
    li.addEventListener("click", () => openRecordDialog(li.dataset.id));
  }

  atualizarPill();
  if ($("ritmo-row")) $("ritmo-row").hidden = !isCurrent;
  renderTank(remaining);
  if (isCurrent) {
    const nowDate = new Date();
    const daysInMonth = new Date(nowDate.getFullYear(), nowDate.getMonth() + 1, 0).getDate();
    const daysLeft = daysInMonth - nowDate.getDate() + 1;
    $("ritmo-text").textContent = remaining >= 0
      ? "Faltam " + daysLeft + (daysLeft === 1 ? " dia" : " dias") + " • Podes gastar " + fmtEUR(Math.round(remaining / daysLeft)) + "/dia"
      : "Plafond excedido em " + fmtEUR(-remaining);
  }

  const months = Array.from(new Set(activeRecords().map((r) => monthKey(r.date))))
    .filter((k) => k < currentMonthKey())
    .sort().reverse();
  $("history-empty").hidden = months.length > 0;
  $("history-list").innerHTML = months.map((k) =>
    "<li><span>" + monthLabel(k) + "</span><strong>" + fmtEUR(monthTotal(k)) + "</strong></li>"
  ).join("");
  renderSyncInfo();
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- Registo (criar/editar/apagar) ---------- */
function updateRecordFormForCategory() {
  const cat = $("record-category").value;
  document.querySelectorAll(".cat-btn").forEach((b) =>
    b.classList.toggle("selected", b.dataset.cat === cat));
  $("fuel-details").hidden = cat !== "combustivel";
  $("record-place-label").textContent =
    cat === "portagens" ? "Troço" : cat === "combustivel" ? "Posto / local" : "Local";
}
function openRecordDialog(id, presetCategory) {
  editingId = id || null;
  const r = id ? data.records.find((x) => x.id === id) : null;
  $("record-title").textContent = r ? "Editar registo" : "Novo registo";
  $("record-category").value = r ? r.category : (presetCategory || "estacionamento");
  $("record-amount").value = r ? centsToInput(r.amountCents) : "";
  $("record-date").value = r ? r.date : todayISO();
  $("record-note").value = r ? (r.note || "") : "";
  $("record-litres").value = r && r.extra && r.extra.litres ? String(r.extra.litres).replace(".", ",") : "";
  $("record-price-per-litre").value = r && r.extra && r.extra.pricePerLitreCents ? centsToInput(r.extra.pricePerLitreCents) : "";
  $("record-place").value = r && r.extra && r.extra.place ? r.extra.place : "";
  $("record-odometer").value = r && r.extra && r.extra.odometerKm ? String(r.extra.odometerKm) : "";
  $("record-full").checked = !!(r && r.extra && r.extra.fullTank);
  $("btn-record-delete").hidden = !r;
  $("record-optional-details").open = true;
  updateRecordFormForCategory();
  $("dialog-record").showModal();
}
async function submitRecord(event) {
  event.preventDefault();
  const amountCents = parseAmountToCents($("record-amount").value);
  if (!amountCents || amountCents <= 0) { toast("Valor inválido."); return; }
  const litresText = $("record-litres").value.trim().replace(",", ".");
  const extra = {};
  if ($("record-category").value === "combustivel" && litresText && !isNaN(parseFloat(litresText))) extra.litres = parseFloat(litresText);
  const ppl = parseAmountToCents($("record-price-per-litre").value);
  if ($("record-category").value === "combustivel" && ppl) extra.pricePerLitreCents = ppl;
  if ($("record-place").value.trim()) extra.place = $("record-place").value.trim();
  const odo = parseInt($("record-odometer").value.trim().replace(/[^0-9]/g, ""), 10);
  if ($("record-category").value === "combustivel" && odo > 0) extra.odometerKm = odo;
  if ($("record-category").value === "combustivel" && $("record-full").checked) extra.fullTank = true;

  const now = Date.now();
  if (editingId) {
    const r = data.records.find((x) => x.id === editingId);
    Object.assign(r, {
      category: $("record-category").value,
      amountCents,
      date: $("record-date").value,
      note: $("record-note").value.trim(),
      extra,
      updatedAt: now
    });
  } else {
    data.records.push({
      id: newId(),
      category: $("record-category").value,
      amountCents,
      date: $("record-date").value,
      note: $("record-note").value.trim(),
      extra,
      createdAt: now,
      updatedAt: now,
      deleted: false
    });
  }
  $("dialog-record").close();
  await saveData(true);
  renderHome();
  checkThresholdToast();
  checkThresholdNotifications();
}
function checkThresholdToast() {
  if (!data.settings) return;
  const ratio = monthTotal(currentMonthKey()) / data.settings.plafondCents;
  if (ratio >= 1) toast("Plafond do mês atingido ou ultrapassado.");
  else if (ratio >= 0.8) toast("Atenção: já utilizaste " + Math.round(ratio * 100) + "% do plafond.");
  else if (ratio >= 0.5) toast("Já utilizaste " + Math.round(ratio * 100) + "% do plafond.");
}

/* ---------- Notificações locais ---------- */
function notificationStatusText() {
  if (!("Notification" in window)) return "Este browser não suporta notificações.";
  if (Notification.permission === "granted") return "Notificações ativadas.";
  if (Notification.permission === "denied") return "Notificações bloqueadas nas definições do browser/sistema.";
  return "Notificações ainda não ativadas.";
}
async function showNativeNotification(title, body) {
  if (!("Notification" in window) || Notification.permission !== "granted") return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg && reg.showNotification) {
      await reg.showNotification(title, { body, icon: "icons/icon.svg", badge: "icons/icon.svg", tag: "plafond-viatura" });
      return true;
    }
  } catch (e) { /* cai para Notification direta */ }
  try { new Notification(title, { body, icon: "icons/icon.svg" }); return true; }
  catch (e) { return false; }
}
async function checkThresholdNotifications() {
  if (!data.settings || !data.settings.plafondCents) return;
  const key = currentMonthKey();
  const ratio = monthTotal(key) / data.settings.plafondCents;
  if (!meta.notifiedThresholds) meta.notifiedThresholds = {};
  const already = meta.notifiedThresholds[key] || [];
  const crossed = ALERT_THRESHOLDS.filter((t) => ratio >= t && !already.includes(t));
  if (!crossed.length) return;
  const highest = crossed[crossed.length - 1];
  const pct = Math.round(ratio * 100);
  const body = highest >= 1
    ? "Plafond do mês atingido ou ultrapassado (" + pct + "%)."
    : "Já utilizaste " + pct + "% do plafond deste mês.";
  const shown = await showNativeNotification("Plafond Viatura", body);
  if (shown || Notification.permission !== "granted") {
    meta.notifiedThresholds[key] = Array.from(new Set(already.concat(crossed)));
    await dbSet("meta", meta);
  }
}

/* ---------- Google Drive sync (manual) ---------- */
let tokenClient = null;
let accessToken = null;
let accessTokenExpiry = 0;
const TOKEN_KEY = "plafond-viatura-token";
const CONSENT_KEY = "plafond-viatura-consent";
function loadCachedToken() {
  try {
    const saved = JSON.parse(localStorage.getItem(TOKEN_KEY) || "null");
    if (saved && saved.token && saved.expiry > Date.now() + 60000) {
      accessToken = saved.token;
      accessTokenExpiry = saved.expiry;
      return true;
    }
  } catch (e) { /* sem cache */ }
  return false;
}
function clearCachedToken() {
  accessToken = null;
  accessTokenExpiry = 0;
  try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignora */ }
}
function clientIdGoogle() {
  return localStorage.getItem("pv-client-id") ||
    (window.APP_CONFIG && window.APP_CONFIG.googleClientId) || "";
}
function getAccessToken(forceConsent, silent) {
  if (!forceConsent && accessToken && accessTokenExpiry > Date.now() + 60000) {
    return Promise.resolve(accessToken);
  }
  if (!forceConsent && loadCachedToken()) return Promise.resolve(accessToken);
  return new Promise((resolve, reject) => {
    const clientId = clientIdGoogle();
    if (!clientId) { reject(new Error("Sincronização ainda não configurada: cola o teu Client ID Google em Definições > Sincronização.")); return; }
    if (!window.google || !google.accounts || !google.accounts.oauth2) {
      reject(new Error("Biblioteca Google ainda não carregou. Verifica a ligação à internet."));
      return;
    }
    if (!tokenClient) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: () => {}
      });
    }
    tokenClient.callback = (resp) => {
      if (resp.error) {
        if (silent) { reject(new Error("sem sessão reutilizável")); return; }
        // Sem sessão/consentimento reutilizável: tentar uma vez com ecrã de consentimento.
        if (!forceConsent) { getAccessToken(true).then(resolve, reject); return; }
        reject(new Error("Login Google cancelado ou recusado."));
        return;
      }
      accessToken = resp.access_token;
      accessTokenExpiry = Date.now() + ((resp.expires_in || 3600) * 1000);
      try {
        localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: accessToken, expiry: accessTokenExpiry }));
        localStorage.setItem(CONSENT_KEY, "1");
      } catch (e) { /* ignora */ }
      resolve(accessToken);
    };
    const hasConsent = (() => { try { return localStorage.getItem(CONSENT_KEY) === "1"; } catch (e) { return false; } })();
    tokenClient.requestAccessToken({ prompt: silent ? "" : (forceConsent || !hasConsent ? "consent" : "") });
  });
}
async function driveFetch(url, options) {
  const resp = await fetch(url, Object.assign({}, options, {
    headers: Object.assign({ Authorization: "Bearer " + accessToken }, (options && options.headers) || {})
  }));
  if (resp.status === 401) clearCachedToken();
  if (!resp.ok) throw new Error("Google Drive respondeu " + resp.status + ".");
  return resp;
}
async function findDriveFile() {
  const name = window.APP_CONFIG.driveFileName;
  const q = encodeURIComponent("name='" + name + "' and trashed=false");
  const resp = await driveFetch(
    "https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=" + q + "&fields=files(id,name,modifiedTime)"
  );
  const json = await resp.json();
  return json.files && json.files.length ? json.files[0] : null;
}
async function downloadDriveFile(fileId) {
  const resp = await driveFetch("https://www.googleapis.com/drive/v3/files/" + fileId + "?alt=media");
  return resp.json();
}
async function uploadDriveFile(fileId, payload) {
  const body = JSON.stringify(payload);
  if (fileId) {
    await driveFetch("https://www.googleapis.com/upload/drive/v3/files/" + fileId + "?uploadType=media", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body
    });
    return fileId;
  }
  const boundary = "plafond-viatura-boundary";
  const multipart =
    "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
    JSON.stringify({ name: window.APP_CONFIG.driveFileName, parents: ["appDataFolder"] }) +
    "\r\n--" + boundary + "\r\nContent-Type: application/json\r\n\r\n" + body +
    "\r\n--" + boundary + "--";
  const resp = await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST",
    headers: { "Content-Type": "multipart/related; boundary=" + boundary },
    body: multipart
  });
  const json = await resp.json();
  return json.id;
}
async function verificarUpdatesCloud() {
  // Só sinaliza (badges ↑/↓); nunca sincroniza nem pede login.
  // Se não der para verificar, fica tudo como está.
  try {
    if (!clientIdGoogle() || !data.settings) return;
    for (let i = 0; i < 50 && !(window.google && google.accounts && google.accounts.oauth2); i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    await getAccessToken(false, true);
    const file = await findDriveFile();
    if (!file) { cloudPending = 0; lastRemote = { version: 1, settings: null, records: [] }; renderSyncInfo(); return; }
    const remote = await downloadDriveFile(file.id);
    lastRemote = remote;
    cloudPending = contarDiferencas(data, remote).down;
    renderSyncInfo();
  } catch (e) { /* sem rede/sessão: não sinalizar nada */ }
}
async function syncNow() {
  await getAccessToken();
  const file = await findDriveFile();
  let remote = { version: 1, settings: null, records: [] };
  if (file) remote = await downloadDriveFile(file.id);
  data = mergeData(data, remote);
  meta.driveFileId = await uploadDriveFile(file ? file.id : meta.driveFileId, data);
  lastRemote = JSON.parse(JSON.stringify(data));
  cloudPending = 0;
  meta.lastSyncAt = Date.now();
  meta.dirtyCount = 0;
  await dbSet("data", data);
  await dbSet("meta", meta);
}
async function handleSync(statusEl) {
  if (!clientIdGoogle()) return;
  aSincronizar = true; renderSyncInfo();
  $("btn-sync").classList.add("a-sincronizar");
  try {
    if (statusEl) statusEl.textContent = "A sincronizar…";
    await syncNow();
    toast("Sincronizado com o Google Drive.");
    if (statusEl) statusEl.textContent = "";
    renderHome();
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
    toast(err.message);
  } finally {
    aSincronizar = false;
    $("btn-sync").classList.remove("a-sincronizar");
    renderSyncInfo();
  }
}

async function reverterDoDrive() {
  if (!clientIdGoogle()) return;
  if (!confirm("Descartar as alterações locais por sincronizar e usar a versão do Google Drive? As alterações locais pendentes perdem-se.")) return;
  aSincronizar = true; renderSyncInfo();
  $("btn-sync").classList.add("a-sincronizar");
  try {
    await getAccessToken();
    const file = await findDriveFile();
    if (!file) { toast("Ainda não há dados no Google Drive."); return; }
    data = await downloadDriveFile(file.id);
    lastRemote = JSON.parse(JSON.stringify(data));
    cloudPending = 0;
    meta.driveFileId = file.id;
    meta.lastSyncAt = Date.now();
    meta.dirtyCount = 0;
    await dbSet("data", data);
    await dbSet("meta", meta);
    toast("Versão do Google Drive restaurada.");
    renderHome();
  } catch (err) {
    toast(err.message);
  } finally {
    aSincronizar = false;
    $("btn-sync").classList.remove("a-sincronizar");
    renderSyncInfo();
  }
}

/* ---------- Exportar / importar ---------- */
function exportData() {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "plafond-viatura-export.json";
  a.click();
  URL.revokeObjectURL(a.href);
}
async function importData(file) {
  const text = await file.text();
  const imported = JSON.parse(text);
  if (!imported || !Array.isArray(imported.records)) throw new Error("Ficheiro inválido.");
  data = mergeData(data, imported);
  await saveData(true);
  renderHome();
}

/* ---------- Arranque e eventos ---------- */
async function init() {
  await loadState();
  if (!clientIdGoogle()) {
    $("setup-sync-box").hidden = true;
  }
  renderHome();
  const novo = new URLSearchParams(location.search).get("novo");
  if (novo && data.settings && CATEGORIES[novo]) openRecordDialog(null, novo);
  checkThresholdNotifications();
  verificarUpdatesCloud();

  $("form-setup").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cents = parseAmountToCents($("setup-plafond").value);
    if (!cents || cents <= 0) { toast("Define um plafond válido."); return; }
    data.settings = { plafondCents: cents, updatedAt: Date.now() };
    await saveData(true);
    renderHome();
  });
  $("btn-setup-sync").addEventListener("click", () => handleSync($("setup-sync-status")));
  $("btn-sync").addEventListener("click", () => handleSync(null));
  $("btn-settings-sync").addEventListener("click", () => handleSync(null));
  $("btn-discard-local").addEventListener("click", reverterDoDrive);
  $("settings-client-id").value = localStorage.getItem("pv-client-id") || "";
  $("btn-save-client-id").addEventListener("click", () => {
    const v = $("settings-client-id").value.trim();
    if (v) localStorage.setItem("pv-client-id", v); else localStorage.removeItem("pv-client-id");
    toast(v ? "Client ID guardado neste aparelho." : "Client ID removido.");
    renderSyncInfo();
  });
  $("btn-settings").addEventListener("click", () => {
    if (!$("view-settings").hidden) { renderHome(); return; }
    if (data.settings) {
      $("settings-plafond").value = centsToInput(data.settings.plafondCents);
      $("settings-tank").value = data.settings.tankCapacityL ? String(data.settings.tankCapacityL).replace(".", ",") : "";
      $("settings-fuel-price").value = data.settings.fuelPriceCents ? centsToInput(data.settings.fuelPriceCents) : "";
    }
    show("view-settings");
    renderSyncInfo();
    $("notification-status").textContent = notificationStatusText();
  });
  $("btn-back").addEventListener("click", renderHome);
  $("alert-close").addEventListener("click", () => {
    const banner = $("alert-banner");
    if (banner.dataset.dismissKey) localStorage.setItem("pv-alert-dismissed", banner.dataset.dismissKey);
    banner.hidden = true;
  });
  $("form-settings").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cents = parseAmountToCents($("settings-plafond").value);
    if (!cents || cents <= 0) { toast("Define um plafond válido."); return; }
    const tank = parseFloat($("settings-tank").value.trim().replace(",", "."));
    data.settings = Object.assign({}, data.settings, {
      plafondCents: cents,
      tankCapacityL: tank > 0 ? tank : null,
      fuelPriceCents: parseAmountToCents($("settings-fuel-price").value) || null,
      updatedAt: Date.now()
    });
    await saveData(true);
    toast("Definições guardadas.");
    renderHome();
  });
  $("btn-prev-month").addEventListener("click", () => {
    const meses = mesesNavegaveis();
    const i = meses.indexOf(viewMonth);
    if (i > 0) { viewMonth = meses[i - 1]; renderHome(); }
  });
  $("btn-next-month").addEventListener("click", () => {
    const meses = mesesNavegaveis();
    const i = meses.indexOf(viewMonth);
    if (i >= 0 && i < meses.length - 1) { viewMonth = meses[i + 1]; renderHome(); }
  });
  $("btn-add").addEventListener("click", () => openRecordDialog(null));
  document.querySelectorAll("[data-quick]").forEach((btn) =>
    btn.addEventListener("click", () => openRecordDialog(null, btn.dataset.quick)));
  $("form-record").addEventListener("submit", submitRecord);
  $("record-category").addEventListener("change", updateRecordFormForCategory);
  document.querySelectorAll(".cat-btn").forEach((btn) =>
    btn.addEventListener("click", () => {
      $("record-category").value = btn.dataset.cat;
      updateRecordFormForCategory();
    }));
  $("btn-record-cancel").addEventListener("click", () => $("dialog-record").close());
  $("btn-record-delete").addEventListener("click", async () => {
    const r = data.records.find((x) => x.id === editingId);
    if (!r) return;
    if (!confirm("Apagar este registo?")) return;
    r.deleted = true; r.updatedAt = Date.now();
    $("dialog-record").close();
    await saveData(true);
    renderHome();
    toast("Registo apagado.", "Desfazer", async () => {
      r.deleted = false; r.updatedAt = Date.now();
      await saveData(true);
      renderHome();
      toast("Registo reposto.");
    });
  });
  $("btn-notifications").addEventListener("click", async () => {
    if (!("Notification" in window)) { toast("Este browser não suporta notificações."); return; }
    const perm = await Notification.requestPermission();
    $("notification-status").textContent = notificationStatusText();
    if (perm === "granted") {
      toast("Notificações ativadas.");
      checkThresholdNotifications();
    }
  });
  $("btn-export").addEventListener("click", exportData);
  $("input-import").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try { await importData(file); toast("Dados importados."); }
    catch (err) { toast("Importação falhou: " + err.message); }
    event.target.value = "";
  });


  if ("serviceWorker" in navigator) {
    let refreshing = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker.register("sw.js").then((reg) => reg.update()).catch(() => {});
  }
}
document.addEventListener("DOMContentLoaded", init);

/* Exportado apenas para testes automatizados fora do browser. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = { mergeData, parseAmountToCents, monthKey, shiftMonth };
}
