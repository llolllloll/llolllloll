
// --- Strict session-only auth: clear any old persistent tokens on each load
try {
  localStorage.removeItem("authToken");
  localStorage.removeItem("userRole");
} catch (e) {}
/**********************
 * НАСТРОЙКИ
 **********************/
const API_BASE = `${location.protocol}//${location.hostname}:5000`;
const REPORTS_ENDPOINT  = `${API_BASE}/api/reports`;
const CLUSTERS_ENDPOINT = `${API_BASE}/api/clusters`; // (не используется здесь)
const STATUS_ENDPOINT   = `${API_BASE}/api/status`;
const AUTH_LOGIN        = `${API_BASE}/api/auth/login`; // теперь НЕ пусто → вход через сервер

// Админ API
const ADMIN_BASE          = `${API_BASE}/api/admin`;
const MODS_LIST           = `${ADMIN_BASE}/moderators`;
const MODS_CREATE         = `${ADMIN_BASE}/moderators`;
const MODS_INVITE         = `${ADMIN_BASE}/moderators/invite`;
const MODS_RESET_PASSWORD = (id)=> `${ADMIN_BASE}/moderators/${id}/reset-password`;
const MODS_DELETE         = (id)=> `${ADMIN_BASE}/moderators/${id}`;

// РЕЖИМЫ
const REQUIRE_LOGIN = false;         // не требуем логин при входе на сайт
const HIDE_DATA_FOR_PUBLIC = true;   // скрывать ВСЕ точки, пока не вошли

const WHATSAPP_NUMBER = "77474153269";   // твой номер для wa.me
const TELEGRAM_BOT    = "Crime_Map_VKO_Bot"; // без @

function buildMessage(lat, lng){
  const ts = new Date().toISOString().slice(0,16).replace("T"," ");
  return `Нарушение\nКоординаты: ${lat.toFixed(6)}, ${lng.toFixed(6)}\nДата/время: ${ts}\nКомментарий: `;
}

/**********************
 * ГЕО: ВКО
 **********************/
// Начальные границы для первой загрузки карты
const VKO_BOUNDS_HINT = L.latLngBounds(
  L.latLng(48.0, 82.0), // примерный центр Усть-Каменогорска
  L.latLng(49.5, 83.5)  // расширенная область вокруг города
);
let map, clusterLayer, heatLayer;
let vkoFeature=null, vkoLayer=null, maskLayer=null;

/**********************
 * AUTH (owner / moderator)
 **********************/
let authToken = sessionStorage.getItem("authToken") || null;
let userRole  = sessionStorage.getItem("userRole")  || null; // "owner" | "moderator"
let isModerator = !!authToken && (userRole==="moderator" || userRole==="owner");
let isOwner     = !!authToken && userRole==="owner";

/**********************
 * ИНИЦИАЛИЗАЦИЯ
 **********************/
try { initMap(); } catch(e){ console.error("Map init failed:", e); }
bindUI();
setupAuthUI();

// Добавляем обработчик переключения демо-режима
document.getElementById("demoToggle").addEventListener('change', function() {
  const btn = document.getElementById('addDemoReportBtn');
  if (btn) {
    btn.style.display = this.checked ? 'block' : 'none';
  }
});

// Публичный старт: просто грузим границу и пустую карту
loadBoundary().then(()=>{
  updateReportLinks();
  pollStatus(); setInterval(pollStatus, 30000);
  loadData();
});

/**********************
 * КАРТА
 **********************/
function initMap(){
  map = L.map("map", {
    minZoom:5, maxZoom:18,
    maxBounds: VKO_BOUNDS_HINT.pad(0.1),
    maxBoundsViscosity: 0.8,
  });

  // Add support for Telegram location coordinates with address lookup
  if (window.location.hash) {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const lat = parseFloat(params.get('lat'));
    const lng = parseFloat(params.get('lon') || params.get('lng'));
    if (!isNaN(lat) && !isNaN(lng)) {
      map.setView([lat, lng], 16);
      window._selectedDemoPoint = {lat, lng};
      
      // Создаем маркер
      const marker = L.circleMarker([lat, lng], {
        radius: 8,
        color: '#2ecc71',
        fillColor: '#2ecc71',
        fillOpacity: 0.7
      }).addTo(map);

      // Получаем адрес по координатам
      fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&accept-language=ru`)
        .then(response => response.json())
        .then(data => {
          const address = data.display_name || '';
          window._selectedDemoPoint.address = address;
          
          // Показываем форму с предзаполненным адресом
          showAddDemoReportForm();
          
          // Заполняем поле адреса, если форма уже открыта
          const addressInput = document.getElementById('demoReportAddress');
          if (addressInput) {
            addressInput.value = address;
          }
        })
        .catch(error => {
          console.error('Ошибка при получении адреса:', error);
          showAddDemoReportForm();
        });
    }
  }
  // Центрируем карту на Усть-Каменогорске
  map.setView([49.948, 82.628], 12);
  
  // Добавляем кнопку для демо-заявок
  const addDemoButton = L.control({position: 'topright'});
  addDemoButton.onAdd = function() {
    const btn = L.DomUtil.create('button', 'add-demo-btn');
    btn.innerHTML = 'Добавить заявку';
    btn.id = 'addDemoReportBtn';
    btn.style.display = document.getElementById("demoToggle").checked ? 'block' : 'none';
    btn.style.padding = '6px 10px';
    btn.style.backgroundColor = '#fff';
    btn.style.border = '2px solid rgba(0,0,0,0.2)';
    btn.style.borderRadius = '4px';
    btn.style.cursor = 'pointer';
    btn.onclick = function(e) {
      L.DomEvent.stopPropagation(e);
      showAddDemoReportForm();
    };
    return btn;
  };
  addDemoButton.addTo(map);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18, attribution: "© OpenStreetMap",
  }).addTo(map);

  clusterLayer = L.markerClusterGroup({
    showCoverageOnHover:false,
    spiderfyOnMaxZoom:true,
    disableClusteringAtZoom:16,
    maxClusterRadius:60,
    iconCreateFunction: (cl) => {
      const children = cl.getAllChildMarkers();
      const counts = {Z:0,G:0,P:0,Q:0};
      children.forEach(m => counts[(m.options.__cat||'Z')]++);
      const dom = Object.entries(counts).sort((a,b)=>b[1]-a[1])[0][0];
      const {color} = colorByCat(dom, .95);
      const size = Math.min(60, 28 + Math.sqrt(children.length)*4);
      const html = `<div class="cluster-bubble" style="
        width:${size}px;height:${size}px;line-height:${size}px;
        background:${color};box-shadow:0 0 0 3px rgba(0,0,0,.25);">
        ${children.length}
      </div>`;
      return L.divIcon({html, className:"cluster-icon", iconSize:[size,size]});
    }
  });
  const style = document.createElement("style");
  style.textContent = `.cluster-icon{border-radius:50%}.cluster-bubble{border-radius:50%;text-align:center;color:#0b0e12;font-weight:700;font-family:system-ui,sans-serif}`;
  document.head.appendChild(style);
  map.addLayer(clusterLayer);

  heatLayer = L.heatLayer([], { radius: 20, blur: 18, maxZoom: 17 });

  map.on("moveend", ()=>{
    updateReportLinks();
    if (!document.getElementById("demoToggle").checked) loadData();
  });
}

/**********************
 * ГРАНИЦА ВКО + МАСКА
 **********************/
async function loadBoundary(){
  try{
    const res = await fetch('vko.geojson', { cache:'no-store' });
    const gj  = await res.json();
    vkoFeature = gj;
    if (vkoLayer) map.removeLayer(vkoLayer);
    vkoLayer = L.geoJSON(gj, { 
      style: { 
        color: '#78d4ff', 
        weight: 3,
        fillOpacity: 0.1,
        opacity: 0.8
      } 
    }).addTo(map);
    
    // Получаем точные границы из GeoJSON
    const b = vkoLayer.getBounds();
    
    // Устанавливаем вид на границы ВКО с небольшим отступом
    map.fitBounds(b.pad(0.02));
    
    // Ограничиваем перемещение карты границами ВКО с небольшим запасом
    map.setMaxBounds(b.pad(0.1));
    
    // Устанавливаем минимальный зум, чтобы была видна вся область
    const minZoom = map.getBoundsZoom(b);
    map.options.minZoom = minZoom > 2 ? minZoom - 1 : minZoom;
    
    // Если текущий зум меньше минимального, устанавливаем минимальный
    if (map.getZoom() < map.options.minZoom) {
      map.setZoom(map.options.minZoom);
    }
    
    // Создаем маску вокруг ВКО
    buildMask(gj);
    
    console.log('ВКО границы загружены:', b.toBBoxString());
  }catch(e){ 
    console.error('Не удалось загрузить vko.geojson', e);
    alert('Ошибка при загрузке границ ВКО');
  }
}
function buildMask(geo){
  const world = turf.polygon([[[-180,-90],[180,-90],[180,90],[-180,90],[-180,-90]]]);
  let diff; try{ diff = turf.difference(world, geo); }catch(e){ return; }
  if (maskLayer) map.removeLayer(maskLayer);
  maskLayer = L.geoJSON(diff, {
    style:{ color:'#000', weight:0, fillColor:'#000', fillOpacity:.5, interactive:false }
  }).addTo(map);
}

/**********************
 * КАТЕГОРИИ/ЦВЕТА/ФОРМАТ
 **********************/
function catKey(category){
  const v = String(category||'').toLowerCase();
  if (v.includes('притон')) return 'P';
  if (v.includes('граф') || v.includes('graff')) return 'G';
  if (v.includes('заклад')) return 'Z';
  return 'Q'; // pending/unknown
}
function colorByCat(cat, alpha=1){
  if (cat==='P') return {color:`rgba(239,68,68,${alpha})`, name:'Нарко притон',     badge:'badge-p'};
  if (cat==='G') return {color:`rgba(245,158,11,${alpha})`, name:'Нарко граффити',  badge:'badge-g'};
  if (cat==='Z') return {color:`rgba(59,130,246,${alpha})`,  name:'Закладчики',     badge:'badge-z'};
  return            {color:`rgba(156,163,175,${alpha})`,     name:'На модерации',   badge:'badge-q'};
}
function fmtDate(s){ try{ return new Date(s).toLocaleString(); }catch{ return s||''; } }
function escapeHtml(s){ return String(s).replace(/[&<>"']/g, m=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m])); }

/**********************
 * UI КНОПКИ
 **********************/
function bindUI(){
  document.getElementById("refreshBtn").addEventListener("click", ()=> loadData());
  document.getElementById("daysSelect").addEventListener("change", ()=> loadData());
  document.getElementById("heatToggle").addEventListener("change", e => toggleHeatmap(e.target.checked));
  document.getElementById("demoToggle").addEventListener("change", (e)=> {
    loadData();
    if (e.target.checked && isModerator) {
      togglePanel(true); // Автоматически открываем панель модерации в демо-режиме
    }
  });
  document.getElementById("locBtn").addEventListener("click", ()=>{
    if (!navigator.geolocation) return alert("Геолокация не поддерживается");
    navigator.geolocation.getCurrentPosition(
      pos=>{ const {latitude,longitude}=pos.coords; map.flyTo([latitude,longitude],14,{duration:.8});
        L.circleMarker([latitude,longitude],{radius:6,color:"#78d4ff",weight:2}).addTo(map).bindPopup("Вы здесь").openPopup();
        updateReportLinks();
      }, ()=> alert("Не удалось получить геопозицию")
    );
  });

  // Модерация
  document.getElementById("loginBtn").addEventListener("click", ()=> toggleLoginModal(true));
  document.getElementById("closeLoginBtn").addEventListener("click", ()=> toggleLoginModal(false));
  document.getElementById("doLoginBtn").addEventListener("click", doLogin);
  document.getElementById("logoutBtn").addEventListener("click", doLogout);
  document.getElementById("modToggleBtn").addEventListener("click", ()=> togglePanel());
  document.getElementById("closePanelBtn").addEventListener("click", ()=> togglePanel(false));

  // Админ
  document.getElementById("adminToggleBtn").addEventListener("click", ()=> toggleAdmin());
  document.getElementById("closeAdminBtn").addEventListener("click", ()=> toggleAdmin(false));
  document.getElementById("createModBtn").addEventListener("click", createModerator);
}
function setupAuthUI(){
  const has = !!authToken;
  document.getElementById("loginBtn").style.display  = has ? "none":"inline-block";
  document.getElementById("logoutBtn").style.display = has ? "inline-block":"none";
  document.getElementById("modToggleBtn").style.display   = has ? "inline-block":"none";
  document.getElementById("adminToggleBtn").style.display = (has && isOwner) ? "inline-block":"none";
}
function toggleLoginModal(v){ document.getElementById("loginModal").hidden = !v; }

/**********************
 * АУТЕНТИФИКАЦИЯ (dev + prod)
 **********************/
async function doLogin(){
  const u = document.getElementById("loginUser").value.trim();
  const p = document.getElementById("loginPass").value;
  const err = document.getElementById("loginError");
  err.style.display="none"; err.textContent="";

  // DEV-вход без бэка (локальный тест). УДАЛИ В ПРОДЕ!
  if (!AUTH_LOGIN){
    if (u==="timur" && p==="123456"){ authToken="dev-owner"; userRole="owner"; }
    else if (u==="moder" && p==="654321"){ authToken="dev-mod"; userRole="moderator"; }
    else { err.textContent="Неверные данные (пробуй timur/123456 или moder/654321)"; err.style.display="block"; return; }
    sessionStorage.setItem("authToken", authToken);
    sessionStorage.setItem("userRole", userRole);
    isOwner = (userRole==="owner");
    isModerator = true;
    setupAuthUI(); toggleLoginModal(false);
    loadData(); // теперь покажем точки
    if (isOwner) toggleAdmin(true); else togglePanel(true);
    return;
  }

  // PROD — реальный API
  try{
    const res = await fetch(AUTH_LOGIN, {
      method:"POST", headers:{ "Content-Type":"application/json" },
      body: JSON.stringify({ username: u, password: p })
    });
    if (!res.ok) throw new Error("Неверные данные");
    const data = await res.json(); // ожидаем { token, role }
    authToken = data.token; userRole = data.role || "moderator";
    sessionStorage.setItem("authToken", authToken);
    sessionStorage.setItem("userRole", userRole);
    isOwner = (userRole==="owner");
    isModerator = true;
    setupAuthUI(); toggleLoginModal(false);
    loadData(); // теперь покажем точки
    if (isOwner) toggleAdmin(true); else togglePanel(true);
  }catch(e){
    err.textContent = e.message || "Ошибка входа"; err.style.display = "block";
  }
}
function doLogout(){
  authToken=null; userRole=null; isOwner=false; isModerator=false;
  sessionStorage.removeItem("authToken"); sessionStorage.removeItem("userRole");
  setupAuthUI(); togglePanel(false); toggleAdmin(false);
  loadData(); // снова скрыть точки (публичный режим)
}

/**********************
 * ДАННЫЕ: approved + (pending для модератора)
 **********************/
async function loadData(){
  // Если публичный пользователь и нужно скрыть данные — чистим слои и выходим
  if (!isModerator && HIDE_DATA_FOR_PUBLIC){
    clusterLayer?.clearLayers?.();
    heatLayer?.setLatLngs?.([]);
    return;
  }

  const days = document.getElementById("daysSelect").value || 7;
  const demo = document.getElementById("demoToggle").checked;

  const b = map.getBounds();
  const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(n=>+n.toFixed(6)).join(",");

  // DEMO режим
  if (demo){
    const fc = generateDemoReports(b, {includePending: true});
    // Разделяем точки на approved и pending
    const approved = {
      type: "FeatureCollection",
      features: fc.features.filter(f => f.properties.status === "approved")
    };
    const pending = {
      type: "FeatureCollection",
      features: fc.features.filter(f => f.properties.status === "pending")
    };
    
    // Обновляем карту только одобренными точками
    renderReports(approved);
    
    // Обновляем панель модерации pending-точками
    if (isModerator && !document.getElementById("moderationPanel").hidden) {
      fillPendingList(pending);
    }
    return;
  }

  // 1) Approved
  const approved = await fetchReports({status:"approved", days, bbox});
  // 2) Pending — только для модератора/owner
  const pending  = isModerator ? await fetchReports({status:"pending", days, bbox}) : {features:[]};

  const features = [...(approved.features||[]), ...(pending.features||[])];
  renderReports({type:"FeatureCollection", features});

  if (isModerator && !document.getElementById("moderationPanel").hidden) {
    fillPendingList(pending);
  }
}
async function fetchReports({status, days, bbox}){
  if (!REPORTS_ENDPOINT) return {type:"FeatureCollection", features:[]};
  const headers = authToken ? {Authorization:`Bearer ${authToken}`} : {};
  const url = `${REPORTS_ENDPOINT}?status=${encodeURIComponent(status)}&days=${days}&bbox=${bbox}`;
  const res = await fetch(url, { headers });
  if (!res.ok) return {type:"FeatureCollection", features:[]};
  return await res.json();
}

/**********************
 * РЕНДЕР ТОЧЕК
 **********************/
function renderReports(fc){
  console.log('Рендеринг точек:', fc?.features?.length);
  // только внутри ВКО и только одобренные
  if (fc && Array.isArray(fc.features)) {
    fc.features = fc.features.filter(f=>{
      // Проверяем что точка внутри ВКО
      const [lng, lat] = f.geometry.coordinates;
      const inVKO = vkoFeature ? turf.booleanPointInPolygon(turf.point([lng,lat]), vkoFeature) : true;
      
      // Берем только одобренные точки (не pending)
      const status = (f.properties?.status || 'approved').toLowerCase();
      console.log('Точка:', f.properties.id, 'статус:', status);
      return inVKO && status === 'approved';
    });
  }

  clusterLayer.clearLayers();
  const heatPts = [];

  (fc.features||[]).forEach(f=>{
    const [lng,lat] = f.geometry.coordinates;
    const p = f.properties||{};
    const description = p.description || '';  // Ensure description is included
    const baseCat = catKey(p.category);
    const cat = baseCat; // Всегда используем базовую категорию, так как pending уже отфильтрованы
    const {color,name,badge} = colorByCat(cat, .95);

    const marker = L.circleMarker([lat,lng],{
      radius: 8, weight:1, color:"#0e1116",
      fillColor: color, fillOpacity:.95, __cat: cat
    });

    const photos = Array.isArray(p.photos)? p.photos : (p.photo?[p.photo]:[]);
    const photosHtml = photos.map(u=>`<img src="${u}" alt="photo">`).join("");

    const modBtns = (isModerator && status==='pending') ? `
      <div class="popup-meta" style="margin-top:8px">
        <button onclick="approveReport('${p.id}')" style="margin-right:6px">Одобрить</button>
        <button class="danger" onclick="rejectReport('${p.id}')">Отклонить</button>
      </div>` : '';

    const popupHtml = `
      <div class="popup-card">
        <div class="popup-header"><span class="badge-cat ${badge}">${name}</span></div>
        <div class="popup-meta">
          <div><b>Адрес:</b> ${escapeHtml(p.address||'—')}</div>
          <div><b>Дата/время:</b> ${fmtDate(p.ts)||'—'}</div>
          <div><b>Описание:</b> ${escapeHtml(description||'—')}</div>
          <div><b>Меры:</b> ${escapeHtml(p.measures||'—')}</div>
        </div>
        ${photosHtml? `<div class="popup-photos">${photosHtml}</div>` : ''}
        ${modBtns}
        ${isModerator ? `<div style="margin-top:8px"><button onclick="deleteReport('${p.id}')" class="danger">Удалить точку</button></div>` : ''}
      </div>
    `;
    marker.bindPopup(popupHtml);
    clusterLayer.addLayer(marker);

    const w = cat==='P' ? 0.9 : cat==='G' ? 0.6 : cat==='Z' ? 0.5 : 0.3;
    heatPts.push([lat,lng,w]);
  });

  heatLayer.setLatLngs(heatPts);
}

/**********************
 * ПАНЕЛЬ МОДЕРАЦИИ
 **********************/
function togglePanel(v){
  const el = document.getElementById("moderationPanel");
  const show = (typeof v==='boolean') ? v : el.hidden;
  if (!isModerator){ alert("Войдите как модератор."); return; }
  el.hidden = !show;
  if (show) {
    refreshPendingList();
    // Запускаем автообновление при открытии панели
    if (!window._pendingUpdateInterval) {
      window._pendingUpdateInterval = setInterval(refreshPendingList, 30000);
    }
  } else {
    // Останавливаем автообновление при закрытии
    if (window._pendingUpdateInterval) {
      clearInterval(window._pendingUpdateInterval);
      window._pendingUpdateInterval = null;
    }
  }
}
async function refreshPendingList(){
  const days = document.getElementById("daysSelect").value || 7;
  const b = map.getBounds();
  const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(n=>+n.toFixed(6)).join(",");
  
  if (document.getElementById("demoToggle").checked) {
    // В демо-режиме используем сохраненные демо-данные
    if (!window._demoReports) {
      window._demoReports = generateDemoReports(b, {includePending: true});
    }
    const pending = {
      type: "FeatureCollection",
      features: window._demoReports.features.filter(f => f.properties.status === "pending")
    };
    console.log('Демо заявки на модерацию:', pending.features.length);
    fillPendingList(pending);
  } else {
    const pending = await fetchReports({status:"pending", days, bbox});
    fillPendingList(pending);
  }
}
function fillPendingList(fc){
  const box = document.getElementById("pendingList");
  // Фильтруем точки, оставляя только те, что внутри ВКО
  const feats = (fc.features||[]).filter(f => {
    const [lng, lat] = f.geometry.coordinates;
    return vkoFeature ? turf.booleanPointInPolygon(turf.point([lng, lat]), vkoFeature) : false;
  });
  console.log('Pending features (в ВКО):', feats.length); // Отладочный вывод
  if (!feats.length){ 
    box.innerHTML = '<div class="meta">Нет заявок на модерацию.</div>'; 
    return; 
  }
  box.innerHTML = feats.map(f=>{
    const p = f.properties||{};
    const photos = Array.isArray(p.photos)? p.photos : (p.photo?[p.photo]:[]);
    const ph = photos.map(u=>`<img src="${u}" alt="">`).join("");
    const id = p.id || '';
    const catVal = (p.category||'').trim();
    const tsVal = p.ts ? new Date(p.ts).toISOString().slice(0,16) : '';
    return `
      <div class="card" data-id="${escapeHtml(id)}">
        <div class="meta"><b>ID:</b> ${escapeHtml(id) || '—'}</div>
        <div class="meta"><b>Дата/время:</b> ${fmtDate(p.ts)||'—'}</div>
        <div class="photos">${ph}</div>

        <label>Категория
          <select class="f-category">
            <option ${catVal.includes('Заклад')?'selected':''}>Закладчики</option>
            <option ${catVal.includes('граф')?'selected':''}>Нарко граффити</option>
            <option ${catVal.includes('притон')?'selected':''}>Нарко притон</option>
          </select>
        </label>
        <label>Дата/время
          <input type="datetime-local" class="f-ts" value="${tsVal}">
        </label>
        <label>Адрес
          <input type="text" class="f-address" value="${escapeHtml(p.address||'')}">
        </label>
        <label>Описание
          <textarea rows="2" class="f-desc">${escapeHtml(p.description||'')}</textarea>
        </label>
        <label>Меры
          <textarea rows="2" class="f-measures">${escapeHtml(p.measures||'')}</textarea>
        </label>

        <div class="actions">
          <button onclick="saveReport('${escapeHtml(id)}', this)">Сохранить</button>
          <button onclick="approveReport('${escapeHtml(id)}', this)">Одобрить</button>
          <button class="danger" onclick="rejectReport('${escapeHtml(id)}', this)">Отклонить</button>
          <button class="danger" onclick="deleteReport('${escapeHtml(id)}', this)">Удалить</button>
          <div class="set-marker-container" style="display:none;">
            <button onclick="startSetMarker('${escapeHtml(id)}', this)" class="set-marker-btn">Установить метку на карте</button>
            <button onclick="setMarkerByAddress('${escapeHtml(id)}', this)" class="set-marker-btn" style="margin-left:6px">Установить по адресу</button>
          </div>
        </div>
      </div>
    `;
  }).join("");
}

// helpers для панели
function getCardValues(btn){
  const card = btn.closest('.card');``
  return {
    id: card.dataset.id,
    category: card.querySelector('.f-category').value,
    ts: card.querySelector('.f-ts').value ? new Date(card.querySelector('.f-ts').value).toISOString() : null,
    address: card.querySelector('.f-address').value.trim(),
    description: card.querySelector('.f-desc').value.trim(),
    measures: card.querySelector('.f-measures').value.trim(),
  };
}

/**********************
 * ДЕЙСТВИЯ МОДЕРАТОРА
 **********************/
async function saveReport(id, btn){
  if (!isModerator) return alert("Только модератор.");
  const body = btn ? getCardValues(btn) : {};
  await callJson(`${REPORTS_ENDPOINT}/${id}`, { method:"PATCH", body });
  await refreshPendingList(); await loadData();
}
// Глобальные переменные для режима установки метки
let isSettingMarker = false;
let currentReportId = null;
let tempMarker = null;

// Функция начала установки метки
async function startSetMarker(reportId, btn) {
    if (!isModerator) return alert("Только модератор.");
    
    // Включаем режим установки метки
    isSettingMarker = true;
    currentReportId = reportId;
    
    // Меняем курсор на перекрестие
    map.getContainer().style.cursor = 'crosshair';
    
    // Показываем инструкцию
    alert("Кликните на карте, чтобы установить метку. После установки метки заявка появится на карте.");
    
    // Добавляем обработчик клика по карте
    map.once('click', async function(e) {
        const lat = e.latlng.lat;
        const lon = e.latlng.lng;
        
        // Проверяем, что точка внутри ВКО
        if (!vkoFeature || !turf.booleanPointInPolygon(turf.point([lon, lat]), vkoFeature)) {
            alert("Метка должна быть установлена в пределах ВКО");
            isSettingMarker = false;
            map.getContainer().style.cursor = '';
            return;
        }
        
    // Сохраняем координаты
    try {
      // If btn is provided (from moderation card), gather full card values.
      // Otherwise send only lat/lon so server will update the report coordinates.
      let body = {};
      if (btn) {
        body = getCardValues(btn.closest('.card'));
      }
            body.lat = lat;
            body.lng = lon;
            
            await callJson(`${REPORTS_ENDPOINT}/${reportId}`, {
                method: "PATCH",
                body: body
            });
            
            // Обновляем отображение
            await loadData();
            await refreshPendingList();
            
            // Показываем сообщение об успехе
            alert("Метка успешно установлена!");
        } catch (error) {
            console.error("Ошибка при установке метки:", error);
            alert("Произошла ошибка при установке метки");
        }
        
        // Отключаем режим установки метки
        isSettingMarker = false;
        currentReportId = null;
        map.getContainer().style.cursor = '';
    });
}

async function setMarkerByAddress(reportId, btn){
  if (!isModerator) return alert("Только модератор.");
  try{
    // find card to read address, or fetch report
    let address = '';
    if (btn){
      const card = btn.closest('.card');
      if (card) address = card.querySelector('.f-address').value.trim();
    }
    if (!address){
      // try to fetch report from server
      const days = document.getElementById("daysSelect").value || 7;
      const b = map.getBounds();
      const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(n=>+n.toFixed(6)).join(",");
      const reports = await fetchReports({status:"pending", days, bbox});
      const f = (reports.features||[]).find(x=>x.properties.id===reportId);
      address = f ? (f.properties.address||'') : '';
    }
    if (!address) return alert('Адрес не указан в карточке. Укажите адрес и попробуйте снова.');

    // Geocode via Nominatim
    const q = encodeURIComponent(address + ', Усть-Каменогорск');
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${q}`);
    if (!res.ok) throw new Error('Ошибка геокодинга');
    const arr = await res.json();
    if (!arr || !arr.length) return alert('Не удалось найти координаты по адресу');
    const lat = parseFloat(arr[0].lat), lon = parseFloat(arr[0].lon);

    // send PATCH with coords (and keep other card values)
    const body = {};
    if (btn){
      const card = btn.closest('.card');
      if (card) {
        body.category = card.querySelector('.f-category').value;
        body.ts = card.querySelector('.f-ts').value ? new Date(card.querySelector('.f-ts').value).toISOString() : null;
        body.address = card.querySelector('.f-address').value.trim();
        body.description = card.querySelector('.f-desc').value.trim();
        body.measures = card.querySelector('.f-measures').value.trim();
      }
    }
            body.lat = lat; body.lng = lon;
    await callJson(`${REPORTS_ENDPOINT}/${reportId}`, { method:'PATCH', body });
    alert('Координаты установлены по адресу');
    await refreshPendingList(); await loadData();
  }catch(e){
    console.error('setMarkerByAddress error', e);
    alert('Ошибка: ' + (e.message||e));
  }
}

async function approveReport(id){
  if (!isModerator) return alert("Только модератор.");
  try {
    console.log('Одобрение заявки:', id);
    // Получаем данные точки перед одобрением
    const days = document.getElementById("daysSelect").value || 7;
    const b = map.getBounds();
    const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(n=>+n.toFixed(6)).join(",");
    const reports = await fetchReports({status: "pending", days, bbox});
    let report = reports.features.find(f => f.properties.id === id);
    
    // Если в демо-режиме, найдем точку в сгенерированных данных
    const isDemo = document.getElementById("demoToggle").checked;
    if (isDemo) {
      const demoReport = window._demoReports.features.find(f => f.properties.id === id);
      if (demoReport) {
        // Проверяем, находится ли точка в пределах ВКО
        const [lng, lat] = demoReport.geometry.coordinates;
        const inVKO = vkoFeature ? turf.booleanPointInPolygon(turf.point([lng, lat]), vkoFeature) : false;
        
        if (!inVKO) {
          throw new Error("Точка находится за пределами ВКО");
        }
        
        // Меняем статус точки на approved
        demoReport.properties.status = "approved";
        report = demoReport; // Устанавливаем report для дальнейшей обработки
      }
      if (!report) throw new Error("Заявка не найдена");
    } else {
      if (!report) throw new Error("Заявка не найдена");
      
      // Проверяем, находится ли точка в пределах ВКО
      const [lng, lat] = report.geometry.coordinates;
      const inVKO = vkoFeature ? turf.booleanPointInPolygon(turf.point([lng, lat]), vkoFeature) : false;
      
      if (!inVKO) {
        throw new Error("Точка находится за пределами ВКО");
      }
      
      // Одобряем заявку только если не в демо-режиме
      try {
        await callJson(`${REPORTS_ENDPOINT}/${id}/approve`, { method:"POST" });
      } catch (err) {
        const msg = String(err.message || err || '');
        console.error('Approve error:', msg);
        if (msg.includes('Bad token') || msg.toLowerCase().includes('unauthorized') || msg.includes('401')) {
          alert('Токен невалиден или устарел. Пожалуйста, войдите снова.');
          // Открыть модал логина
          try { toggleLoginModal(true); } catch(e){/* ignore */}
          return;
        }
        throw err;
      }
    }
    
    // Обновляем UI и показываем анимацию
    const [lng, lat] = report.geometry.coordinates;
    const p = report.properties;
    const cat = catKey(p.category);
    const {color, name, badge} = colorByCat(cat, 0.95);
    // Попробуем автоматически определить категорию и обновить запись
    try{
      const inferred = catKey(p.description || p.comment || p.description);
      const inferredLabel = colorByCat(inferred).name;
      if (p.category !== inferredLabel) {
        try{ await callJson(`${REPORTS_ENDPOINT}/${id}`, { method:'PATCH', body:{ category: inferredLabel } }); }
        catch(e){ console.warn('Auto-category PATCH failed', e); }
      }
    }catch(e){/* ignore */}
    
    // Обновляем список ожидания (карта не обновляется автоматически — модератор сам устанавливает метку)
    await refreshPendingList();

    // Создаем popup-предпросмотр (не сохраняем метку автоматически)
    const photos = Array.isArray(p.photos) ? p.photos : (p.photo ? [p.photo] : []);
    const photosHtml = photos.map(u => `<img src="${u}" alt="photo">`).join("");
    
    const popupHtml = `
      <div class="popup-card">
        <div class="popup-header"><span class="badge-cat ${badge}">${name}</span></div>
        <div class="popup-meta">
          <div><b>Адрес:</b> ${escapeHtml(p.address || '—')}</div>
          <div><b>Дата/время:</b> ${fmtDate(p.ts) || '—'}</div>
          <div><b>Описание:</b> ${escapeHtml(p.description || '—')}</div>
          <div><b>Меры:</b> ${escapeHtml(p.measures || '—')}</div>
        </div>
        ${photosHtml ? `<div class="popup-photos">${photosHtml}</div>` : ''}
      </div>
    `;

    // Центрируем карту на новой точке
    map.flyTo([lat, lng], Math.max(14, map.getZoom()));
    // Не выставляем метку автоматически. Вместо этого показываем плавающую панель действий
    try {
      showMarkerActionButtons(id, p.address || '');
    } catch (e) { console.warn('Не удалось показать панель установки метки:', e); }
    
  } catch(e) {
    console.error("Ошибка при одобрении:", e);
    alert("Не удалось одобрить заявку: " + (e.message || "неизвестная ошибка"));
  }
}
async function rejectReport(id, btn){
  if (!isModerator) return alert("Только модератор.");
  let reason = "Недостаточно данных";
  if (btn){
    const v = prompt("Причина отклонения:", reason);
    if (v!==null) reason = v;
  }
  await callJson(`${REPORTS_ENDPOINT}/${id}/reject`, { method:"POST", body:{reason} });
  await refreshPendingList(); await loadData();
}
async function deleteReport(id){
  if (!isModerator) return alert("Только модератор.");
  if (!confirm("Удалить заявку?")) return;
  await callJson(`${REPORTS_ENDPOINT}/${id}`, { method:"DELETE" });
  await refreshPendingList(); await loadData();
}

// Ensure functions used by inline onclick handlers are available on window
// (some browsers/environments may not expose file-scope functions to globals)
window.saveReport = saveReport;
window.approveReport = approveReport;
window.rejectReport = rejectReport;
window.deleteReport = deleteReport;
window.startSetMarker = startSetMarker;
window.setMarkerByAddress = setMarkerByAddress;

function showMarkerActionButtons(reportId, address){
  // remove existing panel if any
  const existing = document.getElementById('markerActionPanel');
  if (existing) existing.remove();

  const panel = document.createElement('div');
  panel.id = 'markerActionPanel';
  panel.style.position = 'fixed';
  panel.style.right = '20px';
  panel.style.top = '80px';
  panel.style.zIndex = 99999;
  panel.style.background = '#fff';
  panel.style.border = '1px solid rgba(0,0,0,.12)';
  panel.style.padding = '10px';
  panel.style.borderRadius = '6px';
  panel.style.boxShadow = '0 6px 18px rgba(0,0,0,.12)';
  panel.innerHTML = `
    <div style="font-weight:600;margin-bottom:6px">Действия для заявки ${escapeHtml(reportId)}</div>
    <div style="display:flex;gap:8px">
      <button id="_setByAddr">Установить по адресу</button>
      <button id="_setManual">Установить вручную</button>
      <button id="_setClose" style="margin-left:6px">Закрыть</button>
    </div>
    <div style="font-size:12px;color:#666;margin-top:6px">Адрес: ${escapeHtml(address||'—')}</div>
  `;
  document.body.appendChild(panel);

  document.getElementById('_setByAddr').onclick = ()=>{ setMarkerByAddress(reportId, null); panel.remove(); };
  document.getElementById('_setManual').onclick = ()=>{ startSetMarker(reportId, null); panel.remove(); };
  document.getElementById('_setClose').onclick = ()=> panel.remove();
}

/**********************
 * АДМИН-ПАНЕЛЬ (owner)
 **********************/
function toggleAdmin(v){
  if (!isOwner){ alert("Доступ только для владельца (owner)."); return; }
  const el = document.getElementById("adminPanel");
  const show = (typeof v==='boolean') ? v : el.hidden;
  el.hidden = !show;
  if (show) loadModerators();
}
async function loadModerators(){
  const list = document.getElementById("modsList");
  list.textContent = "Загрузка...";
  try{
    const mods = await callJson(MODS_LIST, {});
    if (!Array.isArray(mods) || !mods.length){
      list.innerHTML = '<div class="meta">Пока нет модераторов.</div>'; return;
    }
    list.innerHTML = mods.map(m => `
      <div class="card">
        <div class="meta"><b>ID:</b> ${escapeHtml(m.id||'')}</div>
        <div class="meta"><b>Логин:</b> ${escapeHtml(m.username||'')}</div>
        <div class="meta"><b>Статус:</b> ${escapeHtml(m.status||'active')}</div>
        <div class="actions">
          <button onclick="resetModPass('${escapeHtml(m.id||'')}')">Сброс пароля</button>
          <button class="danger" onclick="deleteModerator('${escapeHtml(m.id||'')}')">Удалить</button>
        </div>
      </div>
    `).join("");
  }catch(e){
    list.innerHTML = `<div class="error">Ошибка: ${escapeHtml(e.message||'...')}</div>`;
  }
}
async function createModerator(){
  if (!isOwner) return alert("Только owner.");
  const u = document.getElementById("newModUser").value.trim();
  const p = document.getElementById("newModPass").value.trim();
  const msg = document.getElementById("adminMsg");
  if (!u || !p){ 
    msg.textContent="Укажите логин и пароль"; 
    return; 
  }
  msg.textContent="Создаю модератора...";
  try{
    await callJson(MODS_CREATE, { method:"POST", body: {username:u, password:p} });
    msg.textContent = "Модератор успешно создан";
    document.getElementById("newModUser").value="";
    document.getElementById("newModPass").value="";
    await loadModerators();
  }catch(e){ msg.textContent = `Ошибка: ${e.message}`; }
}

async function resetModPass(id){
  if (!isOwner) return alert("Только owner.");
  try{
    const data = await callJson(MODS_RESET_PASSWORD(id), { method:"POST" });
    alert(`Временный пароль: ${data?.temp_password || '(нет данных)'}`);
    await loadModerators();
  }catch(e){ alert(`Ошибка: ${e.message}`); }
}
async function deleteModerator(id){
  if (!isOwner) return alert("Только owner.");
  if (!confirm("Удалить модератора?")) return;
  try{
    await callJson(MODS_DELETE(id), { method:"DELETE" });
    await loadModerators();
  }catch(e){ alert(`Ошибка: ${e.message}`); }
}

/**********************
 * HEAT/CLUSTERS toggle
 **********************/
function toggleHeatmap(on){
  if (on) { map.addLayer(heatLayer); map.removeLayer(clusterLayer); }
  else    { map.removeLayer(heatLayer); map.addLayer(clusterLayer); }
}

/**********************
 * БОТЫ / СТАТУСЫ / ЛИНКИ
 **********************/
function updateReportLinks(){
  const { lat, lng } = map.getCenter();
  const msg = encodeURIComponent(buildMessage(lat, lng));
  document.getElementById("waReportBtn").href = `https://wa.me/${WHATSAPP_NUMBER}?text=${msg}`;
  const payload = `geo_${lat.toFixed(5)}_${lng.toFixed(5)}`;
  document.getElementById("tgReportBtn").href = `https://t.me/${TELEGRAM_BOT}?start=${encodeURIComponent(payload)}`;
}
async function pollStatus(){
  const wa = document.getElementById("waStatus");
  const tg = document.getElementById("tgStatus");
  if (!STATUS_ENDPOINT){ wa.textContent="—"; tg.textContent="—"; return; }
  try{
    const res = await fetch(STATUS_ENDPOINT, { cache:"no-store" });
    if (!res.ok) throw 0;
    const st = await res.json();
    const w = st.whatsapp || st.wa || {};
    const t = st.telegram || st.tg || {};
    wa.textContent = w.online ? "online":"offline";
    tg.textContent = t.online ? "online":"offline";
    wa.className = "badge "+(w.online?"ok":"bad");
    tg.className = "badge "+(t.online?"ok":"bad");
  }catch{
    wa.textContent="нет связи"; tg.textContent="нет связи";
    wa.className="badge"; tg.className="badge";
  }
}

/**********************
 * ДЕМО-РЕЖИМ
 **********************/
// Форма добавления демо-заявки
function showAddDemoReportForm() {
  const formHtml = `
    <div id="demoReportForm" class="popup-card" style="position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);
      background:white;padding:25px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,0.15);z-index:1000;min-width:350px;">
      <h3 style="margin:0 0 20px 0;color:#2c3e50;font-size:18px;border-bottom:2px solid #eee;padding-bottom:10px;">
        Добавить новую заявку
        <span onclick="closeAddDemoReportForm()" style="float:right;cursor:pointer;font-size:20px;color:#666;">&times;</span>
      </h3>
      
      <div style="margin-bottom:20px;">
        <div id="mapPointStatus" style="margin-bottom:15px;padding:10px;background:#f8f9fa;border-radius:6px;font-size:14px;color:#666;">
          <i class="fas fa-map-marker-alt" style="margin-right:5px;"></i>
          Точка на карте: <span style="color:#e74c3c;font-weight:500">не выбрана</span>
        </div>
        <button id="activateMapClick" onclick="activateMapPointSelection()" 
          style="width:100%;padding:8px;background:#3498db;color:white;border:none;border-radius:6px;cursor:pointer;font-size:14px;">
          <i class="fas fa-map-marker-alt" style="margin-right:5px;"></i>
          Выбрать точку на карте
        </button>
      </div>

      <div style="margin-bottom:15px;">
        <label style="display:block;margin-bottom:5px;color:#34495e;font-weight:500;">Категория</label>
        <select id="demoReportCategory" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:6px;font-size:14px;">
          <option value="Закладчики">Закладчики</option>
          <option value="Нарко граффити">Нарко граффити</option>
          <option value="Нарко притон">Нарко притон</option>
        </select>
      </div>

      <div style="margin-bottom:15px;">
        <label style="display:block;margin-bottom:5px;color:#34495e;font-weight:500;">Описание</label>
        <textarea id="demoReportDesc" rows="3" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:6px;font-size:14px;resize:vertical;"></textarea>
      </div>

      <div style="margin-bottom:20px;">
        <label style="display:block;margin-bottom:5px;color:#34495e;font-weight:500;">Адрес</label>
        <input type="text" id="demoReportAddress" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:6px;font-size:14px;">
      </div>

      <div style="text-align:right;margin-top:20px;border-top:2px solid #eee;padding-top:20px;">
        <button onclick="closeAddDemoReportForm()" 
          style="padding:8px 15px;background:#95a5a6;color:white;border:none;border-radius:6px;cursor:pointer;margin-right:10px;font-size:14px;">
          Отмена
        </button>
        <button onclick="addDemoReport()" 
          style="padding:8px 20px;background:#2ecc71;color:white;border:none;border-radius:6px;cursor:pointer;font-size:14px;">
          Добавить заявку
        </button>
      </div>
    </div>
    <div id="demoReportOverlay" onclick="closeAddDemoReportForm()" 
      style="position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.5);z-index:999;"></div>
  `;
  
  const container = document.createElement('div');
  container.innerHTML = formHtml;
  document.body.appendChild(container);
}

function activateMapPointSelection() {
  // Меняем стиль курсора на карте
  map.getContainer().style.cursor = 'crosshair';
  
  // Обновляем текст статуса
  const statusEl = document.getElementById('mapPointStatus');
  if (statusEl) {
    statusEl.innerHTML = '<i class="fas fa-info-circle" style="margin-right:5px;color:#3498db;"></i>' +
      '<span style="color:#3498db">Кликните на карте, чтобы выбрать точку</span>';
  }
  
  // Деактивируем кнопку выбора
  const btnEl = document.getElementById('activateMapClick');
  if (btnEl) {
    btnEl.style.backgroundColor = '#bdc3c7';
    btnEl.style.cursor = 'default';
    btnEl.disabled = true;
  }

  // Добавляем обработчик клика по карте
  map.once('click', function(e) {
    const lat = e.latlng.lat;
    const lng = e.latlng.lng;
    
    // Проверяем, находится ли точка в пределах ВКО
    const inVKO = vkoFeature ? turf.booleanPointInPolygon(turf.point([lng, lat]), vkoFeature) : false;
    if (!inVKO) {
      const statusEl = document.getElementById('mapPointStatus');
      if (statusEl) {
        statusEl.innerHTML = '<i class="fas fa-exclamation-circle" style="margin-right:5px;color:#e74c3c;"></i>' +
          '<span style="color:#e74c3c">Точка должна быть в пределах ВКО</span>';
      }
      
      // Повторно активируем выбор точки
      const btnEl = document.getElementById('activateMapClick');
      if (btnEl) {
        btnEl.style.backgroundColor = '#3498db';
        btnEl.style.cursor = 'pointer';
        btnEl.disabled = false;
      }
      
      map.getContainer().style.cursor = '';
      return;
    }
    
    window._selectedDemoPoint = {lat, lng};
    
    // Показываем временный маркер
    if (window._tempMarker) map.removeLayer(window._tempMarker);
    window._tempMarker = L.circleMarker([lat, lng], {
      radius: 8,
      color: '#2ecc71',
      fillColor: '#2ecc71',
      fillOpacity: 0.7
    }).addTo(map);

    // Обновляем статус
    const statusEl = document.getElementById('mapPointStatus');
    if (statusEl) {
      statusEl.innerHTML = '<i class="fas fa-check-circle" style="margin-right:5px;color:#2ecc71;"></i>' +
        '<span style="color:#2ecc71">Точка выбрана</span>';
    }

    // Возвращаем стандартный курсор
    map.getContainer().style.cursor = '';
  });
}

function closeAddDemoReportForm() {
  const form = document.getElementById('demoReportForm');
  const overlay = document.getElementById('demoReportOverlay');
  if (form) form.parentElement.remove();
  if (overlay) overlay.remove();
  if (window._tempMarker) map.removeLayer(window._tempMarker);
  window._selectedDemoPoint = null;
  // Возвращаем стандартный курсор
  map.getContainer().style.cursor = '';
}

function addDemoReport() {
  if (!window._selectedDemoPoint) {
    const statusEl = document.getElementById('mapPointStatus');
    if (statusEl) {
      statusEl.innerHTML = '<i class="fas fa-exclamation-circle" style="margin-right:5px;color:#e74c3c;"></i>' +
        '<span style="color:#e74c3c">Необходимо выбрать точку на карте</span>';
    }
    return;
  }
  
  // Если адрес не был получен автоматически, получаем его сейчас
  const addressInput = document.getElementById('demoReportAddress');
  if ((!addressInput.value || addressInput.value.trim() === '') && window._selectedDemoPoint) {
    const {lat, lng} = window._selectedDemoPoint;
    fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&accept-language=ru`)
      .then(response => response.json())
      .then(data => {
        addressInput.value = data.display_name || '';
      })
      .catch(error => console.error('Ошибка при получении адреса:', error));
  }

  const category = document.getElementById('demoReportCategory').value;
  const description = document.getElementById('demoReportDesc').value.trim();
  const address = document.getElementById('demoReportAddress').value.trim();

  let hasError = false;

  if (!description) {
    document.getElementById('demoReportDesc').style.border = '1px solid #e74c3c';
    hasError = true;
  } else {
    document.getElementById('demoReportDesc').style.border = '1px solid #ddd';
  }

  if (!address) {
    document.getElementById('demoReportAddress').style.border = '1px solid #e74c3c';
    hasError = true;
  } else {
    document.getElementById('demoReportAddress').style.border = '1px solid #ddd';
  }

  if (hasError) {
    return;
  }

  // Создаем новую демо-заявку
  const newReport = {
    type: "Feature",
    geometry: {
      type: "Point",
      coordinates: [window._selectedDemoPoint.lng, window._selectedDemoPoint.lat]
    },
    properties: {
      id: 'demo-custom-' + Date.now(),
      status: "pending",
      category: category,
      ts: new Date().toISOString(),
      address: address,
      description: description,
      measures: "На рассмотрении",
      photos: [`https://picsum.photos/160/100?r=${Math.random()*1e6|0}`]
    }
  };

  // Добавляем заявку в демо-данные
  if (!window._demoReports) {
    window._demoReports = {
      type: "FeatureCollection",
      features: []
    };
  }
  window._demoReports.features.push(newReport);

  // Обновляем UI
  refreshPendingList();
  closeAddDemoReportForm();
}

function generateDemoReports(bounds, {includePending=false}={}){
  const cats = ['Закладчики','Нарко граффити','Нарко притон'];
  const photos = i => [`https://picsum.photos/${160+(i%3)*20}/${100+(i%3)*10}?r=${(Math.random()*1e6)|0}`];
  const features = [];
  
  // Используем сохраненные демо-данные, если они есть
  if (window._demoReports) {
    return window._demoReports;
  }
  
  // Всегда создаём 3 тестовые заявки на модерацию
  const testCases = [
    {
      address: "ВКО, ул. Ленина 12",
      desc: "Подозрительная активность около дома. Замечены неизвестные лица, предположительно делающие закладки.",
      cat: "Закладчики"
    },
    {
      address: "ВКО, пр. Независимости 45",
      desc: "Обнаружены граффити с запрещенными символами на стене дома.",
      cat: "Нарко граффити"
    },
    {
      address: "ВКО, ул. Пушкина 7",
      desc: "Поступили жалобы от жильцов на подозрительную активность в квартире на 3 этаже.",
      cat: "Нарко притон"
    }
  ];

  // Создаём тестовые заявки на модерацию
  testCases.forEach((test, i) => {
    const lat = rand(bounds.getSouth(), bounds.getNorth());
    const lng = rand(bounds.getWest(), bounds.getEast());
    features.push({
      type: "Feature",
      geometry: {type: "Point", coordinates: [lng,lat]},
      properties: {
        id: `demo-pending-${i}`,
        status: "pending",
        category: test.cat,
        ts: new Date(Date.now() - (i * 3600000)).toISOString(), // Каждая заявка на час раньше
        address: test.address,
        description: test.desc,
        measures: "Ожидает рассмотрения",
        photos: photos(i)
      }
    });
  });

  // Добавляем одобренные точки на карту
  const approvedCount = 100 + Math.floor(Math.random()*50); // 100-150 точек
  for(let i=0; i<approvedCount; i++){
    const lat = rand(bounds.getSouth(), bounds.getNorth());
    const lng = rand(bounds.getWest(), bounds.getEast());
    const c = cats[Math.floor(Math.random()*cats.length)];
    features.push({
      type:"Feature",
      geometry:{type:"Point", coordinates:[lng,lat]},
      properties:{
        id: `demo-${i}`,
        status: "approved",
        category: c,
        ts: new Date(Date.now()-Math.random()*30*86400000).toISOString(),
        address: "ВКО, " + ["ул. Абая", "пр. Сатпаева", "ул. Ауэзова", "пр. Назарбаева", "ул. Победы"][i % 5] + " " + Math.floor(Math.random()*100),
        description: ["Ситуация под контролем", "Проведена проверка", "Территория очищена", "Приняты необходимые меры"][i % 4],
        measures: ["Передано в ОП", "Установлено видеонаблюдение", "Территория патрулируется", "Проведена профилактика"][i % 4],
        photos: photos(i)
      }
    });
  }
  return { type:"FeatureCollection", features };
}
function rand(min,max){ return min + Math.random()*(max-min); }

/**********************
 * ОБЩИЕ ХЕЛПЕРЫ ДЛЯ API
 **********************/
async function callJson(url, {method="GET", body}={}){
  const headers = {'Content-Type':'application/json'};
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  const res = await fetch(url, { method, headers, body: body? JSON.stringify(body):undefined });
  if (!res.ok) {
    const msg = await safeText(res);
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res.status===204 ? null : await res.json().catch(()=>null);
}
async function safeText(r){ try{return await r.text();}catch{ return ""; }}
